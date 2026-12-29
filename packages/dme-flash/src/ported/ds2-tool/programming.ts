/**
 * What the DME's memory and programming commands are called, and what their answers must say.
 *
 * Ported from karter16's MSS54 DS2 Tool (`Ds2MemorySegment`, `Ds2ProgrammingControl`,
 * `Ds2MemoryWriteResult`, `Ds2EncodingChecksumResult`). Which addresses may be erased or written, and
 * whether a telegram may be built or sent at all, are this project's own: `telegrams.ts`,
 * `regionMap.ts`, `writeLock.ts`.
 */
import { Ds2Status, statusOf, type Ds2Response } from './ds2';

/** DS2 programming control bytes. Names and values match the reference implementation's
 *  `Ds2ProgrammingControl`, and every one of them appears as an `id` in the region table. */
export const Segment = {
    /** Linear read segment - `Mss54HpDataTuneLayout.readSegment`. Non-destructive. */
    Read: 0x00,
    Write: 0x02,
    Erase: 0x06,
    Recycling: 0x0e,
    Finish: 0x0f,
} as const;
export type SegmentId = (typeof Segment)[keyof typeof Segment];

/**
 * Linear 24-bit read segments, from the reference tool's Ds2MemorySegment enum.
 *
 * These reach the whole address space including the bootloader sector, which is how a full
 * backup of SA0/SA1/SA2 is possible at all. Read-only: they are deliberately NOT in Segment
 * (the conversion segment set) so that no write or erase path can iterate onto them.
 */
export const LinearReadSegment = { master: 0x05, slave: 0x0c } as const;

/**
 * Recycling-control addresses used by fast entry.
 *
 * The address is a state key, not a location: handler 0x3126 maps `0x424150 + n` onto a state byte
 * at 0xFFD150. `0x424151` ("BAQ") gives 0xC7, which is what suppresses the tail-guard sector erase
 * so the 8 KiB block is the only thing that goes. `0x424152` closes it again; the reference tool
 * sends both and this does the same rather than guessing that one is optional.
 */
export const RECYCLE_ONLY_ADDRESS = 0x424151;
export const RECYCLE_OFF_ADDRESS = 0x424152;

/**
 * Per-area flash integrity, as reported by the DME itself. A SET bit means that area is FAULTED.
 *
 * This is the one place the ECU will tell us whether it thinks its own bootloader is intact,
 * which makes it both a pre-flight check and the acceptance test after a bootloader replacement.
 */
export const ENCODING_CHECKSUM_BITS = {
    bootMaster: 0, programMaster: 1, dataMaster: 2,
    bootSlave: 4, programSlave: 5, dataSlave: 6,
} as const;

export interface EncodingChecksumReport {
    readonly raw: number;
    readonly bootMasterFaulted: boolean;
    readonly programMasterFaulted: boolean;
    readonly dataMasterFaulted: boolean;
    readonly bootSlaveFaulted: boolean;
    readonly programSlaveFaulted: boolean;
    readonly dataSlaveFaulted: boolean;
    readonly anyFaulted: boolean;
}

export function decodeEncodingChecksum(raw: number): EncodingChecksumReport {
    const bit = (n: number): boolean => (raw & (1 << n)) !== 0;
    return {
        raw,
        bootMasterFaulted: bit(ENCODING_CHECKSUM_BITS.bootMaster),
        programMasterFaulted: bit(ENCODING_CHECKSUM_BITS.programMaster),
        dataMasterFaulted: bit(ENCODING_CHECKSUM_BITS.dataMaster),
        bootSlaveFaulted: bit(ENCODING_CHECKSUM_BITS.bootSlave),
        programSlaveFaulted: bit(ENCODING_CHECKSUM_BITS.programSlave),
        dataSlaveFaulted: bit(ENCODING_CHECKSUM_BITS.dataSlave),
        anyFaulted: raw !== 0,
    };
}

/**
 * Verify byte in a write response. Only 1 means the bytes are in flash.
 *
 * Value 3 ("cells not erased") is how an unerased target announces itself, and is the reason a
 * positive DS2 status alone is never treated as success.
 */
export const WRITE_VERIFY = {
    ok: 1, verifyFailed: 2, notErased: 3, bootFieldManagementError: 6,
    programSessionActive: 7, dataSessionActive: 8, programIncomplete: 12, dataIncomplete: 15,
} as const;

export function describeWriteVerify(v: number): string {
    switch (v) {
        case WRITE_VERIFY.ok: return 'OK';
        case WRITE_VERIFY.verifyFailed: return 'verify failed';
        case WRITE_VERIFY.notErased: return 'cells not erased';
        case WRITE_VERIFY.bootFieldManagementError: return 'boot-mode field management error';
        case WRITE_VERIFY.programSessionActive: return 'program programming session active';
        case WRITE_VERIFY.dataSessionActive: return 'data programming session active';
        case WRITE_VERIFY.programIncomplete: return 'program incomplete';
        case WRITE_VERIFY.dataIncomplete: return 'data incomplete';
        default: return `unknown verify byte ${v}`;
    }
}

export interface WriteAcknowledgement {
    readonly segment: number;
    readonly nextAddress: number;
    readonly writtenCount: number;
    readonly verify: number;
}

export type WriteAckResult =
    | { readonly ok: true; readonly ack: WriteAcknowledgement }
    | { readonly ok: false; readonly reason: string };

/**
 * Validate a write response against what was actually sent.
 *
 * All four of status, segment, echoed next address and written count must agree, plus a verify
 * byte of 1. The reference implementation learned this the hard way: a positive status alone
 * does not mean the bytes landed.
 */
export function parseWriteAcknowledgement(
    response: Ds2Response, sentAddress: number, sentLength: number,
): WriteAckResult {
    if (!response.ok) return { ok: false, reason: response.error ?? 'malformed response frame' };
    const data = response.data;
    if (!data || data.length < 7) {
        return { ok: false, reason: `write response carries ${data?.length ?? 0} data bytes, expected 7` };
    }
    const status = statusOf(response);
    if (status !== Ds2Status.Ack) return { ok: false, reason: `status 0x${(status ?? 0).toString(16)} is not ACK` };
    const segment = data[1] ?? -1;
    const nextAddress = ((data[2] ?? 0) << 16) | ((data[3] ?? 0) << 8) | (data[4] ?? 0);
    const writtenCount = data[5] ?? -1;
    const verify = data[6] ?? -1;
    const ack: WriteAcknowledgement = { segment, nextAddress, writtenCount, verify };
    if (segment !== Segment.Write) {
        return { ok: false, reason: `echoed segment 0x${segment.toString(16)} is not the write segment` };
    }
    if (nextAddress !== sentAddress + sentLength) {
        return {
            ok: false,
            reason: `echoed next address 0x${nextAddress.toString(16)} != 0x${(sentAddress + sentLength).toString(16)}`,
        };
    }
    if (writtenCount !== sentLength) return { ok: false, reason: `wrote ${writtenCount} of ${sentLength} bytes` };
    if (verify !== WRITE_VERIFY.ok) return { ok: false, reason: `verify byte ${verify}: ${describeWriteVerify(verify)}` };
    return { ok: true, ack };
}
