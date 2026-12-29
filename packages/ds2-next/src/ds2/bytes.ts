import { Ds2Failure } from '../failure.ts';

/* Reading answers. Positions count from the first byte after the status. */

export function needBytes(data: Uint8Array, least: number, what: string): void {
    if (data.length < least) {
        throw new Ds2Failure('wrong-size', `${what} needs ${least} bytes, the answer has ${data.length}`);
    }
}

/** Highest byte first. */
export const bigEndian = (bytes: Uint8Array): number => bytes.reduce((n, b) => n * 256 + b, 0);

/** Both ends belong to it. */
export type Span = readonly [from: number, to: number];
export const cut = (data: Uint8Array, [from, to]: Span) => data.slice(from, to + 1);

export function mapSpans<K extends string, V>(spans: Readonly<Record<K, Span>>, read: (span: Span) => V): Record<K, V> {
    const entries = (Object.keys(spans) as K[]).map((name) => [name, read(spans[name])] as const);
    return Object.fromEntries(entries) as Record<K, V>;
}

export interface TextField {
    /** `null` when the bytes are not text; an unused field is all FF. */
    readonly text: string | null;
    readonly bytes: Uint8Array;
}
export type TextFields<Spans> = Readonly<Record<keyof Spans, TextField>>;

export function textField(bytes: Uint8Array): TextField {
    const printable = bytes.every((b) => b >= 0x20 && b <= 0x7e);
    return { text: printable ? String.fromCharCode(...bytes) : null, bytes };
}

/** The fields of an answer that are text. */
export function readTexts<K extends string>(data: Uint8Array, spans: Readonly<Record<K, Span>>): Record<K, TextField> {
    return mapSpans(spans, (span) => textField(cut(data, span)));
}

export interface NumberedAddress {
    /** Where in the answer it stands: 0 for the first three bytes, 1 for the next three. */
    readonly number: number;
    readonly address: number;
}
export type AddressFields<Spans> = Readonly<Record<keyof Spans, NumberedAddress>>;

/** The fields of an address list: three bytes each. */
export const readAddresses = <K extends string>(data: Uint8Array, spans: Readonly<Record<K, Span>>): Record<K, NumberedAddress> =>
    mapSpans(spans, (span) => ({ number: span[0] / 3, address: bigEndian(cut(data, span)) }));

/** Two hex digits a byte, which is also how a BCD number reads. */
export const hexDigits = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
