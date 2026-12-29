/**
 * The session for the stages that change a DME: erase, write, finish, fast entry, the staged loaders,
 * and the reads in between their steps.
 *
 * Everything that only reads goes through `ReadSession` instead. This one still carries its telegrams
 * the way it always has, on `Ds2Link`, because none of the stages has been tried on anything newer.
 * What is left here, and what has to happen before it can move, is listed in docs/link.md.
 */
import { Ds2Link, Ds2LinkError, TIMEOUTS, WRITE_RETRY_ATTEMPTS, type ByteTransport, type Ds2LinkOptions } from './transport';
import { Ds2Status, statusOf, describeDs2Status, type Ds2Response } from './ds2';
import {
    buildReadTelegram, buildEncodingChecksumTelegram, decodeEncodingChecksum,
    buildRecyclingTelegram, buildFinishTelegram, buildBaudRateTelegram, parseWriteAcknowledgement,
    buildEraseTelegram, buildWriteTelegram, describeWriteVerify,
    type EncodingChecksumReport,
} from './telegrams';
import {
    DEFAULT_ACCESS_LEVEL, SEED_RESPONSE_LENGTH,
    buildSeedRequestPayload, buildKeyPayload, calculateKey,
} from './seedKey';
import { PROCESSOR_FLASH_LENGTH, CENSORED_RANGE } from './fullSpaceRead';
import { DmeReads, SessionError, describe, type MemoryPiece } from './dmeReads';
import { READ_CHUNK_MAX } from './backupPlan';
import { FULL_IMAGE_LENGTH, type Processor } from './imageLayout';
import { extractSa0, verifyBootloaderCrc, identifyBootloader, masterProgramNumbers } from './bootloaderImage';
import {
    FREE_IDENTIFIERS, ServiceBlock, FAST_ENTRY_PREP_MARKER, FAST_READ_BAUD,
    RECYCLE_ONLY_ADDRESS, RECYCLE_OFF_ADDRESS,
    buildPreservationPlan, serviceBlockMatches, toDs2Address, planBytes, chunkSpan,
    buildFastEntryEraseTelegram, buildFastEntryWriteTelegram,
    type Span, type VerifiedBackup,
} from './fastEntry';
import { assertWriteUnlocked, FAST_ENTRY_WRITE_ENABLED } from './writeLock';
import { requireProgrammingCounter, inspectProgrammingCounter, FAST_ENTRY_COUNTER_MINIMUM } from './programmingState';

/** Throw unless the DME acknowledged. */
function requireAck(response: Ds2Response, what: string): Ds2Response {
    const status = statusOf(response);
    if (status !== Ds2Status.Ack) {
        throw new SessionError(`${what}: DME answered ${describeDs2Status(status ?? -1)}`);
    }
    return response;
}

export class Ds2Session extends DmeReads {
    private readonly link: Ds2Link;

    /** Kept as well as the link, because fast entry has to change the line speed under it. */
    constructor(private readonly transport: ByteTransport, options: Ds2LinkOptions = {}) {
        super();
        this.link = new Ds2Link(transport, options);
    }

    /** Identification string, and proof the link works at all. */
    async ident(): Promise<string> {
        const response = await this.link.transceiveIdempotent(new Uint8Array([0x00]));
        requireAck(response, 'IDENT');
        const data = response.data ?? new Uint8Array();
        return Array.from(data.subarray(1), (b) => String.fromCharCode(b)).join('').trim();
    }

    /**
     * Log in with the seed/key exchange on command 0x90.
     *
     * This is the real security access. Command 0x91 is the baud-rate switch, despite an earlier
     * note in this repository having read the table at flash 0x3FB8 as passwords - it is the
     * list of supported baud rates, and it is identical across every image we have.
     */
    async login(accessLevel = DEFAULT_ACCESS_LEVEL): Promise<void> {
        const seed = await this.link.transceiveIdempotent(buildSeedRequestPayload(accessLevel));
        requireAck(seed, 'login seed request');

        // The key algorithm indexes the whole response frame, including its length byte.
        const frame = new Uint8Array(SEED_RESPONSE_LENGTH);
        frame[0] = seed.address ?? 0;
        frame[1] = seed.length ?? 0;
        frame.set(seed.data ?? new Uint8Array(), 2);
        frame[SEED_RESPONSE_LENGTH - 1] = seed.checksum ?? 0;
        if ((seed.length ?? 0) !== SEED_RESPONSE_LENGTH) {
            throw new SessionError(
                `login seed response was ${seed.length} bytes, expected ${SEED_RESPONSE_LENGTH}`);
        }

        const key = calculateKey(accessLevel, frame);
        const reply = await this.link.transceive(buildKeyPayload(key));
        requireAck(reply, 'login key');
    }

    /**
     * The DME's own verdict on its flash integrity. A SET bit means that area is FAULTED.
     *
     * Worth reading before and after a bootloader replacement: it is the one place the ECU will
     * tell us whether it thinks its own boot sector is intact.
     */
    async encodingChecksum(): Promise<EncodingChecksumReport> {
        const response = await this.link.transceiveIdempotent(buildEncodingChecksumTelegram());
        requireAck(response, 'encoding checksum');
        return decodeEncodingChecksum(response.data?.[1] ?? 0);
    }

    /** One read chunk. Returns exactly `count` bytes or throws. */
    async readChunk(segment: number, address: number, count: number): Promise<Uint8Array> {
        const response = await this.link.transceiveIdempotent(
            buildReadTelegram(segment, address, count), TIMEOUTS.response);
        requireAck(response, `read ${count} bytes at 0x${address.toString(16)}`);
        const payload = (response.data ?? new Uint8Array()).subarray(1);
        if (payload.length !== count) {
            throw new SessionError(
                `read at 0x${address.toString(16)} returned ${payload.length} bytes, expected ${count}`);
        }
        return payload;
    }

    protected async *pieces(wanted: readonly MemoryPiece[]): AsyncGenerator<Uint8Array, void, void> {
        for (const { segment, address, count } of wanted) yield await this.readChunk(segment, address, count);
    }

    /**
     * Send nothing for `ms`, reporting the time left once a second.
     *
     * For the seconds after an armed DME is powered up. A processor running a staged loader is
     * erasing or programming its own bootloader and is not listening; the other one is, and a
     * telegram addressed to the busy one makes it wait on a peer that will not answer. Nothing in
     * the firmware says that is harmful, and nothing on a bench has shown it is not - so the host
     * stays off the line until the loader has had several times as long as it needs.
     */
    async stayQuiet(ms: number, onTick?: (remainingMs: number) => void): Promise<void> {
        for (let left = ms; left > 0; left -= 1000) {
            onTick?.(left);
            await this.link.pause(Math.min(1000, left));
        }
        onTick?.(0);
    }

    /** Power loss resets both the DME's baud rate and seed/key access. Old session state is stale. */
    async resumeAfterPowerCycle(): Promise<string> {
        await this.transport.setBaudRate?.(9600);
        if (this.transport.hasReadError?.()) await this.transport.recoverRead?.();
        await this.transport.drain?.();
        const ident = await this.ident();
        if (!ident) throw new SessionError('post-cycle IDENT was empty; completion is not confirmed');
        await this.login();
        return ident;
    }

    /**
     * FAST ENTRY: erase the Free Identifiers sector, put it straight back, and switch to 125000.
     *
     * Read `fastEntry.ts` before this. The short version is that 125000 is reachable only from
     * inside a programming session, the only door into one is a valid erase, and this 8 KiB sector
     * is the cheapest thing to erase. The contents are read live, restored, and verified byte for
     * byte before the switch is even attempted.
     *
     * ## The order is the safety property
     *
     *   1. **Reversible.** Check the plan, prove the backup is current, read the spans live, and
     *      check the programming counter has room for this and for the stage after it.
     *      Nothing on the ECU has changed and any failure here is just "read at 9600 instead".
     *   2. **Destructive.** Prep marker, recycle-only, erase both, restore, verify. `eraseStarted`
     *      marks the door: past it a failure is not a shrug, it is an operator who has to be told
     *      that the sector holding their car's identity is not intact.
     *   3. **Free.** Close the session, then switch. The sector is back and *proven* back, so a
     *      refused switch costs the speed and nothing else.
     *
     * That last point is what makes this the safer of the two possible boosts even though it erases
     * more: on a write path the switch necessarily happens with the target already erased.
     *
     * Returns whether the link is now at 125000. Before the erase it never throws - the caller's
     * job is to read, and reading slowly beats not reading.
     */
    async enterFastRead(backup: VerifiedBackup | null, onEvent?: (line: string) => void): Promise<boolean> {
        if (!FAST_ENTRY_WRITE_ENABLED && !this.transport.simulated) {
            onEvent?.('FAST ENTRY disabled: censored service bytes cannot be restored; continuing at 9600');
            return false;
        }
        // Before the first byte, not before the erase. A guard that runs later runs too late.
        assertWriteUnlocked(
            'fast entry (erases and restores the Free Identifiers sector)', 'reversible');
        const say = (line: string): void => { onEvent?.(line); };

        // --- Phase 1: reversible ----------------------------------------------------------------
        const plan = buildPreservationPlan(backup);
        if (!plan.safe) { say(`FAST ENTRY skipped: ${plan.reason}`); return false; }

        // Capture and confirm the entire live block, including the counter excluded from the
        // same-ECU check. Use these exact bytes for restoration; a subsequent unchecked reread
        // could otherwise replace the boot-handoff vector with a corrupted transport result.
        const live: { span: Span; data: Uint8Array }[] = [];
        const prepMarkers = new Map<Processor, Uint8Array>();
        try {
            for (const processor of ['master', 'slave'] as const) {
                const first = (await this.readServiceBlock(processor)).slice();
                const second = await this.readServiceBlock(processor);
                if (!sameBytes(first, second)) {
                    say(`FAST ENTRY skipped: the two live ${processor} service-block reads disagree`);
                    return false;
                }
                const match = serviceBlockMatches(backup!, first, processor);
                if (!match.same) { say(`FAST ENTRY skipped: ${match.reason}`); return false; }
                const marker = first.slice(ServiceBlock.prepMarkerOffset,
                    ServiceBlock.prepMarkerOffset + FAST_ENTRY_PREP_MARKER.length);
                if (!marker.every(b => b === 0xff) && !sameBytes(marker, FAST_ENTRY_PREP_MARKER)) {
                    say(`FAST ENTRY skipped: ${processor} has an unrecognised preparation marker`);
                    return false;
                }
                prepMarkers.set(processor, marker);
                // A counter that cannot be read as a plain history gives no way to know the mode
                // or the room, so it is treated as leaving neither.
                let counter: ReturnType<typeof inspectProgrammingCounter>;
                try {
                    counter = inspectProgrammingCounter(first.slice(ServiceBlock.counterOffset,
                        ServiceBlock.counterOffset + 128));
                } catch (error) {
                    say(`FAST ENTRY skipped: ${processor} ${describe(error)}`);
                    return false;
                }
                // Never part-way through a conversion. FAST ENTRY ends in Finish, and the resident
                // master answers a Finish by what its calibration holds: with a staged loader's
                // leavings there it refuses (verify 15) and stays where it was, and from program
                // mode it also spends two counter words on the way to calibration mode. Either
                // way the Finish fails after the Free Identifiers sector has been erased and put
                // back, and the second leaves a counter the recovery cannot match. The mode is
                // read off the DME, not passed in: a caller cannot forget to say a conversion is
                // under way. See docs/fast-entry.md.
                if (counter.mode !== 'normal') {
                    say(`FAST ENTRY skipped: the ${processor} is in ${counter.mode} mode, part-way through a`
                        + ' conversion, where the Finish that ends FAST ENTRY is refused or costs the mode'
                        + ' the next stage needs');
                    return false;
                }
                // Room for what FAST ENTRY costs AND for the stage after it - see
                // `FAST_ENTRY_COUNTER_MINIMUM`.
                const remaining = counter.remaining;
                if (remaining < FAST_ENTRY_COUNTER_MINIMUM) {
                    say(`FAST ENTRY skipped: the ${processor} programming counter has ${remaining} word(s) left, `
                        + `and fewer than ${FAST_ENTRY_COUNTER_MINIMUM} would leave too few for the stage after it`);
                    return false;
                }
                for (const span of plan.spans.filter(s => s.processor === processor)) {
                    const offset = span.start - FREE_IDENTIFIERS.start;
                    live.push({ span, data: first.slice(offset, offset + span.length) });
                }
            }
        } catch (error) {
            say(`FAST ENTRY skipped: could not read the spans to preserve (${describe(error)})`);
            return false;
        }
        say(`FAST ENTRY plan: ${plan.spans.length} span(s), ${planBytes(plan.spans)} byte(s), confirmed live twice`);

        // --- Phase 2: destructive ---------------------------------------------------------------
        let eraseStarted = false;
        // What the run got through before it failed. The recovery needs all three: which spans are
        // already back (so it does not rewrite what is already right), and whether the programming
        // session was closed (so it can close it rather than leaving the DME mid-session).
        const restored = new Set<number>();
        let recycleOffSent = false;
        let finishSent = false;
        try {
            // The marker the DME wants before it will permit this erase. Read first: a DME that has
            // had fast entry run before already carries it, and programming an already-programmed
            // cell is exactly what the write acknowledgement's verify byte rejects.
            for (const processor of ['master', 'slave'] as const) {
                const at = FREE_IDENTIFIERS.start + ServiceBlock.prepMarkerOffset;
                const present = prepMarkers.get(processor)!;
                if (present.every((b) => b === 0xff)) {
                    await this.writeServiceBlock(processor, at, FAST_ENTRY_PREP_MARKER);
                    say(`FAST ENTRY ${processor} prep marker written`);
                } else {
                    say(`FAST ENTRY ${processor} prep marker already present`);
                }
            }

            // Recycle-only suppresses the tail-guard erase, so the 8 KiB block is all that goes.
            await this.control(buildRecyclingTelegram(RECYCLE_ONLY_ADDRESS), TIMEOUTS.write, 'recycle-only');

            eraseStarted = true;
            for (const processor of ['master', 'slave'] as const) {
                await this.control(buildFastEntryEraseTelegram(processor), TIMEOUTS.erase, `erase ${processor}`);
            }
            say('FAST ENTRY erased both Free Identifiers sectors');

            for (const [index, { span, data }] of live.entries()) {
                await this.restoreSpan(span, data);
                restored.add(index);
            }

            // Byte for byte, span by span, and BEFORE the session is closed. A mismatch here is the
            // one failure worth stopping everything for: identity records cannot be rebuilt.
            for (const { span, data } of live) {
                const back = await this.readRange(span);
                if (!sameBytes(back, data)) {
                    throw new SessionError(
                        `restore verify failed for ${span.processor} 0x${span.start.toString(16)}+${span.length}`);
                }
            }
            say('FAST ENTRY restore verified');

            // --- Phase 3: free ------------------------------------------------------------------
            await this.control(buildRecyclingTelegram(RECYCLE_OFF_ADDRESS), TIMEOUTS.write, 'recycle-off');
            recycleOffSent = true;
            await this.control(buildFinishTelegram(0), TIMEOUTS.write, 'finish');
            finishSent = true;
        } catch (error) {
            if (!eraseStarted) { say(`FAST ENTRY skipped before the erase: ${describe(error)}`); return false; }

            // Past the erase. The sector holding the VIN, the AIF and the flash counter is open,
            // and this is the only moment anything can be done about it - see `recoverFastEntry`.
            const recovery = await this.recoverFastEntry(live, restored, recycleOffSent, finishSent, say);

            throw new SessionError(
                `Fast entry failed after the erase started: ${describe(error)}.`
                + (recovery.serviceBlockIntact
                    ? ' Recovery put the Free Identifiers sector back and it verifies byte for byte'
                      + `${recovery.sessionClosed ? ' with the programming session closed' : ''}.`
                      + ' Re-read the service block and compare it with the backup before writing'
                      + ' anything to this DME.'
                    : ' RECOVERY DID NOT RESTORE THE SECTOR'
                      + `${recovery.failed.length > 0 ? ` (${recovery.failed.join('; ')})` : ''}.`
                      + ' The VIN, the AIF and the flash counter may be gone. Do NOT write anything'
                      + ' to this DME. Restore the service block from the backup before continuing.'));
        }

        // The switch, last, and best effort. Everything above is committed and verified.
        if (!this.transport.setBaudRate) {
            say('FAST ENTRY: this transport cannot change baud; reading at 9600');
            return false;
        }
        try {
            await this.link.transceive(buildBaudRateTelegram(FAST_READ_BAUD), TIMEOUTS.response);
            await this.transport.setBaudRate(FAST_READ_BAUD);
            await this.ident(); // proof it actually held, before a single data byte is trusted
            say(`FAST ENTRY complete: link at ${FAST_READ_BAUD}`);
            return true;
        } catch (error) {
            say(`FAST ENTRY switch did not hold (${describe(error)}); falling back to 9600`);
            try { await this.transport.setBaudRate(9600); } catch { /* best effort */ }
            try { await this.transport.drain?.(); } catch { /* best effort */ }
            return false;
        }
    }

    /**
     * Put the Free Identifiers sector back after a failure past the erase.
     *
     * ## Why this is worth having, and why only here
     *
     * The window it covers is the one between "erase SA1" and "restore verified", and everything in
     * it happens at 9600 - the switch to 125000 comes afterwards, so this does not depend on the
     * boost having worked. Inside that window the DME is running its ordinary firmware and answering
     * DS2 normally, and SA1 is a sector this tool is allowed to write (nibble 0/8). Both of those
     * are what make writing the bytes back a thing that can work at all.
     *
     * **Neither holds for the bootloader replacement, which is why there is no equivalent there.**
     * Past the arming step a DME that fails does not answer DS2 at all - the reset handler tests the
     * magic before the K-line comes up - and SA0 is nibble 1/9, which the firmware refuses to erase
     * or write. A host-side recovery has neither a device to talk to nor a legal telegram to send.
     * That path's mitigations live inside the loader instead (clear the magic first, move VBR to a
     * RAM halt table, retry the erase-and-program in RAM) and in the bench supply requirement.
     *
     * ## What it does
     *
     * Best effort throughout, and it never throws: the caller is about to report the ORIGINAL cause
     * and a recovery that replaced it with its own error would hide the thing that went wrong. A
     * span that cannot be restored is recorded and the next one is still attempted, because the
     * spans are independent and getting three of four back is better than getting none.
     *
     * It also closes the programming session if the run did not get that far. Leaving the DME with
     * recycling on and no finalize is a state the proven procedure never leaves it in.
     *
     * ## It says whether it worked
     *
     * The reference implementation restores and returns, leaving the operator's real question -
     * "is my VIN still there?" - unanswered. This re-reads every span afterwards and compares it
     * byte for byte, so the message the caller throws can say which of the two situations this is.
     * They call for opposite next steps: one is "carry on carefully", the other is "restore from
     * the backup before touching anything".
     */
    private async recoverFastEntry(
        live: readonly { span: Span; data: Uint8Array }[],
        restored: ReadonlySet<number>,
        recycleOffSent: boolean,
        finishSent: boolean,
        say: (line: string) => void,
    ): Promise<{ serviceBlockIntact: boolean; sessionClosed: boolean; failed: string[] }> {
        say('FAST ENTRY recovery started');
        const failed: string[] = [];
        const name = (span: Span): string =>
            `${span.processor} 0x${span.start.toString(16)}+${span.length}`;

        for (const [index, { span, data }] of live.entries()) {
            try {
                // A span the run already wrote is usually fine; reading first avoids a second write
                // to cells that are already right, which on NOR is not free.
                if (restored.has(index) && sameBytes(await this.readRange(span), data)) continue;
                await this.restoreSpan(span, data);
            } catch (error) {
                failed.push(`${name(span)}: ${describe(error)}`);
                say(`FAST ENTRY recovery could not restore ${name(span)}`);
            }
        }

        let sessionClosed = recycleOffSent && finishSent;
        try {
            if (!recycleOffSent) {
                await this.control(buildRecyclingTelegram(RECYCLE_OFF_ADDRESS), TIMEOUTS.write, 'recycle-off');
            }
            if (!finishSent) {
                await this.control(buildFinishTelegram(0), TIMEOUTS.write, 'finish');
            }
            sessionClosed = true;
        } catch (error) {
            say(`FAST ENTRY recovery could not close the programming session: ${describe(error)}`);
        }

        // The answer the operator actually needs, and it is only trustworthy read back off the DME.
        let serviceBlockIntact = failed.length === 0;
        if (serviceBlockIntact) {
            for (const { span, data } of live) {
                try {
                    if (sameBytes(await this.readRange(span), data)) continue;
                    failed.push(`${name(span)}: still differs after recovery`);
                } catch (error) {
                    failed.push(`${name(span)}: could not be read back (${describe(error)})`);
                }
            }
            serviceBlockIntact = failed.length === 0;
        }

        say(serviceBlockIntact
            ? 'FAST ENTRY recovery finished: the sector reads back as it was'
            : 'FAST ENTRY recovery finished: the sector is NOT back');
        return { serviceBlockIntact, sessionClosed, failed };
    }

    /** Read one span of the service block, live. */
    private async readRange(span: Span): Promise<Uint8Array> {
        const out = new Uint8Array(span.length);
        for (let offset = 0; offset < span.length; offset += READ_CHUNK_MAX) {
            const count = Math.min(READ_CHUNK_MAX, span.length - offset);
            out.set(await this.readChunk(0x00, toDs2Address(span.processor, span.start + offset), count), offset);
        }
        return out;
    }

    /** Write one span back, in even-aligned telegram-sized chunks. */
    private async restoreSpan(span: Span, data: Uint8Array): Promise<void> {
        for (const chunk of chunkSpan(span)) {
            const from = chunk.start - span.start;
            const bytes = new Uint8Array(chunk.length).fill(0xff);
            for (let i = 0; i < chunk.length; i++) {
                const source = from + i;
                if (source >= 0 && source < data.length) bytes[i] = data[source]!;
            }
            await this.writeServiceBlock(span.processor, chunk.start, bytes);
        }
    }

    /** Restore one service chunk using the same read-before-replay rule as ordinary writes. */
    private async writeServiceBlock(processor: Processor, imageAddress: number, bytes: Uint8Array): Promise<void> {
        const telegram = buildFastEntryWriteTelegram(processor, imageAddress, bytes);
        await this.writeConfirmed(telegram, toDs2Address(processor, imageAddress), bytes);
    }

    /** One control exchange. An outer ACK does not override an inner programming failure. */
    private async control(telegram: Uint8Array, timeoutMs: number, what: string, allowDataIncomplete = false): Promise<void> {
        const response = requireAck(await this.link.transceive(telegram, timeoutMs), what);
        const data = response.data!;
        // TUNER accepts a bare positive response. If details are present, they must be
        // complete and belong to this segment; never discard a reported verify failure.
        if (data.length === 1) return;
        if (data.length < 7) throw new SessionError(`${what}: truncated programming-control response`);
        if (data[1] !== telegram[1]) throw new SessionError(`${what}: wrong programming-control segment`);
        if (data[5] !== 0 || [2, 3, 4].some(i => data[i] !== telegram[i])) {
            throw new SessionError(`${what}: wrong programming-control address/count`);
        }
        // Recycle controls are advisory in the reference flow. Erase and Finish are not.
        const pendingCalibration = allowDataIncomplete && telegram[1] === 0x0f && data[6] === 15;
        if (telegram[1] !== 0x0e && data[6] !== 1 && !pendingCalibration) {
            throw new SessionError(`${what}: verify byte ${data[6]}: ${describeWriteVerify(data[6]!)}`);
        }
    }

    // ---------------------------------------------------------------------------------------
    // The destructive primitives
    //
    // Each one builds through `telegrams.ts` (which refuses while the build gate is shut) and
    // sends through `Ds2Link` (which refuses unless the transport declares itself a simulator).
    // Neither gate is here, on purpose: a guard duplicated into every caller is a guard that will
    // eventually be forgotten in one of them.
    // ---------------------------------------------------------------------------------------

    /** Erase one window. The address selects the sector; the firmware decides how much goes. */
    async eraseWindow(ds2Address: number): Promise<void> {
        await this.control(buildEraseTelegram(ds2Address), TIMEOUTS.erase,
            `erase at 0x${ds2Address.toString(16)}`);
    }

    /** Same finalize telegram used by TUNER. Never substitute a software reset for key OFF/ON. */
    async finishProgramming(allowDataIncomplete = false): Promise<void> {
        // Only a complete program+calibration plan may use this intermediate
        // transition. The executor verifies both program windows immediately.
        await this.control(buildFinishTelegram(0), TIMEOUTS.write, 'finish programming', allowDataIncomplete);
    }

    /** Read both live AIF counters twice before starting a destructive sequence. */
    async preflightProgramming(kind: 'program' | 'calibration', requireActive = false): Promise<void> {
        for (const address of [0x000800, 0x800800]) {
            const first = (await this.readWindow(address, 128)).slice();
            const second = await this.readWindow(address, 128);
            if (!sameBytes(first, second)) throw new SessionError('programming counter reads disagree; nothing erased');
            try {
                // The master's dispatcher enforces mode; the slave erase branch
                // sets the requested mode independently (resident 2590..25EE).
                const state = requireProgrammingCounter(first, kind, address === 0x800);
                if (requireActive && address === 0x800 && state.mode !== kind) {
                    throw new Error(`master loader did not persist ${kind} mode`);
                }
            }
            catch (error) { throw new SessionError(`${address === 0x800 ? 'master' : 'slave'}: ${String(error)}`); }
        }
    }

    /** Program one chunk; on a lost response, read twice before deciding whether replay is safe. */
    async writeChunk(ds2Address: number, bytes: Uint8Array): Promise<void> {
        await this.writeConfirmed(buildWriteTelegram(ds2Address, bytes), ds2Address, bytes);
    }

    /** No blind NOR replay: two matching reads must prove either success or an erased target. */
    private async writeConfirmed(telegram: Uint8Array, address: number, intended: Uint8Array): Promise<void> {
        telegram = telegram.slice();
        intended = intended.slice();
        for (let attempt = 1; attempt <= WRITE_RETRY_ATTEMPTS; attempt++) {
            let response: Ds2Response;
            try {
                response = await this.link.transceiveWrite(telegram, TIMEOUTS.write);
            } catch (error) {
                if (error instanceof Ds2LinkError
                    && (error.kind === 'refused-by-write-lock' || error.kind === 'concurrent-exchange')) throw error;
                if (address < 0x18) throw new SessionError('WRITE outcome uncertain in censored service bytes; no replay sent');
                await this.link.recoverAfterWriteFault(attempt);
                const first = await this.readWindow(address, intended.length);
                const second = await this.readWindow(address, intended.length);
                if (!sameBytes(first, second)) throw new SessionError('WRITE outcome uncertain: recovery reads disagree; no replay sent');
                if (sameBytes(first, intended)) return;
                if (!first.every(b => b === 0xff)) {
                    throw new SessionError('WRITE outcome uncertain: target is partially programmed or differs; no replay sent');
                }
                if (attempt === WRITE_RETRY_ATTEMPTS) throw error;
                continue; // Only a twice-confirmed erased target can receive the identical WRITE again.
            }
            const ack = parseWriteAcknowledgement(response, address, intended.length);
            if (!ack.ok) throw new SessionError(`write to 0x${address.toString(16)} was not acknowledged: ${ack.reason}`);
            return;
        }
    }

    /**
     * Describe a captured image, so an operator sees what they got rather than a filename.
     */
    static describe(image: Uint8Array): string {
        if (image.length !== FULL_IMAGE_LENGTH) return `image is ${image.length} bytes, not a full capture`;
        const lines: string[] = [];
        for (const processor of ['master', 'slave'] as const) {
            const sa0 = extractSa0(image, processor);
            const crc = verifyBootloaderCrc(sa0, processor);
            lines.push(
                `${processor}: bootloader ${identifyBootloader(sa0, processor)}`
                + `, CRC 0x${crc.stored.toString(16).padStart(4, '0')} ${crc.valid ? 'valid' : 'INVALID'}`);
        }
        lines.push(`master program number: ${masterProgramNumbers(extractSa0(image, 'master')).join(', ')}`);
        const serviceBlock = image.subarray(0x4000, 0x8000);
        const written = serviceBlock.reduce((n, b) => n + (b !== 0xff ? 1 : 0), 0);
        lines.push(`master service block: ${written} bytes of car-specific data`
            + ` (0 would mean this capture cannot restore VIN/AIF/flash counter)`);
        return lines.join('\n');
    }
}

/** Re-exported so a caller can size a progress bar before starting. */
export { PROCESSOR_FLASH_LENGTH, CENSORED_RANGE };
export { SessionError };

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}
