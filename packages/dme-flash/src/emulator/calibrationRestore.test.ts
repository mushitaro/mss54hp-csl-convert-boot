/**
 * The calibration restore, sent to BMW's own bootloader.
 *
 * `../calibrationRestore.test.ts` proves the host against a simulated DME. This file asks the
 * question a simulator cannot answer - would the DME take what the host sends - by running the
 * stock M3 bootloader's own handlers in the CPU32 and flash emulator: the erase, every WRITE, the
 * reads the host makes inside the data session, and Finish. The telegrams are the ones
 * `planFlash` builds for the restore, not a copy of them.
 *
 * What this does not show. Each processor runs alone, entered at its command handlers: the UART
 * and the scheduler that passes a telegram from the master on to the slave are not executed, and
 * neither is the encoding checksum (0x0A). The READ handler is entered with the communication
 * state it copies bytes in (0xFFD007 = 3) set by hand. Flash timing is the emulator's model of
 * the Am29F400BB. None of it is a car.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { firmwareRig } from './firmwareHarness';
import { assemble } from './asm68k';
import { buildReadTelegram, buildWriteTelegram } from '../telegrams';
import { withSimulatedEcu } from '../writeLock';
import { buildProbeSector, MAGIC_OFFSET, sectorIsArmed } from '../blLoader';
import { inspectProgrammingCounter } from '../programmingState';
import { planFlash } from '../flashSequence';
import { classifyCalibration, inspectRestoreSource } from '../calibrationRestore';
import { PracticeDme, practiceEcuImage } from '../practiceEcu';
import { extractSa0, patchToCsl } from '../bootloaderImage';
import { Command } from '../telegrams';
import type { Processor } from '../imageLayout';

const stockPath = process.env.HW2001_BIN
    ?? String.raw`C:\Users\kazuh\MSS54-DS2-Tool-Public-1.2.1\hw2001-analysis\hw2001_full.bin`;
const cslPath = process.env.CSL_0401_BIN
    ?? String.raw`C:\Users\kazuh\CSL_0401_Binary_Disassembly_Notes\Full 211323000401PD31_TERRA.bin`;
const maybe = existsSync(stockPath) ? it : it.skip;
const withCsl = existsSync(stockPath) && existsSync(cslPath) ? it : it.skip;

/** The session state byte the resident ProgramControl handler keeps: normal, calibration, program. */
const STATE = 0xffd00e;
const NORMAL = 0xc3;
const CALIBRATION = 0x3c;

const CAL = 0x8000;
const CAL_END = 0x10000;
const WINDOW = { master: 0x200000, slave: 0xa00000 } as const;
const BASE = { master: 0, slave: 0x80000 } as const;

type Rig = ReturnType<typeof firmwareRig>;

const stock = (): Uint8Array => new Uint8Array(readFileSync(stockPath));
const half = (full: Uint8Array, processor: Processor): Uint8Array =>
    full.slice(BASE[processor], BASE[processor] + 0x80000);
const counter = (rig: Rig) => inspectProgrammingCounter(rig.machine.flash.array.slice(0x4800, 0x4880));
const state = (rig: Rig): number => rig.machine.readByte(STATE);

/** A processor as a key-on leaves it: the session state restored from the counter's last word. */
function keyOn(flash: Uint8Array): Rig {
    const rig = firmwareRig(flash.slice());
    rig.call(0x2e0c);
    return rig;
}

/** The READ handler (cmd 0x06, 0x1F44), with the telegram the host's `readChunk` sends. */
function read(rig: Rig, ds2Address: number, count: number): { status: number; bytes: Uint8Array } {
    const data = buildReadTelegram(0, ds2Address, count);
    rig.machine.writeByte(0xffd007, 3);
    rig.writeLong(0xffd026, 0xffd200); rig.writeLong(0xffd02a, 0xffd300);
    for (let i = 0; i < count + 3; i++) rig.machine.writeByte(0xffd300 + i, 0xee);
    [0x12, data.length, ...data].forEach((value, i) => rig.machine.writeByte(0xffd200 + i, value));
    rig.call(0x1f44);
    return {
        status: rig.machine.readByte(0xffd302),
        bytes: Uint8Array.from({ length: count }, (_, i) => rig.machine.readByte(0xffd303 + i)),
    };
}

function readWindow(rig: Rig, processor: Processor): Uint8Array {
    const out = new Uint8Array(CAL_END - CAL);
    for (let at = 0; at < out.length; at += 122) {
        const count = Math.min(122, out.length - at);
        const reply = read(rig, WINDOW[processor] + at, count);
        expect(reply.status, `READ ${processor} 0x${at.toString(16)}`).toBe(0xa0);
        out.set(reply.bytes, at);
    }
    return out;
}

/**
 * A processor after a probe stage: the real erase, the real WRITEs of the staged sector, then the
 * real reset handler finding the magic and the probe loader running to its end.
 */
const probed = new Map<Processor, Uint8Array>();
async function afterProbe(full: Uint8Array, processor: Processor): Promise<Rig> {
    // The same every time, and the loader's rehearsal is millions of instructions: run it once.
    const cached = probed.get(processor);
    if (cached) return keyOn(cached);
    const probe = assemble(readFileSync('tools/loader/probe.s', 'utf8'));
    let rig = keyOn(half(full, processor));
    rig.control(6, 0xa02000);
    await withSimulatedEcu(async () => {
        const sector = buildProbeSector(processor, probe.bytes);
        for (let at = 0; at < sector.bytes.length; at += 122) {
            const chunk = sector.bytes.slice(at, at + 122);
            if (chunk.every((byte) => byte === 0xff)) continue;
            expect(rig.telegram(buildWriteTelegram(WINDOW[processor] + at, chunk))[6]).toBe(1);
        }
    });
    expect(sectorIsArmed(rig.machine.flash.array.slice(CAL, CAL_END))).toBe(true);
    rig = firmwareRig(rig.machine.flash.array.slice());
    rig.machine.applyResetInstruction();
    rig.cpu.a[7] = rig.machine.readWord(0) * 65536 + rig.machine.readWord(2);
    rig.cpu.pc = rig.machine.readWord(4) * 65536 + rig.machine.readWord(6);
    rig.run(() => rig.cpu.pc === CAL + probe.labels.get('done')!, 60_000_000);
    expect(rig.machine.watchdogFired).toBe(false);
    probed.set(processor, rig.machine.flash.array.slice());
    return keyOn(rig.machine.flash.array);
}

/** Send one processor its share of the host's restore plan: the erase, its window, Finish. */
async function sendRestore(rig: Rig, processor: Processor, backup: Uint8Array, beforeFinish?: () => void) {
    const replies = { erase: new Uint8Array(), writes: 0, finish: new Uint8Array() };
    await withSimulatedEcu(async () => {
        const plan = planFlash({ image: backup, windowKinds: ['calibration'] });
        for (const step of plan.steps) {
            if (step.kind === 'erase') replies.erase = rig.control(6, step.ds2Address!);
            if (step.kind === 'write' && (step.ds2Address! >>> 20) === (WINDOW[processor] >>> 20)) {
                const reply = rig.telegram(buildWriteTelegram(step.ds2Address!, step.data!));
                expect(reply[6], `WRITE ${processor} 0x${step.ds2Address!.toString(16)}`).toBe(1);
                replies.writes++;
            }
            if (step.kind === 'finish') {
                beforeFinish?.();
                replies.finish = rig.control(15, step.ds2Address!);
            }
        }
    });
    return replies;
}

/** Everything in a processor's flash that a restore must leave alone. */
function untouched(rig: Rig, before: Uint8Array): void {
    const flash = rig.machine.flash.array;
    for (const [start, end] of [[0, 0x4800], [0x4880, CAL], [CAL_END, 0x80000]] as const) {
        expect(Buffer.compare(Buffer.from(flash.subarray(start, end)), Buffer.from(before.subarray(start, end))),
            `flash 0x${start.toString(16)}-0x${end.toString(16)}`).toBe(0);
    }
    expect(rig.machine.flash.violations).toEqual([]);
    // 0xFF8022/23 are the board's interface to the other processor, which is not modelled.
    expect(rig.machine.violations.filter((v) => !(v.kind === 'unmapped-access'
        && [0xff8022, 0xff8023].includes(v.address)))).toEqual([]);
}

describe('the backup a restore is taken from, as the stock DME holds it', () => {
    maybe('is accepted as a source, and is what each processor holds', () => {
        const full = stock();
        expect(inspectRestoreSource(full).ok).toBe(true);
        for (const processor of ['master', 'slave'] as const) {
            const live = half(full, processor).slice(CAL, CAL_END);
            expect(classifyCalibration(live, live.slice(), processor)).toBe('backup');
        }
    });
});

describe.each(['master', 'slave'] as const)('a restore sent to the stock %s bootloader', (processor) => {
    maybe('after a probe stage the processor comes up in calibration mode, holding what the loader left', async () => {
        const full = stock();
        const rig = await afterProbe(full, processor);
        expect(state(rig)).toBe(CALIBRATION);
        const sector = rig.machine.flash.array.slice(CAL, CAL_END);
        expect(sectorIsArmed(sector)).toBe(false);
        expect(classifyCalibration(sector, half(full, processor).slice(CAL, CAL_END), processor)).toBe('leftover');
        expect(counter(rig).mode).toBe('calibration');
    }, 60_000);

    maybe('takes the erase, every WRITE and Finish, and holds the backup\'s calibration again', async () => {
        const full = stock();
        const original = half(full, processor);
        const rig = await afterProbe(full, processor);
        const entered = rig.machine.flash.array.slice();
        const startedWith = counter(rig);

        let readBack: Uint8Array | null = null;
        let stateAtReadBack = 0;
        let counterAtReadBack = startedWith;
        const replies = await sendRestore(rig, processor, full, () => {
            // What the host does between the last WRITE and Finish.
            readBack = readWindow(rig, processor);
            stateAtReadBack = state(rig);
            counterAtReadBack = counter(rig);
        });

        // The erase is in the mode the DME is already in: accepted, and no counter word.
        expect(replies.erase[0]).toBe(0xa0);
        if (processor === 'master') expect([...replies.erase]).toEqual([0xa0, 6, 0xa0, 0x20, 0, 0, 1]);
        expect(replies.writes).toBe(269);

        // Read back inside the data session, before Finish: served, and already the backup.
        expect(stateAtReadBack).toBe(CALIBRATION);
        expect(counterAtReadBack).toEqual(startedWith);
        expect(Buffer.compare(Buffer.from(readBack!), Buffer.from(original.subarray(CAL, CAL_END)))).toBe(0);

        // Finish: the master says the data is complete, and both leave calibration mode.
        if (processor === 'master') expect([...replies.finish]).toEqual([0xa0, 15, 0, 0, 0, 0, 1]);
        else expect(replies.finish[0]).toBe(0xa0);
        expect(state(rig)).toBe(NORMAL);

        expect(Buffer.compare(Buffer.from(rig.machine.flash.array.subarray(CAL, CAL_END)),
            Buffer.from(original.subarray(CAL, CAL_END)))).toBe(0);
        // One word, for leaving calibration mode.
        expect(counter(rig)).toEqual({
            used: startedWith.used + 1, remaining: startedWith.remaining - 1, mode: 'normal' });
        untouched(rig, entered);
        // And nothing but the counter differs from the DME before the conversion was begun.
        untouched(rig, original);
    }, 120_000);

    maybe('from normal mode it costs two words: one to enter calibration mode, one to leave it', async () => {
        const full = stock();
        const original = half(full, processor);
        // A calibration that is not the backup's, on a DME in normal mode.
        const flash = original.slice();
        flash[CAL + 0x100]! &= 0x0f;
        const rig = keyOn(flash);
        expect(state(rig)).toBe(NORMAL);
        const startedWith = counter(rig);

        await sendRestore(rig, processor, full);

        expect(state(rig)).toBe(NORMAL);
        expect(counter(rig)).toEqual({
            used: startedWith.used + 2, remaining: startedWith.remaining - 2, mode: 'normal' });
        expect(Buffer.compare(Buffer.from(rig.machine.flash.array.subarray(CAL, CAL_END)),
            Buffer.from(original.subarray(CAL, CAL_END)))).toBe(0);
        untouched(rig, original);
    }, 120_000);

    maybe('after the erase the host reads erased flash where the magic and the first bytes were', async () => {
        const full = stock();
        const rig = await afterProbe(full, processor);
        rig.control(6, 0xa02000);
        expect(rig.machine.flash.array.subarray(CAL, CAL_END).every((byte) => byte === 0xff)).toBe(true);
        expect([...read(rig, WINDOW[processor] + MAGIC_OFFSET, 4).bytes]).toEqual([0xff, 0xff, 0xff, 0xff]);
        expect([...read(rig, WINDOW[processor], 4).bytes]).toEqual([0xff, 0xff, 0xff, 0xff]);
        expect(state(rig)).toBe(CALIBRATION);
    }, 60_000);
});

/**
 * The state the app offers the restore in most often: the slave's bootloader already replaced, the
 * master's not. The master is then the stock one above. The slave is this.
 */
describe('a restore sent to a slave whose bootloader has already been replaced', () => {
    const run = async (sa0: Uint8Array) => {
        const full = stock();
        const original = half(full, 'slave');
        const flash = (await afterProbe(full, 'slave')).machine.flash.array.slice();
        flash.set(sa0, 0);
        const rig = keyOn(flash);
        expect(state(rig)).toBe(CALIBRATION);
        const startedWith = counter(rig);

        let readBack: Uint8Array | null = null;
        const replies = await sendRestore(rig, 'slave', full, () => { readBack = readWindow(rig, 'slave'); });

        expect(replies.erase[0]).toBe(0xa0);
        expect(replies.writes).toBe(269);
        expect(Buffer.compare(Buffer.from(readBack!), Buffer.from(original.subarray(CAL, CAL_END)))).toBe(0);
        expect(replies.finish[0]).toBe(0xa0);
        expect(state(rig)).toBe(NORMAL);
        expect(Buffer.compare(Buffer.from(rig.machine.flash.array.subarray(CAL, CAL_END)),
            Buffer.from(original.subarray(CAL, CAL_END)))).toBe(0);
        expect(counter(rig)).toEqual({
            used: startedWith.used + 1, remaining: startedWith.remaining - 1, mode: 'normal' });
        // The replaced bootloader, the service block and the program are as they were.
        untouched(rig, flash);
    };

    maybe('the bootloader this app writes takes the erase, every WRITE, the read-back and Finish', async () => {
        const replaced = patchToCsl(extractSa0(stock(), 'slave'), 'slave');
        expect(replaced.crc.valid).toBe(true);
        expect(Buffer.compare(Buffer.from(replaced.sa0), Buffer.from(extractSa0(stock(), 'slave')))).not.toBe(0);
        await run(replaced.sa0);
    }, 120_000);

    withCsl('and so does the bootloader a CSL DME left the factory with', async () => {
        await run(extractSa0(new Uint8Array(readFileSync(cslPath)), 'slave'));
    }, 120_000);
});

/**
 * Why the stage exists, and why it reads back before Finish.
 *
 * Finish on the master (0x22C0) closes a calibration session by one test: the long at calibration
 * offset 0x3FB0 must point at three agreeing copies of a reference, and that reference must agree
 * with the program's (0x2CDC, 0x2B9E, 0x2C2C). It does not read the rest of the calibration.
 */
describe('what the stock master\'s Finish goes by', () => {
    const FINISH_DATA_INCOMPLETE = [0xa0, 15, 0, 0, 0, 0, 15];

    maybe('with a loader\'s leavings in the calibration it refuses, stays in calibration mode and takes no word', async () => {
        const rig = await afterProbe(stock(), 'master');
        const before = counter(rig);
        expect([...rig.control(15)]).toEqual(FINISH_DATA_INCOMPLETE);
        expect(state(rig)).toBe(CALIBRATION);
        expect(counter(rig)).toEqual(before);
    }, 60_000);

    maybe('and the same with the calibration erased', async () => {
        const rig = await afterProbe(stock(), 'master');
        rig.control(6, 0xa02000);
        const before = counter(rig);
        expect([...rig.control(15)]).toEqual(FINISH_DATA_INCOMPLETE);
        expect(state(rig)).toBe(CALIBRATION);
        expect(counter(rig)).toEqual(before);
    }, 60_000);

    maybe('the slave closes its session whatever its calibration holds: the master is the one that decides', async () => {
        const rig = await afterProbe(stock(), 'slave');
        expect(rig.control(15)[0]).toBe(0xa0);
        expect(state(rig)).toBe(NORMAL);
    }, 60_000);

    maybe('it does not notice a wrong byte in the calibration - which is why the host reads back first', async () => {
        const full = stock();
        const wrong = full.slice();
        wrong[CAL + 0x100]! ^= 0x01;
        const rig = await afterProbe(full, 'master');
        const replies = await sendRestore(rig, 'master', wrong);
        expect([...replies.finish]).toEqual([0xa0, 15, 0, 0, 0, 0, 1]);
        expect(state(rig)).toBe(NORMAL);
        // The DME said "complete" over a calibration that is not the one it had.
        expect(rig.machine.flash.array[CAL + 0x100]).not.toBe(full[CAL + 0x100]);
    }, 120_000);

    withCsl('a calibration that belongs to another program is refused with 14, in calibration mode', async () => {
        const full = stock();
        const other = full.slice();
        other.set(new Uint8Array(readFileSync(cslPath)).subarray(CAL, CAL_END), CAL);
        const rig = await afterProbe(full, 'master');
        const before = counter(rig);
        const replies = await sendRestore(rig, 'master', other);
        expect([...replies.finish]).toEqual([0xa0, 15, 0, 0, 0, 0, 14]);
        expect(state(rig)).toBe(CALIBRATION);
        expect(counter(rig)).toEqual(before);
    }, 120_000);

    maybe('READ never looks at the session state: no code outside ProgramControl refers to it', () => {
        // Every absolute reference to 0xFFD00E in the bootloader, both processors.
        for (const processor of ['master', 'slave'] as const) {
            const sa0 = half(stock(), processor).subarray(0, 0x4000);
            const references: number[] = [];
            for (let at = 0; at + 4 <= sa0.length; at += 2) {
                if (sa0[at] === 0x00 && sa0[at + 1] === 0xff && sa0[at + 2] === 0xd0 && sa0[at + 3] === 0x0e) {
                    references.push(at);
                }
            }
            expect(references.length).toBeGreaterThan(0);
            // The init (0xFF0), the ProgramControl handler (0x216C-0x2893), the counter writer
            // (0x2D16-0x2E0B) and the key-on restore (0x2E0C). READ is 0x1F44-0x216B, its address
            // resolver 0x289C-0x2A2B and its copy routine 0x31B6: none of them is in the list.
            for (const at of references) {
                const inInit = at === 0xff0;
                const inControl = at >= 0x216c && at < 0x289c;
                const inCounter = at >= 0x2d16 && at < 0x2e20;
                expect(inInit || inControl || inCounter, `reference at 0x${at.toString(16)}`).toBe(true);
            }
        }
    });
});

/**
 * The simulated DME the host is tested against answers Finish by the first of the master's three
 * tests. Kept in step here, against the real one, so the simulator cannot drift back to closing a
 * session over a calibration that is not there.
 */
describe('the simulated DME agrees with the stock master about Finish', () => {
    const finish = Uint8Array.from([Command.ProgramControl, 0x0f, 0, 0, 0, 0]);
    const erase = Uint8Array.from([Command.ProgramControl, 0x06, 0xa0, 0x20, 0x00, 0]);

    maybe.each([
        ['erased', (image: Uint8Array) => { void image; }],
        ['holding a loader\'s leavings', (image: Uint8Array) => {
            for (let at = CAL; at < CAL + 0x400; at += 2) { image[at] = 0x4e; image[at + 1] = 0x71; }
        }],
    ] as const)('calibration %s: verify 15, still in calibration mode, no counter word', async (_name, leave) => {
        const image = practiceEcuImage();
        const dme = new PracticeDme(image);
        await withSimulatedEcu(async () => {
            expect(dme.respond(erase)[0]).toBe(0xa0);
            leave(image);
            const before = inspectProgrammingCounter(image.slice(0x4800, 0x4880));
            expect(before.mode).toBe('calibration');
            expect([...dme.respond(finish)]).toEqual([0xa0, 15, 0, 0, 0, 0, 15]);
            expect(inspectProgrammingCounter(image.slice(0x4800, 0x4880))).toEqual(before);
        });

        const rig = await afterProbe(stock(), 'master');
        expect([...rig.control(15)]).toEqual([0xa0, 15, 0, 0, 0, 0, 15]);
    }, 60_000);

    maybe('calibration written back: the session closes and one word is spent', async () => {
        const original = practiceEcuImage();
        const image = original.slice();
        const dme = new PracticeDme(image);
        await withSimulatedEcu(async () => {
            dme.respond(erase);
            image.set(original.subarray(CAL, CAL_END), CAL);
            const before = inspectProgrammingCounter(image.slice(0x4800, 0x4880));
            expect(dme.respond(finish)[0]).toBe(0xa0);
            expect(inspectProgrammingCounter(image.slice(0x4800, 0x4880))).toEqual({
                used: before.used + 1, remaining: before.remaining - 1, mode: 'normal' });
        });
    });
});
