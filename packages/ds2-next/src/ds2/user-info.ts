/* The user info field: one entry for each time a module was programmed. */

export const USER_INFO_ENTRY_BYTES = 46;
export const USER_INFO_MOST_ENTRIES = 14;

export const VIN_BYTES = 13;
/** Also the letters of SMG II's change number. */
export const VIN_LETTERS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const VIN_LENGTH = 17;
const BITS_PER_LETTER = 6;
const UNUSED_BITS = 2;

/** As the numbers stand in the module, in range or not. */
export interface CalendarDate {
    readonly day: number;
    readonly month: number;
    /** The last two digits. */
    readonly year: number;
}

export type UserInfo<Entry> =
    | { readonly state: 'empty' }
    | { readonly state: 'programmed'; readonly times: number; readonly current: Entry };

/** 17 letters of 6 bits, highest bit first, after 2 bits that are not used. */
export function unpackVin(packed: Uint8Array): string | null {
    const bits = Array.from(packed, (b) => b.toString(2).padStart(8, '0')).join('').slice(UNUSED_BITS);
    const letters: (string | undefined)[] = Array.from({ length: VIN_LENGTH }, (_, i) =>
        VIN_LETTERS[parseInt(bits.slice(i * BITS_PER_LETTER, (i + 1) * BITS_PER_LETTER), 2)]);
    return letters.includes(undefined) ? null : letters.join('');
}

/** 5 bits of day, 4 of month, 7 of year, from the top. */
export const unpackDate = (bits: number): CalendarDate => ({ day: bits >> 11, month: (bits >> 7) & 0x0f, year: bits & 0x7f });

/** Entries are filled from the front, so the last one before a blank is the current one. `null` is a blank. */
export async function lastEntry<Entry>(entryAt: (index: number) => Promise<Entry | null>): Promise<UserInfo<Entry>> {
    let times = 0;
    let current: Entry | null = null;
    while (times < USER_INFO_MOST_ENTRIES) {
        const entry = await entryAt(times);
        if (entry === null) break;
        current = entry;
        times += 1;
    }
    return current === null ? { state: 'empty' } : { state: 'programmed', times, current };
}
