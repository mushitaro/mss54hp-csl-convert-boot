/**
 * The 64 KiB calibration pair - the half of a CSL conversion that actually gets edited.
 *
 * Why this module carries the whole variant story: **every MAP and flap option lives in
 * calibration, not in program code.** The MAP constants (`k_rf_cfg`, `k_p_saug_*`, `k_rf_diag_*`)
 * are all in the master half; the snorkel-flap constants (`k_ask_*`) and the three flap DTC
 * records are all in the slave half. Nothing a variant needs is in the 512 KiB program image.
 *
 * That matters more than it sounds. The program image can therefore be flashed exactly as BMW
 * shipped it, so its integrity fields - including the 16-bit value at DS2 0x531BE0 that the ECU
 * reports through DS2 selection 0x0C, whose algorithm is NOT known - come along correct by
 * construction and never have to be computed. The only checksum this tool must recompute is the
 * calibration CRC-16/ARC, which is known, implemented, and verified against genuine BMW files.
 *
 * Addressing follows the convention the reference tuner and the XDF both use: a 64 KiB "partial
 * BIN" where 0x0000-0x7FFF is the SLAVE half and 0x8000-0xFFFF is the MASTER half.
 */
import type { AustauschFile } from './paband';
import {
    CALIBRATION_HALF_LENGTH, CALIBRATION_PAIR_LENGTH, HALF_BASE, type Half,
} from './ported/ds2-tool/calibrationChecksum';

/** Which half a pair offset belongs to. */
export function halfOf(pairOffset: number): Half {
    return pairOffset < CALIBRATION_HALF_LENGTH ? 'slave' : 'master';
}

/**
 * Build the 64 KiB pair from a parsed .0DA.
 *
 * BMW ships calibration as four 16 KiB sections whose DS2 addresses carry the window nibble:
 * 0xA0xxxx is slave, 0x20xxxx is master. They are not in address order in the file.
 */
export function calibrationPairFrom(file: AustauschFile): Uint8Array {
    const pair = new Uint8Array(CALIBRATION_PAIR_LENGTH);
    const covered = new Uint8Array(CALIBRATION_PAIR_LENGTH);
    for (const section of file.sections) {
        const nibble = (section.address >>> 20) & 0xf;
        if (nibble !== 0x2 && nibble !== 0xa) {
            throw new Error(`section 0x${section.address.toString(16)} is not a calibration window`);
        }
        const offset = section.address & 0xfffff;
        const base = (nibble === 0xa ? HALF_BASE.slave : HALF_BASE.master) + offset;
        if (!Number.isSafeInteger(section.address) || section.address < 0 || section.address > 0xffffff
            || offset + section.bytes.length > CALIBRATION_HALF_LENGTH) {
            throw new Error(`section 0x${section.address.toString(16)} runs past the pair`);
        }
        if (covered.subarray(base, base + section.bytes.length).some(b => b !== 0)) {
            throw new Error(`calibration sections overlap at 0x${section.address.toString(16)}`);
        }
        pair.set(section.bytes, base);
        covered.fill(1, base, base + section.bytes.length);
    }
    const missing = covered.indexOf(0);
    if (missing !== -1) throw new Error(`calibration pair has a hole at 0x${missing.toString(16)}`);
    return pair;
}
