/**
 * The MSS54HP processor board as far as a flash loader can tell: one Am29F400BB, the on-chip
 * RAM modules, and the SIM registers that decide whether a flash write reaches the device.
 *
 * The memory map is the one the firmware's own reset code establishes (docs/bootloader-replacement.md):
 *
 *   0x000000-0x07FFFF   flash, via CSBOOT (CSBARBT = 0x0006: base 0, 512 KiB block)
 *   0x080000-0x09FFFF   the same flash, aliased - the device decodes A18:A0 only, so an access
 *                       at 0x8E002 lands on flash offset 0xE002. This is why calibration reads
 *                       in the disassembly look like 0x8xxxx.
 *   0x00FFE000-...      SRAM array, once RAMBAH/RAMBAL and RAMMCR have been programmed
 *   0x00FFB00-0x00FFB47 TPURAM and SRAM control
 *   0x00FFA00-0x00FFA7F SIM
 *   0x00FFFF00-0x00FFFFFF TPU parameter RAM - real RAM, and not gated by RAMMCR
 *
 * **Addresses are decoded to 24 bits, because the part decodes 24.** That is not a detail: the
 * reset vector hands over SSP = 0, and BMW's bootloader calls the application's init at 0x10400
 * WITHOUT setting a stack first. So the first pushes of a real boot land at 0xFFFFFC, 0xFFFFF8,
 * 0xFFFFF4 - the top of the map, which on this part is TPU parameter RAM, so they survive and the
 * stack accesses can be represented. This does not prove application init returns: the normal
 * application route still waits for unmodelled peripherals. Calibration staging first records
 * 00FF in AIF, whose reset route skips application init (residentWorkflow.test.ts).
 *
 * Two behaviours are modelled because a loader that ignores them fails on a real ECU:
 *
 *  - **RAM does not exist until it is enabled.** After the RESET instruction the SRAM and TPURAM
 *    arrays are disabled. A loader that copies its stub into RAM without enabling it first is
 *    writing into nothing, and this machine records that instead of quietly accepting it.
 *
 *  - **Flash writes need BMW's own chip-select arrangement, all of it.** The firmware flips
 *    CSBOOT to read-only and CS0 to write-only before every flash operation, and restores them
 *    after (dispatcher 0x31E4/0x31EC). CS0 sits on the flash block with R/W = 00 the rest of the
 *    time. That only makes sense if the board takes the flash's write strobe from CS0 and its
 *    output enable from CSBOOT - and an Am29F400 ignores a write while OE# is low. So this
 *    machine lets a write reach the device only when CS0 strobes it AND CSBOOT stays out of it,
 *    which is the one arrangement real ECUs have proven. See `flashWriteStrobe`.
 *
 *    The earlier model let a write through when EITHER select permitted writes, so a loader that
 *    left the selects at their reset values passed here. On the board that BMW's code implies it
 *    would have had every write ignored - and a loader that cannot write cannot clear its magic.
 */
import { Am29F400, FLASH_LENGTH, type FlashOptions } from './flashAm29f400';
import type { Bus } from './cpu32';

/**
 * The part decodes 24 address lines, so 0xFFFFFFF4 and 0xFFFFF4 are the same location.
 *
 * Written as a function rather than inlined because getting it wrong is invisible: the unmasked
 * form still lands in the register range by comparison, but `address & ~1` coerces to a signed
 * int32 there, so a write keyed 4294967284 was read back as key -12 and returned 0.
 */
function busAddress(address: number): number {
    return address & 0xffffff;
}

/** TPU parameter RAM: 0xFFFF00-0xFFFFFF, the last 256 bytes of the module block. */
const TPU_PARAM_RAM_BASE = 0xffff00;

/** SIM register addresses used here (MC68336/376 user manual, appendix D). */
export const SIM = {
    SIMCR: 0xfffa00,
    SYNCR: 0xfffa04,
    SYPCR: 0xfffa21,
    SWSR: 0xfffa27,
    CSPAR0: 0xfffa44,
    CSPAR1: 0xfffa46,
    CSBARBT: 0xfffa48,
    CSORBT: 0xfffa4a,
    CSBAR0: 0xfffa4c,
    CSOR0: 0xfffa4e,
    /** TPURAM control. */
    TRAMMCR: 0xfffb00,
    TRAMTST: 0xfffb02,
    TRAMBAR: 0xfffb04,
    /** SRAM control. */
    RAMMCR: 0xfffb40,
    RAMTST: 0xfffb42,
    RAMBAH: 0xfffb44,
    RAMBAL: 0xfffb46,
} as const;

/** CSOR R/W field (bits 12-11): 00 disabled, 01 read only, 10 write only, 11 both. */
function csorAllowsWrite(csor: number): boolean {
    const rw = (csor >>> 11) & 3;
    return rw === 2 || rw === 3;
}
function csorAllowsRead(csor: number): boolean {
    const rw = (csor >>> 11) & 3;
    return rw === 1 || rw === 3;
}
/** CSOR BYTE field (bits 14-13): 00 means the select never asserts at all. */
function csorEnabled(csor: number): boolean {
    return ((csor >>> 13) & 3) !== 0;
}

/** CSBAR BLKSZ (bits 2-0), MC68336/376 UM table D-13. */
const BLOCK_SIZES = [0x800, 0x2000, 0x4000, 0x10000, 0x20000, 0x40000, 0x80000, 0x100000] as const;

/** True when `address` falls inside the block a base-address register describes. */
function csbarMatches(csbar: number, address: number): boolean {
    const size = BLOCK_SIZES[csbar & 7] ?? 0x800;
    // CSBAR[15:3] holds ADDR[23:11]; only the bits above the block size are compared.
    const base = ((csbar & 0xfff8) << 8) >>> 0;
    const mask = (~(size - 1)) & 0xffffff;
    return (address & mask) === (base & mask);
}

/** CSPAR0 pin-assignment fields: 00 discrete output, 01 alternate function, 10 8-bit, 11 16-bit. */
function cspar0Field(cspar0: number, shift: number): number {
    return (cspar0 >>> shift) & 3;
}
const CSPAR0_CSBOOT_SHIFT = 0;
const CSPAR0_CS0_SHIFT = 2;
const PIN_IS_16BIT_CHIP_SELECT = 3;

/**
 * Reset values, MC68336/376 UM appendix D.2.17-21.
 *
 * CSORBT's reset row is 0 1 1 1 1 0 1 1 0 1 1 1 0 0 0 0 = 0x7B70, which decodes as
 * BYTE = both, R/W = read AND write, DSACK = 13 wait states. **That is a statement about when the
 * CSBOOT pin asserts, not about whether the flash can be written.** With the write strobe on CS0,
 * a write cycle at these values pulls the flash's OE# low and strobes nothing - see the header.
 *
 * CSOR[0:10] reset to all zeros, i.e. BYTE = disabled: CS0 does nothing until programmed.
 * CSBARBT resets to 0x0007 (base 0, one megabyte); CSBAR[0:10] reset to zero.
 *
 * CSPAR0 is strapped from the data bus at reset (DATA0 for CSBOOT's width, DATA2 for whether the
 * CS0 pin is a chip select or the bus-request input), so its reset value is a property of the
 * board. 0x3FFF is every strap pulled high. A loader must write it rather than assume it, and
 * `resetCspar0` lets a test take the assumption away.
 */
const CSORBT_RESET = 0x7b70;
const CSOR0_RESET = 0x0000;
const CSBARBT_RESET = 0x0007;
const CSBAR0_RESET = 0x0000;
const CSPAR0_RESET_ALL_STRAPS_HIGH = 0x3fff;

export type MachineViolationKind =
    | 'write-to-disabled-ram' | 'read-from-disabled-ram' | 'flash-write-blocked'
    | 'flash-read-blocked' | 'unmapped-access' | 'watchdog-reset';

export interface MachineViolation {
    readonly kind: MachineViolationKind;
    readonly address: number;
    readonly detail: string;
}

export interface MachineOptions extends FlashOptions {
    /**
     * Instructions the software watchdog tolerates between services. The real one is a timer;
     * an instruction count is deterministic and serves the same purpose - proving the loader
     * services it inside every polling loop.
     */
    readonly watchdogInstructions?: number;
    /**
     * CSPAR0 as the data-bus straps leave it at reset. Defaults to every strap high (0x3FFF).
     *
     * 0x3FF7 is the same board with DATA2 low: the CS0 pin comes up as the bus-request input, and
     * stays one until something writes CSPAR0. BMW's init writes 0x2FFF without reading it first,
     * so nothing in the firmware says which of the two a real ECU is.
     */
    readonly resetCspar0?: number;
}

export class Machine implements Bus {
    readonly flash: Am29F400;
    readonly violations: MachineViolation[] = [];

    /** SRAM array, 4 KiB, present only once RAMMCR/RAMBAH/RAMBAL say so. */
    readonly sram = new Uint8Array(0x1000);
    /** TPURAM array, 3.5 KiB. */
    readonly tpuram = new Uint8Array(0xe00);
    /**
     * TPU parameter RAM, the last 256 bytes of the module block.
     *
     * Present from reset and not gated by RAMMCR, which is why a stack can land here before any
     * RAM has been enabled - see the note in this file's header.
     */
    readonly tpuParamRam = new Uint8Array(0x100);

    sramBase = 0;
    sramEnabled = false;
    tpuramBase = 0;
    tpuramEnabled = false;

    csorbt = CSORBT_RESET;
    csor0 = CSOR0_RESET;
    csbarbt = CSBARBT_RESET;
    csbar0 = CSBAR0_RESET;
    cspar0: number;
    private readonly resetCspar0: number;

    /** Software watchdog: enabled out of reset via SYPCR, serviced by SWSR. */
    watchdogEnabled = true;
    watchdogArmed = false;
    private watchdogSequence = 0;
    private instructionsSinceService = 0;
    private readonly watchdogInstructions: number;

    /** Set when the watchdog would have reset the CPU. */
    watchdogFired = false;

    private readonly registers = new Map<number, number>();

    constructor(flashImage?: Uint8Array, options: MachineOptions = {}) {
        this.flash = new Am29F400(flashImage, options);
        this.watchdogInstructions = options.watchdogInstructions ?? 20000;
        this.resetCspar0 = options.resetCspar0 ?? CSPAR0_RESET_ALL_STRAPS_HIGH;
        this.cspar0 = this.resetCspar0;
    }

    /**
     * Put every modelled register back to its reset value, and reset the flash device.
     *
     * This is a power-on reset, and it is also what this machine does for the RESET instruction.
     * The manuals do not settle the second: MC68336/376 UM table 5-14 lists only EXTRST (the pin)
     * for the RESET instruction, with SYSRST "indicating to internal circuits" that it happened,
     * while the CPU32 RM says it resets "all internal and external peripherals". A loader must
     * not care, and the one path this tool uses makes it not matter: the reset handler tests the
     * magic at 0x24A before it has configured anything, so the registers are at their power-on
     * values either way. `enterAsResidentInitLeavesIt` is the other extreme, for proving a loader
     * depends on neither reading.
     */
    applyResetInstruction(): void {
        this.csorbt = CSORBT_RESET;
        this.csor0 = CSOR0_RESET;
        this.csbarbt = CSBARBT_RESET;
        this.csbar0 = CSBAR0_RESET;
        this.cspar0 = this.resetCspar0;
        this.sramEnabled = false;
        this.tpuramEnabled = false;
        this.watchdogEnabled = true;
        this.watchdogArmed = false;
        this.watchdogFired = false;
        this.watchdogSequence = 0;
        this.instructionsSinceService = 0;
        this.registers.clear();
        this.flash.powerCycle();
    }

    /**
     * Every module register that holds something other than zero, for comparing two machines.
     *
     * What a loader leaves behind matters as much as what it does: one that hands over to the
     * resident bootloader has to hand over the machine that bootloader would have built anyway.
     */
    registerSnapshot(): ReadonlyMap<number, number> {
        const all = new Map<number, number>(this.registers);
        all.set(SIM.CSORBT, this.csorbt);
        all.set(SIM.CSOR0, this.csor0);
        all.set(SIM.CSBARBT, this.csbarbt);
        all.set(SIM.CSBAR0, this.csbar0);
        all.set(SIM.CSPAR0, this.cspar0);
        return new Map([...all].filter(([, value]) => value !== 0).sort(([a], [b]) => a - b));
    }

    /** Called by the harness once per instruction so the watchdog can bite. */
    tick(): void {
        if (!this.watchdogEnabled) return;
        this.instructionsSinceService++;
        if (this.instructionsSinceService > this.watchdogInstructions) {
            if (!this.watchdogFired) {
                this.violations.push({
                    kind: 'watchdog-reset', address: 0,
                    detail: `the software watchdog was not serviced for ${this.instructionsSinceService}`
                        + ' instructions; on a real ECU this resets the CPU mid-operation',
                });
            }
            this.watchdogFired = true;
        }
    }

    /** Flash offset for an address, or undefined when the address is not flash. */
    private flashOffset(address: number): number | undefined {
        const a = address >>> 0;
        if (a < FLASH_LENGTH) return a;
        // The alias: the device decodes A18:A0, so 0x080000-0x0FFFFF repeats 0x000000-0x07FFFF.
        if (a >= 0x080000 && a < 0x100000) return a - 0x080000;
        return undefined;
    }

    /** True when the CSBOOT pin asserts for this kind of cycle at this address. */
    private csbootAsserts(address: number, cycle: 'read' | 'write'): boolean {
        if (cspar0Field(this.cspar0, CSPAR0_CSBOOT_SHIFT) !== PIN_IS_16BIT_CHIP_SELECT) return false;
        if (!csorEnabled(this.csorbt) || !csbarMatches(this.csbarbt, address)) return false;
        return cycle === 'read' ? csorAllowsRead(this.csorbt) : csorAllowsWrite(this.csorbt);
    }

    /** True when the CS0 pin asserts for a write cycle at this address. */
    private cs0AssertsOnWrite(address: number): boolean {
        if (cspar0Field(this.cspar0, CSPAR0_CS0_SHIFT) !== PIN_IS_16BIT_CHIP_SELECT) return false;
        if (!csorEnabled(this.csor0) || !csbarMatches(this.csbar0, address)) return false;
        return csorAllowsWrite(this.csor0);
    }

    /**
     * Why a write cycle at `address` does not reach the flash, or undefined when it does.
     *
     * The board is not known from a schematic. It is inferred from the only code that has ever
     * written this flash on a real ECU, which before every flash operation sets
     *
     *     CSORBT = 0x68F0   CSBOOT: read only
     *     CSOR0  = 0x70F0   CS0:    write only, on the same block
     *
     * and otherwise keeps CS0 parked on that block with R/W = 00. A design that took the write
     * strobe from the CPU's R/W line would need neither step. One that takes WE# from CS0 and OE#
     * from CSBOOT needs both: CS0 to make the strobe, and CSBOOT kept off write cycles because an
     * Am29F400 inhibits a write while OE# is low (and would fight the CPU for the data bus).
     *
     * So both are required here. That is the conservative reading - it is satisfied by BMW's
     * arrangement under either wiring, and by nothing weaker. A loader that passes this would
     * also write on the simpler board; a loader that fails it is betting the ECU on the simpler
     * board existing.
     */
    private flashWriteStrobe(address: number): string | undefined {
        if (!this.cs0AssertsOnWrite(address)) {
            return `CS0 does not strobe a write here (CSPAR0 0x${this.cspar0.toString(16)},`
                + ` CSBAR0 0x${this.csbar0.toString(16)}, CSOR0 0x${this.csor0.toString(16)})`;
        }
        if (this.csbootAsserts(address, 'write')) {
            return `CSBOOT also asserts on write cycles (CSORBT 0x${this.csorbt.toString(16)}),`
                + ' which holds the flash output enable low and inhibits the write';
        }
        return undefined;
    }

    private ramSlot(address: number): { array: Uint8Array; offset: number; enabled: boolean; which: string } | undefined {
        const a = address >>> 0;
        // Base 0 means "never programmed". Without this the unconfigured base would shadow
        // flash addresses 0x0-0xFFF, which is where the exception vectors live.
        if (this.sramBase !== 0 && a >= this.sramBase && a < this.sramBase + this.sram.length) {
            return { array: this.sram, offset: a - this.sramBase, enabled: this.sramEnabled, which: 'SRAM' };
        }
        if (this.tpuramBase !== 0 && a >= this.tpuramBase && a < this.tpuramBase + this.tpuram.length) {
            return { array: this.tpuram, offset: a - this.tpuramBase, enabled: this.tpuramEnabled, which: 'TPURAM' };
        }
        return undefined;
    }

    readWord(address: number, isFetch = false): number {
        const a = busAddress(address);
        if (a >= TPU_PARAM_RAM_BASE) {
            const o = a - TPU_PARAM_RAM_BASE;
            return ((this.tpuParamRam[o] ?? 0) << 8) | (this.tpuParamRam[o + 1] ?? 0);
        }
        if (a >= 0xfff000) return this.readRegister(a);

        const ram = this.ramSlot(a);
        if (ram) {
            if (!ram.enabled) {
                this.violations.push({
                    kind: 'read-from-disabled-ram', address: a,
                    detail: `${ram.which} is not enabled; after the RESET instruction the array is`
                        + ' disabled until RAMBAH/RAMBAL and the module control register are written',
                });
                return 0;
            }
            return ((ram.array[ram.offset] ?? 0) << 8) | (ram.array[ram.offset + 1] ?? 0);
        }

        const offset = this.flashOffset(a);
        if (offset !== undefined) {
            if (!this.csbootAsserts(a, 'read')) {
                this.violations.push({
                    kind: 'flash-read-blocked', address: a,
                    detail: `CSBOOT does not assert for a read here (CSPAR0 0x${this.cspar0.toString(16)},`
                        + ` CSBARBT 0x${this.csbarbt.toString(16)}, CSORBT 0x${this.csorbt.toString(16)}),`
                        + ' so nothing drives the bus',
                });
                return 0xffff;
            }
            return this.flash.readWord(offset, isFetch);
        }

        this.violations.push({ kind: 'unmapped-access', address: a, detail: 'read from unmapped address' });
        return 0xffff;
    }

    readByte(address: number, isFetch = false): number {
        const a = busAddress(address);
        const word = this.readWord(a & ~1, isFetch);
        return (a & 1) === 0 ? (word >>> 8) & 0xff : word & 0xff;
    }

    writeWord(address: number, value: number): void {
        const a = busAddress(address);
        if (a >= TPU_PARAM_RAM_BASE) {
            const o = a - TPU_PARAM_RAM_BASE;
            this.tpuParamRam[o] = (value >>> 8) & 0xff;
            this.tpuParamRam[o + 1] = value & 0xff;
            return;
        }
        if (a >= 0xfff000) { this.writeRegister(a, value & 0xffff, 2); return; }

        const ram = this.ramSlot(a);
        if (ram) {
            if (!ram.enabled) {
                this.violations.push({
                    kind: 'write-to-disabled-ram', address: a,
                    detail: `${ram.which} is not enabled, so this write goes nowhere.`
                        + ' A loader that copies its flash stub here without enabling RAM first'
                        + ' will jump into empty space.',
                });
                return;
            }
            ram.array[ram.offset] = (value >>> 8) & 0xff;
            ram.array[ram.offset + 1] = value & 0xff;
            return;
        }

        const offset = this.flashOffset(a);
        if (offset !== undefined) {
            const blocked = this.flashWriteStrobe(a);
            if (blocked !== undefined) {
                this.violations.push({
                    kind: 'flash-write-blocked', address: a,
                    detail: `write of 0x${(value & 0xffff).toString(16)} never reached the flash: ${blocked}.`
                        + ' The firmware sets CSORBT = 0x68F0 and CSOR0 = 0x70F0 before flash work.',
                });
                return;
            }
            this.flash.writeWord(offset, value & 0xffff);
            return;
        }

        this.violations.push({ kind: 'unmapped-access', address: a, detail: 'write to unmapped address' });
    }

    writeByte(address: number, value: number): void {
        const a = busAddress(address);
        if (a >= TPU_PARAM_RAM_BASE) { this.tpuParamRam[a - TPU_PARAM_RAM_BASE] = value & 0xff; return; }
        if (a >= 0xfff000) { this.writeRegister(a, value & 0xff, 1); return; }

        const ram = this.ramSlot(a);
        if (ram) {
            if (!ram.enabled) {
                this.violations.push({
                    kind: 'write-to-disabled-ram', address: a,
                    detail: `${ram.which} is not enabled, so this write goes nowhere`,
                });
                return;
            }
            ram.array[ram.offset] = value & 0xff;
            return;
        }

        // A byte write to flash is a read-modify-write of the word on a 16-bit device; real
        // drivers never do it, so record it rather than pretending it works.
        const offset = this.flashOffset(a);
        if (offset !== undefined) {
            this.violations.push({
                kind: 'unmapped-access', address: a,
                detail: 'byte write to a 16-bit flash device; the AMD command set is word-oriented',
            });
            return;
        }
        this.violations.push({ kind: 'unmapped-access', address: a, detail: 'byte write to unmapped address' });
    }

    private readRegister(address: number): number {
        if ((address & ~1) === SIM.CSORBT) return this.csorbt;
        if ((address & ~1) === SIM.CSOR0) return this.csor0;
        if ((address & ~1) === SIM.CSBARBT) return this.csbarbt;
        if ((address & ~1) === SIM.CSBAR0) return this.csbar0;
        if ((address & ~1) === SIM.CSPAR0) return this.cspar0;
        return this.registers.get(address & ~1) ?? 0;
    }

    private writeRegister(address: number, value: number, size: 1 | 2): void {
        if (address === SIM.SYPCR && this.watchdogArmed) return;
        const aligned = size === 2 ? address : address & ~1;
        if (size === 2) this.registers.set(aligned, value);
        else {
            const current = this.readRegister(aligned);
            const updated = (address & 1) ? (current & 0xff00) | value : (current & 0x00ff) | (value << 8);
            this.registers.set(aligned, updated);
        }

        // Watchdog service: SWSR takes 0x55 then 0xAA.
        if (address === SIM.SWSR) {
            if (value === 0x55) this.watchdogSequence = 1;
            else if (value === 0xaa && this.watchdogSequence === 1) {
                this.watchdogSequence = 0;
                this.instructionsSinceService = 0;
            } else this.watchdogSequence = 0;
            return;
        }
        // SYPCR is write-once; SWE is bit 7 of the low byte.
        if (address === SIM.SYPCR) {
            this.watchdogArmed = true;
            this.watchdogEnabled = (value & 0x80) !== 0;
            return;
        }
        // Word registers; a byte write lands in the merged word built above.
        const merged = this.registers.get(aligned) ?? 0;
        if (aligned === SIM.CSORBT) { this.csorbt = merged; return; }
        if (aligned === SIM.CSOR0) { this.csor0 = merged; return; }
        if (aligned === SIM.CSBARBT) { this.csbarbt = merged; return; }
        if (aligned === SIM.CSBAR0) { this.csbar0 = merged; return; }
        if (aligned === SIM.CSPAR0) { this.cspar0 = merged; return; }

        // RAM enable. Writing a base address enables the array, as RAMBAR/RAMBAH do on the part.
        if (aligned === SIM.RAMBAH || aligned === SIM.RAMBAL) {
            const hi = this.registers.get(SIM.RAMBAH) ?? 0;
            const lo = this.registers.get(SIM.RAMBAL) ?? 0;
            this.sramBase = ((hi << 16) | lo) >>> 0;
            this.sramEnabled = true;
            return;
        }
        if (aligned === SIM.TRAMBAR) {
            // UM 12.3/D.9.3: register[15:4] maps ADDR[23:12], not ADDR[15:4].
            this.tpuramBase = ((value & 0xfff0) << 8) >>> 0;
            this.tpuramEnabled = (value & 1) === 0;
            return;
        }
        if (aligned === SIM.RAMMCR) {
            // STOP bit (15) puts the array in low-power stop; clearing it enables normal access.
            if ((value & 0x8000) === 0 && this.sramBase !== 0) this.sramEnabled = true;
            return;
        }
    }

    /** Convenience for a harness: enable the RAM the way the firmware's reset code does. */
    enableRamLikeFirmware(): void {
        this.sramBase = 0x00ffe000;
        this.sramEnabled = true;
        this.tpuramBase = 0x00ffd000;
        this.tpuramEnabled = true;
    }

    /**
     * Convenience: the chip selects as the firmware has them during flash work.
     *
     * The pin assignment and CS0's block come from the resident init (0x3F0, 0x410); the two
     * option registers from the flash dispatcher (0x31E4, 0x31EC).
     */
    enableFlashWritesLikeFirmware(): void {
        this.cspar0 = 0x2fff;
        this.csbar0 = 0x0006;  // base 0, 512 KiB - the flash
        this.csorbt = 0x68f0;  // read only, 3 wait states
        this.csor0 = 0x70f0;   // write only, 3 wait states
    }

    /**
     * The registers as the resident bootloader's own init leaves them, outside flash work.
     *
     * The opposite extreme to `applyResetInstruction`: every select already programmed, the
     * watchdog control already written (so a loader's SYPCR write is ignored) and RAM already up.
     * A loader that works from both does not depend on what the RESET instruction resets.
     */
    enterAsResidentInitLeavesIt(): void {
        this.cspar0 = 0x2fff;
        // 1 MiB at base 0. The init writes 6 (0x400) and the reset code then makes it 7 on
        // production hardware (0x2EA), where it also turns CS3 and CS4 off: with no external
        // RAM, 0x080000-0x0FFFFF is the flash again, and that is where the bootloader reads the
        // calibration from (0x8BFB0 and others).
        this.csbarbt = 0x0007;
        this.csorbt = 0x7830;  // read and write, no wait states
        this.csbar0 = 0x0006;
        this.csor0 = 0x6030;   // parked on the flash block with R/W = 00: never asserts
        this.enableRamLikeFirmware();
        this.watchdogArmed = true;
        this.watchdogEnabled = true;
    }
}
