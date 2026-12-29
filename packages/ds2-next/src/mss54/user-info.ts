import { bigEndian, needBytes } from '../ds2/bytes.ts';
import { unpackDate, unpackVin, USER_INFO_ENTRY_BYTES, VIN_BYTES, type CalendarDate } from '../ds2/user-info.ts';

/** BMW's job takes an entry for blank when any of its first three bytes is FF. All 00 is not blank. */
const BLANK = 0xff;
const BLANK_BYTES = 3;

export interface UserInfoEntry {
    /** `null` when a six-bit value has no letter. */
    readonly vin: string | null;
    readonly date: CalendarDate;
    readonly softwareNumber: number;
    readonly changeIndex: Uint8Array;
    readonly authorityNumber: number;
    readonly assemblyNumber: number;
    readonly bytes: Uint8Array;
}

/** `null` for a blank entry. */
export function readUserInfoEntry(bytes: Uint8Array): UserInfoEntry | null {
    needBytes(bytes, USER_INFO_ENTRY_BYTES, 'a user info entry');
    if (bytes.subarray(0, BLANK_BYTES).includes(BLANK)) return null;
    return {
        vin: unpackVin(bytes.slice(0, VIN_BYTES)),
        date: unpackDate(bigEndian(bytes.slice(14, 16))),
        softwareNumber: bigEndian(bytes.slice(17, 20)),
        changeIndex: bytes.slice(20, 22),
        authorityNumber: bigEndian(bytes.slice(23, 26)),
        assemblyNumber: bigEndian(bytes.slice(27, 30)),
        bytes,
    };
}
