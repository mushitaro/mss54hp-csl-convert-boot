/**
 * Writing the first backup's calibration back, executed over DS2 against a simulated ECU.
 *
 * The states these start from are not drawn by hand. Each one is reached by running the stage that
 * produces it - a probe, a host disarm, a bootloader replacement, an arming nobody followed with an
 * ignition cycle - through the production executor, so what the restore meets is what those stages
 * leave, not what this file imagines they leave.
 *
 * Three things are asserted throughout, because a restore that ends in the right bytes is not
 * enough: the telegrams and how many of each (the order is the safety property), that every
 * refusal leaves the line free of anything that erases or programs, and that a run which stops
 * says how far it had got.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { Ds2Session } from './session';
import {
    runCalibrationRestore, inspectRestoreSource, classifyCalibration, classifyBackupDifference,
    classifyStoppedConversion,
    programSampleOffsets, CalibrationRestoreError, CALIBRATION_FIRST_BYTE,
    PROGRAM_SAMPLE_LENGTH, PROGRAM_SAMPLE_STRIDE,
    type RestoreHooks, type RestorePhase, type RestoreOutcome,
} from './calibrationRestore';
import { runBlReplace, LoaderStillArmedError } from './blExecute';
import { planBlReplace, planProbe } from './blReplace';
import { buildProbeSector, buildStagedSector, MAGIC_OFFSET, STAGED_SECTOR_LENGTH } from './blLoader';
import { PracticeDme, practiceEcuImage, practiceSa0 } from './practiceEcu';
import { patchToCsl, correctBootloaderCrc, verifyBootloaderCrc, identifyBootloader } from './bootloaderImage';
import { withSimulatedEcu, WriteLockedError } from './writeLock';
import { inspectProgrammingCounter } from './programmingState';
import { correctChecksums, CALIBRATION_PAIR_LENGTH, HALF_BASE } from './ported/ds2-tool/calibrationChecksum';
import { compareReads } from './fullSpaceRead';
import { Command } from './telegrams';
import { decodeEncodingChecksum } from './ported/ds2-tool/programming';
import { Segment } from './ported/ds2-tool/programming';
import { DME_DS2_ADDRESS, Ds2Status, buildDs2Frame, parseDs2Frame } from './ported/ds2-tool/ds2';
import { Ds2LinkError, type ByteTransport } from './transport';
import { assemble } from './emulator/asm68k';
import type { Processor } from './imageLayout';

/** Each run is ~4,000 exchanges through the real framing; several tests make two. */
vi.setConfig({ testTimeout: 60_000 });

const probe = assemble(readFileSync('tools/loader/probe.s', 'utf8'));
const replace = assemble(readFileSync('tools/loader/replace.s', 'utf8'));

const SLAVE_CAL = 0x88000;
const MASTER_CAL = 0x08000;
const CHUNKS_PER_SECTOR = Math.ceil(STAGED_SECTOR_LENGTH / 122);
const SERVICE_CHUNKS = Math.ceil(0x2000 / 122);

/** What the bench does with one telegram instead of letting the simulated DME answer it. */
type Verdict = 'silent' | 'applied-silent' | Uint8Array | void;

interface Bench {
    readonly image: Uint8Array;
    readonly dme: PracticeDme;
    readonly session: Ds2Session;
    /** Every telegram the host put on the line, in order, as its data bytes. */
    readonly sent: Uint8Array[];
    tamper: ((request: Uint8Array, index: number) => Verdict) | null;
    cycles: number;
    /** Which processors ran a loader at the last ignition cycle. */
    ran: Processor[];
}

/**
 * A simulated DME on a line this file can interfere with, one telegram at a time.
 *
 * `hardware` leaves off the declaration that there is no ECU behind the transport - the one thing
 * the link's own gate reads.
 */
function bench(image: Uint8Array = practiceEcuImage(), options: { hardware?: boolean } = {}): Bench {
    const dme = new PracticeDme(image);
    let buffer: number[] = [];
    const sent: Uint8Array[] = [];
    const write = async (frame: Uint8Array): Promise<void> => {
        buffer.push(...frame); // the K-line echo
        const request = parseDs2Frame(frame).data!;
        const index = sent.push(request.slice()) - 1;
        if (dme.silent) return;
        const verdict = b.tamper?.(request, index);
        if (verdict === 'silent') return;
        if (verdict === 'applied-silent') { dme.respond(request); return; }
        buffer.push(...buildDs2Frame(DME_DS2_ADDRESS, verdict instanceof Uint8Array ? verdict : dme.respond(request)));
    };
    const read = async (count: number): Promise<Uint8Array> => {
        if (buffer.length < count) throw new Error('no answer');
        return Uint8Array.from(buffer.splice(0, count));
    };
    const drain = async (): Promise<void> => { buffer = []; };
    const transport: ByteTransport = options.hardware ? { write, read, drain } : { simulated: true, write, read, drain };
    const b: Bench = {
        image, dme, sent, tamper: null, cycles: 0, ran: [],
        session: new Ds2Session(transport, { delay: async () => {} }),
    };
    return b;
}

const isControl = (t: Uint8Array): boolean => t[0] === Command.ProgramControl;
const isRead = (t: Uint8Array): boolean => t[0] === Command.ReadMemory;
const addressOf = (t: Uint8Array): number => (t[2]! << 16) | (t[3]! << 8) | t[4]!;
const controls = (b: Bench) => b.sent.filter(isControl).map((t) => ({ segment: t[1]!, address: addressOf(t), count: t[5]! }));
const isWrite = (t: Uint8Array): boolean => isControl(t) && t[1] === Segment.Write;
const isErase = (t: Uint8Array): boolean => isControl(t) && t[1] === Segment.Erase;
const isFinish = (t: Uint8Array): boolean => isControl(t) && t[1] === Segment.Finish;

const counters = (image: Uint8Array) => ({
    master: inspectProgrammingCounter(image.slice(0x4800, 0x4880)),
    slave: inspectProgrammingCounter(image.slice(0x84800, 0x84880)),
});

/** Give both processors this much counter room, in this mode. */
function setCounter(image: Uint8Array, remaining: number, mode: 'normal' | 'calibration' = 'normal'): Uint8Array {
    const used = 64 - remaining;
    for (const base of [0, 0x80000]) {
        image.fill(0xff, base + 0x4800, base + 0x4880);
        image.fill(0x00, base + 0x4800, base + 0x4800 + 2 * used);
        if (mode === 'calibration') image[base + 0x4800 + 2 * used - 1] = 0xff;
    }
    return image;
}

const cycle = (b: Bench) => ({ onPowerCycle: async () => { b.ran = b.dme.powerCycle(); } });

/** A probe stage, as the app runs it. */
async function probeStage(b: Bench, processor: Processor, fault: PracticeDme['loaderFault'] = null) {
    b.dme.loaderFault = fault;
    const outcome = await withSimulatedEcu(() => runBlReplace(
        b.session, planProbe(buildProbeSector(processor, probe.bytes)), practiceSa0(processor), cycle(b)));
    b.dme.loaderFault = null;
    return outcome;
}

/** A bootloader replacement, as the app runs it. */
async function replaceStage(b: Bench, processor: Processor) {
    const intended = patchToCsl(practiceSa0(processor), processor).sa0;
    return withSimulatedEcu(() => runBlReplace(
        b.session, planBlReplace(buildStagedSector(processor, replace.bytes, intended)), intended, cycle(b)));
}

/** Stage a probe on the slave and walk away at the ignition prompt: armed, and still answering. */
async function armAndAbandon(b: Bench) {
    await withSimulatedEcu(() => expect(runBlReplace(
        b.session, planProbe(buildProbeSector('slave', probe.bytes)), practiceSa0('slave'),
        { onPowerCycle: async () => { throw new Error('the tab was closed'); } })).rejects.toThrow());
    expect(Array.from(b.image.subarray(SLAVE_CAL + MAGIC_OFFSET, SLAVE_CAL + MAGIC_OFFSET + 4)))
        .toEqual([0x5a, 0xa5, 0x56, 0xc9]);
}

interface Run {
    outcome: RestoreOutcome; events: string[]; phases: RestorePhase[]; erasedFlags: boolean[];
    /** The last progress each phase reported, as the fraction a bar would show. */
    shown: Partial<Record<RestorePhase, number>>;
}

async function restore(b: Bench, backup: Uint8Array, hooks: Partial<RestoreHooks> = {}): Promise<Run> {
    const events: string[] = [];
    const phases: RestorePhase[] = [];
    const erasedFlags: boolean[] = [];
    const shown: Partial<Record<RestorePhase, number>> = {};
    const outcome = await withSimulatedEcu(() => runCalibrationRestore(b.session, backup, {
        onPowerCycle: async () => { b.cycles++; b.ran = b.dme.powerCycle(); },
        onEvent: (line) => events.push(line),
        onProgress: (p) => {
            if (phases[phases.length - 1] !== p.phase) { phases.push(p.phase); erasedFlags.push(p.erased); }
            shown[p.phase] = p.done / p.total;
        },
        ...hooks,
    }));
    return { outcome, events, phases, erasedFlags, shown };
}

/** A restore that must stop: the error, as the thing the app is handed. */
async function stopped(b: Bench, backup: Uint8Array, hooks: Partial<RestoreHooks> = {}): Promise<CalibrationRestoreError> {
    const error = await restore(b, backup, hooks).then(() => null, (e: unknown) => e);
    if (!(error instanceof CalibrationRestoreError)) throw new Error(`expected the restore to stop, got ${String(error)}`);
    return error;
}

const calibrationOf = (image: Uint8Array, at: number) => Array.from(image.subarray(at, at + STAGED_SECTOR_LENGTH));

/** A capture whose master calibration is a different, complete calibration. */
function withOtherMasterCalibration(image: Uint8Array): Uint8Array {
    const out = image.slice();
    out[MASTER_CAL + 0x200]! ^= 0x5a;
    const pair = new Uint8Array(CALIBRATION_PAIR_LENGTH);
    pair.set(out.subarray(SLAVE_CAL, SLAVE_CAL + STAGED_SECTOR_LENGTH), HALF_BASE.slave);
    pair.set(out.subarray(MASTER_CAL, MASTER_CAL + STAGED_SECTOR_LENGTH), HALF_BASE.master);
    correctChecksums(pair);
    out.set(pair.subarray(HALF_BASE.master, HALF_BASE.master + STAGED_SECTOR_LENGTH), MASTER_CAL);
    return out;
}

describe('the capture a restore is taken from', () => {
    it('accepts a capture of a DME that has not been touched', () => {
        const verdict = inspectRestoreSource(practiceEcuImage());
        expect(verdict.ok).toBe(true);
        if (verdict.ok) expect(verdict.checksums.map((c) => c.valid)).toEqual([true, true]);
    });

    it('refuses a capture taken after a probe had already run', async () => {
        // Two passes of this DME agree perfectly, and the app would save them as a verified backup.
        const b = bench();
        await probeStage(b, 'slave');
        const verdict = inspectRestoreSource(b.image.slice());
        expect(verdict).toMatchObject({ ok: false, problem: 'not-calibration', processor: 'slave' });
    });

    it('refuses a capture taken after the host had to take a magic out', async () => {
        const b = bench();
        const outcome = await probeStage(b, 'slave', { kind: 'cannot-write' });
        expect(outcome.disarmedByHost).toBe(true);
        const verdict = inspectRestoreSource(b.image.slice());
        expect(verdict).toMatchObject({ ok: false, problem: 'not-calibration', processor: 'slave' });
        if (!verdict.ok) expect(verdict.detail).toMatch(/blank/);
    });

    it('refuses a capture taken while a loader was armed', async () => {
        const b = bench();
        await armAndAbandon(b);
        expect(inspectRestoreSource(b.image.slice())).toMatchObject({ ok: false, problem: 'not-calibration' });
    });

    it.each([['slave', SLAVE_CAL], ['master', MASTER_CAL]] as const)(
        'refuses a %s calibration whose checksum does not hold', (processor, at) => {
            const image = practiceEcuImage();
            image[at + 0x1234]! ^= 0x01;
            expect(inspectRestoreSource(image)).toMatchObject({ ok: false, problem: 'checksum', processor });
        });

    it('refuses a calibration that stops part-way - the first byte is right and the rest is not there', () => {
        const image = practiceEcuImage();
        image.fill(0xff, MASTER_CAL + 0x4000, MASTER_CAL + 0x8000);
        expect(inspectRestoreSource(image)).toMatchObject({ ok: false, problem: 'checksum', processor: 'master' });
    });

    it('refuses anything that is not a whole capture', () => {
        expect(inspectRestoreSource(practiceEcuImage().subarray(0, 0x80000))).toMatchObject({ ok: false, problem: 'not-full' });
        expect(inspectRestoreSource(new Uint8Array(0x100000 + 2))).toMatchObject({ ok: false, problem: 'not-full' });
    });

    // The claim the first-byte test rests on, checked against the dumps this project holds.
    const dumps = {
        stockM3: process.env.HW2001_BIN ?? String.raw`C:\Users\kazuh\MSS54-DS2-Tool-Public-1.2.1\hw2001-analysis\hw2001_full.bin`,
        csl0401: process.env.CSL_0401_BIN ?? String.raw`C:\Users\kazuh\CSL_0401_Binary_Disassembly_Notes\Full 211323000401PD31_TERRA.bin`,
    };
    const have = existsSync(dumps.stockM3) && existsSync(dumps.csl0401);
    (have ? it : it.skip)('accepts a real standard M3 and a real CSL 0401, by the same two tests', () => {
        for (const path of Object.values(dumps)) {
            const image = new Uint8Array(readFileSync(path));
            expect(image[MASTER_CAL]).toBe(CALIBRATION_FIRST_BYTE.master);
            expect(image[SLAVE_CAL]).toBe(CALIBRATION_FIRST_BYTE.slave);
            expect(inspectRestoreSource(image).ok).toBe(true);
        }
    });

    (have ? it : it.skip)('the program sample tells the standard M3 from the CSL 0401 in most places it looks', () => {
        const m3 = new Uint8Array(readFileSync(dumps.stockM3));
        const csl = new Uint8Array(readFileSync(dumps.csl0401));
        const differing = (base: number) => programSampleOffsets().filter((offset) => {
            const at = base + offset;
            return !m3.subarray(at, at + PROGRAM_SAMPLE_LENGTH).every((byte, i) => byte === csl[at + i]);
        }).length;
        // The numbers the module note quotes. Where the two agree, both are blank.
        expect(differing(0x10000)).toBe(46);
        expect(differing(0x90000)).toBe(47);
    });
});

describe('where the program is sampled', () => {
    it('is one read telegram every 4 KiB, inside the window', () => {
        const offsets = programSampleOffsets();
        expect(offsets).toHaveLength(64);
        expect(offsets[0]).toBe(0);
        expect(offsets[63]! + PROGRAM_SAMPLE_LENGTH).toBeLessThanOrEqual(0x40000);
        expect(PROGRAM_SAMPLE_STRIDE).toBe(0x1000);
        expect(PROGRAM_SAMPLE_LENGTH).toBe(122);
    });
});

describe('what a calibration sector on the DME is taken to be', () => {
    const backup = practiceEcuImage().slice(SLAVE_CAL, SLAVE_CAL + STAGED_SECTOR_LENGTH);

    it('the backup itself', () => {
        expect(classifyCalibration(backup.slice(), backup, 'slave')).toBe('backup');
    });

    it('erased flash', () => {
        expect(classifyCalibration(new Uint8Array(STAGED_SECTOR_LENGTH).fill(0xff), backup, 'slave')).toBe('blank');
    });

    it('a staged loader, armed', async () => {
        const sector = await withSimulatedEcu(async () => buildProbeSector('slave', probe.bytes));
        expect(classifyCalibration(sector.bytes, backup, 'slave')).toBe('armed');
    });

    it('what a probe leaves once it has run', async () => {
        const b = bench();
        await probeStage(b, 'slave');
        expect(classifyCalibration(b.image.slice(SLAVE_CAL, SLAVE_CAL + STAGED_SECTOR_LENGTH), backup, 'slave')).toBe('leftover');
    });

    it('a write that did not finish', () => {
        const partial = backup.slice();
        partial.fill(0xff, 0x2000);
        expect(classifyCalibration(partial, backup, 'slave')).toBe('incomplete');
    });

    it('a whole calibration that is not the backup\'s', () => {
        const image = practiceEcuImage();
        const other = withOtherMasterCalibration(image);
        expect(classifyCalibration(
            other.slice(MASTER_CAL, MASTER_CAL + STAGED_SECTOR_LENGTH),
            image.slice(MASTER_CAL, MASTER_CAL + STAGED_SECTOR_LENGTH), 'master')).toBe('other');
    });

    it('an armed sector is armed whatever else is true of it', () => {
        // The magic wins: a sector that would run a loader at power-up is never called a calibration.
        const armed = backup.slice();
        armed.set([0x5a, 0xa5, 0x56, 0xc9], MAGIC_OFFSET);
        expect(classifyCalibration(armed, armed, 'slave')).toBe('armed');
    });
});

describe('a restore, against a simulated DME', () => {
    const expectRestored = (b: Bench, backup: Uint8Array, before: Uint8Array) => {
        expect(calibrationOf(b.image, SLAVE_CAL)).toEqual(calibrationOf(backup, SLAVE_CAL));
        expect(calibrationOf(b.image, MASTER_CAL)).toEqual(calibrationOf(backup, MASTER_CAL));
        // Nothing else moved but the counter: no bootloader byte, no program byte, no identity byte.
        for (let i = 0; i < b.image.length; i++) {
            const within = i % 0x80000;
            if (within >= 0x8000 && within < 0x10000) continue;
            if (within >= 0x4800 && within < 0x4900) continue;
            if (b.image[i] !== before[i]) throw new Error(`0x${i.toString(16)} changed outside the calibration`);
        }
    };

    it('after the slave probe: the loader goes, both calibrations come back', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave');
        const before = b.image.slice();
        const { outcome, events, phases, erasedFlags, shown } = await restore(b, backup);

        expect(outcome.completed).toBe(true);
        expect(outcome.before).toEqual({ slave: 'leftover', master: 'backup' });
        // What the bar shows. Nothing written when the erase goes out, everything written while
        // the operator is asked to cycle the ignition: an empty bar there read as "never started"
        // in the practice walk (2026-12-28).
        expect(shown.login).toBe(0);
        expect(shown.erase).toBe(0);
        expect(shown.write).toBe(1);
        expect(shown.finish).toBe(1);
        expect(shown.reset).toBe(1);
        expect(shown.done).toBe(1);
        expect(outcome.disarmed).toEqual([]);
        expect(outcome.writeBytes).toBe(0x10000);
        expect(outcome.comparedBytes).toBe(0x10000);
        expect(outcome.programSamples).toBe(128);
        expect(outcome.dataFaulted).toBe(false);
        expect(outcome.postCycleIdent).toBeTruthy();
        expect(b.cycles).toBe(1);
        // The ignition cycle ran nothing: no loader is left to run.
        expect(b.ran).toEqual([]);
        expectRestored(b, backup, before);

        expect(phases).toEqual(['check-ecu', 'check-program', 'check-calibration', 'login', 'erase',
            'write', 'verify', 'finish', 'reset', 'done']);
        // The operator is told the calibration is gone from the erase on, and not a step before.
        expect(erasedFlags).toEqual([false, false, false, false, true, true, true, true, true, true]);
        const log = events.join('\n');
        expect(log).toMatch(/SERVICE BLOCK the slave service block matches/);
        expect(log).toMatch(/PROGRAM sampled at 128 places/);
        expect(log).toMatch(/READ BACK twice: both calibrations match the backup byte for byte/);
        expect(log.indexOf('READ BACK twice')).toBeLessThan(log.indexOf('FINISH acknowledged'));
    });

    it('after both probes', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave');
        await probeStage(b, 'master');
        const before = b.image.slice();
        const { outcome } = await restore(b, backup);
        expect(outcome.before).toEqual({ slave: 'leftover', master: 'leftover' });
        expect(outcome.completed).toBe(true);
        expectRestored(b, backup, before);
    });

    it('after the host took a magic out: the blank calibration is written again', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave', { kind: 'cannot-write' });
        const before = b.image.slice();
        const { outcome } = await restore(b, backup);
        expect(outcome.before).toEqual({ slave: 'blank', master: 'backup' });
        expect(outcome.completed).toBe(true);
        expectRestored(b, backup, before);
    });

    it('after the slave bootloader was replaced: the calibration comes back and the new bootloader stays', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        const replaced = await replaceStage(b, 'slave');
        expect(replaced.matchesIntended).toBe(true);
        const before = b.image.slice();
        const { outcome } = await restore(b, backup);
        expect(outcome.completed).toBe(true);
        expectRestored(b, backup, before);
        expect(Array.from(b.image.subarray(0x80000, 0x84000)))
            .toEqual(Array.from(patchToCsl(practiceSa0('slave'), 'slave').sa0));
    });

    it('an armed DME that was never power-cycled: the erase takes the loader out before it runs', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await armAndAbandon(b);
        const before = b.image.slice();
        const { outcome, events } = await restore(b, backup);
        expect(outcome.before.slave).toBe('armed');
        expect(outcome.disarmed).toEqual(['slave']);
        expect(outcome.completed).toBe(true);
        expect(events.join('\n')).toMatch(/DISARMED slave: the staged sector is erased and its magic reads as gone/);
        // The restore's own ignition cycle found no loader to run.
        expect(b.ran).toEqual([]);
        expectRestored(b, backup, before);
    });

    it('owns the backup bytes: a caller that changes them mid-run changes nothing that is written', async () => {
        const backup = practiceEcuImage();
        const reference = backup.slice();
        const b = bench();
        await probeStage(b, 'slave');
        await restore(b, backup, { onEvent: () => { backup.fill(0x00, SLAVE_CAL, SLAVE_CAL + 0x100); } });
        expect(calibrationOf(b.image, SLAVE_CAL)).toEqual(calibrationOf(reference, SLAVE_CAL));
    });
});

describe('the telegrams a restore sends', () => {
    it('one erase, the slave window, the master window, one Finish - and nothing else that writes', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave');
        b.sent.length = 0;
        await restore(b, backup);

        const sequence = controls(b);
        expect(sequence).toHaveLength(1 + 2 * CHUNKS_PER_SECTOR + 1);
        expect(sequence[0]).toEqual({ segment: Segment.Erase, address: 0xa02000, count: 0 });
        expect(sequence[sequence.length - 1]).toEqual({ segment: Segment.Finish, address: 0, count: 0 });

        const writes = sequence.slice(1, -1);
        expect(writes.every((w) => w.segment === Segment.Write)).toBe(true);
        // Contiguous and ascending: the slave sector first, then the master's.
        let expected = 0xa00000;
        for (const [i, w] of writes.entries()) {
            if (i === CHUNKS_PER_SECTOR) { expect(expected).toBe(0xa08000); expected = 0x200000; }
            expect(w.address).toBe(expected);
            expect(w.count % 2).toBe(0);
            expected += w.count;
        }
        expect(expected).toBe(0x208000);

        // No transfer of control, nothing aimed at a bootloader, a service block or a program.
        expect(b.sent.some((t) => t[0] === Command.Jump)).toBe(false);
        for (const t of b.sent.filter(isControl)) {
            const nibble = (addressOf(t) >>> 20) & 0x7;
            if (t[1] !== Segment.Finish) expect(nibble).toBe(0x2);
        }
    });

    it('reads everything it decides on before the erase, and reads the write back before Finish', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave');
        b.sent.length = 0;
        await restore(b, backup);

        const erase = b.sent.findIndex(isErase);
        const firstWrite = b.sent.findIndex(isWrite);
        const lastWrite = b.sent.length - 1 - [...b.sent].reverse().findIndex(isWrite);
        const finish = b.sent.findIndex(isFinish);
        const readsIn = (from: number, to: number) => b.sent.slice(from, to).filter(isRead).length;

        // Two service blocks, the counters (read here, and twice by the shared preflight),
        // the program sample, and both calibration sectors twice.
        expect(readsIn(0, erase)).toBe(2 * SERVICE_CHUNKS + 8 + 8 + 128 + 4 * CHUNKS_PER_SECTOR + 8);
        // Access is refreshed and the counter re-read immediately before the erase.
        expect(b.sent.slice(erase - 10, erase).map((t) => t[0]))
            .toEqual([Command.Login, Command.Login, ...Array(8).fill(Command.ReadMemory)]);
        // Both ends of both sectors, twice, before a byte is written.
        expect(readsIn(erase, firstWrite)).toBe(8);
        expect(firstWrite - erase).toBe(9);
        // No read interleaved with the writes; then both sectors twice; then Finish.
        expect(lastWrite - firstWrite).toBe(2 * CHUNKS_PER_SECTOR - 1);
        expect(readsIn(lastWrite, finish)).toBe(4 * CHUNKS_PER_SECTOR);
        expect(finish - lastWrite).toBe(4 * CHUNKS_PER_SECTOR + 1);
        // After Finish: the self-check, the counters, and - after the ignition - IDENT, login, self-check.
        expect(b.sent.slice(finish + 1).map((t) => t[0])).toEqual([
            Command.EncodingChecksum, ...Array(4).fill(Command.ReadMemory),
            Command.Ident, Command.Login, Command.Login, Command.EncodingChecksum,
        ]);
    });
});

describe('a restore that must not start', () => {
    /** Nothing that erases, programs or transfers control went out, and the flash is as it was. */
    const expectUntouched = (b: Bench, before: Uint8Array) => {
        expect(b.sent.filter((t) => isControl(t) || t[0] === Command.Jump)).toEqual([]);
        expect(Buffer.from(b.image).equals(Buffer.from(before))).toBe(true);
    };

    /** A DME with the slave probe behind it, and the capture taken before it. */
    const afterSlaveProbe = async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave');
        b.sent.length = 0;
        return { b, backup, before: b.image.slice() };
    };

    it('a capture of a different DME', async () => {
        const { b, backup, before } = await afterSlaveProbe();
        backup[0x84000 + 0x1d50 + 3]! ^= 0xff;
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'other-ecu', reached: 'nothing-erased' });
        expect(error.message).toMatch(/Nothing was erased or written/);
        // Refused on the first thing read, not after five minutes of reading.
        expect(b.sent.filter(isRead).length).toBeLessThanOrEqual(2 * SERVICE_CHUNKS);
        expectUntouched(b, before);
    });

    it('a capture whose program is not this DME\'s', async () => {
        const { b, backup, before } = await afterSlaveProbe();
        backup[0x90000 + 5 * PROGRAM_SAMPLE_STRIDE + 7]! ^= 0x01;
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'program-differs', reached: 'nothing-erased' });
        expect(error.message).toMatch(/slave program on this DME is not the backup's/);
        expectUntouched(b, before);
    });

    it('but the sample is a sample: a difference between two places it looks is not seen', async () => {
        // Pinned so that nobody reads "PROGRAM sampled" as "program compared".
        const { b, backup } = await afterSlaveProbe();
        backup[0x10000 + 0x800]! ^= 0x01;
        const { outcome } = await restore(b, backup);
        expect(outcome.completed).toBe(true);
    });

    it('a capture older than the calibration the DME now holds', async () => {
        const { b, backup, before } = await afterSlaveProbe();
        const stale = withOtherMasterCalibration(backup);
        expect(inspectRestoreSource(stale).ok).toBe(true);
        const error = await stopped(b, stale);
        expect(error).toMatchObject({ code: 'newer-calibration', reached: 'nothing-erased' });
        expect(error.message).toMatch(/master holds a complete calibration that is not the backup's/);
        expectUntouched(b, before);
    });

    it('a DME with nothing to restore - no erase and no counter word are spent on it', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        const before = b.image.slice();
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'nothing-to-restore', reached: 'nothing-erased' });
        expectUntouched(b, before);
    });

    it('a capture taken after the conversion had stopped - before one telegram is sent', async () => {
        const { b, before } = await afterSlaveProbe();
        const error = await stopped(b, b.image.slice());
        expect(error).toMatchObject({ code: 'backup-not-calibration', reached: 'nothing-erased' });
        expect(b.sent).toEqual([]);
        expectUntouched(b, before);
    });

    it('a capture whose calibration checksum does not hold - before one telegram is sent', async () => {
        const { b, backup, before } = await afterSlaveProbe();
        backup[MASTER_CAL + 0x99]! ^= 0x80;
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'backup-checksum', reached: 'nothing-erased' });
        expect(b.sent).toEqual([]);
        expectUntouched(b, before);
    });

    it('a master whose bootloader has been replaced: it is in program mode, and the way on is the program stage', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await replaceStage(b, 'slave');
        await replaceStage(b, 'master');
        expect(counters(b.image).master.mode).toBe('program');
        b.sent.length = 0;
        const before = b.image.slice();
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'program-mode', reached: 'nothing-erased' });
        expect(error.message).toMatch(/run the program stage/);
        // Before the long reads, not after them.
        expect(b.sent.filter(isRead).length).toBeLessThan(2 * SERVICE_CHUNKS + 16);
        expectUntouched(b, before);
    });

    it('a counter with too little room', async () => {
        const backup = practiceEcuImage();
        const image = setCounter(practiceEcuImage(), 8, 'calibration');
        image.fill(0x4e, SLAVE_CAL, SLAVE_CAL + 0x200);
        const b = bench(image);
        // The backup's own counter differs, as any backup's does; that is not what refuses it.
        const before = image.slice();
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'counter', reached: 'nothing-erased' });
        expect(error.message).toMatch(/insufficient programming counter capacity/);
        expectUntouched(b, before);
    });

    it('two reads of the counter that disagree', async () => {
        const { b, backup, before } = await afterSlaveProbe();
        let seen = 0;
        b.tamper = (request) => {
            if (!isRead(request) || addressOf(request) !== 0x800800 || ++seen !== 2) return;
            const answer = b.dme.respond(request).slice();
            answer[20]! ^= 0x01;
            return answer;
        };
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'reads-disagree', reached: 'nothing-erased' });
        expectUntouched(b, before);
    });

    it('two reads of a calibration that disagree', async () => {
        const { b, backup, before } = await afterSlaveProbe();
        let seen = 0;
        b.tamper = (request) => {
            if (!isRead(request) || addressOf(request) !== 0x200000 + 122 * 7 || ++seen !== 2) return;
            const answer = b.dme.respond(request).slice();
            answer[9]! ^= 0x40;
            return answer;
        };
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'reads-disagree', reached: 'nothing-erased' });
        expect(error.message).toMatch(/two reads of the master calibration disagree/);
        expectUntouched(b, before);
    });

    it('a line that goes dead during the checks', async () => {
        const { b, backup, before } = await afterSlaveProbe();
        b.tamper = (_request, index) => (index > 300 ? 'silent' : undefined);
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'check-failed', reached: 'nothing-erased' });
        expectUntouched(b, before);
    });

    it('a build whose writes are locked: refused before one telegram, outside a simulation', async () => {
        const { b, backup, before } = await afterSlaveProbe();
        await expect(runCalibrationRestore(b.session, backup, { onPowerCycle: async () => {} }))
            .rejects.toBeInstanceOf(WriteLockedError);
        expect(b.sent).toEqual([]);
        expectUntouched(b, before);
    });

    it('a transport with an ECU behind it: the erase never reaches the cable, simulation scope or not', async () => {
        const backup = practiceEcuImage();
        const image = setCounter(practiceEcuImage(), 20, 'calibration');
        image.fill(0x4e, SLAVE_CAL, SLAVE_CAL + 0x200);
        const b = bench(image, { hardware: true });
        const before = image.slice();
        const failure = await restore(b, backup).then(() => null, (e: unknown) => e);
        expect(failure).toBeInstanceOf(Ds2LinkError);
        expect((failure as Ds2LinkError).kind).toBe('refused-by-write-lock');
        expectUntouched(b, before);
    });

    it('no ignition-cycle handler', async () => {
        const { b, backup, before } = await afterSlaveProbe();
        await expect(withSimulatedEcu(() => runCalibrationRestore(
            b.session, backup, {} as unknown as RestoreHooks))).rejects.toThrow(/ignition-cycle handler is required/);
        expect(b.sent).toEqual([]);
        expectUntouched(b, before);
    });
});

describe('a restore that stops part-way', () => {
    const afterSlaveProbe = async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave');
        b.sent.length = 0;
        return { b, backup };
    };
    /** Run it again, untampered, and it ends in the backup's calibration. */
    const expectRecovers = async (b: Bench, backup: Uint8Array) => {
        b.tamper = null;
        const { outcome } = await restore(b, backup);
        expect(outcome.completed).toBe(true);
        expect(calibrationOf(b.image, SLAVE_CAL)).toEqual(calibrationOf(backup, SLAVE_CAL));
        expect(calibrationOf(b.image, MASTER_CAL)).toEqual(calibrationOf(backup, MASTER_CAL));
    };

    it('an erase the DME refuses', async () => {
        const { b, backup } = await afterSlaveProbe();
        b.tamper = (request) => (isErase(request)
            ? new Uint8Array([Ds2Status.Ack, Segment.Erase, 0xa0, 0x20, 0x00, 0, 8]) : undefined);
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'interrupted', reached: 'erased' });
        expect(error.message).toMatch(/treat the calibration as erased/);
        expect(b.sent.filter(isWrite)).toEqual([]);
        expect(b.sent.filter(isFinish)).toEqual([]);
        await expectRecovers(b, backup);
    });

    it('an erase whose answer never arrives', async () => {
        const { b, backup } = await afterSlaveProbe();
        b.tamper = (request) => (isErase(request) ? 'applied-silent' : undefined);
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'interrupted', reached: 'erased' });
        // Not sent a second time: an erase is not a read.
        expect(b.sent.filter(isErase)).toHaveLength(1);
        expect(b.sent.filter(isWrite)).toEqual([]);
        const room = counters(b.image);
        await expectRecovers(b, backup);
        // The second erase met a DME already in calibration mode. One word: the Finish.
        expect(counters(b.image).master.remaining).toBe(room.master.remaining - 1);
    });

    it('an erase the DME acknowledges and does not perform', async () => {
        const { b, backup } = await afterSlaveProbe();
        b.tamper = (request) => (isErase(request) ? new Uint8Array([Ds2Status.Ack]) : undefined);
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'interrupted', reached: 'erased' });
        expect(error.message).toMatch(/acknowledged but the slave calibration is not erased/);
        expect(b.sent.filter(isWrite)).toEqual([]);
    });

    it('and where only the start of a sector says so: half-written, its end still erased', async () => {
        // What a restore cut off mid-write leaves: the first chunks there and the rest erased, so
        // the magic's place reads as erased whether or not this erase was performed.
        const backup = practiceEcuImage();
        const image = backup.slice();
        for (const sector of [SLAVE_CAL, MASTER_CAL]) image.fill(0xff, sector + 0x2000, sector + 0x8000);
        const b = bench(image);
        b.tamper = (request) => (isErase(request) ? new Uint8Array([Ds2Status.Ack]) : undefined);
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'interrupted', reached: 'erased' });
        expect(error.message).toMatch(/acknowledged but the (slave|master) calibration is not erased/);
        expect(b.sent.filter(isWrite)).toEqual([]);
        expect(b.sent.filter(isFinish)).toEqual([]);
    });

    it('and on an armed DME that is said for what it is: still armed', async () => {
        const backup = practiceEcuImage();
        const b = bench();
        await armAndAbandon(b);
        b.sent.length = 0;
        b.tamper = (request) => (isErase(request) ? new Uint8Array([Ds2Status.Ack]) : undefined);
        const events: string[] = [];
        const failure = await restore(b, backup, { onEvent: (line) => events.push(line) }).then(() => null, (e: unknown) => e);
        expect(failure).toBeInstanceOf(LoaderStillArmedError);
        expect((failure as Error).message).toMatch(/Treat the ECU as ARMED.*Leave the ignition ON/s);
        expect(events.join('\n')).toMatch(/NOT DISARMED/);
        // Nothing is written over a sector that would still run a loader, and the session is left open.
        expect(b.sent.filter(isWrite)).toEqual([]);
        expect(b.sent.filter(isFinish)).toEqual([]);
        expect(Array.from(b.image.subarray(SLAVE_CAL + MAGIC_OFFSET, SLAVE_CAL + MAGIC_OFFSET + 4)))
            .toEqual([0x5a, 0xa5, 0x56, 0xc9]);
    });

    it('a write the DME reports as failed: not sent again, and Finish is not sent', async () => {
        const { b, backup } = await afterSlaveProbe();
        const target = 0xa00000 + 122 * 40;
        b.tamper = (request) => {
            if (!isWrite(request) || addressOf(request) !== target) return;
            const next = target + request[5]!;
            return new Uint8Array([Ds2Status.Ack, Segment.Write, next >>> 16, (next >>> 8) & 0xff, next & 0xff, request[5]!, 2]);
        };
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'interrupted', reached: 'erased' });
        expect(b.sent.filter((t) => isWrite(t) && addressOf(t) === target)).toHaveLength(1);
        expect(b.sent.filter(isFinish)).toEqual([]);
        expect(counters(b.image).master.mode).toBe('calibration');
        await expectRecovers(b, backup);
    });

    it('a write whose answer is lost but which landed: read, found, and not sent again', async () => {
        const { b, backup } = await afterSlaveProbe();
        const target = 0x200000 + 122 * 11;
        let dropped = false;
        b.tamper = (request) => {
            if (dropped || !isWrite(request) || addressOf(request) !== target) return;
            dropped = true;
            return 'applied-silent';
        };
        const { outcome } = await restore(b, backup);
        expect(outcome.completed).toBe(true);
        expect(b.sent.filter((t) => isWrite(t) && addressOf(t) === target)).toHaveLength(1);
    });

    it('a write that never reached the DME: sent once more, only because the cells read erased twice', async () => {
        const { b, backup } = await afterSlaveProbe();
        const target = 0x200000 + 122 * 11;
        let dropped = false;
        b.tamper = (request) => {
            if (dropped || !isWrite(request) || addressOf(request) !== target) return;
            dropped = true;
            return 'silent';
        };
        const { outcome } = await restore(b, backup);
        expect(outcome.completed).toBe(true);
        expect(b.sent.filter((t) => isWrite(t) && addressOf(t) === target)).toHaveLength(2);
    });

    it('a run cut off in the middle of the write: the next run finds the half-written sector and starts over', async () => {
        const { b, backup } = await afterSlaveProbe();
        let writes = 0;
        b.tamper = (request) => (isWrite(request) && ++writes > CHUNKS_PER_SECTOR + 100 ? 'silent' : undefined);
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'interrupted', reached: 'erased' });
        b.tamper = null;
        b.sent.length = 0;
        const { outcome } = await restore(b, backup);
        // The slave was whole and the master was not: both are erased and written again.
        expect(outcome.before).toEqual({ slave: 'backup', master: 'incomplete' });
        expect(outcome.completed).toBe(true);
        expect(b.sent.filter(isWrite)).toHaveLength(2 * CHUNKS_PER_SECTOR);
    });

    it('a cell that did not hold: found by the read-back, before Finish is sent', async () => {
        const { b, backup } = await afterSlaveProbe();
        let writes = 0;
        let spoiled = false;
        b.tamper = (request) => {
            if (isWrite(request)) writes++;
            if (isRead(request) && writes === 2 * CHUNKS_PER_SECTOR && !spoiled) {
                spoiled = true;
                b.image[MASTER_CAL + 0x4321]! ^= 0x10;
            }
        };
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'readback-differs', reached: 'erased' });
        expect(error.message).toMatch(/master calibration reads back with 1 byte\(s\)/);
        expect(b.sent.filter(isFinish)).toEqual([]);
        // Still in the data session, so the repeat costs only its Finish.
        const room = counters(b.image);
        expect(room.master.mode).toBe('calibration');
        await expectRecovers(b, backup);
        expect(counters(b.image).master.remaining).toBe(room.master.remaining - 1);
    });

    it('two read-back passes that disagree prove nothing, and Finish is not sent', async () => {
        const { b, backup } = await afterSlaveProbe();
        let writes = 0;
        let reads = 0;
        b.tamper = (request) => {
            if (isWrite(request)) writes++;
            if (!isRead(request) || writes !== 2 * CHUNKS_PER_SECTOR) return;
            // A chunk of the slave sector, on the second pass only.
            if (++reads !== 2 * CHUNKS_PER_SECTOR + 30) return;
            const answer = b.dme.respond(request).slice();
            answer[5]! ^= 0x02;
            return answer;
        };
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'readback-unreliable', reached: 'erased' });
        expect(b.sent.filter(isFinish)).toEqual([]);
    });

    it('a Finish the DME does not accept: the calibration is back, the session is not closed', async () => {
        const { b, backup } = await afterSlaveProbe();
        b.tamper = (request) => (isFinish(request)
            ? new Uint8Array([Ds2Status.Ack, Segment.Finish, 0, 0, 0, 0, 15]) : undefined);
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'finish-refused', reached: 'written' });
        expect(error.message).toMatch(/Both calibrations were written and read back as the backup, twice/);
        expect(b.cycles).toBe(0);
        // The repeat does not call a DME in calibration mode "nothing to restore".
        await expectRecovers(b, backup);
        expect(counters(b.image).master.mode).toBe('normal');
    });

    it('a Finish whose answer is lost: the next run finds the work done and says to cycle the ignition', async () => {
        const { b, backup } = await afterSlaveProbe();
        b.tamper = (request) => (isFinish(request) ? 'applied-silent' : undefined);
        const error = await stopped(b, backup);
        expect(error).toMatchObject({ code: 'finish-refused', reached: 'written' });
        b.tamper = null;
        b.sent.length = 0;
        const again = await stopped(b, backup);
        expect(again).toMatchObject({ code: 'nothing-to-restore', reached: 'nothing-erased' });
        expect(again.message).toMatch(/key OFF, 10 seconds, key ON/);
        expect(b.sent.filter(isControl)).toEqual([]);
    });

    it('a DME that reports a calibration fault after Finish: not complete, and no ignition cycle is asked for', async () => {
        const { b, backup } = await afterSlaveProbe();
        b.session.encodingChecksum = async () => decodeEncodingChecksum(0x04);
        const { outcome, events } = await restore(b, backup);
        expect(outcome.completed).toBe(false);
        expect(outcome.dataFaulted).toBe(true);
        expect(b.cycles).toBe(0);
        expect(events.join('\n')).toMatch(/NOT COMPLETE: the DME reports a fault in a calibration it has just accepted/);
    });

    it('a fault the DME reports only after the ignition cycle: not complete', async () => {
        const { b, backup } = await afterSlaveProbe();
        let asked = 0;
        b.session.encodingChecksum = async () => decodeEncodingChecksum(++asked === 1 ? 0x00 : 0x40);
        const { outcome } = await restore(b, backup);
        expect(b.cycles).toBe(1);
        expect(outcome.completed).toBe(false);
        expect(outcome.dataFaulted).toBe(true);
    });

    it('a DME that will not answer the self-check after the cycle: completion is not claimed', async () => {
        const { b, backup } = await afterSlaveProbe();
        let asked = 0;
        b.session.encodingChecksum = async () => {
            if (++asked > 1) throw new Error('no answer');
            return decodeEncodingChecksum(0x00);
        };
        const { outcome, events } = await restore(b, backup);
        expect(outcome.completed).toBe(false);
        expect(outcome.dataFaulted).toBeNull();
        expect(outcome.postCycleIdent).toBeTruthy();
        expect(events.join('\n')).toMatch(/completion cannot be confirmed/);
    });

    it('a fault outside the calibration is reported and does not decide the restore', async () => {
        // What a DME with one bootloader replaced says about its bootloaders is not this stage's
        // to judge, and it is not hidden either.
        const { b, backup } = await afterSlaveProbe();
        b.session.encodingChecksum = async () => decodeEncodingChecksum(0x10);
        const { outcome, events } = await restore(b, backup);
        expect(outcome.completed).toBe(true);
        expect(outcome.otherAreasFaulted).toBe(true);
        expect(events.join('\n')).toMatch(/a fault outside the calibration/);
    });

    it('a DME that does not come back after the ignition cycle', async () => {
        const { b, backup } = await afterSlaveProbe();
        const error = await stopped(b, backup, {
            onPowerCycle: async () => { b.dme.powerCycle(); b.tamper = () => 'silent'; },
        });
        expect(error).toMatchObject({ code: 'reconnect-failed', reached: 'written' });
        expect(error.message).toMatch(/another erase is not what is needed/);
        expect(b.sent.filter(isErase)).toHaveLength(1);
    });
});

describe('what a restore costs the programming counter', () => {
    it('one word from calibration mode, and the DME is back in normal mode', async () => {
        const backup = setCounter(practiceEcuImage(), 10);
        const b = bench(backup.slice());
        await probeStage(b, 'slave');
        expect(counters(b.image)).toMatchObject({ master: { remaining: 9, mode: 'calibration' }, slave: { remaining: 9, mode: 'calibration' } });
        const { outcome } = await restore(b, backup);
        expect(counters(b.image)).toMatchObject({ master: { remaining: 8, mode: 'normal' }, slave: { remaining: 8, mode: 'normal' } });
        expect(outcome.counter).toEqual({ master: { remaining: 8, mode: 'normal' }, slave: { remaining: 8, mode: 'normal' } });
    });

    it('two words from normal mode', async () => {
        // A DME in normal mode with something else where the slave's calibration was. The erase
        // pays to enter calibration mode and Finish pays to leave it.
        const backup = setCounter(practiceEcuImage(), 20);
        const image = backup.slice();
        image.fill(0x4e, SLAVE_CAL, SLAVE_CAL + 0x200);
        const b = bench(image);
        const { outcome } = await restore(b, backup);
        expect(outcome.completed).toBe(true);
        expect(counters(b.image)).toMatchObject({ master: { remaining: 18, mode: 'normal' }, slave: { remaining: 18, mode: 'normal' } });
    });

    it('a conversion can be started again afterwards only where ten words are left', async () => {
        for (const [start, resumes] of [[11, false], [12, true]] as const) {
            const backup = setCounter(practiceEcuImage(), start);
            const b = bench(backup.slice());
            await probeStage(b, 'slave');
            await restore(b, backup);
            expect(counters(b.image).master.remaining).toBe(start - 2);
            const next = probeStage(b, 'slave');
            if (resumes) expect((await next).rehearsalComplete).toBe(true);
            else await expect(next).rejects.toThrow(/insufficient programming counter capacity; nothing erased/);
        }
    });
});

describe('how a loaded capture differs from the DME', () => {
    it('not at all', () => {
        expect(classifyBackupDifference([])).toBe('identical');
    });

    it('only in the counter: still the same capture', () => {
        expect(classifyBackupDifference([0x4808, 0x4809, 0x84808, 0x48ff])).toBe('identical');
    });

    it('in a calibration sector, with or without the counter', () => {
        expect(classifyBackupDifference([0x8000])).toBe('calibration-only');
        expect(classifyBackupDifference([0xffff, 0x88000, 0x8ffff, 0x4808])).toBe('calibration-only');
    });

    it.each([0x0000, 0x3fff, 0x4018, 0x47ff, 0x4900, 0x6000, 0x7fff, 0x10000, 0x80000, 0x90000, 0xfffff, 0x100000, -1]
        .map((offset) => [offset.toString(16), offset] as const))(
        'anywhere else (0x%s) is not a calibration-only difference', (_label, offset) => {
            expect(classifyBackupDifference([0x8000, offset])).toBe('elsewhere');
        });

    it('a capture taken before a probe, compared with the DME after it', async () => {
        const original = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave');
        const { differingOffsets } = compareReads(original, b.image);
        expect(differingOffsets.length).toBeGreaterThan(0);
        expect(classifyBackupDifference(differingOffsets)).toBe('calibration-only');
    });

    it('and after a bootloader replacement it is not: the bootloader differs too', async () => {
        const original = practiceEcuImage();
        const b = bench();
        await replaceStage(b, 'slave');
        expect(classifyBackupDifference(compareReads(original, b.image).differingOffsets)).toBe('elsewhere');
    });
});

describe('whether the DME is the capture\'s own, part-way through a conversion', () => {
    it('the same bytes, or only the counter moved', () => {
        const original = practiceEcuImage();
        expect(classifyStoppedConversion(original, original.slice())).toBe('identical');
        const later = original.slice();
        later[0x4808] = (later[0x4808] ?? 0) ^ 0xff;
        later[0x84808] = (later[0x84808] ?? 0) ^ 0xff;
        expect(classifyStoppedConversion(original, later)).toBe('identical');
    });

    it('after a probe: the calibration, and nothing else', async () => {
        const original = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave');
        expect(classifyStoppedConversion(original, b.image)).toBe('calibration-only');
        await probeStage(b, 'master');
        expect(classifyStoppedConversion(original, b.image)).toBe('calibration-only');
    });

    it('after the slave bootloader stage: the calibration and the bootloader this app writes', async () => {
        const original = practiceEcuImage();
        const b = bench();
        await replaceStage(b, 'slave');
        expect(classifyStoppedConversion(original, b.image)).toBe('calibration-and-slave-bootloader');
        // And it is a DME the restore does put back, which is what the offer promises.
        const { outcome } = await restore(b, original);
        expect(outcome.completed).toBe(true);
        expect(calibrationOf(b.image, SLAVE_CAL)).toEqual(calibrationOf(original, SLAVE_CAL));
        expect(calibrationOf(b.image, MASTER_CAL)).toEqual(calibrationOf(original, MASTER_CAL));
    });

    it('but not once that DME has been restored: only the bootloader differs, and nothing is left to put back', async () => {
        const original = practiceEcuImage();
        const b = bench();
        await replaceStage(b, 'slave');
        await restore(b, original);
        expect(classifyStoppedConversion(original, b.image)).toBe('elsewhere');
    });

    /** The image with one byte of the slave's SA0 changed and its CRC made right again. */
    const withOtherSlaveSa0 = (image: Uint8Array): Uint8Array => {
        const other = image.slice();
        const sa0 = other.subarray(0x80000, 0x84000);
        sa0[0x100] = (sa0[0x100] ?? 0) ^ 0xff;
        correctBootloaderCrc(sa0, 'slave');
        return other;
    };

    it('not a slave bootloader that differs and is still the standard one, CRC and all', async () => {
        const original = practiceEcuImage();
        const b = bench();
        await probeStage(b, 'slave');
        const other = withOtherSlaveSa0(b.image);
        // The only thing wrong with it is that it is not the CSL bootloader.
        expect(identifyBootloader(other.slice(0x80000, 0x84000), 'slave')).toBe('standard-m3');
        expect(verifyBootloaderCrc(other.slice(0x80000, 0x84000), 'slave').valid).toBe(true);
        expect(classifyStoppedConversion(original, other)).toBe('elsewhere');
    });

    it('not a CSL slave bootloader whose CRC does not hold', async () => {
        const original = practiceEcuImage();
        const b = bench();
        await replaceStage(b, 'slave');
        const damaged = b.image.slice();
        damaged[0x80100] = (damaged[0x80100] ?? 0) ^ 0xff;
        expect(identifyBootloader(damaged.slice(0x80000, 0x84000), 'slave')).toBe('csl');
        expect(classifyStoppedConversion(original, damaged)).toBe('elsewhere');
    });

    it('not when the capture already held the CSL bootloader and the DME holds another one', async () => {
        const b = bench();
        await replaceStage(b, 'slave');
        // A capture of the converted slave, against that DME with its calibration gone again and
        // another CSL bootloader whose CRC holds: "standard before, CSL now" is the only
        // replacement accepted.
        const capture = b.image.slice();
        await probeStage(b, 'master');
        expect(classifyStoppedConversion(capture, b.image)).toBe('calibration-only');
        const other = withOtherSlaveSa0(b.image);
        expect(identifyBootloader(other.slice(0x80000, 0x84000), 'slave')).toBe('csl');
        expect(verifyBootloaderCrc(other.slice(0x80000, 0x84000), 'slave').valid).toBe(true);
        expect(classifyStoppedConversion(capture, other)).toBe('elsewhere');
    });

    it('never the master\'s bootloader: that DME is in program mode and the way on is the program stage', async () => {
        const original = practiceEcuImage();
        const b = bench();
        await replaceStage(b, 'slave');
        await replaceStage(b, 'master');
        expect(classifyStoppedConversion(original, b.image)).toBe('elsewhere');
    });

    it.each([0x10000, 0x4018, 0x90000, 0x86000].map((offset) => [offset.toString(16), offset] as const))(
        'not with a difference anywhere else as well (0x%s)', async (_label, offset) => {
            const original = practiceEcuImage();
            const b = bench();
            await replaceStage(b, 'slave');
            const other = b.image.slice();
            other[offset] = (other[offset] ?? 0) ^ 0xff;
            expect(classifyStoppedConversion(original, other)).toBe('elsewhere');
        });

    it('not a file of another size', () => {
        const original = practiceEcuImage();
        expect(classifyStoppedConversion(original.subarray(0, 0x80000), original)).toBe('elsewhere');
        expect(classifyStoppedConversion(original, original.subarray(0, 0x80000))).toBe('elsewhere');
    });
});
