/**
 * A simulated MSS54HP, for walking the flow without a car.
 *
 * This lives in `dme-flash` rather than in the app because it is driven by production code and the
 * app package has no test runner pointed at it. While it sat in the UI, a practice run hung at
 * "2 of 3" and there was no way to ask whether the fixture or the transport was at fault without
 * guessing - and a broken one of either looks exactly like a slow one, since a failing read retries
 * five times with backoff before it gives up. Now both are covered by practiceImage.test.ts.
 *
 * ## Why the ECU is synthetic rather than a real dump
 *
 * Shipping a real capture would put someone's VIN and AIF history in the bundle, and worse: it
 * would make a practice capture indistinguishable from a real one. This image is mostly 0xFF with
 * only the fields the flow actually reads filled in.
 *
 * The host runs its production framing, login, address mapping and read-back paths. ECU responses,
 * counter updates and loader effects are simulated; this is not firmware or hardware execution.
 * residentWorkflow.test.ts separately executes actual firmware and flash routines in the CPU model.
 */
import { MockDme } from './mockDme';
import { Command } from './telegrams';
import { Segment } from './ported/ds2-tool/programming';
import { DME_DS2_ADDRESS, Ds2Status, buildDs2Frame, parseDs2Frame } from './ported/ds2-tool/ds2';
import { FULL_IMAGE_LENGTH, type Processor } from './imageLayout';
import { SA0_LENGTH, SA0_IMAGE_OFFSET, correctBootloaderCrc } from './bootloaderImage';
import { FREE_IDENTIFIERS } from './fastEntry';
import { ServiceBlock } from './ported/ds2-tool/serviceBlock';
import {
    MAGIC_OFFSET, BOOTLOADER_IMAGE_OFFSET, STAGED_MAGIC, carriesNoBootloaderImage, stagedImageCrcValid,
    STAGED_SECTOR_LENGTH, PROBE_PROGRESS_OFFSET, PROBE_PASSES, FORBIDDEN_FIRST_BYTE,
} from './blLoader';
import {
    CALIBRATION_PAIR_LENGTH, CALIBRATION_HALF_LENGTH, CHECKSUM_OFFSET_IN_HALF, HALF_BASE, correctChecksums,
} from './ported/ds2-tool/calibrationChecksum';
import type { ByteTransport } from './transport';
import { inspectProgrammingCounter } from './programmingState';

/**
 * How the practice run is paced, and why it is paced at all.
 *
 * Not zero: a 1 MiB capture finishing in a blink would teach the opposite of the lesson - that this
 * is quick, that backgrounding the tab is fine. Not the real 197 ms either: nobody would sit
 * through half an hour of pretend.
 *
 * The pause is taken once per batch rather than once per exchange because `setTimeout` has a floor.
 * Asking for 2 ms sixteen thousand times measured at 82 s for a two-pass capture, not the ~33 s the
 * arithmetic promised, because each call was clamped to roughly double. 8 ms every fourth exchange
 * is the same nominal rate and delivers it: a two-pass capture runs in about 38 s, roughly a
 * fortieth of real time. The UI states the real duration beside the bar rather than letting this
 * imply one.
 */
export const PRACTICE_BATCH_MS = 8;
export const PRACTICE_BATCH_SIZE = 4;

/** What one exchange really costs on a car, so practice can say what it is standing in for. */
export const REAL_EXCHANGE_MS = 197;

/**
 * A standard-M3 bootloader sector, built rather than copied.
 *
 * Only the bytes the tool reads are set: the operand that decides the flavour, the three
 * program-number strings, the build tag, and a CRC computed over the result so it validates. That
 * is enough for IDENT to be truthful about what it is looking at, and nowhere near enough to be
 * mistaken for BMW's.
 */
export function practiceSa0(processor: Processor): Uint8Array {
    const sa0 = new Uint8Array(SA0_LENGTH).fill(0xff);

    // The operand `identifyBootloader` reads. 0xE0 master / 0xE1 slave is the standard M3.
    sa0[0x12ae] = processor === 'master' ? 0xe0 : 0xe1;

    if (processor === 'master') {
        // Three copies of the program number; the digit that differs sits at index 5 of eight.
        for (const asciiOffset of [0x3fd7, 0x3fdf, 0x3fe7]) {
            const start = asciiOffset - 5;
            for (const [i, ch] of Array.from('21132300').entries()) sa0[start + i] = ch.charCodeAt(0);
        }
        sa0[0x3ffc] = 0x4d; // 'M'
        sa0[0x3ffd] = 0x4d; // 'M'
    } else {
        sa0[0x3fe0] = 0x53; // 'S'
        sa0[0x3fe1] = 0x53; // 'S'
    }

    correctBootloaderCrc(sa0, processor);
    return sa0;
}

/**
 * A service block with the two things the flow inspects.
 *
 * The flash counter, so `buildPreservationPlan` finds something to preserve unconditionally, and a
 * short identity record so the block is not blank - a blank one is a refusal, which would make
 * practice teach that fast entry is never available.
 *
 * The record is packed bytes rather than an ASCII VIN, because that is what a real capture holds.
 * A fixture shaped like the convenient version would let a check that depends on it pass.
 */
export function practiceServiceBlock(seed: number): Uint8Array {
    const block = new Uint8Array(FREE_IDENTIFIERS.length).fill(0xff);
    block.fill(0, ServiceBlock.counterOffset, ServiceBlock.counterOffset + 8);
    for (let i = 0; i < 0x28; i++) block[ServiceBlock.identityOffset + i] = (seed + i * 37) & 0xff;
    return block;
}

/**
 * A 1 MiB image for the simulator.
 *
 * Calibration and program carry a deterministic pattern rather than 0xFF, so the two-pass
 * comparison has something to compare - a dropped chunk in a blank region would match by accident.
 *
 * Each calibration is a calibration in the two ways anything can tell: it begins with the byte the
 * firmware recognises one by (the byte a staged loader is forbidden to begin with), and it carries
 * BMW's checksum over its own content. Every dump this project holds has both. Without them the
 * practice ECU was the one DME on which "is this still a calibration, or what a stopped conversion
 * left behind" had no answer, and the restore stage could not be rehearsed on it at all.
 */
/**
 * Where the master keeps the pointer to its calibration's reference, and what it points at.
 *
 * Measured on the stock M3 and the CSL 0401 dumps (2026-12-28): calibration offset 0x3FB0 holds
 * `00 08 BF B8`, the master's own address for calibration offset 0x3FB8, where three 16-byte copies
 * of the reference follow. The resident Finish reads the pointer through 0x8BFB0.
 */
const DATA_REFERENCE_POINTER = 0x3fb0;
const DATA_REFERENCE_ADDRESS = 0x08bfb8;
const DATA_REFERENCE_COPY = 0x10;
const DATA_REFERENCE_LENGTH = 3 * DATA_REFERENCE_COPY;

function longBytes(value: number): number[] {
    return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

export function practiceEcuImage(): Uint8Array {
    const image = new Uint8Array(FULL_IMAGE_LENGTH).fill(0xff);
    const pair = new Uint8Array(CALIBRATION_PAIR_LENGTH);
    for (const processor of ['master', 'slave'] as const) {
        const base = SA0_IMAGE_OFFSET[processor];
        image.set(practiceSa0(processor), base);
        image.set(practiceServiceBlock(processor === 'master' ? 0x20 : 0x60), base + FREE_IDENTIFIERS.start);
        for (let offset = 0x8000; offset < 0x80000; offset++) {
            image[base + offset] = ((offset >>> 3) ^ (offset * 31) ^ base) & 0xff;
        }
        const calibration = image.subarray(base + 0x8000, base + 0x8000 + CALIBRATION_HALF_LENGTH);
        calibration[0] = FORBIDDEN_FIRST_BYTE[processor];
        if (processor === 'master') {
            // What the master's Finish looks for before it will close a calibration session.
            calibration.set(longBytes(DATA_REFERENCE_ADDRESS), DATA_REFERENCE_POINTER);
            for (let i = 0; i < DATA_REFERENCE_LENGTH; i++) {
                calibration[(DATA_REFERENCE_ADDRESS & 0x7fff) + i] = 0x30 + (i % DATA_REFERENCE_COPY);
            }
        }
        // The two bytes BMW leaves erased after the checksum slot.
        calibration.fill(0xff, CHECKSUM_OFFSET_IN_HALF + 2, CHECKSUM_OFFSET_IN_HALF + 4);
        pair.set(calibration, HALF_BASE[processor]);
    }
    correctChecksums(pair);
    for (const processor of ['master', 'slave'] as const) {
        const from = HALF_BASE[processor];
        image.set(pair.subarray(from, from + CALIBRATION_HALF_LENGTH), SA0_IMAGE_OFFSET[processor] + 0x8000);
    }
    return image;
}

/**
 * A transport that speaks to a simulated DME, at a visible pace.
 *
 * Every method delegates explicitly rather than being assembled with a spread and a conditional
 * `drain`. That is a readability preference, not a fix: the spread version was suspected of causing
 * a hang in the practice run and was tested directly - it behaves identically. The hang was stale
 * dev-server module state, and the honest record of that is here rather than in a changelog nobody
 * reads, because the next person to see a mysterious practice hang should not re-suspect this.
 */
export function practiceTransport(image: Uint8Array): { transport: ByteTransport; dme: MockDme } {
    const dme = new MockDme({
        master: image.slice(0, 0x80000),
        slave: image.slice(0x80000),
    });
    const inner = dme.transport();
    let sinceLastPause = 0;

    const transport: ByteTransport = {
        // The declaration the hardware gate reads. Only a transport with no ECU behind it sets it,
        // and this is the only place in the package that does.
        simulated: true,
        // The pause goes on write, not read: a DS2 exchange is one write and several reads, so this
        // is once per exchange. Pausing per read would triple it and make the bar's shape wrong.
        write: async (bytes) => {
            if (++sinceLastPause >= PRACTICE_BATCH_SIZE) {
                sinceLastPause = 0;
                await new Promise((resolve) => setTimeout(resolve, PRACTICE_BATCH_MS));
            }
            await inner.write(bytes);
        },
        read: async (count, timeoutMs) => inner.read(count, timeoutMs),
        drain: async () => { await inner.drain?.(); },
        // No setBaudRate, and that is accurate rather than lazy: nothing about a simulator makes
        // 125000 reachable, so fast entry reports that this link cannot change rate - the same
        // sentence a real transport without in-place baud change would produce.
    };
    return { transport, dme };
}

/** Roughly how long the same run would take on a car, for the UI to state beside the bar. */
export function realSecondsFor(exchanges: number): number {
    return (exchanges * REAL_EXCHANGE_MS) / 1000;
}

// ---------------------------------------------------------------------------------------------
// Programming, for practice only
// ---------------------------------------------------------------------------------------------

/**
 * A simulated DME that also accepts erase and program, so practice can walk the whole sequence.
 *
 * This is deliberately NOT in `MockDme`. That mock refuses programming control on purpose, and the
 * reason is worth keeping: a mock that accepts writes lets a bug in the write path look tested when
 * nothing has been proven. The test suite keeps the strict mock; practice gets this one, and the
 * difference is visible in which class a caller reaches for.
 *
 * What it models is what NOR flash actually does, because the point of practising is to meet the
 * real failure modes rather than a friendly version of them:
 *
 *  - **Erase sets a sector to 0xFF.** Nothing else clears a bit back to one.
 *  - **Programming can only clear bits.** A write is `existing AND incoming`, so writing 0xFF over
 *    programmed data is a no-op rather than an erase, and re-writing a cell that already holds a
 *    different value silently fails to produce what was asked for - which the verify catches.
 *  - **The write acknowledgement echoes the address and count**, because that is what the real one
 *    does and what `parseWriteAcknowledgement` insists on.
 */
export class PracticeDme {
    private readonly mock: MockDme;
    private programmingKind: 'program' | 'calibration' | null = null;
    private calibrationContainsLoader = false;
    /**
     * Whether the master's calibration carries a data reference, as the resident Finish asks.
     *
     * The routine at 0x2CDC of the stock bootloader: the long at 0x8BFB0 must be an address below
     * 0x1000000, and none of the 0x30 bytes it points at may be 0xFF. An erased calibration fails
     * it, and so does a sector a loader was staged in, whether or not the loader has run. The two
     * checks that follow it on the real DME (the three copies agree, 0x2B9E; they agree with the
     * program's reference, 0x2C2C) are not modelled: this simulator is easier on a calibration
     * that belongs to another program than the DME is.
     */
    private masterCalibrationHasReference(): boolean {
        const at = 0x8000 + DATA_REFERENCE_POINTER;
        const pointer = ((this.image[at]! << 24) | (this.image[at + 1]! << 16)
            | (this.image[at + 2]! << 8) | this.image[at + 3]!) >>> 0;
        // The master sees its own flash again from 0x80000, which is where the pointer leads.
        if (pointer < 0x80000 || pointer + DATA_REFERENCE_LENGTH > 0x100000) return false;
        const from = pointer - 0x80000;
        return !this.image.subarray(from, from + DATA_REFERENCE_LENGTH).some((byte) => byte === 0xff);
    }
    private recordMode(kind: 'program' | 'calibration' | null, bases: number[] = [0, 0x80000]): void {
        const marker = kind === 'program' ? 0xff00 : kind === 'calibration' ? 0x00ff : 0;
        for (const base of bases) {
            let at = base + 0x4800;
            while (at < base + 0x4880 && (this.image[at] !== 255 || this.image[at + 1] !== 255)) at += 2;
            const previous = (this.image[at - 2]! << 8) | this.image[at - 1]!;
            if (at > base + 0x4800 && previous === marker) continue;
            if (at >= base + 0x4878) throw new Error('practice AIF counter is full');
            if (at > base + 0x4800) this.image.fill(0, at - 2, at);
            this.image[at] = marker >>> 8; this.image[at + 1] = marker & 255;
        }
        this.programmingKind = kind;
    }
    /**
     * A loader that does not do what it should, for showing what the host does about it.
     *
     * `cannot-write`: its flash writes go nowhere, so it clears nothing and hands over to the
     * bootloader. `reset-in-loader`: something resets the processor after that many rehearsal
     * passes. `still-running`: it has not finished, and the DME answers nothing until the fault
     * is taken away. Null - every practice run - is a loader that works. None is a model of why
     * such a thing would happen; `emulator/probeLoader.test.ts` runs the real loaders into them.
     */
    loaderFault: { kind: 'cannot-write' } | { kind: 'reset-in-loader'; afterPasses: number }
        | { kind: 'still-running' } | null = null;

    /** True while a loader is taken to be running: nothing on the K-line is answered. */
    get silent(): boolean { return this.inLoader && this.loaderFault?.kind === 'still-running'; }
    private inLoader = false;

    /** DS2 window base -> the flash array and offset it addresses. */
    constructor(private readonly image: Uint8Array) {
        this.mock = new MockDme({
            master: image.subarray(0, 0x80000),
            slave: image.subarray(0x80000),
        });
    }

    get unlocked(): boolean { return this.mock.unlocked; }

    /**
     * Where a DS2 address lands in the 1 MiB image, or null when the firmware would refuse it.
     *
     * The nibble map, same as the read path: 0/8 service block, 1/9 bootloader, 2/A calibration,
     * 4/C tail guard, 5/D program. The bootloader is included because the whole point of the
     * exercise is the sector that cannot be erased - a practice run must meet that refusal.
     */
    private locate(ds2Address: number): { offset: number; erasable: boolean } | null {
        const nibble = (ds2Address >>> 20) & 0xf;
        const offset = ds2Address & 0xfffff;
        const base: Record<number, number | undefined> = {
            0x0: 0x4000, 0x1: 0x0000, 0x2: 0x8000, 0x4: 0x6000, 0x5: 0x10000,
        };
        const within = base[nibble & 0x7];
        if (within === undefined) return null;
        const processorBase = nibble >= 0x8 ? 0x80000 : 0;
        // Nibble 1/9 is SA0. The firmware accepts a PROGRAM there and never an erase - which is the
        // asymmetry that makes a bootloader replacement need a loader in the first place.
        return { offset: processorBase + within + offset, erasable: (nibble & 0x7) !== 0x1 };
    }

    respond(request: Uint8Array): Uint8Array {
        const command = request[0];
        if (command !== Command.ProgramControl && command !== Command.Jump) {
            return this.mock.respond(request);
        }
        if (command === Command.Jump) return new Uint8Array([Ds2Status.Ack]);

        const segment = request[1] ?? 0;
        const address = ((request[2] ?? 0) << 16) | ((request[3] ?? 0) << 8) | (request[4] ?? 0);

        if (segment === Segment.Recycling || segment === Segment.Finish) {
            if (segment === Segment.Finish && this.programmingKind === 'program' && this.calibrationContainsLoader) {
                this.recordMode(null);
                this.recordMode('calibration', [0]);
                return new Uint8Array([Ds2Status.Ack, Segment.Finish, 0, 0, 0, 0, 15]);
            }
            if (segment === Segment.Finish && this.programmingKind === 'calibration'
                && !this.masterCalibrationHasReference()) {
                // The real master answers 15 and stays in calibration mode, with no counter word
                // spent, until its calibration is one (run on the stock bootloader, 2026-12-28:
                // `emulator/calibrationRestore.test.ts`). Answering a bare ACK here made a Finish
                // look like a way out of a half-written calibration, which it is not.
                return new Uint8Array([Ds2Status.Ack, Segment.Finish, 0, 0, 0, 0, 15]);
            }
            if (segment === Segment.Finish) this.recordMode(null);
            return new Uint8Array([Ds2Status.Ack]);
        }

        if (segment === Segment.Erase) {
            const at = this.locate(address);
            if (!at || !at.erasable) return new Uint8Array([Ds2Status.Rejected]);
            const length = eraseLengthFor(address);
            const kind = (address >>> 20) & 7;
            if (kind === 2 || kind === 5) {
                const next = kind === 2 ? 'calibration' : 'program';
                if (this.programmingKind !== null && this.programmingKind !== next) {
                    return new Uint8Array([Ds2Status.Ack, Segment.Erase,
                        address >>> 16, address >>> 8 & 255, address & 255, 0,
                        this.programmingKind === 'program' ? 7 : 8]);
                }
                this.recordMode(next);
                if (kind === 2) this.calibrationContainsLoader = false;
                const start = kind === 2 ? 0x8000 : 0x10000;
                for (const base of [0, 0x80000]) this.image.fill(0xff, base + start, base + start + length);
            } else {
                const start = at.offset - (address & 0xfffff);
                this.image.fill(0xff, start, start + length);
            }
            return new Uint8Array([Ds2Status.Ack]);
        }

        if (segment === Segment.Write) {
            const at = this.locate(address);
            const data = request.subarray(6);
            if (request[5] !== data.length || data.length === 0) return new Uint8Array([Ds2Status.ParameterError]);
            if (!at) return new Uint8Array([Ds2Status.Rejected]);
            for (let i = 0; i < data.length; i++) {
                // AND, not assignment. NOR programming only clears bits.
                this.image[at.offset + i] = (this.image[at.offset + i] ?? 0xff) & (data[i] ?? 0xff);
            }
            const next = address + data.length;
            const wrote = data.every((b, i) => this.image[at.offset + i] === b);
            return new Uint8Array([
                Ds2Status.Ack, Segment.Write,
                (next >>> 16) & 0xff, (next >>> 8) & 0xff, next & 0xff,
                data.length & 0xff,
                wrote ? 0x01 : 0x02, // 0x01 = ok; anything else is what a real verify byte reports
            ]);
        }
        return new Uint8Array([Ds2Status.ParameterError]);
    }

    /**
     * What happens when the ignition is cycled: the reset handler, and the loader if it is armed.
     *
     * This is the ECU's own behaviour, not a convenience for the app. The reset handler at 0x24A
     * compares flash 0xFFFC against the magic before the SIM is configured or the K-line is up; if
     * it matches, it jumps to 0x8000 and the staged loader runs. The loader clears the magic FIRST
     * and only then replaces SA0 - the ordering that means a loader which fails afterwards leaves an
     * ECU that boots normally instead of one that re-enters a broken loader forever.
     *
     * Practice models it so that the power-cycle prompt is a real step with a real consequence.
     * Without this the run would stop, the operator would confirm, and nothing would have changed -
     * which would teach that the ignition cycle is ceremony.
     *
     * ## Which loader ran
     *
     * There is no 68k interpreter here, so this cannot execute whatever happens to be staged. It
     * models the two loaders this tool actually ships, told apart the same way the plan validator
     * tells them apart - by whether the sector carries a bootloader image:
     *
     *   - **probe** (region erased): clears the magic and stops. SA0 is not touched. That is
     *     exactly what `tools/loader/probe.s` does, and the reason it exists.
     *   - **replace** (region carries SA0): clears the magic, then writes that image over SA0.
     *
     * Copying the region unconditionally, as this used to, would have let a practice probe program
     * 16 KiB of erased flash over SA0 and report it as a bootloader - teaching the operator that a
     * probe destroys the bootloader, on the one screen built to say it does not.
     *
     * Returns which processors ran their loader, so a caller can report it.
     */
    powerCycle(): Processor[] {
        const fault = this.loaderFault;
        // Reset does not finish a programming session. The real firmware restores
        // it from the persistent AIF marker (2E0C); staged loaders do not clear it.
        this.mock.unlocked = false;
        const ran: Processor[] = [];
        for (const processor of ['master', 'slave'] as const) {
            const base = processor === 'master' ? 0 : 0x80000;
            const sector = base + CALIBRATION_OFFSET;
            const magicAt = sector + MAGIC_OFFSET;
            const magic = (((this.image[magicAt] ?? 0) << 24) | ((this.image[magicAt + 1] ?? 0) << 16)
                | ((this.image[magicAt + 2] ?? 0) << 8) | (this.image[magicAt + 3] ?? 0)) >>> 0;
            if (magic !== STAGED_MAGIC) continue;
            this.calibrationContainsLoader = true;

            // A loader whose writes do not reach the flash clears nothing. It hands over to the
            // resident bootloader, which answers DS2 as usual - with the magic still there.
            if (fault?.kind === 'cannot-write') { ran.push(processor); continue; }
            // Still in there. Nothing has been cleared or written that a host could go by.
            if (fault?.kind === 'still-running') { this.inLoader = true; ran.push(processor); continue; }

            // Disarm first. A CRC refusal before the SA0 erase retains the original bootloader.
            this.image.fill(0x00, magicAt, magicAt + 4);

            const probe = carriesNoBootloaderImage(
                this.image.subarray(sector, sector + STAGED_SECTOR_LENGTH));
            if (probe) {
                // The rehearsal: one word programmed to zero after each pass. A processor that is
                // reset while it is in the loader stops marking where it was stopped.
                const passes = fault?.kind === 'reset-in-loader' ? fault.afterPasses : PROBE_PASSES;
                const marks = sector + PROBE_PROGRESS_OFFSET;
                this.image.fill(0x00, marks, marks + 2 * Math.min(passes, PROBE_PASSES));
            }
            if (!probe) {
                if (!stagedImageCrcValid(this.image.subarray(sector, sector + STAGED_SECTOR_LENGTH))) continue;
                if (processor === 'master') {
                    try {
                        const counter = inspectProgrammingCounter(this.image.subarray(0x4800, 0x4880));
                        if (counter.mode !== 'calibration' || counter.used > 55) continue;
                    } catch { continue; }
                }
                const staged = this.image.subarray(
                    sector + BOOTLOADER_IMAGE_OFFSET, sector + BOOTLOADER_IMAGE_OFFSET + SA0_LENGTH);
                // SA0 is the one sector DS2 cannot erase; the loader running on the CPU can.
                this.image.set(staged, base);
                if (processor === 'master') this.recordMode('program', [0]);
            }
            ran.push(processor);
        }
        return ran;
    }

    /** The image as it now stands, so a practice run can be inspected afterwards. */
    snapshot(): Uint8Array {
        return Uint8Array.from(this.image);
    }
}

/** Where the calibration sector - the one a loader is staged into - sits in each half. */
const CALIBRATION_OFFSET = 0x8000;

/**
 * How much one erase control clears.
 *
 * Per sector, from the flash's own map: the service block and the tail guard are 8 KiB, the
 * calibration 32 KiB, the program window the rest of the half. A practice erase that cleared the
 * wrong amount would teach the wrong thing about what is recoverable.
 */
function eraseLengthFor(ds2Address: number): number {
    switch ((ds2Address >>> 20) & 0x7) {
        case 0x0: return 0x2000;   // service block (SA1)
        case 0x2: return 0x8000;   // calibration (SA3)
        case 0x4: return 0x2000;   // tail guard (SA2)
        case 0x5: return 0x70000;  // program (SA4-SA10)
        default: return 0;
    }
}

/**
 * A transport onto a programming-capable simulator.
 *
 * `batchMs` exists because the pacing is a property of the *user interface*, not of the protocol:
 * it is there so a practice run feels like the real thing rather than finishing in a blink. A test
 * asserting the telegram sequence wants the sequence, not the theatre, and a 640 KiB program write
 * at UI pace takes tens of seconds. Passing 0 skips the pause entirely rather than asking for a
 * zero-length timer, which still costs a clamped tick per batch.
 */
export function practiceProgrammingTransport(
    image: Uint8Array,
    options: { batchMs?: number } = {},
): { transport: ByteTransport; dme: PracticeDme } {
    const batchMs = options.batchMs ?? PRACTICE_BATCH_MS;
    const dme = new PracticeDme(image);
    let buffer: number[] = [];
    let sinceLastPause = 0;

    const transport: ByteTransport = {
        simulated: true,
        write: async (bytes) => {
            if (batchMs > 0 && ++sinceLastPause >= PRACTICE_BATCH_SIZE) {
                sinceLastPause = 0;
                await new Promise((resolve) => setTimeout(resolve, batchMs));
            }
            buffer.push(...bytes); // the K-line echo
            const parsed = parseDs2Frame(bytes);
            if (!parsed.ok || !parsed.data) return;
            if (dme.silent) return;
            buffer.push(...buildDs2Frame(DME_DS2_ADDRESS, dme.respond(parsed.data)));
        },
        read: async (count) => {
            if (buffer.length < count) {
                throw new Error(`practice DME has ${buffer.length} bytes buffered, ${count} requested`);
            }
            return Uint8Array.from(buffer.splice(0, count));
        },
        drain: async () => { buffer = []; },
    };
    return { transport, dme };
}
