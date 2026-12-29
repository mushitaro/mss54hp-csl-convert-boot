import { cut, needBytes, readAddresses, readTexts, type AddressFields, type Span, type TextFields } from '../ds2/bytes.ts';

// ---- identity ------------------------------------------------------------------------------------

const IDENTITY = {
    partNumber: [0, 6],
    hardwareNumber: [7, 8],
    codingIndex: [9, 10],
    diagnosisIndex: [11, 12],
    busIndex: [13, 14],
    buildWeek: [15, 16],
    buildYear: [17, 18],
    supplierNumber: [19, 28],
    softwareNumber: [29, 30],
    changeIndex: [31, 32],
    serialNumber: [34, 41],
} as const satisfies Record<string, Span>;
const IDENTITY_BYTES = 42;

export type Identity = TextFields<typeof IDENTITY>;

export function readIdentity(data: Uint8Array): Identity {
    needBytes(data, IDENTITY_BYTES, 'the identity');
    return readTexts(data, IDENTITY);
}

// ---- address lists -------------------------------------------------------------------------------

/** BMW's job has no names for bytes 3 to 44. */
const SYSTEM_ADDRESSES = {
    programmingVoltage: [0, 2],
    dataReference: [45, 47],
    programIdBackup: [48, 50],
    eraseTime: [51, 53],
    hardwareReference: [54, 56],
    programReference: [57, 59],
    userInfo: [60, 62],
    longestTelegram: [63, 65],
    buildDate: [66, 68],
} as const satisfies Record<string, Span>;
const SYSTEM_ADDRESS_BYTES = 69;

/** BMW's job has no names for bytes 33 to 38. */
const MAKER_ADDRESSES = {
    partNumber: [0, 2],
    makerHardware: [3, 5],
    hardwareNumber: [6, 8],
    makerSoftware: [9, 11],
    makerSoftwareMaster: [12, 14],
    makerSoftwareSlave: [15, 17],
    buildWeek: [18, 20],
    buildYear: [21, 23],
    supplierNumber: [24, 26],
    changeIndex: [27, 29],
    serialNumber: [30, 32],
} as const satisfies Record<string, Span>;
/** A value of two bytes, not an address. */
const MAKER_PROGRAMMING_VOLTAGE: Span = [39, 40];
const MAKER_ADDRESS_BYTES = 41;

export type SystemAddresses = AddressFields<typeof SYSTEM_ADDRESSES>;
export type MakerAddresses = AddressFields<typeof MAKER_ADDRESSES> & { readonly programmingVoltage: Uint8Array };

export function readSystemAddresses(data: Uint8Array): SystemAddresses {
    needBytes(data, SYSTEM_ADDRESS_BYTES, 'the system address list');
    return readAddresses(data, SYSTEM_ADDRESSES);
}

export function readMakerAddresses(data: Uint8Array): MakerAddresses {
    needBytes(data, MAKER_ADDRESS_BYTES, 'the maker address list');
    return {
        ...readAddresses(data, MAKER_ADDRESSES),
        programmingVoltage: cut(data, MAKER_PROGRAMMING_VOLTAGE),
    };
}

// ---- checksums -----------------------------------------------------------------------------------

/** Bit 0 upwards. Bits 3 and 7 are not used. */
const CHECKED_AREAS = [
    'master boot', 'master program', 'master data', null,
    'slave boot', 'slave program', 'slave data', null,
] as const;
export type CheckedArea = NonNullable<(typeof CHECKED_AREAS)[number]>;

export interface Checksums {
    /** The areas whose CRC is wrong. A set bit is an error. */
    readonly wrong: readonly CheckedArea[];
    readonly raw: number;
}

export function readChecksums(data: Uint8Array): Checksums {
    needBytes(data, 1, 'the checksum result');
    const raw = data[0]!;
    const wrong = CHECKED_AREAS.filter((area, bit): area is CheckedArea => area !== null && (raw & (1 << bit)) !== 0);
    return { wrong, raw };
}
