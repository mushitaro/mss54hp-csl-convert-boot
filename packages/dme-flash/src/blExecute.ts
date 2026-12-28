/**
 * Executing a staged loader - a probe, or a bootloader replacement.
 *
 * **One executor, two kinds of ECU.** Practice runs this exact function against a simulated DME;
 * a real conversion will run it against a cable. Nothing branches on which - the difference lives
 * entirely in the transport, and in the hardware gate that reads `transport.simulated`. A practice
 * mode driving a different code path would rehearse a sequence that does not exist.
 *
 * ## The shape of the risk, restated where the code is
 *
 * `planBlReplace` produces the steps and marks `pointOfNoReturn`. Everything before it can be
 * abandoned: the calibration sector is erased and rewritten by the ordinary conversion path all the
 * time. From the arming step onward the DME jumps to 0x8000 on every power-up until the loader
 * clears the magic, and OBD cannot undo that.
 *
 * So this function does five things the plan cannot:
 *
 *  1. **Verifies the staged sector before arming**, byte for byte, while the ECU still boots.
 *  2. **Stops at the power cycle and waits for a person.** The ignition is a physical act; nothing
 *     here can perform it, and pretending otherwise would be the one place a simulation lied.
 *  3. **Stays off the line while a loader may be running** - `LOADER_QUIET_MS`, counted from the
 *     operator saying the ignition is back on. See `Ds2Session.stayQuiet`.
 *  4. **Leaves ambiguous WRITE recovery to the session.** It reads the target twice, accepts
 *     matching bytes, and retries only an entirely erased range. A negative ACK is never replayed.
 *  5. **Disarms an ECU whose loader could not.** A loader that cannot clear its own magic hands
 *     over to the resident bootloader instead of resetting, so the DME answers DS2 with the magic
 *     still in flash. That is found here by reading it, and removed by the same calibration erase
 *     the run began with - after which no power-up reaches a loader again. An erase that cannot be
 *     shown to have worked ends the run in `LoaderStillArmedError`, whatever step of it failed.
 *
 * ## Probe and replacement are the same run up to the power cycle
 *
 * Same login, same erase, same 32 KiB, same verify, same magic, same irreversibility. They differ
 * in what the DME does when it next wakes up, and therefore in what success looks like:
 *
 *   - a **replacement** is judged by SA0 reading back as the image that was staged;
 *   - a **probe** is judged by SA0 being UNCHANGED and the magic being gone.
 *
 * An answer over DS2 is NOT evidence that the magic is gone, and this file used to say it was. It
 * was true of a loader whose only exits were success and a reset: the reset handler tests the magic
 * before the K-line is up, so such an ECU either cleared it or never spoke again. It stopped being
 * true when the loaders learned to hand over rather than loop, and it was never true of the slave,
 * whose state the master's answers say nothing about. The magic is read, twice, on the processor
 * that was armed, and nothing is concluded from the connection.
 *
 * A probe is judged on one thing more. It stays in the loader for about fifteen seconds after
 * disarming, marking each pass; `rehearsalPasses` is how many marks it left. Fewer than all of them
 * means something reset the processor while it was there, and a replacement on that car would be
 * reset the same way with its bootloader half written.
 */
import type { Ds2Session } from './session';
import { SessionError } from './session';
import type { BlPlan, BlStep } from './blReplace';
import { assertBlReplaceable } from './blReplace';
import { SA0_LENGTH, BOOTLOADER_DIFF_OFFSETS, extractSa0, identifyBootloader, verifyBootloaderCrc } from './bootloaderImage';
import {
    STAGED_SECTOR_LENGTH, MAGIC_OFFSET, MAGIC_CLEARED, BOOTLOADER_IMAGE_OFFSET, sectorIsArmed,
    PROBE_PROGRESS_OFFSET, PROBE_PASSES, probePassesMarked, LOADER_QUIET_MS, type LoaderPurpose,
} from './blLoader';
import type { Processor } from './imageLayout';

/**
 * The DME could not be read after the power cycle, so what its loader did is not known.
 *
 * Its own class because the right response is the opposite of every other failure's. Elsewhere a
 * failed run means stop, reconnect, look. Here "reconnect" must not come to mean "cycle the
 * ignition": a processor that is not answering may be a processor still rewriting its bootloader,
 * and switching it off then is the one outcome in this tool that nothing recovers. The app shows
 * its own words for this rather than the message below - leave the ignition ON, touch nothing,
 * wait, and only then reconnect.
 */
export class LoaderOutcomeUnknownError extends SessionError {
    constructor(readonly processor: Processor, detail: string) {
        super(`The ${processor} could not be read after the power cycle (${detail}). `
            + 'A loader may still be running. Leave the ignition ON - do not switch it off, do not '
            + 'start the engine, do not unplug anything - wait two minutes, then reconnect and read '
            + 'the ECU again. Switching off while a loader is rewriting the bootloader cannot be undone.');
        this.name = 'LoaderOutcomeUnknownError';
    }
}

/**
 * The magic was read after the power cycle, was still there, and could not be shown to be gone.
 *
 * Whatever stopped the erase - a refused telegram, a lost answer, a peer calibration that did not
 * come back, a read-back that still shows the magic - the operator needs the same one fact, and
 * needs it ahead of the detail: this ECU runs its loader at the next power-up. Without this class
 * the run ended in whichever message the failing step happened to throw ("erase timed out"), with
 * the word "armed" only in the log above it.
 */
export class LoaderStillArmedError extends SessionError {
    constructor(readonly processor: Processor, detail: string) {
        super(`The loader's magic on the ${processor} could not be shown to be removed (${detail}). `
            + 'Treat the ECU as ARMED: it runs the loader at the next power-up. Leave the ignition ON, '
            + 'reconnect, and run this stage again - it begins by erasing the staged sector.');
        this.name = 'LoaderStillArmedError';
    }
}

export type BlPhase =
    | 'login' | 'read-before' | 'erase-calibration' | 'write-staged' | 'verify-staged'
    | 'arm' | 'power-cycle' | 'quiet' | 'read-after' | 'disarm' | 'done';

export interface BlProgress {
    readonly phase: BlPhase;
    readonly note: string;
    /** Bytes of the staged sector written so far, for a progress bar. */
    readonly written: number;
    readonly total: number;
    /** True once arming was dispatched: the ECU may be armed even if its ACK was lost. */
    readonly armed: boolean;
}

export interface BlHooks {
    readonly onProgress?: (p: BlProgress) => void;
    readonly onEvent?: (line: string) => void;
    /**
     * Called when the ECU has to be power-cycled, and awaited until it has been.
     *
     * The ECU is armed by this point. There is no cancel: resolving means "I have done it",
     * and rejecting only means the run reports where it stopped - the DME is still armed either
     * way, and the loader still runs at the next power-up.
     */
    readonly onPowerCycle: () => Promise<void>;
    /**
     * Called about once a second while the host is keeping off the line after the power cycle,
     * with the time left - for a countdown. The wait is not optional and nothing here shortens it.
     */
    readonly onQuiet?: (remainingMs: number, totalMs: number) => void;
}

export interface BlOutcome {
    readonly processor: Processor;
    readonly purpose: LoaderPurpose;
    /** SA0 as read back afterwards. */
    readonly sa0: Uint8Array;
    readonly flavour: ReturnType<typeof identifyBootloader>;
    readonly crcValid: boolean;
    /**
     * True when SA0 reads back as `intendedSa0`.
     *
     * For a replacement that means the new bootloader is installed. For a probe it means the
     * opposite thing with the same test: `intendedSa0` is the SA0 that was already there, so
     * matching means the probe changed nothing - which is the whole result.
     */
    readonly matchesIntended: boolean;
    /**
     * How many bytes differ, in total.
     *
     * Separate from `differingOffsets` because that list is a SAMPLE - eight entries at most, which
     * is enough to diagnose and short enough to show. The screen used to report the sample's length
     * as though it were the count, so a bootloader that read back entirely wrong said "8 bytes
     * differ" - a number small enough to look like a glitch, on the one screen where the operator
     * decides whether to keep going.
     */
    readonly differingCount: number;
    /** Up to eight differing offsets, for diagnosis. NOT the count - see `differingCount`. */
    readonly differingOffsets: readonly number[];
    /** The magic must be cleared after either type of loader has run. */
    readonly magicAfter?: number;
    readonly magicCleared?: boolean;
    /**
     * Probe only: how many of its `PROBE_PASSES` rehearsal passes left their mark.
     *
     * All of them means the processor stayed in the loader, undisturbed, for several times as long
     * as a replacement takes. Fewer means it was reset while it was there - and that a replacement
     * must not be armed on this ECU until somebody knows by what.
     */
    readonly rehearsalPasses?: number;
    readonly rehearsalComplete?: boolean;
    /**
     * True when the magic was found still set and the staged sector was then erased over DS2.
     *
     * The ECU is no longer armed, and the calibration of that processor is blank: it needs an
     * ordinary calibration write before the car runs. Undefined when the loader cleared the magic
     * itself, which is every run that went as intended.
     */
    readonly disarmedByHost?: boolean;
}

/**
 * Run one processor's replacement.
 *
 * `intendedSa0` is the image that was staged, kept separately from the plan so the read-back is
 * compared against what was meant rather than against whatever the plan happens to contain.
 */
export async function runBlReplace(
    session: Ds2Session,
    plan: BlPlan,
    intendedSa0: Uint8Array,
    hooks: BlHooks,
): Promise<BlOutcome> {
    // Typed arrays remain mutable despite readonly fields. Own the validated bytes across awaits
    // and callbacks, so UI changes cannot turn a checked plan into a different write.
    plan = { ...plan, steps: plan.steps.map(s => ({ ...s, data: s.data?.slice() })) };
    intendedSa0 = intendedSa0.slice();
    // Before the first byte. A plan that would erase outside the calibration window, or arm before
    // verifying, must not get as far as a login.
    assertBlReplaceable(plan);
    if (typeof hooks.onPowerCycle !== 'function') throw new SessionError('manual ignition-cycle handler is required before staging');
    if (intendedSa0.length !== SA0_LENGTH) {
        throw new SessionError(`intended SA0 is ${intendedSa0.length} bytes, expected ${SA0_LENGTH}`);
    }
    if (plan.purpose === 'replace') {
        const sector = new Uint8Array(STAGED_SECTOR_LENGTH);
        for (const s of plan.steps) {
            if (s.kind === 'write-staged') sector.set(s.data!, s.ds2Address! - plan.ds2Address);
        }
        if (compareBytes(sector.subarray(BOOTLOADER_IMAGE_OFFSET,
            BOOTLOADER_IMAGE_OFFSET + SA0_LENGTH), intendedSa0).count !== 0) {
            throw new SessionError('staged bootloader does not match the intended SA0');
        }
    }

    const say = (line: string): void => hooks.onEvent?.(line);
    let written = 0;
    let armed = false;
    const report = (phase: BlPhase, note: string): void =>
        hooks.onProgress?.({ phase, note, written, total: STAGED_SECTOR_LENGTH, armed });

    const staged = new Uint8Array(STAGED_SECTOR_LENGTH).fill(0xff);
    const peerAddress = plan.processor === 'master' ? 0xa00000 : 0x200000;
    let peerBefore: Uint8Array | null = null;
    /** The address the plan's own erase step used; the disarm reuses it rather than deriving one. */
    let eraseAddress: number | null = null;

    /**
     * Erase the target's calibration sector and put the other processor's back as it was.
     *
     * A data-session erase can affect BOTH CPUs. The peer is restored from the snapshot taken
     * before anything was erased, never from a distributable image. Used twice: to make room for
     * the staged sector, and - if a loader could not clear its magic - to take it out again.
     */
    const eraseStagedSector = async (consequence: string): Promise<void> => {
        if (eraseAddress === null || !peerBefore) throw new SessionError('missing peer snapshot');
        await session.eraseWindow(eraseAddress);
        say(`ERASED calibration at 0x${eraseAddress.toString(16)}`);
        const peerAfter = await session.readWindow(peerAddress, STAGED_SECTOR_LENGTH);
        if (compareBytes(peerAfter, peerBefore).count !== 0) {
            if (!peerAfter.every(b => b === 0xff)) {
                throw new SessionError(`peer calibration was partially changed by erase; ${consequence}`);
            }
            for (let offset = 0; offset < peerBefore.length; offset += 122) {
                const bytes = peerBefore.slice(offset, offset + 122);
                if (!bytes.every(b => b === 0xff)) await session.writeChunk(peerAddress + offset, bytes);
            }
        }
        for (let pass = 0; pass < 2; pass++) {
            if (compareBytes(await session.readWindow(peerAddress, STAGED_SECTOR_LENGTH), peerBefore).count !== 0) {
                throw new SessionError(`peer calibration restore did not verify; ${consequence}`);
            }
        }
    };

    /** Read a few bytes twice and refuse to conclude anything from two reads that differ. */
    const readTwice = async (address: number, length: number, what: string): Promise<Uint8Array> => {
        const first = (await session.readWindow(address, length)).slice();
        const second = await session.readWindow(address, length);
        if (first.length !== length || compareBytes(first, second).count !== 0) {
            throw new SessionError(`two reads of ${what} disagree; nothing is concluded from either`);
        }
        return first;
    };

    for (const step of plan.steps) {
        switch (step.kind) {
            case 'login':
                report('login', step.note);
                await session.login();
                say('LOGIN accepted');
                break;

            case 'read-before': {
                report('read-before', 'checking the currently connected bootloader before erasing');
                const first = (await session.readBootloader(plan.processor)).sa0.slice();
                const second = (await session.readBootloader(plan.processor)).sa0;
                if (compareBytes(first, second).count !== 0 || !verifyBootloaderCrc(first, plan.processor).valid) {
                    throw new SessionError('live bootloader reads disagree or its CRC is invalid; nothing erased');
                }
                // A valid CRC and one identifying operand do not establish a compatible reset
                // handler. All bytes except the measured M3/CSL differences must match the target.
                const allowed = plan.purpose === 'replace' ? BOOTLOADER_DIFF_OFFSETS[plan.processor] : [];
                if (first.some((b, i) => b !== intendedSa0[i] && !allowed.includes(i))) {
                    throw new SessionError('live bootloader differs from the intended compatible SA0; nothing erased');
                }
                say('LIVE SA0 confirmed twice and compatible; full recovery backup remains the caller\'s responsibility');
                await session.preflightProgramming('calibration');
                peerBefore = (await session.readWindow(peerAddress, STAGED_SECTOR_LENGTH)).slice();
                const peerAgain = await session.readWindow(peerAddress, STAGED_SECTOR_LENGTH);
                if (compareBytes(peerBefore, peerAgain).count !== 0) {
                    throw new SessionError('peer calibration reads disagree; nothing erased');
                }
                if (sectorIsArmed(peerBefore)) {
                    throw new SessionError('peer CPU is already armed; refusing to erase either calibration');
                }
                break;
            }

            case 'erase-calibration':
                report('erase-calibration', step.note);
                eraseAddress = step.ds2Address!;
                await eraseStagedSector('no loader armed');
                say('PEER calibration preserved and verified twice before target staging');
                break;

            case 'write-staged': {
                if (step.armsTheEcu) {
                    // The magic completes here. Everything before it has been verified; from the
                    // moment this acknowledgement comes back the ECU boots into the loader.
                    report('arm', step.note);
                    // An ACK can be lost after the magic lands. From dispatch onward treat the
                    // ECU as potentially armed, even when the exchange subsequently fails.
                    armed = true;
                    report('arm', 'arming dispatched; the ECU may now be armed');
                    try {
                        await session.writeChunk(step.ds2Address!, step.data!);
                    } catch (error) {
                        throw new SessionError('The arming write was dispatched but not confirmed. '
                            + 'The ECU may already be armed: the staged loader can run at the next power-up. '
                            + `Do not assume that the failed acknowledgement cancelled it. ${error instanceof Error ? error.message : String(error)}`);
                    }
                    written += step.data!.length;
                    say('ARMED: the magic is in flash. Every power-up now runs the loader.');
                    break;
                }
                await session.writeChunk(step.ds2Address!, step.data!);
                written += step.data!.length;
                staged.set(step.data!, step.ds2Address! - plan.ds2Address);
                report('write-staged', step.note);
                break;
            }

            case 'verify-staged': {
                report('verify-staged', step.note);
                const back = await session.readWindow(plan.ds2Address, STAGED_SECTOR_LENGTH);
                // Pending bytes must still be erased, including the magic itself. Skipping the
                // arming chunk hid failed erases and could leave a partially armed sector.
                const differing = compareBytes(back, staged);
                if (differing.count > 0) {
                    throw new SessionError(
                        `the staged sector does not read back as written`
                        + ` (${differing.count} byte(s), first at 0x${differing.first[0]!.toString(16)}).`
                        + ' Nothing has been armed; the calibration can be rewritten through the'
                        + ' ordinary path and no bootloader was touched.');
                }
                say('STAGED sector verified byte for byte - last reversible moment');
                break;
            }

            case 'arm':
                // The bytes went out with the final write chunk above; this step is the plan's
                // marker for the transition, not a second telegram.
                report('arm', step.note);
                break;

            case 'power-cycle':
                report('power-cycle', step.note);
                say('WAITING for the ignition to be cycled');
                await hooks.onPowerCycle();
                say('POWER CYCLED');
                // Not a settle time for the link: the loader's time. Nothing is sent until it has
                // had several times as long as it needs, whichever processor it is running on.
                say(`QUIET for ${LOADER_QUIET_MS / 1000} s - nothing is sent while a loader may be running`);
                await session.stayQuiet(LOADER_QUIET_MS, (remaining) => {
                    report('quiet', `${Math.ceil(remaining / 1000)} s`);
                    hooks.onQuiet?.(remaining, LOADER_QUIET_MS);
                });
                try {
                    await session.resumeAfterPowerCycle();
                } catch {
                    // Not a reason to keep calling. A DME still coming up, or a master whose
                    // loader has not finished, gets the same again in silence - and then one try.
                    say('NO ANSWER after the quiet period - staying quiet once more before one further try');
                    await session.stayQuiet(LOADER_QUIET_MS, (remaining) => {
                        report('quiet', `${Math.ceil(remaining / 1000)} s`);
                        hooks.onQuiet?.(remaining, LOADER_QUIET_MS);
                    });
                    try {
                        await session.resumeAfterPowerCycle();
                    } catch (error) {
                        throw new LoaderOutcomeUnknownError(plan.processor,
                            error instanceof Error ? error.message : String(error));
                    }
                }
                break;

            case 'read-after': {
                report('read-after', step.note);

                say('DS2 ANSWERS - the bootloader is running; that alone says nothing about the magic');
                // DS2 is served by the master, and a loader that could not clear its magic hands
                // over to the bootloader rather than resetting. Neither an answer nor an intact SA0
                // shows the ECU is disarmed: read the magic on the processor that was armed.
                //
                // A read that fails here is not an ordinary failed read. The master answering says
                // nothing about a slave that may still be in its loader, so until SA0 and the magic
                // have both been read the outcome is unknown, and is reported as that.
                let sa0: Uint8Array;
                let after: Awaited<ReturnType<Ds2Session['readBootloader']>>['report'];
                let bytes: Uint8Array;
                try {
                    ({ sa0, report: after } = await session.readBootloader(plan.processor));
                    bytes = await readTwice(plan.ds2Address + MAGIC_OFFSET, 4, 'the magic');
                } catch (error) {
                    throw new LoaderOutcomeUnknownError(plan.processor,
                        error instanceof Error ? error.message : String(error));
                }
                const differing = compareBytes(sa0, intendedSa0);
                const magicAfter = ((bytes[0]! << 24) | (bytes[1]! << 16)
                    | (bytes[2]! << 8) | bytes[3]!) >>> 0;
                const magicCleared = magicAfter === MAGIC_CLEARED;

                let rehearsalPasses: number | undefined;
                if (plan.purpose === 'probe' && magicCleared) {
                    rehearsalPasses = probePassesMarked(
                        await readTwice(plan.ds2Address + PROBE_PROGRESS_OFFSET, 2 * PROBE_PASSES, 'the probe marks'));
                }

                let disarmedByHost: boolean | undefined;
                if (!magicCleared) {
                    // Either the ignition was never cycled, or the loader ran, could not write, and
                    // handed over. Both leave an armed ECU that is answering, and the remedy is the
                    // same and is the least this tool ever does to a DME: erase the sector the
                    // loader is staged in. A failed erase is not retried, and whichever step of
                    // it failed, what comes out says armed before it says why.
                    say(`MAGIC still 0x${magicAfter.toString(16).padStart(8, '0')} - the ECU is ARMED and answering`);
                    report('disarm', 'erasing the staged sector to remove the magic');
                    try {
                        await session.preflightProgramming('calibration');
                        await eraseStagedSector('the ECU may still be armed');
                        const erased = await readTwice(plan.ds2Address + MAGIC_OFFSET, 4, 'the erased magic');
                        if (!erased.every((b) => b === 0xff)) {
                            throw new SessionError('the staged sector was erased but the magic does not read as erased');
                        }
                    } catch (error) {
                        say('NOT DISARMED - the magic could not be shown to be gone');
                        throw new LoaderStillArmedError(plan.processor,
                            error instanceof Error ? error.message : String(error));
                    }
                    disarmedByHost = true;
                    say('DISARMED over DS2: the staged sector is erased. This calibration is now blank'
                        + ' and needs an ordinary calibration write before the car will run.');
                }

                const outcome: BlOutcome = {
                    processor: plan.processor,
                    purpose: plan.purpose,
                    sa0,
                    flavour: after.flavour,
                    crcValid: after.crc.valid,
                    matchesIntended: differing.count === 0,
                    differingCount: differing.count,
                    differingOffsets: differing.first,
                    magicAfter,
                    magicCleared,
                    ...(rehearsalPasses === undefined ? {} : {
                        rehearsalPasses, rehearsalComplete: rehearsalPasses === PROBE_PASSES,
                    }),
                    ...(disarmedByHost === undefined ? {} : { disarmedByHost }),
                };

                if (plan.purpose === 'probe') {
                    say(`MAGIC ${magicCleared ? 'cleared by the loader' : 'was NOT cleared by the loader'}`);
                    if (rehearsalPasses !== undefined) {
                        say(`REHEARSAL ${rehearsalPasses} of ${PROBE_PASSES} passes marked`
                            + `${outcome.rehearsalComplete ? '' : ' - the processor was reset while it was in the loader'}`);
                    }
                    say(`SA0 still ${outcome.flavour}, CRC ${outcome.crcValid ? 'valid' : 'INVALID'},`
                        + ` ${outcome.matchesIntended ? 'unchanged' : 'CHANGED - it should not have been'}`);
                    report('done', 'probe complete');
                } else {
                    if (plan.processor === 'master' && outcome.matchesIntended && outcome.magicCleared && outcome.crcValid) {
                        await session.preflightProgramming('program', true);
                        say('MASTER program-mode handoff confirmed in live AIF twice');
                    }
                    say(`SA0 now ${outcome.flavour}, CRC ${outcome.crcValid ? 'valid' : 'INVALID'},`
                        + ` ${outcome.matchesIntended ? 'matches' : 'DOES NOT MATCH'} the staged image`);
                    report('done', 'replacement complete');
                }
                return outcome;
            }

            case 'restore-calibration':
                // Left to the caller: putting a real calibration back is the ordinary conversion,
                // and it is a separate stage of the job with its own source image and its own
                // confirmation. Doing it silently here would hide a second flash inside the first.
                say('CALIBRATION still holds the loader - restore it in the program stage');
                break;
        }
    }
    throw new SessionError('the plan ended without reading the bootloader back');
}

/**
 * How many bytes differ, and where the first few of them are.
 *
 * Both, and returned together, because they answer different questions and one used to be given as
 * the answer to the other. The count is what decides whether this is a glitch or a failed write;
 * the offsets are what says where to look. Stopping the scan at eight - which is what happened when
 * the sample WAS the answer - made every large failure report the same small number.
 */
function compareBytes(
    a: Uint8Array, b: Uint8Array,
): { count: number; first: number[] } {
    const first: number[] = [];
    let count = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
        if (a[i] === b[i]) continue;
        count++;
        if (first.length < 8) first.push(i);
    }
    // A length mismatch is a difference too, and silently comparing the shorter of the two would
    // report a truncated read-back as a perfect match.
    if (a.length !== b.length) {
        count += Math.abs(a.length - b.length);
        if (first.length < 8) first.push(n);
    }
    return { count, first };
}

/** Re-exported so a caller can report what it was aiming at without importing three modules. */
export { extractSa0, verifyBootloaderCrc };
export type { BlStep };
