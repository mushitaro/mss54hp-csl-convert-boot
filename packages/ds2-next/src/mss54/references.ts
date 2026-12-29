import { cut, mapSpans, textField, type Span, type TextField, type TextFields } from '../ds2/bytes.ts';

/*
 * Which field is what people call the program number is not known, so none has that name.
 */

const HARDWARE = { makerMark: [0, 2], project: [3, 7] } as const satisfies Record<string, Span>;
/**
 * BMW's job for the backup finds the last two fields of `PROGRAM` at 12 and 19, not where they are in the reference
 * itself, and no file says why. So the backup has no names for them here.
 */
const BACKUP = { ...HARDWARE, programVersion: [8, 11] } as const satisfies Record<string, Span>;
const PROGRAM = { ...BACKUP, bmwHardware: [36, 42], bmwProgramVersion: [57, 63] } as const satisfies Record<string, Span>;
/** The program version is that of the program these data are for. */
const DATA = { ...BACKUP, dataSet: [12, 15] } as const satisfies Record<string, Span>;

export const PROGRAM_REFERENCE_BYTES = 70;
export const SHORT_REFERENCE_BYTES = 16;

/** What the first byte is while nothing has been written there. */
const NOT_WRITTEN = 0xff;

type Reference<Spans> = TextFields<Spans> & {
    /** Whether anything has been written there yet. */
    readonly written: boolean;
    readonly bytes: Uint8Array;
};
export type HardwareReference = Reference<typeof HARDWARE>;
export type ProgramBackup = Reference<typeof BACKUP>;
export type ProgramReference = Reference<typeof PROGRAM>;
export type DataReference = Reference<typeof DATA>;

/** The jobs end a text at the first 00. */
function endedText(bytes: Uint8Array): TextField {
    const end = bytes.indexOf(0);
    return { text: textField(end < 0 ? bytes : bytes.slice(0, end)).text, bytes };
}
const reader = <K extends string>(spans: Readonly<Record<K, Span>>) => (bytes: Uint8Array): Reference<Record<K, Span>> => ({
    ...mapSpans(spans, (span) => endedText(cut(bytes, span))),
    written: bytes[0] !== NOT_WRITTEN,
    bytes,
});
export const readHardwareReference = reader(HARDWARE);
export const readProgramBackup = reader(BACKUP);
export const readProgramReference = reader(PROGRAM);
export const readDataReference = reader(DATA);
