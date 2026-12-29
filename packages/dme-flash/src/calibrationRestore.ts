/**
 * Writing the first backup's calibration back - the way out of a conversion that stopped.
 *
 * ## Why this stage exists
 *
 * A probe and a bootloader replacement are both staged in the calibration sector, so the first
 * thing either of them does is erase a calibration. If the whole job runs, the program stage writes
 * the CSL calibration at the end and none of that matters. If it stops in between - a rehearsal
 * that came up short, a magic the host had to take out, an operator who has run out of evening -
 * the DME holds a loader, or nothing, where its calibration was, and the engine cannot run. Until
 * this module there was nothing in the app that put it back.
 *
 * It is also the only way back to normal mode short of finishing the conversion. The stock master
 * answers Finish by what its calibration holds (0x22C0): the long at calibration offset 0x3FB0
 * must lead to three agreeing copies of a reference, and that reference must agree with the
 * program's. With a loader's leavings or erased flash there it answers 15 and stays in calibration
 * mode, taking no counter word. Run on BMW's own bootloader in
 * `emulator/calibrationRestore.test.ts` (2026-12-28); `PracticeDme` answers the same way.
 *
 * ## It is the ordinary calibration write, and nothing else
 *
 * No magic, no loader, no power-up that runs anything. The telegrams are the ones the reference
 * tuner sends on real cars for every calibration write (`writePartialBinInner`), in its order:
 * login, one erase at the data-session address, the slave window, the master window, Finish. They
 * are produced by `planFlash` with the two calibration windows and checked by `validateSequence`,
 * so this file adds no address and no telegram kind to what the program stage already sends.
 *
 * One deliberate difference from the tuner's order: **the read-back comes before Finish, not after
 * it.** Finish spends a counter word and returns the DME to normal mode. A read-back that failed
 * after it would send the operator round again from normal mode, paying for the mode change a
 * second time - and a DME admitted at the counter's floor would then be refused, with its
 * calibration unproven and no stage left that may touch it. Before Finish a failed read-back costs
 * nothing: the run is repeated inside the same data session. `runBlReplace` reads its staged
 * sector back inside the data session for the same reason, so this is not a new use of the DME.
 *
 * Two things about the firmware make that order safe to rely on, both from the same emulator file.
 * READ does not look at the session state - no code outside ProgramControl refers to it - and the
 * stock handler returned every byte of a freshly written calibration while still in calibration
 * mode. And Finish is no check of the bytes: the master's test reads the reference and nothing
 * else, and it closed the session over a calibration with a wrong byte in it. The read-back is the
 * check; the DME's own self-check (0x0A) after it is a second one.
 *
 * ## What was not ported from the tuner, and why
 *
 * The tuner retries a refused erase once after a "pre-clean" Finish
 * (`EraseDataProgrammingWithFallbackAsync`). Not here. On the DME this stage is for, the master
 * refuses that Finish - its calibration is exactly what is missing - so the retry could only
 * repeat the first answer; and on a DME where the Finish did go through, it would spend a counter
 * word that the erase after it has to spend again. A refused erase stops the run with nothing
 * changed and the DME's own reason shown.
 *
 * ## What it refuses, all of it before the erase
 *
 *  - a backup whose calibration is not a calibration. A capture taken AFTER a conversion had
 *    already stopped holds the loader, or the blank sector, and writing that back restores
 *    nothing. The firmware itself tells a calibration by its first byte (`CALIBRATION_FIRST_BYTE`),
 *    and BMW's checksum says whether it is whole;
 *  - a DME that is not the one the backup came from (the service block, compared byte for byte);
 *  - a DME whose program is not the backup's. A calibration belongs to its program, and writing a
 *    standard-M3 calibration beside the CSL program is not a restore;
 *  - a DME that already holds a complete calibration which is not the backup's - the backup is out
 *    of date, and what is there now is newer than what would replace it;
 *  - a DME with nothing to restore, so no erase and no counter word are spent on it;
 *  - a master in program mode. Its dispatcher refuses a calibration erase there, and the way on
 *    from that state is the program stage.
 *
 * An armed DME is NOT refused. The erase this begins with is the same erase the host uses to take
 * a magic out (`runBlReplace`, step 5), so a loader that was armed and never run is removed here
 * before it ever executes - and the magic is read afterwards rather than taken as gone.
 *
 * ## What it tells the operator when it stops
 *
 * Every failure carries how far the run got (`RestoreReached`), because that is the one thing the
 * operator has to know and the one thing the failing step's own message never says: whether the
 * calibration is still as it was, erased, or back.
 */
import type { Ds2Session } from './session';
import { SessionError } from './session';
import { planFlash, assertFlashable, ERASE_SESSION_ADDRESS, type FlashPlan } from './flashSequence';
import { FULL_IMAGE_LENGTH, IMAGE_WINDOWS, windowFor, type Processor } from './imageLayout';
import {
    SA0_IMAGE_OFFSET, SA0_LENGTH, extractSa0, identifyBootloader, verifyBootloaderCrc,
} from './bootloaderImage';
import { compareReads } from './fullSpaceRead';
import {
    analyseChecksums, CALIBRATION_PAIR_LENGTH, CALIBRATION_HALF_LENGTH, HALF_BASE, type HalfChecksum,
} from './ported/ds2-tool/calibrationChecksum';
import { FORBIDDEN_FIRST_BYTE, MAGIC_OFFSET, STAGED_SECTOR_LENGTH, sectorIsArmed } from './blLoader';
import { LoaderStillArmedError } from './blExecute';
import { FREE_IDENTIFIERS, serviceBlockMatches, toDs2Address } from './fastEntry';
import { ServiceBlock } from './ported/ds2-tool/serviceBlock';
import { inspectProgrammingCounter } from './programmingState';
import { READ_CHUNK_MAX } from './backupPlan';
import { Segment } from './ported/ds2-tool/programming';
import { assertWriteUnlocked, WriteLockedError, HardwareWriteLockedError } from './writeLock';
import { Ds2LinkError } from './transport';
import type { EncodingChecksumReport } from './ported/ds2-tool/programming';

/**
 * The byte a genuine calibration begins with, on each processor.
 *
 * The same two numbers as `FORBIDDEN_FIRST_BYTE`, seen from the other side: the reset path and
 * command 0x34 test the top byte of the longword at 0x8000 to recognise a calibration, which is
 * why a staged loader may never begin with it. Every dump this project holds agrees - the standard
 * M3, the CSL 0401 and the community patch all begin 0x01 on the master and 0x02 on the slave. So a
 * sector that begins with anything else is not a calibration, whatever else it is.
 */
export const CALIBRATION_FIRST_BYTE: Readonly<Record<Processor, number>> = FORBIDDEN_FIRST_BYTE;

/**
 * How far apart the program is sampled, and how much is read at each place.
 *
 * One read telegram every 4 KiB of both program windows: 128 exchanges, about half a minute on a
 * car. It is there to tell one program BUILD from another, and it does that decisively - the
 * standard M3 and the CSL 0401 differ in 46 of the 64 samples on the master and 47 on the slave,
 * and agree only where both are blank. It is not a comparison of the program, and nothing here
 * reports it as one: a patch of a few hundred bytes passes through it (the community patch differs
 * from the factory 0401 in one sample in sixty-four). That is acceptable for what it guards,
 * because a patched build reads the same calibration as the build it was made from.
 */
export const PROGRAM_SAMPLE_STRIDE = 0x1000;
export const PROGRAM_SAMPLE_LENGTH = READ_CHUNK_MAX;

/** Where the programming counter is, in DS2 terms, and how much of it `inspectProgrammingCounter` reads. */
const COUNTER_BYTES = 128;
/** The counter block as `serviceBlockMatches` leaves it out: the counter and the hand-over vector. */
const COUNTER_BLOCK = {
    start: FREE_IDENTIFIERS.start + ServiceBlock.counterOffset,
    end: FREE_IDENTIFIERS.start + ServiceBlock.counterOffset + ServiceBlock.counterLength,
} as const;
function counterAddress(processor: Processor): number {
    return toDs2Address(processor, FREE_IDENTIFIERS.start + ServiceBlock.counterOffset);
}

const PROCESSORS = ['slave', 'master'] as const;

/** One processor's share of the 1 MiB capture, and where its calibration sector sits inside it. */
const PROCESSOR_IMAGE_LENGTH = FULL_IMAGE_LENGTH / 2;
const CALIBRATION_SECTOR = { start: 0x8000, end: 0x8000 + STAGED_SECTOR_LENGTH } as const;

/** What one calibration sector on the DME holds, relative to the backup. */
export type CalibrationState =
    /** Byte for byte what the backup holds. */
    | 'backup'
    /** Erased. What a host disarm leaves, and what a write that never started leaves. */
    | 'blank'
    /** A staged loader with its magic still set. The erase removes it. */
    | 'armed'
    /** Not a calibration: what a probe or a replacement leaves behind once it has run. */
    | 'leftover'
    /** Begins like a calibration but its checksum does not hold: a write that did not finish. */
    | 'incomplete'
    /** A whole calibration that is not the backup's. Newer than the backup; never overwritten. */
    | 'other';

function equal(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** BMW's checksum over one half, computed where the pair layout expects that half to be. */
function checksumOf(half: Uint8Array, processor: Processor): HalfChecksum {
    const pair = new Uint8Array(CALIBRATION_PAIR_LENGTH);
    pair.set(half, HALF_BASE[processor]);
    const found = analyseChecksums(pair).find((entry) => entry.half === processor);
    if (!found) throw new Error(`no checksum entry for the ${processor} half`);
    return found;
}

/** The backup's copy of one processor's calibration sector. */
function sourceHalf(image: Uint8Array, processor: Processor): Uint8Array {
    const window = windowFor('calibration', processor);
    return image.slice(window.imageOffset, window.imageOffset + window.length);
}

/** Say what a sector read off the DME is, given what the backup holds for it. */
export function classifyCalibration(live: Uint8Array, backup: Uint8Array, processor: Processor): CalibrationState {
    if (live.length !== STAGED_SECTOR_LENGTH || backup.length !== STAGED_SECTOR_LENGTH) {
        throw new Error(`a calibration sector is ${STAGED_SECTOR_LENGTH} bytes`);
    }
    if (sectorIsArmed(live)) return 'armed';
    if (equal(live, backup)) return 'backup';
    if (live.every((byte) => byte === 0xff)) return 'blank';
    if (live[0] !== CALIBRATION_FIRST_BYTE[processor]) return 'leftover';
    const checksum = checksumOf(live, processor);
    return checksum.valid && checksum.paddingIntact ? 'other' : 'incomplete';
}

export type RestoreSourceProblem = 'not-full' | 'not-calibration' | 'checksum';

export type RestoreSourceVerdict =
    | { readonly ok: true; readonly checksums: readonly HalfChecksum[] }
    | { readonly ok: false; readonly problem: RestoreSourceProblem; readonly processor?: Processor; readonly detail: string };

/**
 * Can this capture be restored from at all? Pure, and asked before the DME is touched.
 *
 * The refusal that matters is the second one. The app saves a capture whenever two passes agree,
 * and two passes of a DME whose conversion has already stopped agree perfectly well - on a sector
 * that holds a loader. That file is a faithful backup of a DME that cannot run, and it must not be
 * mistaken for the one taken before the job began.
 */
export function inspectRestoreSource(image: Uint8Array): RestoreSourceVerdict {
    if (image.length !== FULL_IMAGE_LENGTH) {
        return { ok: false, problem: 'not-full', detail: `the backup is ${image.length} bytes; a full capture is ${FULL_IMAGE_LENGTH}` };
    }
    const checksums: HalfChecksum[] = [];
    for (const processor of PROCESSORS) {
        const half = sourceHalf(image, processor);
        if (half.every((byte) => byte === 0xff)) {
            return { ok: false, problem: 'not-calibration', processor,
                detail: `the backup's ${processor} calibration sector is blank` };
        }
        if (sectorIsArmed(half) || half[0] !== CALIBRATION_FIRST_BYTE[processor]) {
            return { ok: false, problem: 'not-calibration', processor,
                detail: `the backup's ${processor} calibration sector begins 0x${(half[0] ?? 0).toString(16).padStart(2, '0')},`
                    + ` not 0x${CALIBRATION_FIRST_BYTE[processor].toString(16).padStart(2, '0')}: it holds what a stopped`
                    + ' conversion leaves there, not a calibration' };
        }
        const checksum = checksumOf(half, processor);
        if (!checksum.valid || !checksum.paddingIntact) {
            return { ok: false, problem: 'checksum', processor,
                detail: `the backup's ${processor} calibration stores checksum 0x${checksum.stored.toString(16).padStart(4, '0')}`
                    + ` and its content computes 0x${checksum.computed.toString(16).padStart(4, '0')}` };
        }
        checksums.push(checksum);
    }
    return { ok: true, checksums };
}

/** Where the program is sampled: offsets inside each program window's content. */
export function programSampleOffsets(): number[] {
    const length = windowFor('program', 'master').length;
    const offsets: number[] = [];
    for (let offset = 0; offset + PROGRAM_SAMPLE_LENGTH <= length; offset += PROGRAM_SAMPLE_STRIDE) offsets.push(offset);
    return offsets;
}

/**
 * How a capture differs from the DME it was loaded against, as far as restoring is concerned.
 *
 * `calibration-only` is the signature of a conversion that stopped: the same DME, the same
 * bootloaders, the same program, and one or both calibration sectors gone. The programming counter
 * is left out of the comparison for the reason `serviceBlockMatches` leaves it out - it advances
 * with every programming session, so a difference there says only that time has passed.
 */
export function classifyBackupDifference(
    differingOffsets: readonly number[],
): 'identical' | 'calibration-only' | 'elsewhere' {
    let calibration = false;
    for (const offset of differingOffsets) {
        if (offset < 0 || offset >= FULL_IMAGE_LENGTH) return 'elsewhere';
        const within = offset % PROCESSOR_IMAGE_LENGTH;
        if (within >= COUNTER_BLOCK.start && within < COUNTER_BLOCK.end) continue;
        if (within >= CALIBRATION_SECTOR.start && within < CALIBRATION_SECTOR.end) { calibration = true; continue; }
        return 'elsewhere';
    }
    return calibration ? 'calibration-only' : 'identical';
}

/** What a loaded capture and the DME on the cable say about each other. See the function. */
export type StoppedConversion =
    | 'identical'
    /** Stopped after a probe: the calibration is gone and nothing else moved. */
    | 'calibration-only'
    /** Stopped after the slave's bootloader was replaced: that, and the calibration. */
    | 'calibration-and-slave-bootloader'
    | 'elsewhere';

/**
 * Whether the DME is the one this capture was taken from, part-way through a conversion.
 *
 * `classifyBackupDifference` asked of the two images instead of a list of offsets, so that one more
 * difference can be recognised by what it IS and not only by where it is.
 *
 * A conversion can be stopped in two states that a restore can leave. After the probes only the
 * calibration differs. After the slave's bootloader stage its SA0 differs as well, by design - and
 * a test that looks only at where the differences are calls that DME "elsewhere", which left the
 * operator who reconnects in exactly that state with a capture the app would not restore from. So
 * a different slave SA0 is accepted, on what the bytes themselves say: the capture's was the
 * standard bootloader, the DME's is the CSL one, and its CRC holds - the evidence IDENT goes by
 * when it calls a bootloader converted. Any other change inside SA0 is `elsewhere`.
 *
 * Two things stay `elsewhere` on purpose. The master's SA0: a master with the CSL bootloader is in
 * program mode and the restore refuses it. And a replaced slave bootloader with both calibrations
 * intact: there is nothing to put back, and what that operator needs is a fresh capture.
 *
 * This decides only whether the restore is OFFERED from this file. Whether it runs is decided by
 * `runCalibrationRestore`, on the DME, before its erase.
 */
export function classifyStoppedConversion(backup: Uint8Array, live: Uint8Array): StoppedConversion {
    if (backup.length !== FULL_IMAGE_LENGTH || live.length !== FULL_IMAGE_LENGTH) return 'elsewhere';
    const start = SA0_IMAGE_OFFSET.slave;
    const end = start + SA0_LENGTH;
    const rest: number[] = [];
    let slaveBootloader = false;
    for (const offset of compareReads(backup, live).differingOffsets) {
        if (offset >= start && offset < end) slaveBootloader = true;
        else rest.push(offset);
    }
    const outside = classifyBackupDifference(rest);
    if (!slaveBootloader) return outside;
    if (outside !== 'calibration-only') return 'elsewhere';
    const now = extractSa0(live, 'slave');
    const replaced = identifyBootloader(extractSa0(backup, 'slave'), 'slave') === 'standard-m3'
        && identifyBootloader(now, 'slave') === 'csl'
        && verifyBootloaderCrc(now, 'slave').valid;
    return replaced ? 'calibration-and-slave-bootloader' : 'elsewhere';
}

export type RestorePhase =
    | 'check-ecu' | 'check-program' | 'check-calibration'
    | 'login' | 'erase' | 'write' | 'verify' | 'finish' | 'reset' | 'done';

export interface RestoreProgress {
    readonly phase: RestorePhase;
    readonly note: string;
    /**
     * How far along, in bytes. The checks and the read-back count what they have read of what they
     * read. From the login before the erase to the end it is what has been written of what this
     * run writes - so the wait for the ignition shows everything written, and not an empty bar
     * under "cycle the ignition" that reads as a run that never started.
     */
    readonly done: number;
    readonly total: number;
    /** True from the moment the erase is dispatched, whether or not its answer came back. */
    readonly erased: boolean;
}

export interface RestoreHooks {
    /** Resolve only after key OFF, a 10-second wait, then key ON (engine stopped). */
    readonly onPowerCycle: () => Promise<void>;
    readonly onProgress?: (p: RestoreProgress) => void;
    readonly onEvent?: (line: string) => void;
}

/** How far a run that stopped had got. The one fact every failure must carry. */
export type RestoreReached =
    /** The DME is exactly as it was. */
    | 'nothing-erased'
    /** The erase was dispatched; the calibration is not known to be back. Run again. */
    | 'erased'
    /** Both calibrations read back as the backup, twice. What failed came after that. */
    | 'written';

export type RestoreStop =
    // before the erase
    | 'backup-not-full' | 'backup-not-calibration' | 'backup-checksum'
    | 'other-ecu' | 'program-differs' | 'newer-calibration' | 'nothing-to-restore'
    | 'program-mode' | 'counter' | 'reads-disagree' | 'check-failed'
    // after it
    | 'interrupted' | 'readback-unreliable' | 'readback-differs'
    // after both calibrations read back as the backup
    | 'finish-refused' | 'reconnect-failed';

const REACHED: Readonly<Record<RestoreReached, string>> = {
    'nothing-erased': 'Nothing was erased or written.',
    'erased': 'The erase was sent: treat the calibration as erased until a run has shown it to be back. Keep the'
        + ' ignition ON and the engine stopped, and run the restore again - it starts from the erase.',
    'written': 'Both calibrations were written and read back as the backup, twice.',
};

/** A restore that stopped, with why and how far it had got. */
export class CalibrationRestoreError extends SessionError {
    constructor(readonly code: RestoreStop, readonly reached: RestoreReached, readonly detail: string) {
        super(`Calibration restore stopped: ${detail}. ${REACHED[reached]}`);
        this.name = 'CalibrationRestoreError';
    }
}

export interface RestoreOutcome {
    /** Read back, finished, the ignition cycled, a fresh IDENT, and the DME reporting no data fault. */
    readonly completed: boolean;
    readonly postCycleIdent: string | null;
    readonly writeBytes: number;
    /** What each calibration sector held before anything was erased. */
    readonly before: Readonly<Record<Processor, CalibrationState>>;
    /** Processors whose sector held a set magic, removed by the erase and read as gone. */
    readonly disarmed: readonly Processor[];
    /** Bytes of calibration compared against the backup, on each of the two read-back passes. */
    readonly comparedBytes: number;
    /** How many places the program was sampled at. Not a comparison of the program. */
    readonly programSamples: number;
    /** The DME's own report, when it answered. Only its two data bits decide anything here. */
    readonly selfCheck: EncodingChecksumReport | null;
    readonly dataFaulted: boolean | null;
    /**
     * Whether the DME reports a fault in an area this stage did not write (a bootloader, a program).
     * Reported and never decided on: nothing here changed those areas, and what a DME part-way
     * through a conversion says about them has not been seen on a car.
     */
    readonly otherAreasFaulted: boolean | null;
    /** The programming counter after Finish, when it could be read. */
    readonly counter: Readonly<Record<Processor, { remaining: number; mode: string }>> | null;
}

/**
 * The plan may address the two calibration windows and the data-session erase, and nothing else.
 *
 * `validateSequence` has already said the plan is well formed. This says it is THIS plan: a change
 * to `planFlash` that started emitting something more for a calibration-only source would otherwise
 * be executed here without anyone having decided it should be.
 */
function assertRestorePlan(plan: FlashPlan, source: Uint8Array): void {
    const kinds = plan.steps.map((step) => step.kind);
    const writes = plan.steps.filter((step) => step.kind === 'write');
    const expected = ['login', 'erase', ...writes.map(() => 'write'), 'finish', 'verify-checksum', 'reset'];
    if (kinds.length !== expected.length || kinds.some((kind, i) => kind !== expected[i])) {
        throw new SessionError('calibration restore plan has an unexpected shape');
    }
    if (plan.eraseCount !== 1 || plan.steps[1]?.ds2Address !== ERASE_SESSION_ADDRESS.calibration
        || plan.steps[1]?.segment !== Segment.Erase) {
        throw new SessionError('calibration restore plan must erase once, at the data-session address');
    }
    if (plan.windows.length !== 2 || plan.windows.some((window) => window.kind !== 'calibration')) {
        throw new SessionError('calibration restore plan must cover exactly the two calibration windows');
    }
    if (plan.writeBytes !== 2 * CALIBRATION_HALF_LENGTH) {
        throw new SessionError('calibration restore plan must write exactly the two calibration sectors');
    }
    for (const step of writes) {
        const window = plan.windows.find((w) => step.ds2Address! >= w.ds2Address
            && step.ds2Address! + step.data!.length <= w.ds2Address + w.length);
        if (!window) throw new SessionError('calibration restore plan writes outside a calibration window');
        const from = window.imageOffset + (step.ds2Address! - window.ds2Address);
        if (!equal(step.data!, source.subarray(from, from + step.data!.length))) {
            throw new SessionError('calibration restore plan bytes do not match the backup');
        }
    }
}

/**
 * Write the backup's two calibration sectors back to the DME.
 *
 * `source` is the whole 1 MiB capture. Only its two calibration sectors are written; its service
 * blocks and its program are read, to show it belongs to this DME and to what the DME now holds.
 */
export async function runCalibrationRestore(
    session: Ds2Session,
    source: Uint8Array,
    hooks: RestoreHooks,
): Promise<RestoreOutcome> {
    // Before a single telegram. On a build whose writes are locked this stage cannot finish, so it
    // must not spend five minutes reading a DME before saying so.
    assertWriteUnlocked('calibration restore');
    if (typeof hooks.onPowerCycle !== 'function') {
        throw new SessionError('manual ignition-cycle handler is required before a calibration restore');
    }
    // Typed arrays stay mutable behind a readonly reference. Own the bytes across every await.
    source = source.slice();

    const verdict = inspectRestoreSource(source);
    if (!verdict.ok) {
        throw new CalibrationRestoreError(verdict.problem === 'not-full' ? 'backup-not-full'
            : verdict.problem === 'checksum' ? 'backup-checksum' : 'backup-not-calibration',
        'nothing-erased', verdict.detail);
    }
    const plan = planFlash({ image: source, windowKinds: ['calibration'] });
    assertFlashable(plan);
    assertRestorePlan(plan, source);
    const eraseAddress = plan.steps[1]!.ds2Address!;
    const writes = plan.steps.filter((step) => step.kind === 'write');
    const halves: Record<Processor, Uint8Array> = {
        slave: sourceHalf(source, 'slave'), master: sourceHalf(source, 'master'),
    };

    const say = (line: string): void => hooks.onEvent?.(line);
    let reached: RestoreReached = 'nothing-erased';
    const report = (phase: RestorePhase, note: string, done: number, total: number): void =>
        hooks.onProgress?.({ phase, note, done, total, erased: reached !== 'nothing-erased' });
    const stop = (code: RestoreStop, detail: string): CalibrationRestoreError =>
        new CalibrationRestoreError(code, reached, detail);

    /** Read a few bytes twice and conclude nothing from two reads that differ. */
    const readTwice = async (address: number, length: number, what: string): Promise<Uint8Array> => {
        const first = (await session.readWindow(address, length)).slice();
        const second = await session.readWindow(address, length);
        if (!equal(first, second)) throw stop('reads-disagree', `two reads of ${what} disagree`);
        return first;
    };

    /** One whole calibration sector, in pieces small enough to move a progress bar. */
    const readSector = async (processor: Processor, onBytes: (n: number) => void): Promise<Uint8Array> => {
        const address = windowFor('calibration', processor).ds2Address;
        const out = new Uint8Array(STAGED_SECTOR_LENGTH);
        const piece = READ_CHUNK_MAX * 8;
        for (let at = 0; at < out.length; at += piece) {
            const count = Math.min(piece, out.length - at);
            out.set(await session.readWindow(address + at, count), at);
            onBytes(at + count);
        }
        return out;
    };

    /** Both sectors, twice. `phase` is the bar they move; four sector-lengths is its total. */
    const readBothTwice = async (phase: RestorePhase, note: string): Promise<Record<Processor, [Uint8Array, Uint8Array]>> => {
        const total = 4 * STAGED_SECTOR_LENGTH;
        let base = 0;
        const pass = async (): Promise<Record<Processor, Uint8Array>> => {
            const read: Partial<Record<Processor, Uint8Array>> = {};
            for (const processor of PROCESSORS) {
                const start = base;
                read[processor] = await readSector(processor, (n) => report(phase, note, start + n, total));
                base += STAGED_SECTOR_LENGTH;
            }
            return read as Record<Processor, Uint8Array>;
        };
        const first = await pass();
        const second = await pass();
        return { slave: [first.slave, second.slave], master: [first.master, second.master] };
    };

    const selfCheck = async (): Promise<EncodingChecksumReport | null> => {
        // A report, not a gate on the DME answering: not every DME answers command 0x0A.
        try { return await session.encodingChecksum(); } catch { return null; }
    };
    const dataFault = (check: EncodingChecksumReport | null): boolean | null =>
        check === null ? null : check.dataMasterFaulted || check.dataSlaveFaulted;
    const otherFault = (check: EncodingChecksumReport | null): boolean | null =>
        check === null ? null : check.bootMasterFaulted || check.bootSlaveFaulted
            || check.programMasterFaulted || check.programSlaveFaulted;

    const before: Record<Processor, CalibrationState> = { slave: 'blank', master: 'blank' };
    const disarmed: Processor[] = [];
    let programSamples = 0;

    try {
        // ---- Everything below this line, down to the erase, changes nothing on the DME. --------

        await session.login();
        say('LOGIN accepted');

        // The same DME. Thirty seconds, and the wrong car is the refusal to reach first.
        for (const [index, processor] of PROCESSORS.entries()) {
            report('check-ecu', `${processor} service block`, index * FREE_IDENTIFIERS.length, 2 * FREE_IDENTIFIERS.length);
            const live = await session.readServiceBlock(processor);
            // Only the image is read by this comparison; nothing here claims the capture was
            // verified. The checks in this block are what say whether it can be relied on.
            const match = serviceBlockMatches({ image: source, verified: false }, live, processor);
            say(`SERVICE BLOCK ${match.reason}`);
            if (!match.same) throw stop('other-ecu', match.reason);
        }

        // The mode, before the long reads: a master in program mode is refused whatever they find.
        const modes: Partial<Record<Processor, ReturnType<typeof inspectProgrammingCounter>>> = {};
        for (const processor of PROCESSORS) {
            const bytes = await readTwice(counterAddress(processor), COUNTER_BYTES, `the ${processor} programming counter`);
            try {
                modes[processor] = inspectProgrammingCounter(bytes);
            } catch (error) {
                throw stop('counter', `${processor}: ${describe(error)}`);
            }
        }
        if (modes.master?.mode === 'program') {
            throw stop('program-mode', 'the master is in program mode - its bootloader has been replaced and it is'
                + ' waiting for a program. A calibration cannot be erased there; run the program stage');
        }
        try {
            await session.preflightProgramming('calibration');
        } catch (error) {
            throw stop('counter', describe(error));
        }

        // The backup's program is the program this DME holds.
        const offsets = programSampleOffsets();
        const windows = IMAGE_WINDOWS.filter((window) => window.kind === 'program');
        const sampleTotal = windows.length * offsets.length * PROGRAM_SAMPLE_LENGTH;
        for (const window of windows) {
            for (const offset of offsets) {
                report('check-program', `${window.processor} program`, programSamples * PROGRAM_SAMPLE_LENGTH, sampleTotal);
                const live = await session.readWindow(window.ds2Address + offset, PROGRAM_SAMPLE_LENGTH);
                const from = window.imageOffset + offset;
                if (!equal(live, source.subarray(from, from + PROGRAM_SAMPLE_LENGTH))) {
                    throw stop('program-differs', `the ${window.processor} program on this DME is not the backup's`
                        + ` (first difference found near image 0x${from.toString(16)})`);
                }
                programSamples++;
            }
        }
        say(`PROGRAM sampled at ${programSamples} places on both processors: each matches the backup`);

        // What is in the two sectors now. Twice, because the answer decides whether a calibration
        // that may be newer than the backup is about to be erased.
        const live = await readBothTwice('check-calibration', 'reading both calibration sectors twice');
        for (const processor of PROCESSORS) {
            const [first, second] = live[processor];
            if (!equal(first, second)) throw stop('reads-disagree', `two reads of the ${processor} calibration disagree`);
            before[processor] = classifyCalibration(first, halves[processor], processor);
            say(`CALIBRATION ${processor}: ${STATE_TEXT[before[processor]]}`);
        }
        for (const processor of PROCESSORS) {
            if (before[processor] === 'other') {
                throw stop('newer-calibration', `the ${processor} holds a complete calibration that is not the backup's:`
                    + ' the backup is out of date, and what is on the DME is newer');
            }
        }
        if (PROCESSORS.every((processor) => before[processor] === 'backup')
            && PROCESSORS.every((processor) => modes[processor]?.mode === 'normal')) {
            throw stop('nothing-to-restore', 'both calibrations already match the backup and the DME is in normal mode.'
            + ' If the ignition has not been cycled since the last write, do that now: key OFF, 10 seconds, key ON');
        }

        // Refreshed immediately before the erase: the reads above took minutes.
        report('login', 'refreshing access before the erase', 0, plan.writeBytes);
        await session.login();
        try {
            // The binding check. The earlier one saved the long reads; this one is the state the
            // erase actually meets.
            await session.preflightProgramming('calibration');
        } catch (error) {
            throw stop('counter', describe(error));
        }

        // ---- The erase. From its dispatch on, the calibration is not known to be anything. ------

        reached = 'erased';
        report('erase', 'erasing both calibration sectors', 0, plan.writeBytes);
        await session.eraseWindow(eraseAddress);
        say(`ERASED calibration at 0x${eraseAddress.toString(16)}`);

        // Both ends of both sectors, read. An acknowledged erase is not an erased sector, and on a
        // processor that was armed the last four bytes are the magic.
        for (const processor of PROCESSORS) {
            const address = windowFor('calibration', processor).ds2Address;
            const tail = await readTwice(address + MAGIC_OFFSET, 4, `the end of the ${processor} calibration`);
            if (!tail.every((byte) => byte === 0xff)) {
                if (before[processor] === 'armed') {
                    say('NOT DISARMED - the magic could not be shown to be gone');
                    throw new LoaderStillArmedError(processor, 'the calibration erase was acknowledged but the magic still reads as set');
                }
                throw stop('interrupted', `the erase was acknowledged but the ${processor} calibration is not erased`);
            }
            const head = await readTwice(address, 4, `the start of the ${processor} calibration`);
            if (!head.every((byte) => byte === 0xff)) {
                throw stop('interrupted', `the erase was acknowledged but the ${processor} calibration is not erased`);
            }
            if (before[processor] === 'armed') {
                disarmed.push(processor);
                say(`DISARMED ${processor}: the staged sector is erased and its magic reads as gone`);
            }
        }

        let written = 0;
        for (const step of writes) {
            await session.writeChunk(step.ds2Address!, step.data!);
            written += step.data!.length;
            report('write', step.note, written, plan.writeBytes);
        }
        say(`WROTE ${written} bytes`);

        // Read back inside the data session, before Finish - see the module note for why.
        const back = await readBothTwice('verify', 'reading both calibration sectors back, twice');
        for (const processor of PROCESSORS) {
            const [first, second] = back[processor];
            if (!equal(first, second)) {
                throw stop('readback-unreliable', `the two read-back passes of the ${processor} calibration disagree,`
                    + ' so neither says anything about the write');
            }
            const half = halves[processor];
            const differing = first.reduce((count, byte, i) => count + (byte === half[i] ? 0 : 1), 0);
            if (differing > 0) {
                throw stop('readback-differs', `the ${processor} calibration reads back with ${differing} byte(s)`
                    + ' that are not the backup\'s');
            }
        }
        say('READ BACK twice: both calibrations match the backup byte for byte');
    } catch (error) {
        if (error instanceof CalibrationRestoreError || error instanceof LoaderStillArmedError
            || error instanceof WriteLockedError || error instanceof HardwareWriteLockedError
            || (error instanceof Ds2LinkError && error.kind === 'refused-by-write-lock')) throw error;
        // Whatever the failing step calls itself, what the operator needs first is how far this got.
        throw stop(reached === 'nothing-erased' ? 'check-failed' : 'interrupted', describe(error));
    }

    // ---- Both calibrations are the backup's. What is left is closing the session. --------------

    reached = 'written';
    report('finish', 'closing the programming session', plan.writeBytes, plan.writeBytes);
    try {
        // Strict: a Finish that reports the data incomplete is the DME disagreeing with the
        // read-back, and that is not something to carry on from.
        await session.finishProgramming();
    } catch (error) {
        throw stop('finish-refused', `the DME did not accept Finish (${describe(error)}). It is still in calibration`
            + ' mode; run the restore again');
    }
    say('FINISH acknowledged');

    let check = await selfCheck();
    if (check) say(`ECU self-check reports ${check.raw === 0 ? 'every area clean' : `0x${check.raw.toString(16).padStart(2, '0')}`}`);

    let counter: RestoreOutcome['counter'] = null;
    try {
        const state = (bytes: Uint8Array): { remaining: number; mode: string } => {
            const { remaining, mode } = inspectProgrammingCounter(bytes);
            return { remaining, mode };
        };
        counter = {
            master: state(await session.readWindow(counterAddress('master'), COUNTER_BYTES)),
            slave: state(await session.readWindow(counterAddress('slave'), COUNTER_BYTES)),
        };
        say(`COUNTER master ${counter.master.remaining} left (${counter.master.mode}),`
            + ` slave ${counter.slave.remaining} left (${counter.slave.mode})`);
    } catch {
        // Reported when it can be read. Nothing is decided on it.
    }

    const outcome = (completed: boolean, postCycleIdent: string | null): RestoreOutcome => ({
        completed, postCycleIdent, writeBytes: plan.writeBytes, before, disarmed,
        comparedBytes: 2 * STAGED_SECTOR_LENGTH, programSamples,
        selfCheck: check, dataFaulted: dataFault(check), otherAreasFaulted: otherFault(check), counter,
    });

    if (dataFault(check) === true) {
        say('NOT COMPLETE: the DME reports a fault in a calibration it has just accepted');
        return outcome(false, null);
    }

    report('reset', 'key OFF, wait 10 seconds, then key ON; do not start the engine', plan.writeBytes, plan.writeBytes);
    say('WAITING for manual ignition OFF / 10 seconds / ON');
    let postCycleIdent: string;
    try {
        await hooks.onPowerCycle();
        postCycleIdent = await session.resumeAfterPowerCycle();
    } catch (error) {
        throw stop('reconnect-failed', `the DME did not identify itself after the ignition cycle (${describe(error)}).`
            + ' Keep the engine stopped and check the connection; another erase is not what is needed');
    }
    say(`POST-CYCLE IDENT: ${postCycleIdent}`);

    // Reinitialisation can show a fault the old session did not.
    check = await selfCheck();
    if (!check) say('Post-cycle ECU self-check unavailable; completion cannot be confirmed');
    else if (otherFault(check)) say(`ECU self-check reports 0x${check.raw.toString(16).padStart(2, '0')}: a fault outside the calibration, which this stage did not write`);
    const completed = dataFault(check) === false;
    if (completed) report('done', 'calibration restored and ignition cycle confirmed', plan.writeBytes, plan.writeBytes);
    else say('NOT COMPLETE: a clean self-check after the ignition cycle is required');
    return outcome(completed, postCycleIdent);
}

const STATE_TEXT: Readonly<Record<CalibrationState, string>> = {
    'backup': 'already what the backup holds',
    'blank': 'erased',
    'armed': 'a staged loader with its magic SET - the erase below removes it',
    'leftover': 'what a loader stage left there, not a calibration',
    'incomplete': 'a calibration whose checksum does not hold - a write that did not finish',
    'other': 'a complete calibration that is NOT the backup\'s',
};

/**
 * Load-time invariants.
 *
 * The sample has to lie inside the program content and be a single read telegram, and a calibration
 * sector has to be half a pair - the arithmetic `checksumOf` and `sourceHalf` rest on.
 */
function assertRestoreConstants(): void {
    const offsets = programSampleOffsets();
    const length = windowFor('program', 'master').length;
    if (offsets.length === 0 || offsets.some((offset) => offset + PROGRAM_SAMPLE_LENGTH > length)) {
        throw new Error('program samples must lie inside the program window');
    }
    if (PROGRAM_SAMPLE_LENGTH > READ_CHUNK_MAX || PROGRAM_SAMPLE_STRIDE < PROGRAM_SAMPLE_LENGTH) {
        throw new Error('a program sample is one read telegram, and samples must not overlap');
    }
    if (windowFor('program', 'slave').length !== length) throw new Error('both program windows must be sampled alike');
    for (const processor of PROCESSORS) {
        if (windowFor('calibration', processor).length !== CALIBRATION_HALF_LENGTH
            || CALIBRATION_HALF_LENGTH !== STAGED_SECTOR_LENGTH) {
            throw new Error('a calibration window must be one 32 KiB sector, half a calibration pair');
        }
        if (CALIBRATION_FIRST_BYTE[processor] === 0xff) throw new Error('an erased byte cannot mark a calibration');
    }
    if (MAGIC_OFFSET + 4 !== STAGED_SECTOR_LENGTH) throw new Error('the magic must be the last four bytes of the sector');
    for (const processor of PROCESSORS) {
        const window = windowFor('calibration', processor);
        const base = processor === 'master' ? 0 : PROCESSOR_IMAGE_LENGTH;
        if (window.imageOffset !== base + CALIBRATION_SECTOR.start) {
            throw new Error('the calibration window must be the sector the difference classifier names');
        }
    }
    if (COUNTER_BYTES > ServiceBlock.counterLength) throw new Error('the counter read must lie inside the counter block');
}
assertRestoreConstants();
