/**
 * The probe loader, run on the emulator from the exact state the ECU hands it.
 *
 * This is the offline gate the plan requires before anything is ever armed on real hardware.
 * The probe is the first code that would ever run inside a customer's DME, and the property it
 * has to have is narrow and absolute: **from a power-on reset, through the resident reset handler
 * and using nothing it has not set up itself, it must clear the magic - and if it cannot, it must
 * leave an ECU that still answers DS2.**
 *
 * "Fail in a way that leaves the ECU bootable" used to be read here as "leave the magic intact".
 * That is backwards. An intact magic is what makes the reset handler run the loader again, so a
 * loader that fails and resets is entered forever with nothing able to reach it. The only failure
 * that leaves the ECU reachable is one that hands over to the resident bootloader, and that is
 * what these tests now require.
 *
 * The negative controls matter as much as the positive ones. A harness that only shows the good
 * path proves nothing about whether it would have noticed the bad one, so each hazard is injected
 * here and the run is required to end where it should.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { assemble } from './asm68k';
import { Cpu32 } from './cpu32';
import { Machine, SIM } from './machine';
import { FLASH_LENGTH } from './flashAm29f400';

const IMAGE = process.env.CSL_0401_BIN
    ?? String.raw`C:\Users\kazuh\CSL_0401_Binary_Disassembly_Notes\Full 211323000401PD31_TERRA.bin`;

const haveImage = existsSync(IMAGE);
const full = haveImage ? new Uint8Array(readFileSync(IMAGE)) : undefined;
const half = (processor: Processor): Uint8Array =>
    full!.slice(processor === 'master' ? 0 : FLASH_LENGTH, processor === 'master' ? FLASH_LENGTH : 2 * FLASH_LENGTH);
const maybe = haveImage ? it : it.skip;
const describeBoth = haveImage ? describe.each(['master', 'slave'] as const) : describe.skip.each(['master', 'slave'] as const);

type Processor = 'master' | 'slave';

const SECTOR_BASE = 0x8000;          // SA3, the calibration sector - where the loader is staged
const MAGIC_OFFSET = 0xfffc;         // last four bytes of SA3
const MAGIC = 0x5aa556c9;
const PROGRESS_OFFSET = 0xffc0;      // sixteen words, one cleared per rehearsal pass
const PASSES = 16;
/** Where the resident reset handler carries on when its magic test does not match. */
const RESIDENT_CONTINUES = 0x25c;
const RESIDENT_MAIN_LOOP = 0x320;

const probeSource = readFileSync('tools/loader/probe.s', 'utf8');
const replaceSource = readFileSync('tools/loader/replace.s', 'utf8');
const probe = assemble(probeSource);
const replace = assemble(replaceSource);

type End = 'done' | 'failed' | 'handover' | 'halt';

interface Rig {
    cpu: Cpu32;
    machine: Machine;
    /** True once execution has reached 0x8000. */
    entered: boolean;
    /** Called before every instruction, for injecting a fault at a chosen moment. */
    before?: (rig: Rig) => void;
}

/**
 * A DME whose calibration sector holds the probe and the magic, at a power-on reset.
 *
 * The programming counter is in the state a DS2 calibration erase leaves it - the only state in
 * which the reset handler reaches its magic test - so a run can start from the reset vector and go
 * through the resident code, 0x1BDE and its RESET instruction included, rather than being dropped
 * at 0x8000 in a state somebody assumed.
 */
function armedRig(options: {
    processor?: Processor;
    skipMagic?: boolean;
    /** Edit the staged loader, to stand in for a different loader or a different bug. */
    patch?: (loader: Uint8Array) => void;
    /** Edit the whole image after staging. */
    patchImage?: (image: Uint8Array) => void;
    machine?: ConstructorParameters<typeof Machine>[1];
} = {}): Rig {
    const image = half(options.processor ?? 'master');
    image.fill(0xff, 0x4800, 0x4880);
    image.fill(0x00, 0x4800, 0x4808);
    image.set([0x00, 0xff], 0x4808);

    // Stage the sector: erased, then loader at its base, then the magic at the very end.
    const loader = Uint8Array.from(probe.bytes);
    options.patch?.(loader);
    image.fill(0xff, SECTOR_BASE, SECTOR_BASE + 0x8000);
    image.set(loader, SECTOR_BASE);
    if (!options.skipMagic) {
        image.set([MAGIC >>> 24, (MAGIC >>> 16) & 0xff, (MAGIC >>> 8) & 0xff, MAGIC & 0xff], MAGIC_OFFSET);
    }
    options.patchImage?.(image);

    const machine = new Machine(image, { programPolls: 3, watchdogInstructions: 100_000, ...options.machine });
    machine.applyResetInstruction();
    const cpu = new Cpu32(machine);
    // What the CPU does at reset: SSP and PC from the first two longwords, everything masked.
    cpu.a[7] = ((machine.readWord(0) << 16) | machine.readWord(2)) >>> 0;
    cpu.pc = ((machine.readWord(4) << 16) | machine.readWord(6)) >>> 0;
    cpu.vbr = 0;
    cpu.sr = 0x2700;
    return { cpu, machine, entered: false };
}

/** Start at 0x8000 instead, for the cases the reset handler would never send here. */
function enterDirectly(rig: Rig): Rig {
    rig.cpu.pc = SECTOR_BASE;
    rig.cpu.a[7] = 0;
    return rig;
}

const label = (name: string): number => SECTOR_BASE + probe.labels.get(name)!;
const HALT = probe.labels.get('HALTADDR')!;

/** Run until the loader ends one of the four ways it can. */
function run(rig: Rig, maxInstructions = 12_000_000): End {
    const { cpu, machine } = rig;
    for (let i = 0; i < maxInstructions; i++) {
        if (cpu.pc === SECTOR_BASE) rig.entered = true;
        if (rig.entered) {
            if (cpu.pc === label('done')) return 'done';
            if (cpu.pc === label('failed')) return 'failed';
            if (cpu.pc === RESIDENT_CONTINUES) return 'handover';
            if (cpu.pc === HALT) return 'halt';
        }
        rig.before?.(rig);
        const resets = cpu.resetExecuted;
        cpu.step();
        machine.tick();
        if (cpu.resetExecuted !== resets) machine.applyResetInstruction();
    }
    throw new Error(`instruction limit at ${cpu.pc.toString(16)}`);
}

function magicAt(machine: Machine): number {
    const a = machine.flash.array;
    return (((a[MAGIC_OFFSET] ?? 0) << 24) | ((a[MAGIC_OFFSET + 1] ?? 0) << 16)
        | ((a[MAGIC_OFFSET + 2] ?? 0) << 8) | (a[MAGIC_OFFSET + 3] ?? 0)) >>> 0;
}

/** How many rehearsal passes left their mark, counted the way the host counts them. */
function passesMarked(machine: Machine): number {
    const a = machine.flash.array;
    let n = 0;
    while (n < PASSES && a[PROGRESS_OFFSET + 2 * n] === 0 && a[PROGRESS_OFFSET + 2 * n + 1] === 0) n++;
    return n;
}

/** Find an instruction's bytes in the loader and replace them with NOPs. */
function nopOut(loader: Uint8Array, hex: string): void {
    const pattern = hex.match(/../g)!.map((b) => parseInt(b, 16));
    for (let i = 0; i + pattern.length <= loader.length; i += 2) {
        if (pattern.every((b, j) => loader[i + j] === b)) {
            for (let j = 0; j < pattern.length; j += 2) { loader[i + j] = 0x4e; loader[i + j + 1] = 0x71; }
            return;
        }
    }
    throw new Error(`instruction ${hex} is not in the loader`);
}

const hex = (bytes: Uint8Array, from: number, length: number): string =>
    [...bytes.subarray(from, from + length)].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * The machine setup both loaders run, as (resident address, length) in the order they run it.
 *
 * Each is an instruction the resident bootloader itself executes: the reset code (0x276-0x2AE),
 * its pin and chip-select init (0x3F0-0x48E), and its flash dispatcher (0x31E4, 0x31EC).
 */
const SETUP_FROM_RESIDENT: readonly (readonly [number, number, string])[] = [
    [0x276, 8, 'SYPCR'],
    [0x3f0, 8, 'CSPAR0'], [0x3f8, 8, 'CSPAR1'], [0x410, 8, 'CSBAR0'],
    [0x460, 8, 'PORTC'], [0x468, 8, 'PORTE0'], [0x470, 8, 'DDRE'], [0x478, 6, 'PEPAR'],
    [0x47e, 8, 'PORTF0'], [0x486, 8, 'DDRF'], [0x48e, 6, 'PFPAR'],
    [0x31e4, 8, 'CSORBT for flash work'], [0x31ec, 8, 'CSOR0 for flash work'],
    [0x2a4, 10, 'RAMBAH:RAMBAL'], [0x2ae, 6, 'RAMMCR'],
];
const SETUP_BEGINS = 4;      // after move.w #$2700,sr
const SETUP_LENGTH = SETUP_FROM_RESIDENT.reduce((n, [, length]) => n + length, 0);

describe('the probe loader, as a program', () => {
    it('starts with a byte neither processor refuses', () => {
        // Both the reset path and cmd 0x34 reject 0x01 on the master and 0x02 on the slave,
        // so that a genuine calibration is never executed. MOVE to SR is 0x46.
        expect(probe.bytes[0]).toBe(0x46);
    });

    it('fits in the space before a staged bootloader image would begin', () => {
        expect(probe.bytes.length).toBeLessThanOrEqual(0x1000);
        expect(probe.bytes.length % 2).toBe(0);
    });

    it('contains no RESET instruction: it leaves by watchdog or by handing over', () => {
        for (let i = 0; i < probe.bytes.length; i += 2) {
            const word = ((probe.bytes[i] ?? 0) << 8) | (probe.bytes[i + 1] ?? 0);
            expect(word, `word at ${i}`).not.toBe(0x4e70);
        }
    });

    it('keeps its marks clear of the magic and inside the sector', () => {
        expect(probe.labels.get('PROGRESS')).toBe(PROGRESS_OFFSET);
        expect(probe.labels.get('PASSES')).toBe(PASSES);
        expect(PROGRESS_OFFSET + 2 * PASSES).toBeLessThanOrEqual(MAGIC_OFFSET);
    });

    maybe.each(['master', 'slave'] as const)('sets the machine up with the %s bootloader\'s own instructions', (processor) => {
        // Not "the same values": the same bytes, taken from the image. A typo in an address or a
        // value here is a loader that programs the wrong register on the one run that matters.
        const resident = half(processor);
        let at = SETUP_BEGINS;
        for (const [address, length, name] of SETUP_FROM_RESIDENT) {
            expect(hex(probe.bytes, at, length), name).toBe(hex(resident, address, length));
            at += length;
        }
    });

    it('is, through that setup, byte for byte what the replacement loader runs', () => {
        // The probe exists to prove the setup before anything depends on it. That is only true
        // while the two loaders share it exactly.
        const shared = SETUP_BEGINS + SETUP_LENGTH;
        expect(hex(replace.bytes, 0, shared)).toBe(hex(probe.bytes, 0, shared));
    });

    it('and its way out is the replacement loader\'s too, apart from where each gives up', () => {
        // `failopen` ends in a jump; everything before the jump but the branch displacements to
        // each loader's own spin is the same code.
        const body = (bytes: Uint8Array, start: number): string[] => {
            const out: string[] = [];
            for (let i = start; ; i += 2) {
                const word = hex(bytes, i, 2);
                out.push(word);
                if (word === '4ef9') { out.push(hex(bytes, i + 2, 4)); return out; }
            }
        };
        const a = body(probe.bytes, probe.labels.get('failopen')!);
        const b = body(replace.bytes, replace.labels.get('failopen')!);
        expect(a.length).toBe(b.length);
        const differing = a.filter((word, i) => word !== b[i]).length;
        // One 16-bit displacement per signature comparison, nine of them.
        expect(differing).toBeLessThanOrEqual(9);
        expect(a.at(-1)).toBe('0000025c');
    });
});

describeBoth('the probe loader on the %s, from a power-on reset through the resident code', (processor) => {
    it('is reached by the real reset handler, disarms the ECU and finishes its rehearsal', () => {
        const rig = armedRig({ processor });
        expect(magicAt(rig.machine)).toBe(MAGIC);

        expect(run(rig)).toBe('done');
        expect(rig.entered).toBe(true);
        expect(rig.cpu.resetExecuted).toBe(1);      // 0x1BDE's, and no other
        expect(magicAt(rig.machine)).toBe(0);
        expect(passesMarked(rig.machine)).toBe(PASSES);
    });

    it('records no violation of any kind', () => {
        const rig = armedRig({ processor });
        run(rig);
        expect(rig.machine.flash.violations).toEqual([]);
        expect(rig.machine.violations).toEqual([]);
    });

    it('changes nothing in flash except the magic and its own marks', () => {
        const rig = armedRig({ processor });
        const before = Uint8Array.from(rig.machine.flash.array);
        run(rig);
        const after = rig.machine.flash.array;
        const changed: number[] = [];
        for (let i = 0; i < FLASH_LENGTH; i++) if (before[i] !== after[i]) changed.push(i);
        const expected = [
            ...Array.from({ length: 2 * PASSES }, (_, i) => PROGRESS_OFFSET + i),
            MAGIC_OFFSET, MAGIC_OFFSET + 1, MAGIC_OFFSET + 2, MAGIC_OFFSET + 3,
        ];
        expect(changed).toEqual(expected);
    });

    it('services the watchdog throughout, slow program pulses included', () => {
        // A budget far below one pass of the rehearsal: only servicing inside every loop survives.
        const rig = enterDirectly(armedRig({ processor, machine: { programPolls: 200, watchdogInstructions: 60 } }));
        expect(run(rig)).toBe('done');
        expect(rig.machine.watchdogFired).toBe(false);
    });

    it('sets up its own stack rather than trusting the one it inherits', () => {
        const rig = armedRig({ processor });
        expect(rig.cpu.a[7]).toBe(0);
        run(rig);
        expect((rig.cpu.a[7] ?? 0) >>> 0).toBeGreaterThanOrEqual(0x00ffe000);
    });

    it('leaves the chip selects as BMW has them for flash work', () => {
        const rig = armedRig({ processor });
        run(rig);
        expect(rig.machine.cspar0).toBe(0x2fff);
        expect(rig.machine.csbar0).toBe(0x0006);
        expect(rig.machine.csorbt).toBe(0x68f0);
        expect(rig.machine.csor0).toBe(0x70f0);
        expect(rig.machine.csbarbt).toBe(0x0007);
    });

    it('does not depend on what the RESET instruction resets', () => {
        // The other extreme from a power-on reset: everything the resident init programs is
        // already programmed, and the watchdog control register is already spent.
        const rig = enterDirectly(armedRig({ processor }));
        rig.machine.enterAsResidentInitLeavesIt();
        expect(run(rig)).toBe('done');
        expect(magicAt(rig.machine)).toBe(0);
        expect(rig.machine.violations).toEqual([]);
    });

    it('does not depend on how the board straps the CS0 pin at reset', () => {
        // DATA2 low at reset makes the pin a bus-request input until CSPAR0 is written.
        const rig = armedRig({ processor, machine: { resetCspar0: 0x3ff7 } });
        expect(run(rig)).toBe('done');
        expect(magicAt(rig.machine)).toBe(0);
    });

    it('is harmless on an ECU that is not armed', () => {
        const rig = enterDirectly(armedRig({ processor, skipMagic: true }));
        // The magic is already 0xFFFF...; programming zeros over it is still bit-clearing.
        expect(run(rig)).toBe('done');
        expect(magicAt(rig.machine)).toBe(0);
        expect(rig.machine.flash.violations).toEqual([]);
    });
});

describeBoth('the rehearsal on the %s: what a reset during a replacement would look like', (processor) => {
    it.each([0, 1, 7, 15])('a CPU reset after %i passes leaves exactly that many marks', (passes) => {
        const rig = armedRig({ processor });
        // Stop at the top of the pass after `passes` have completed: that is where the board
        // would have pulled reset, and nothing after it runs.
        let seen = 0;
        const dwell = label('dwell');
        for (let i = 0; i < 12_000_000; i++) {
            if (rig.cpu.pc === dwell && seen++ === passes) break;
            const resets = rig.cpu.resetExecuted;
            rig.cpu.step();
            rig.machine.tick();
            if (rig.cpu.resetExecuted !== resets) rig.machine.applyResetInstruction();
        }
        expect(magicAt(rig.machine)).toBe(0);           // disarmed before the rehearsal began
        expect(passesMarked(rig.machine)).toBe(passes);
    });

    it('a watchdog that bites mid-rehearsal is not hidden: the marks stop where it bit', () => {
        // The CRC routine with its watchdog service removed, standing in for any loop that
        // forgot. The run ends in a reset on a real ECU; here it is recorded.
        const rig = enterDirectly(armedRig({
            processor,
            machine: { watchdogInstructions: 5000 },
            patch: (loader) => {
                const at = probe.labels.get('crcbyte')!;
                for (let i = 0; i < 16; i += 2) { loader[at + i] = 0x4e; loader[at + i + 1] = 0x71; }
            },
        }));
        for (let i = 0; i < 12_000_000 && !rig.machine.watchdogFired; i++) { rig.cpu.step(); rig.machine.tick(); }
        expect(rig.machine.watchdogFired).toBe(true);
        expect(magicAt(rig.machine)).toBe(0);
        expect(passesMarked(rig.machine)).toBe(0);
    });
});

describeBoth('when the magic cannot be cleared on the %s, the loader hands over instead of looping', (processor) => {
    /** A normal boot of the same ECU with no magic, run to the resident main loop. */
    const normalBoot = (): Rig => {
        const rig = armedRig({ processor, skipMagic: true, machine: { watchdogInstructions: 5_000_000 } });
        rig.cpu.run(() => rig.cpu.pc === RESIDENT_MAIN_LOOP, 200_000);
        return rig;
    };

    it('a cell that refuses to program ends in the resident bootloader, not in a reset', () => {
        const rig = armedRig({ processor, machine: { stuckByteOffset: MAGIC_OFFSET } });
        expect(run(rig)).toBe('handover');
        // Still armed - which is the truth, and what the host has to be able to read.
        expect(magicAt(rig.machine)).toBe(MAGIC);
        expect(rig.cpu.vbr).toBe(0);
        expect(rig.cpu.a[3]).toBe(processor === 'master' ? 0x3ffc : 0x3fe0);
        expect(rig.machine.csorbt).toBe(0x7b70);
        expect(rig.machine.csor0).toBe(0);
        expect(rig.machine.flash.busy).toBe(false);
    });

    it('and the resident bootloader then comes up exactly as it does on a normal boot', () => {
        const reference = normalBoot();

        const rig = armedRig({ processor, machine: { stuckByteOffset: MAGIC_OFFSET, watchdogInstructions: 5_000_000 } });
        expect(run(rig)).toBe('handover');
        rig.cpu.run(() => rig.cpu.pc === RESIDENT_MAIN_LOOP, 200_000);

        expect(rig.cpu.pc).toBe(RESIDENT_MAIN_LOOP);
        expect(rig.machine.watchdogFired).toBe(false);
        // Every module register the model holds, the RAM placement, the tag pointer.
        expect([...rig.machine.registerSnapshot()]).toEqual([...reference.machine.registerSnapshot()]);
        expect(rig.machine.sramBase).toBe(reference.machine.sramBase);
        expect(rig.machine.tpuramBase).toBe(reference.machine.tpuramBase);
        expect(rig.cpu.a[3]).toBe(reference.cpu.a[3]);
        expect(rig.cpu.a[7]).toBe(reference.cpu.a[7]);
        expect(rig.cpu.sr & 0x2700).toBe(reference.cpu.sr & 0x2700);
        // And the class it detected: byte 0xFFE50C is 1 on production hardware.
        expect(rig.machine.readByte(0xffe50c)).toBe(reference.machine.readByte(0xffe50c));
        expect(rig.machine.readByte(0xffe50c)).toBe(1);
    });

    it('a loader whose writes never reach the flash ends the same way', () => {
        // The board fault the earlier loader had by construction: CS0 never strobes.
        const rig = armedRig({ processor, patch: (loader) => nopOut(loader, '33fc70f000fffa4e') });
        expect(run(rig)).toBe('handover');
        expect(magicAt(rig.machine)).toBe(MAGIC);
        expect(rig.machine.violations.some((v) => v.kind === 'flash-write-blocked')).toBe(true);
        expect(rig.machine.flash.violations).toEqual([]);
    });

    it('an exception before the magic is gone ends the same way, not in the resident handler', () => {
        // Vector 31 is the level 7 autovector - the one interrupt SR = $2700 does not mask. The
        // resident handler for it resets, which with the magic set means: this loader, again.
        const rig = armedRig({ processor });
        const vbrSet = label('vecfill') + 0x20;     // a few instructions past the MOVEC
        rig.before = (r) => {
            if (r.cpu.vbr !== 0 && r.cpu.pc >= vbrSet && magicAt(r.machine) === MAGIC) {
                r.before = undefined;
                r.cpu.raiseException(31);
            }
        };
        expect(run(rig)).toBe('handover');
        expect(rig.cpu.resetExecuted).toBe(1);
        expect(magicAt(rig.machine)).toBe(MAGIC);
    });

    it('an exception after the magic is gone halts in RAM and lets the watchdog reset it', () => {
        const rig = armedRig({ processor });
        rig.before = (r) => {
            if (r.cpu.pc === label('dwell')) { r.before = undefined; r.cpu.raiseException(31); }
        };
        expect(run(rig)).toBe('halt');
        expect(magicAt(rig.machine)).toBe(0);
        // Nothing services the watchdog from the halt, so the reset comes.
        for (let i = 0; i < 200_000 && !rig.machine.watchdogFired; i++) { rig.cpu.step(); rig.machine.tick(); }
        expect(rig.machine.watchdogFired).toBe(true);
    });

    it('it will not jump into resident code it was not written against', () => {
        // One byte of the continuation changed: this is some other bootloader.
        const rig = armedRig({
            processor,
            machine: { stuckByteOffset: MAGIC_OFFSET },
            patchImage: (image) => { image[0x263] = (image[0x263] ?? 0) ^ 0x01; },
        });
        expect(run(rig)).toBe('failed');
    });

    it('a device that never answers does not hold the loader forever', () => {
        // No write strobe, and a word whose DQ7 is set and DQ5 clear: neither status bit will
        // ever end the poll. With the watchdog serviced inside the loop, an unbounded poll is a
        // CPU that never comes back, and the earlier loader's poll was unbounded.
        const rig = enterDirectly(armedRig({
            processor,
            skipMagic: true,
            patch: (loader) => nopOut(loader, '33fc70f000fffa4e'),
            patchImage: (image) => { image.set([0xff, 0x9f], MAGIC_OFFSET); },
        }));
        expect(run(rig, 4_000_000)).toBe('handover');
        expect(rig.machine.watchdogFired).toBe(false);
    });

    it('a device stuck busy is left to the watchdog rather than waited on', () => {
        // The poll gives up while the device is still busy, so the return lands on status bits.
        // Nothing can be done for an ECU whose flash never finishes; what matters is that the
        // loader stops servicing the watchdog instead of keeping the CPU in the loop.
        const rig = enterDirectly(armedRig({ processor, machine: { programPolls: 1_000_000_000 } }));
        let leftThePoll = false;
        try { run(rig, 4_000_000); leftThePoll = true; } catch (error) {
            leftThePoll = !(error instanceof Error && error.message.startsWith('instruction limit'));
        }
        expect(leftThePoll).toBe(true);
        expect(rig.machine.flash.violations.some((v) => v.kind === 'fetch-while-busy')).toBe(true);
    });
});

describeBoth('what the loader this replaced would have done on the %s', (processor) => {
    // The earlier probe set no chip selects, on the reasoning that CSORBT resets to read-and-write.
    // On the board BMW's own flash code implies, those writes are ignored. Take the chip-select
    // setup out of today's probe and the model shows it - which the model before this one did not.
    const withoutChipSelects = (loader: Uint8Array): void => {
        nopOut(loader, '33fc2fff00fffa44');
        nopOut(loader, '33fc000600fffa4c');
        nopOut(loader, '33fc68f000fffa4a');
        nopOut(loader, '33fc70f000fffa4e');
    };

    it('not one write reaches the flash, and the magic stays', () => {
        const rig = armedRig({ processor, patch: withoutChipSelects });
        run(rig);
        expect(magicAt(rig.machine)).toBe(MAGIC);
        expect(rig.machine.violations.filter((v) => v.kind === 'flash-write-blocked').length).toBeGreaterThan(0);
        expect(rig.machine.flash.array.subarray(PROGRESS_OFFSET, MAGIC_OFFSET).every((b) => b === 0xff)).toBe(true);
    });

    it('which, without the handover, is an ECU that runs its loader forever', () => {
        // Also remove the handover, to stand in for the earlier loader's `failed: bra failed`.
        const rig = armedRig({
            processor,
            machine: { watchdogInstructions: 100_000 },
            patch: (loader) => {
                withoutChipSelects(loader);
                // failopen: first instruction becomes a branch to itself.
                const at = probe.labels.get('failopen')!;
                loader[at] = 0x60; loader[at + 1] = 0xfe;
            },
        });
        // Three power-ups' worth: reset handler, loader, watchdog, and round again.
        let entries = 0;
        for (let lap = 0; lap < 3; lap++) {
            for (let i = 0; i < 2_000_000 && !rig.machine.watchdogFired; i++) {
                if (rig.cpu.pc === SECTOR_BASE) entries++;
                const resets = rig.cpu.resetExecuted;
                rig.cpu.step();
                rig.machine.tick();
                if (rig.cpu.resetExecuted !== resets) rig.machine.applyResetInstruction();
            }
            expect(rig.machine.watchdogFired).toBe(true);
            expect(magicAt(rig.machine)).toBe(MAGIC);
            // The watchdog's reset: back to the vector.
            rig.machine.applyResetInstruction();
            rig.cpu.a[7] = ((rig.machine.readWord(0) << 16) | rig.machine.readWord(2)) >>> 0;
            rig.cpu.pc = ((rig.machine.readWord(4) << 16) | rig.machine.readWord(6)) >>> 0;
            rig.cpu.vbr = 0;
            rig.cpu.sr = 0x2700;
        }
        expect(entries).toBe(3);
    });

    it.each([
        ['the CS0 pin left as the strap has it, on a board that straps it as bus request', '33fc2fff00fffa44', 0x3ff7],
        ['CS0 never given the flash block', '33fc000600fffa4c', 0x3fff],
        ['CSBOOT still asserting on write cycles', '33fc68f000fffa4a', 0x3fff],
        ['CS0 never enabled for writes', '33fc70f000fffa4e', 0x3fff],
    ] as const)('each part of BMW\'s arrangement is needed: %s', (_what, instruction, strap) => {
        const rig = armedRig({ processor, machine: { resetCspar0: strap }, patch: (loader) => nopOut(loader, instruction) });
        expect(run(rig)).toBe('handover');
        expect(magicAt(rig.machine)).toBe(MAGIC);
        expect(rig.machine.violations.some((v) => v.kind === 'flash-write-blocked')).toBe(true);
    });
});

describeBoth('negative controls on the %s: the hazards the plan identified', (processor) => {
    it('a stub left in flash instead of RAM is caught as a fetch during a busy device', () => {
        // Rewrite both JSR targets so the stub is called in place, in SA3.
        const stubInRam = probe.labels.get('STUBADDR')!;
        const stubInFlash = label('stub');
        const rig = armedRig({
            processor,
            patch: (loader) => {
                let patched = 0;
                for (let i = 0; i < loader.length - 6; i += 2) {
                    if (loader[i] === 0x4e && loader[i + 1] === 0xb9
                        && hex(loader, i + 2, 4) === stubInRam.toString(16).padStart(8, '0')) {
                        loader.set([0, 0, stubInFlash >>> 8, stubInFlash & 0xff], i + 2);
                        patched++;
                    }
                }
                expect(patched).toBe(3);
            },
        });
        try { run(rig, 200_000); } catch { /* it executes status bits; anything may happen */ }
        expect(rig.machine.flash.violations.some((v) => v.kind === 'fetch-while-busy')).toBe(true);
    });

    it('a loader that never enables RAM is caught writing into nothing', () => {
        const rig = armedRig({
            processor,
            patch: (loader) => { nopOut(loader, '23fc00ffe00000fffb44'); nopOut(loader, '427900fffb40'); },
        });
        try { run(rig, 200_000); } catch { /* the jump into RAM lands nowhere */ }
        const blocked = rig.machine.violations.filter(
            (v) => v.kind === 'write-to-disabled-ram' || v.kind === 'unmapped-access');
        expect(blocked.length).toBeGreaterThan(0);
    });

    it('a second cell that refuses to program is reported, with the ECU already disarmed', () => {
        const rig = armedRig({ processor, machine: { stuckByteOffset: PROGRESS_OFFSET + 6 } });
        expect(run(rig)).toBe('failed');
        expect(magicAt(rig.machine)).toBe(0);
        expect(passesMarked(rig.machine)).toBe(3);
    });
});

describe('the machine model the loaders are judged on', () => {
    it('lets a flash write through only with BMW\'s whole arrangement', () => {
        const attempt = (set: (m: Machine) => void): boolean => {
            const m = new Machine();
            m.applyResetInstruction();
            set(m);
            m.writeWord(0xaaaa, 0xaa);
            return !m.violations.some((v) => v.kind === 'flash-write-blocked');
        };
        expect(attempt(() => undefined), 'reset values').toBe(false);
        expect(attempt((m) => m.enableFlashWritesLikeFirmware())).toBe(true);
        expect(attempt((m) => { m.enableFlashWritesLikeFirmware(); m.writeWord(SIM.CSORBT, 0x7830); }),
            'CSBOOT read and write').toBe(false);
        expect(attempt((m) => { m.enableFlashWritesLikeFirmware(); m.writeWord(SIM.CSOR0, 0x6030); }),
            'CS0 parked').toBe(false);
        expect(attempt((m) => { m.enableFlashWritesLikeFirmware(); m.writeWord(SIM.CSBAR0, 0x0800 | 6); }),
            'CS0 on another block').toBe(false);
        expect(attempt((m) => { m.enableFlashWritesLikeFirmware(); m.writeWord(SIM.CSPAR0, 0x2ff3); }),
            'CS0 pin not a chip select').toBe(false);
    });

    it('takes a byte write to a word register as the part does', () => {
        const m = new Machine();
        m.writeWord(SIM.CSORBT, 0x68f0);
        m.writeByte(SIM.CSORBT, 0x78);
        expect(m.csorbt).toBe(0x78f0);
    });
});
