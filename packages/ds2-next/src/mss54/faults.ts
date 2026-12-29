import { Ds2Failure } from '../failure.ts';
import { bigEndian, needBytes } from '../ds2/bytes.ts';

/*
 * Words, units and factors are in BMW's tables, which this part does not carry; it hands over the numbers they are
 * looked up with.
 */

/** In front of the entries stands one byte that no job reads. */
const LEAD_BYTES = 1;
const ENTRY_BYTES = 22;
const PRESENT = 1 << 6;
const SPORADIC = 1 << 7;
const SETS_AT = 4;
const SET_BYTES = 6;
const MOST_SETS = 3;
/** The hour counters have 16 bits and count tenths. */
const HOURS_WRAP = 0x10000;
const PER_HOUR = 10;

export interface FaultSet {
    /** Four values: each is multiplied and shifted as BMW's tables say for the place. */
    readonly values: Uint8Array;
    /** `null` when the DME did not send its hours. */
    readonly hoursAgo: number | null;
}

export interface FaultEntry {
    /** The key of the place in BMW's tables. */
    readonly place: number;
    /** Bits 0 to 7 pick the words of BMW's tables. */
    readonly kinds: number;
    readonly present: boolean;
    readonly sporadic: boolean;
    readonly frequency: number;
    readonly logistics: number;
    /** What the DME noted when the fault occurred, up to three times. */
    readonly sets: readonly FaultSet[];
    readonly bytes: Uint8Array;
}

export interface FaultMemory {
    /** `null` when the DME did not send it, as in an answer that is only the count. */
    readonly hoursNow: number | null;
    /** That it is the time of the last clearing is taken from BMW's name for it only. `null` as above. */
    readonly hoursBefore: number | null;
    readonly entries: readonly FaultEntry[];
}

/** The answer to request 0. BMW's jobs go by the count alone and look at no length. */
export function readFaultHead(data: Uint8Array): { count: number } & Pick<FaultMemory, 'hoursBefore' | 'hoursNow'> {
    needBytes(data, 1, 'the head of the fault memory');
    const hoursAt = (i: number) => (data.length < i + 2 ? null : bigEndian(data.subarray(i, i + 2)) / PER_HOUR);
    return { count: data[0]!, hoursBefore: hoursAt(1), hoursNow: hoursAt(3) };
}

/**
 * The answer to request n: one entry, or several. As BMW's job does, bytes after the last whole entry are
 * left alone. Without a whole entry that job asks the same again for ever; here it is a failure.
 */
export function readFaultEntries(data: Uint8Array, hoursNow: number | null): FaultEntry[] {
    const body = data.subarray(LEAD_BYTES);
    const whole = Math.floor(body.length / ENTRY_BYTES);
    if (whole < 1) throw new Ds2Failure('wrong-size', `${data.length} bytes hold no whole fault entry`);
    return Array.from({ length: whole }, (_, i) =>
        readEntry(body.slice(i * ENTRY_BYTES, (i + 1) * ENTRY_BYTES), hoursNow));
}

function readEntry(bytes: Uint8Array, hoursNow: number | null): FaultEntry {
    const [place = 0, kinds = 0, frequency = 0, logistics = 0] = bytes;
    return {
        place,
        kinds,
        present: (kinds & PRESENT) !== 0,
        sporadic: (kinds & SPORADIC) !== 0,
        frequency,
        logistics,
        sets: Array.from({ length: Math.min(frequency, MOST_SETS) }, (_, i) => {
            const set = bytes.slice(SETS_AT + i * SET_BYTES, SETS_AT + (i + 1) * SET_BYTES);
            return { values: set.slice(0, 4), hoursAgo: hoursNow === null ? null : hoursBetween(bigEndian(set.subarray(4)), hoursNow) };
        }),
        bytes,
    };
}

function hoursBetween(thenTenths: number, hoursNow: number): number {
    const tenths = Math.round(hoursNow * PER_HOUR) - thenTenths;
    return ((tenths + HOURS_WRAP) % HOURS_WRAP) / PER_HOUR;
}
