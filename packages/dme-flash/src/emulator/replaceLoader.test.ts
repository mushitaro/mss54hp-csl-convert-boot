/**
 * The bootloader replacement, executed end to end on the emulator.
 *
 * This is the whole project in one test: an ECU that starts with the standard M3 bootloader
 * (21132300) is left holding the genuine CSL bootloader (21132500), byte for byte, with a valid
 * CRC - and nothing else in flash disturbed.
 *
 * The starting SA0 comes from a real-car standard M3 dump and the target SA0 from factory CSL
 * ECU dumps, so "before" and "after" are both bytes BMW shipped rather than anything constructed
 * for the test.
 *
 * The negative controls are the point. Every hazard identified in the analysis is injected here
 * and the loader is required to fail in the *survivable* direction: refusing before it erases,
 * or reporting failure rather than hanging, and never leaving an ECU armed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { assemble } from './asm68k';
import { crc16Arc } from '../paband';
import { Cpu32 } from './cpu32';
import { Machine } from './machine';
import { FLASH_LENGTH } from './flashAm29f400';
import {
    SA0_LENGTH, extractSa0, verifyBootloaderCrc, identifyBootloader,
    masterProgramNumbers, KNOWN_BOOTLOADER_CRC, diffOffsets,
} from '../bootloaderImage';

const STOCK_M3 = process.env.HW2001_BIN
    ?? String.raw`C:\Users\kazuh\MSS54-DS2-Tool-Public-1.2.1\hw2001-analysis\hw2001_full.bin`;
const CP_V1 = process.env.CP_V1_BIN
    ?? join(process.cwd(), 'data', '211325000401PD31_Community_Patch_v1.bin');

const haveBoth = existsSync(STOCK_M3) && existsSync(CP_V1);
const stockImage = existsSync(STOCK_M3) ? new Uint8Array(readFileSync(STOCK_M3)) : undefined;
const cslImage = existsSync(CP_V1) ? new Uint8Array(readFileSync(CP_V1)) : undefined;
const maybe = haveBoth ? it : it.skip;

import { firmwareRig } from './firmwareHarness';

const loader = assemble(readFileSync('tools/loader/replace.s', 'utf8'));

const SECTOR_BASE = 0x8000;
const IMAGE_OFFSET = 0x9000;
const MAGIC_OFFSET = 0xfffc;
const MAGIC = 0x5aa556c9;

interface Rig {
    cpu: Cpu32;
    machine: Machine;
    doneAddress: number;
    giveupAddress: number;
    /** VBR at the moment the first sector erase was confirmed, or undefined if none. */
    vbrAtErase: number | undefined;
    /** True once a sector erase of SA0 has been confirmed. */
    erasedSa0: boolean;
}

function stagedRig(options: {
    processor?: 'master' | 'slave';
    /** Leave the image region erased, as a mis-staged sector would be. */
    blankImage?: boolean;
    flashOptions?: ConstructorParameters<typeof Machine>[1];
    /** The ECU the loader finds itself in: a standard M3 (the default) or one already CSL. */
    resident?: 'standard-m3' | 'csl';
    /** Edit the staged loader, to stand in for a different loader or a different bug. */
    patch?: (bytes: Uint8Array) => void;
    /** A loader assembled from edited source, for a constant too slow to wait out. */
    assembled?: ReturnType<typeof assemble>;
} = {}): Rig {
    // Start from a real ECU: its own bootloader in SA0, its own service block.
    const processor = options.processor ?? 'master';
    const base = processor === 'master' ? 0 : FLASH_LENGTH;
    const source = options.resident === 'csl' ? cslImage! : stockImage!;
    const prepared = firmwareRig(source.slice(base, base + FLASH_LENGTH));
    prepared.machine.writeByte(0xffd00e, 0x3c);
    if (prepared.call(0x2d16) !== 1) throw new Error('fixture could not enter data mode');
    const flash = prepared.machine.flash.array.slice();

    // Stage the calibration sector: erased, loader, replacement image, magic last.
    const staged = Uint8Array.from((options.assembled ?? loader).bytes);
    options.patch?.(staged);
    flash.fill(0xff, SECTOR_BASE, SECTOR_BASE + 0x8000);
    flash.set(staged, SECTOR_BASE);
    if (!options.blankImage) flash.set(extractSa0(cslImage!, processor), IMAGE_OFFSET);
    const crc = crc16Arc(flash.subarray(IMAGE_OFFSET, IMAGE_OFFSET + SA0_LENGTH));
    flash.set([crc >>> 8, crc & 0xff, (crc >>> 8) ^ 0xff, (crc & 0xff) ^ 0xff], 0xd000);
    flash[MAGIC_OFFSET] = (MAGIC >>> 24) & 0xff;
    flash[MAGIC_OFFSET + 1] = (MAGIC >>> 16) & 0xff;
    flash[MAGIC_OFFSET + 2] = (MAGIC >>> 8) & 0xff;
    flash[MAGIC_OFFSET + 3] = MAGIC & 0xff;

    const machine = new Machine(flash, {
        programPolls: 1, erasePolls: 4, watchdogInstructions: 400, ...options.flashOptions,
    });
    machine.applyResetInstruction();

    const rig: Rig = {
        cpu: undefined as unknown as Cpu32, machine,
        doneAddress: SECTOR_BASE + loader.labels.get('done')!,
        giveupAddress: SECTOR_BASE + loader.labels.get('giveup')!,
        vbrAtErase: undefined, erasedSa0: false,
    };

    rig.cpu = new Cpu32({
        readWord: (a, f) => { machine.tick(); return machine.readWord(a, f); },
        readByte: (a, f) => machine.readByte(a, f),
        writeWord: (a, v) => {
            // The erase confirm cycle is 0x30 written to an address inside the sector.
            if ((v & 0xff) === 0x30 && (a >>> 0) < SA0_LENGTH && rig.vbrAtErase === undefined) {
                rig.vbrAtErase = rig.cpu.vbr;
                rig.erasedSa0 = true;
            }
            machine.writeWord(a, v);
        },
        writeByte: (a, v) => machine.writeByte(a, v),
    });
    rig.cpu.pc = SECTOR_BASE;
    rig.cpu.a[7] = 0;
    rig.cpu.vbr = 0;
    rig.cpu.sr = 0x2700;
    return rig;
}

/** Where the resident reset handler carries on when its magic test does not match. */
const RESIDENT_CONTINUES = 0x25c;
const RESIDENT_MAIN_LOOP = 0x320;
const HALT = loader.labels.get('HALTADDR')!;

/** The four ways the loader ends: finished, refused, handed over to the resident code, halted. */
function run(rig: Rig, maxInstructions = 4_000_000): 'done' | 'giveup' | 'handover' | 'halt' {
    const { cpu } = rig;
    cpu.run(() => cpu.pc === rig.doneAddress || cpu.pc === rig.giveupAddress
        || cpu.pc === RESIDENT_CONTINUES || cpu.pc === HALT, maxInstructions);
    if (cpu.pc === rig.doneAddress) return 'done';
    if (cpu.pc === RESIDENT_CONTINUES) return 'handover';
    return cpu.pc === HALT ? 'halt' : 'giveup';
}

/** Find an instruction's bytes in the loader and replace them with NOPs. */
function nopOut(bytes: Uint8Array, hex: string): void {
    const pattern = hex.match(/../g)!.map((b) => parseInt(b, 16));
    for (let i = 0; i + pattern.length <= bytes.length; i += 2) {
        if (pattern.every((b, j) => bytes[i + j] === b)) {
            for (let j = 0; j < pattern.length; j += 2) { bytes[i + j] = 0x4e; bytes[i + j + 1] = 0x71; }
            return;
        }
    }
    throw new Error(`instruction ${hex} is not in the loader`);
}

function magicAt(machine: Machine): number {
    const a = machine.flash.array;
    return (((a[MAGIC_OFFSET] ?? 0) << 24) | ((a[MAGIC_OFFSET + 1] ?? 0) << 16)
        | ((a[MAGIC_OFFSET + 2] ?? 0) << 8) | (a[MAGIC_OFFSET + 3] ?? 0)) >>> 0;
}

describe('the replacement loader, as a program', () => {
    it('starts with a byte neither processor refuses', () => {
        expect(loader.bytes[0]).toBe(0x46);
    });

    it('fits in the space reserved before the staged image', () => {
        expect(loader.bytes.length).toBeLessThanOrEqual(IMAGE_OFFSET - SECTOR_BASE);
    });

    it('contains no RESET instruction: it leaves by watchdog', () => {
        for (let i = 0; i < loader.bytes.length; i += 2) {
            const word = ((loader.bytes[i] ?? 0) << 8) | (loader.bytes[i + 1] ?? 0);
            expect(word, `word at ${i}`).not.toBe(0x4e70);
        }
    });

    it('copies both flash routines whole, with the single-word entry inside the block', () => {
        const l = loader.labels;
        expect(l.get('erase_stub')!).toBeGreaterThan(l.get('ramcode')!);
        expect(l.get('prog_stub')!).toBeGreaterThan(l.get('erase_stub')!);
        expect(l.get('prog_one')!).toBeGreaterThan(l.get('prog_stub')!);
        expect(l.get('prog_one')!).toBeLessThan(l.get('ramcode_end')!);
        // Everything that runs while the device is busy, and the vector trampoline, in one block
        // that fits between the stack and the vector table's end.
        expect(l.get('ramcode_end')! - l.get('ramcode')!).toBeLessThanOrEqual(0x400);
    });
});

describe('replacing a standard M3 bootloader with the genuine CSL one', () => {
    maybe('starts from a real standard M3 bootloader', () => {
        const rig = stagedRig();
        const before = rig.machine.flash.array.slice(0, SA0_LENGTH);
        expect(identifyBootloader(before, 'master')).toBe('standard-m3');
        expect(verifyBootloaderCrc(before, 'master').stored).toBe(KNOWN_BOOTLOADER_CRC.standardM3.master);
        expect(masterProgramNumbers(before)).toEqual(['21132300', '21132300', '21132300']);
    });

    maybe('leaves the genuine CSL bootloader in place, byte for byte', () => {
        const rig = stagedRig();
        expect(run(rig)).toBe('done');

        const after = rig.machine.flash.array.slice(0, SA0_LENGTH);
        const expected = extractSa0(cslImage!, 'master');
        expect(diffOffsets(after, expected)).toEqual([]);
    });

    maybe('and that bootloader identifies as CSL, with a CRC that validates', () => {
        const rig = stagedRig();
        run(rig);
        const after = rig.machine.flash.array.slice(0, SA0_LENGTH);
        expect(identifyBootloader(after, 'master')).toBe('csl');
        expect(verifyBootloaderCrc(after, 'master').valid).toBe(true);
        expect(verifyBootloaderCrc(after, 'master').stored).toBe(KNOWN_BOOTLOADER_CRC.csl.master);
        expect(masterProgramNumbers(after)).toEqual(['21132500', '21132500', '21132500']);
    });

    maybe('disarms the ECU, so the next reset boots the new bootloader', () => {
        const rig = stagedRig();
        expect(magicAt(rig.machine)).toBe(MAGIC);
        run(rig);
        expect(magicAt(rig.machine)).toBe(0);
    });

    maybe('clears the magic BEFORE it erases anything', () => {
        // Ordering is the difference between a recoverable failure and a brick.
        const rig = stagedRig();
        let magicClearedFirst = false;
        const machine = rig.machine;
        const original = machine.writeWord.bind(machine);
        // Watch the array rather than the bus: the program completes asynchronously.
        rig.cpu.run(() => {
            if (!magicClearedFirst && magicAt(machine) === 0) magicClearedFirst = true;
            return rig.erasedSa0 || rig.cpu.pc === rig.doneAddress || rig.cpu.pc === rig.giveupAddress;
        }, 4_000_000);
        void original;
        expect(rig.erasedSa0).toBe(true);
        expect(magicClearedFirst).toBe(true);
    });

    maybe('moves VBR into RAM before erasing the sector holding the vector table', () => {
        const rig = stagedRig();
        run(rig);
        expect(rig.erasedSa0).toBe(true);
        // The vectors live at address 0, inside SA0. Erasing with VBR still 0 means any
        // exception afterwards takes a double bus fault and the ECU is gone.
        expect(rig.vbrAtErase).toBe(0x00ffe000);
        expect(rig.cpu.vbr).toBe(0x00ffe000);
    });

    maybe('records no violation of any kind', () => {
        const rig = stagedRig();
        run(rig);
        expect(rig.machine.flash.violations).toEqual([]);
        expect(rig.machine.violations).toEqual([]);
    });

    maybe('never fetches an instruction from flash while the device is busy', () => {
        const rig = stagedRig();
        run(rig);
        expect(rig.machine.flash.violations.filter((v) => v.kind === 'fetch-while-busy')).toEqual([]);
    });

    maybe('services the watchdog throughout a 16 KiB program', () => {
        const rig = stagedRig();
        run(rig);
        expect(rig.machine.watchdogFired).toBe(false);
    });

    /**
     * The whole replacement, interpreted instruction by instruction: erase, 16 KiB of programming
     * with DQ7/DQ5 polling on every word, then a full read-back. It measures ~4.7 s on an idle
     * machine, which is under vitest's 5 s default only by luck - it timed out the moment the
     * machine had anything else running. The timeout is raised here rather than globally: this test
     * is slow for a reason nobody else in the suite shares, and a global raise would let a
     * genuinely hung test sit for half a minute.
     */
    maybe('changes only SA0, magic and the two counter words', () => {
        const rig = stagedRig();
        const before = Uint8Array.from(rig.machine.flash.array);
        before.set([0, 0, 255, 0], 0x4808);
        run(rig);
        const after = rig.machine.flash.array;
        for (let i = SA0_LENGTH; i < FLASH_LENGTH; i++) {
            if (i >= MAGIC_OFFSET && i < MAGIC_OFFSET + 4) continue;
            expect(after[i], `offset 0x${i.toString(16)}`).toBe(before[i]);
        }
    }, 30_000);

    maybe('preserves all service bytes except the exact program-mode handoff', () => {
        // SA1 and SA2 hold car-specific data that no distributable image contains. Losing them
        // is unrecoverable from anything but this car's own backup.
        const rig = stagedRig();
        const expected = rig.machine.flash.array.slice(0x4000, 0x8000);
        expected.set([0, 0, 255, 0], 0x808);
        expect(run(rig)).toBe('done');
        expect(rig.machine.flash.array.subarray(0x4000, 0x8000)).toEqual(expected);
    });
});

describe('negative controls', () => {
    maybe.each([0x480a, 0x4808])('counter commit fault at %i leaves verified SA0 and never reports done', stuckByteOffset => {
        const rig = stagedRig({ flashOptions: { stuckByteOffset } });
        expect(run(rig)).toBe('giveup');
        expect(rig.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(extractSa0(cslImage!, 'master'));
        expect(rig.machine.readWord(0x4808)).toBe(0x00ff);
        expect(rig.machine.readWord(0x480a)).toBe(stuckByteOffset === 0x480a ? 0xffff : 0xff00);
        expect(magicAt(rig.machine)).toBe(0);
    });
    maybe('validates every counter position before erasing and preserves exact service bytes', () => {
        for (let used = 1; used <= 64; used++) {
            const rig = stagedRig(); const bytes = rig.machine.flash.array;
            bytes.fill(255, 0x4800, 0x4880); bytes.fill(0, 0x4800, 0x4800 + used * 2);
            bytes.set([0, 255], 0x4800 + used * 2 - 2);
            const expected = bytes.slice(0x4000, 0x8000);
            if (used <= 55) expected.set([0, 0, 255, 0], 0x800 + used * 2 - 2);
            expect(run(rig), `used=${used}`).toBe(used <= 55 ? 'done' : 'giveup');
            expect(rig.erasedSa0).toBe(used <= 55);
            expect(Buffer.compare(Buffer.from(bytes.subarray(0x4000, 0x8000)), Buffer.from(expected))).toBe(0);
            expect(rig.machine.watchdogFired).toBe(false);
            expect(rig.machine.flash.violations).toEqual([]);
        }
    }, 30000);
    maybe.each([0, 0xff00, 0xf500, 0x00f5, 0x1234])('refuses unexpected marker %i before SA0 erase', marker => {
        const rig = stagedRig(); rig.machine.flash.array.set([marker >>> 8, marker & 255], 0x4808);
        expect(run(rig)).toBe('giveup'); expect(rig.erasedSa0).toBe(false);
    });
    it('neither step clearing 00FF can partially program the special boot marker 00F5', () => {
        for (const [before, target] of [[0xff, 0x0f], [0x0f, 0]]) {
            for (let partial = 0; partial <= 255; partial++) {
                if ((partial & before!) !== partial || (partial & target!) !== target) continue;
                expect(partial).not.toBe(0xf5);
                expect(partial).not.toBe(0xf500);
            }
        }
    });
    maybe.each([1, 2, 3, 4, 5, 16, 4099, 8194, 8195, 8196, 8197, 8198])(
        'models loss of power during embedded operation %s without claiming recovery', cut => {
            const rig = stagedRig({ flashOptions: { programPolls: 3, erasePolls: 4 } });
            const before = rig.machine.flash.array.slice(0, SA0_LENGTH);
            let operations = 0;
            let wasBusy = false;
            rig.cpu.run(() => {
                const busy = rig.machine.flash.busy;
                if (busy && !wasBusy) operations++;
                wasBusy = busy;
                return busy && operations === cut;
            });
            const atCut = rig.machine.flash.array.slice();
            rig.machine.flash.powerCycle();
            expect(rig.cpu.pc).not.toBe(rig.doneAddress);
            expect(rig.machine.flash.busy).toBe(false);
            expect(rig.machine.flash.array).toEqual(atCut);
            if (cut <= 3) {
                // This model commits atomically at polling completion. Real brownout can
                // partially erase/program; this assertion is only its pre-commit bound.
                expect(atCut.slice(0, SA0_LENGTH)).toEqual(before);
            } else if (cut < 8196) {
                expect(magicAt(rig.machine)).toBe(0);
                expect(atCut.slice(0, SA0_LENGTH)).not.toEqual(extractSa0(cslImage!, 'master'));
                // A cut after erase is a demonstrated unrecoverable window, not a pass
                // for automatic recovery. Neither reset nor the host repairs these bytes.
            } else {
                expect(atCut.slice(0, SA0_LENGTH)).toEqual(extractSa0(cslImage!, 'master'));
                expect(magicAt(rig.machine)).toBe(0);
                expect([0x00ff, 0x000f]).toContain((atCut[0x4808]! << 8) | atCut[0x4809]!);
            }
        });

    maybe('actually stops servicing the watchdog after success; reset retains the new SA0', () => {
        const rig = stagedRig();
        expect(run(rig)).toBe('done');
        expect(rig.machine.watchdogFired).toBe(false);
        rig.cpu.run(() => rig.machine.watchdogFired, 1000);
        const reboot = new Machine(rig.machine.flash.array.slice());
        expect(reboot.flash.array.slice(0, SA0_LENGTH)).toEqual(extractSa0(cslImage!, 'master'));
        expect(magicAt(reboot)).toBe(0);
        expect(reboot.readWord(4) * 65536 + reboot.readWord(6)).toBe(0x200);
        // Full real-AIF application/peripheral boot is tracked by resetHandler.test.ts.
    });
    maybe.each([0x9100, 0xa200, 0xcfe8, 0xcfff, 0xd000, 0xd002])(
        'refuses corruption at CPU 0x%s before the first SA0 erase', address => {
            const rig = stagedRig();
            const before = rig.machine.flash.array.slice(0, SA0_LENGTH);
            rig.machine.flash.array[address]! ^= 1;
            expect(run(rig)).toBe('giveup');
            expect(rig.erasedSa0).toBe(false);
            expect(rig.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(before);
            expect(magicAt(rig.machine)).toBe(0);
        });

    maybe('checks the complete slave image, including the tail outside its BMW CRC', () => {
        const valid = stagedRig({ processor: 'slave' });
        expect(run(valid)).toBe('done');
        expect(valid.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(extractSa0(cslImage!, 'slave'));
        const damaged = stagedRig({ processor: 'slave' });
        damaged.machine.flash.array[0xcff0]! ^= 1;
        expect(run(damaged)).toBe('giveup');
        expect(damaged.erasedSa0).toBe(false);
    });
    maybe('refuses to erase when the staged image is blank, and stays bootable', () => {
        const rig = stagedRig({ blankImage: true });
        expect(run(rig)).toBe('giveup');

        // It must not have touched the bootloader...
        expect(rig.erasedSa0).toBe(false);
        expect(diffOffsets(rig.machine.flash.array.slice(0, SA0_LENGTH), extractSa0(stockImage!, 'master')))
            .toEqual([]);
        // ...and it must have disarmed itself, so the ECU boots normally rather than re-entering
        // this loader on every power-up.
        expect(magicAt(rig.machine)).toBe(0);
    });

    maybe('gives up rather than hanging when a cell will not program', () => {
        const rig = stagedRig({ flashOptions: { stuckByteOffset: 0x1000 } });
        expect(run(rig)).toBe('giveup');
        expect(magicAt(rig.machine)).toBe(0);
    });

    maybe('gives up rather than hanging when the sector will not erase', () => {
        const rig = stagedRig({ flashOptions: { erasePolls: Number.MAX_SAFE_INTEGER } });
        expect(run(rig)).toBe('giveup');
    });

    maybe('a loader that skipped the VBR move would be running with vectors in erased flash', () => {
        // Not a failure of this loader - a demonstration that the assertion above has teeth.
        // Patch out the `movec a0,vbr` (4E7B 8801) and confirm VBR is still 0 at the erase.
        const rig = stagedRig();
        const bytes = rig.machine.flash.array;
        for (let i = SECTOR_BASE; i < SECTOR_BASE + loader.bytes.length - 4; i += 2) {
            if (bytes[i] === 0x4e && bytes[i + 1] === 0x7b && bytes[i + 2] === 0x88 && bytes[i + 3] === 0x01) {
                bytes[i] = 0x4e; bytes[i + 1] = 0x71;      // NOP
                bytes[i + 2] = 0x4e; bytes[i + 3] = 0x71;  // NOP
            }
        }
        run(rig);
        expect(rig.erasedSa0).toBe(true);
        expect(rig.vbrAtErase).toBe(0);   // the hazard the real loader avoids
    });
});

describe.each(['standard-m3', 'csl'] as const)(
    'when the loader cannot disarm an ECU whose bootloader is %s, it hands over instead of looping', (resident) => {
        // The first time this loader runs in a car, the bootloader around it is the standard M3
        // one; on a repeat it is the CSL one. The way out has to recognise both.
        const quiet = { watchdogInstructions: 5_000_000 };

        maybe.each(['master', 'slave'] as const)('%s: a magic cell that refuses to program ends in the resident bootloader', (processor) => {
            const rig = stagedRig({ processor, resident, flashOptions: { ...quiet, stuckByteOffset: MAGIC_OFFSET } });
            const sa0 = rig.machine.flash.array.slice(0, SA0_LENGTH);

            expect(run(rig)).toBe('handover');
            expect(rig.erasedSa0).toBe(false);
            expect(rig.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(sa0);
            expect(magicAt(rig.machine)).toBe(MAGIC);      // still armed, and the host can read that
            expect(rig.cpu.vbr).toBe(0);
            expect(rig.cpu.a[3]).toBe(processor === 'master' ? 0x3ffc : 0x3fe0);
            expect(rig.machine.csorbt).toBe(0x7b70);
            expect(rig.machine.csor0).toBe(0);

            // And the resident code then reaches its command loop, on the bytes of a real ECU.
            rig.cpu.run(() => rig.cpu.pc === RESIDENT_MAIN_LOOP, 200_000);
            expect(rig.cpu.pc).toBe(RESIDENT_MAIN_LOOP);
            expect(rig.machine.readByte(0xffe50c)).toBe(1);
            expect(rig.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(sa0);
        });

        maybe('writes that never reach the flash end the same way, with nothing erased', () => {
            // CS0 never enabled: the board fault the earlier loader had by construction.
            const rig = stagedRig({ resident, flashOptions: quiet, patch: (bytes) => nopOut(bytes, '33fc70f000fffa4e') });
            const before = rig.machine.flash.array.slice();
            expect(run(rig)).toBe('handover');
            expect(rig.machine.flash.array).toEqual(before);
            expect(rig.machine.violations.some((v) => v.kind === 'flash-write-blocked')).toBe(true);
        });

        maybe('an exception before the magic is gone ends the same way', () => {
            const rig = stagedRig({ resident, flashOptions: quiet });
            const before = rig.machine.flash.array.slice();
            // Level 7 autovector: the one interrupt SR = $2700 does not mask.
            rig.cpu.run(() => rig.cpu.vbr !== 0, 100_000);
            for (let i = 0; i < 8; i++) rig.cpu.step();
            expect(magicAt(rig.machine)).toBe(MAGIC);
            rig.cpu.raiseException(31);
            expect(run(rig)).toBe('handover');
            expect(rig.machine.flash.array).toEqual(before);
        });

        maybe('it will not jump into resident code it was not written against', () => {
            const rig = stagedRig({ resident, flashOptions: { ...quiet, stuckByteOffset: MAGIC_OFFSET } });
            rig.machine.flash.array[0x25d]! ^= 0x01;
            expect(run(rig)).toBe('giveup');
            expect(rig.erasedSa0).toBe(false);
        });
    });

describe('exceptions once the ECU is disarmed', () => {
    maybe('before the erase: halt, watchdog, and the old bootloader is still there', () => {
        const rig = stagedRig();
        const sa0 = rig.machine.flash.array.slice(0, SA0_LENGTH);
        rig.cpu.run(() => magicAt(rig.machine) === 0 && !rig.machine.flash.busy, 200_000);
        for (let i = 0; i < 40; i++) rig.cpu.step();        // past the read-back and the retarget
        expect(rig.erasedSa0).toBe(false);
        rig.cpu.raiseException(31);
        expect(run(rig)).toBe('halt');
        expect(rig.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(sa0);
        expect(magicAt(rig.machine)).toBe(0);
        // Nothing services the watchdog from the halt.
        rig.cpu.run(() => rig.machine.watchdogFired, 5000);
        expect(rig.machine.watchdogFired).toBe(true);
    });

    maybe('during the rewrite: halt, not a second erase on registers nobody can vouch for', () => {
        // This is the window no software closes. What the loader must not do is make it worse:
        // it does not run on, and it does not hand over to a bootloader that is half written.
        const rig = stagedRig();
        rig.cpu.run(() => rig.erasedSa0 && !rig.machine.flash.busy
            && rig.machine.flash.array[0x1000] !== 0xff, 2_000_000);
        const partly = rig.machine.flash.array.slice(0, SA0_LENGTH);
        rig.cpu.raiseException(2);
        expect(run(rig)).toBe('halt');
        expect(rig.cpu.pc).not.toBe(RESIDENT_CONTINUES);
        expect(rig.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(partly);
    });
});

describe('the loader does not depend on the state it is handed', () => {
    maybe('everything the resident init programs already programmed, watchdog control already spent', () => {
        const rig = stagedRig();
        rig.machine.enterAsResidentInitLeavesIt();
        expect(run(rig)).toBe('done');
        expect(rig.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(extractSa0(cslImage!, 'master'));
        expect(rig.machine.violations).toEqual([]);
    });

    maybe('a board that straps the CS0 pin as bus request at reset', () => {
        const rig = stagedRig({ flashOptions: { resetCspar0: 0x3ff7 } });
        expect(run(rig)).toBe('done');
        expect(rig.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(extractSa0(cslImage!, 'master'));
    });

    maybe.each([
        ['the CS0 pin function', '33fc2fff00fffa44', 0x3ff7],
        ['the CS0 block', '33fc000600fffa4c', 0x3fff],
        ['CSBOOT made read-only', '33fc68f000fffa4a', 0x3fff],
        ['CS0 enabled for writes', '33fc70f000fffa4e', 0x3fff],
    ] as const)('and without %s nothing is erased: it hands over', (_what, instruction, strap) => {
        const rig = stagedRig({
            flashOptions: { resetCspar0: strap, watchdogInstructions: 5_000_000 },
            patch: (bytes) => nopOut(bytes, instruction),
        });
        const before = rig.machine.flash.array.slice();
        expect(run(rig)).toBe('handover');
        expect(rig.machine.flash.array).toEqual(before);
    });
});

describe('a flash device that never answers', () => {
    const source = readFileSync('tools/loader/replace.s', 'utf8');

    it('is waited on for as long as the timing analysis assumed, and no longer', () => {
        // The bounds the estimates in docs/bootloader-replacement.md are built on. A word
        // programs in microseconds and a sector erases in about a second; these are more than a
        // second and more than a minute of polling at the reset clock.
        expect(loader.labels.get('PROGPOLLS')).toBe(0x00010000);
        expect(loader.labels.get('ERASEPOLLS')).toBe(0x00800000);
    });

    maybe('an erase that never finishes and never reports is given up on, attempt by attempt', () => {
        // No DQ5, no DQ7: the device is simply silent. Writes are cut off once the magic is gone
        // (CS0 parked again) and the word being polled has DQ7 and DQ5 clear, so the poll has
        // nothing to end on but its own bound - shortened here, in source, to keep the test short.
        const silent = (assembled: ReturnType<typeof assemble>): Rig => {
            const rig = stagedRig({ assembled, flashOptions: { watchdogInstructions: 400 } });
            rig.machine.flash.array.set([0x00, 0x00], 0);     // DQ7 = 0, DQ5 = 0 at the polled word
            rig.cpu.run(() => magicAt(rig.machine) === 0 && !rig.machine.flash.busy, 200_000);
            for (let i = 0; i < 40; i++) rig.cpu.step();
            rig.machine.csor0 = 0x6030;                        // from here no write strobes
            return rig;
        };
        const quick = assemble(source.replace(/^ERASEPOLLS\s+equ\s+\S+/m, 'ERASEPOLLS  equ     $00000400'));
        expect(quick.bytes.length).toBe(loader.bytes.length);
        const rig = silent(quick);
        const sa0 = rig.machine.flash.array.slice(0, SA0_LENGTH);
        expect(run(rig, 2_000_000)).toBe('giveup');
        expect(rig.machine.watchdogFired).toBe(false);         // serviced inside the poll throughout
        expect(rig.machine.flash.array.slice(0, SA0_LENGTH)).toEqual(sa0);

        // That it was the bound that ended it: with the shipped one, the same ECU is still in its
        // first poll two million instructions later - and still servicing the watchdog.
        const patient = silent(loader);
        expect(() => run(patient, 2_000_000)).toThrow(/budget/);
        expect(patient.machine.watchdogFired).toBe(false);
    });
});
