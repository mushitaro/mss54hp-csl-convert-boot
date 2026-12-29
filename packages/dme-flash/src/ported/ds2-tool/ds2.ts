/**
 * BMW DS2 frame construction and parsing.
 *
 *     +---------+--------+----------------+----------+
 *     | ADDRESS | LENGTH |    DATA ...    | CHECKSUM |
 *     +---------+--------+----------------+----------+
 *
 *  ADDRESS  - ECU diagnostic address; the MSS54/MSS54HP DME is 0x12.
 *  LENGTH   - TOTAL frame length including address, length, data and checksum (= data + 3).
 *  DATA     - command byte followed by its payload.
 *  CHECKSUM - XOR of every preceding byte of the frame.
 *
 * Ported from karter16's MSS54 DS2 Tool, by way of the tuner's `ds2.ts`. The diagnosis PWA's
 * `js/ds2.js` agrees on every rule encoded here, which is the reason this file can be trusted with
 * bytes bound for flash.
 *
 * Pure byte work: no transport, no timers, no retries. Framing is the one layer that must be
 * exactly right before anything else can be debugged, so it is kept alone and fully tested.
 */

/** Diagnostic address of the MSS54 / MSS54HP DME on the K-line. */
export const DME_DS2_ADDRESS = 0x12;

/** Bytes of overhead a frame adds to its data: address, length, checksum. */
export const DS2_FRAME_OVERHEAD = 3;

/** Smallest legal frame: address + length + checksum, with no data. */
export const DS2_MIN_FRAME_LENGTH = 3;

/**
 * The length byte is a single byte, so a frame can never exceed 255 bytes and its data can
 * never exceed 252. The write path is capped far below this by WRITE_CHUNK_MAX; this is only
 * the framing ceiling.
 */
export const DS2_MAX_FRAME_LENGTH = 0xff;
export const DS2_MAX_DATA_LENGTH = DS2_MAX_FRAME_LENGTH - DS2_FRAME_OVERHEAD;

/** XOR of every byte. The DS2 checksum, and also how a frame's checksum is verified. */
export function ds2Checksum(bytes: Uint8Array): number {
    let c = 0;
    for (const b of bytes) c ^= b;
    return c & 0xff;
}

/** Build a complete DS2 frame around `data` (which begins with the command byte). */
export function buildDs2Frame(address: number, data: Uint8Array): Uint8Array {
    if (data.length > DS2_MAX_DATA_LENGTH) {
        throw new Error(
            `DS2 data length ${data.length} exceeds ${DS2_MAX_DATA_LENGTH};`
            + ' the length byte cannot describe this frame');
    }
    const frame = new Uint8Array(data.length + DS2_FRAME_OVERHEAD);
    frame[0] = address & 0xff;
    frame[1] = frame.length & 0xff;
    frame.set(data, 2);
    frame[frame.length - 1] = ds2Checksum(frame.subarray(0, frame.length - 1));
    return frame;
}

/**
 * Response status bytes, as reported by the reference tuner against a real DME.
 *
 * Only `Ack` means the request was carried out. A positive status is necessary but never
 * sufficient for a write: the write response also carries an echoed address, a written count
 * and a verify byte, and all four must agree (see telegrams.ts).
 */
export const Ds2Status = {
    Ack: 0xa0,
    Busy: 0xa1,
    Rejected: 0xa2,
    ParameterError: 0xb0,
    FunctionError: 0xb1,
    Nak: 0xff,
} as const;
export type Ds2StatusValue = (typeof Ds2Status)[keyof typeof Ds2Status];

/** Human-readable name for a status byte, for logs and error messages. */
export function describeDs2Status(status: number): string {
    switch (status) {
        case Ds2Status.Ack: return 'ACK';
        case Ds2Status.Busy: return 'BUSY';
        case Ds2Status.Rejected: return 'REJECTED (0xA2 - session or access level)';
        case Ds2Status.ParameterError: return 'PARAMETER ERROR (0xB0 - address or value refused)';
        case Ds2Status.FunctionError: return 'FUNCTION ERROR (0xB1)';
        case Ds2Status.Nak: return 'NAK';
        default: return `unknown status 0x${status.toString(16).padStart(2, '0')}`;
    }
}

export interface Ds2Response {
    readonly ok: boolean;
    readonly address?: number;
    readonly length?: number;
    /** Frame contents between the length byte and the checksum. First byte is the status. */
    readonly data?: Uint8Array;
    readonly checksum?: number;
    readonly error?: string;
}

/**
 * Total frame length declared by a buffer, or -1 while the length byte has not arrived.
 *
 * A reader uses this to know when to stop reading rather than waiting for a timeout, which is
 * what keeps a slow-but-healthy link from being mistaken for a dead one.
 */
export function expectedDs2Length(buf: Uint8Array): number {
    return buf.length >= 2 ? (buf[1] ?? -1) : -1;
}

/** Parse a response frame. Never throws: a malformed frame is data about the link. */
export function parseDs2Frame(buf: Uint8Array): Ds2Response {
    if (buf.length < DS2_MIN_FRAME_LENGTH) {
        return { ok: false, error: `frame too short (${buf.length} bytes, minimum ${DS2_MIN_FRAME_LENGTH})` };
    }
    const address = buf[0] ?? 0;
    const length = buf[1] ?? 0;
    if (length < DS2_MIN_FRAME_LENGTH) {
        return { ok: false, address, length, error: `declared length ${length} is below the minimum ${DS2_MIN_FRAME_LENGTH}` };
    }
    if (buf.length < length) {
        return { ok: false, address, length, error: `incomplete frame (${buf.length}/${length} bytes)` };
    }
    const frame = buf.subarray(0, length);
    const checksum = frame[length - 1] ?? 0;
    const calculated = ds2Checksum(frame.subarray(0, length - 1));
    const data = frame.slice(2, length - 1);
    if (calculated !== checksum) {
        return {
            ok: false, address, length, data, checksum,
            error: `checksum mismatch (computed 0x${calculated.toString(16).padStart(2, '0')},`
                + ` frame carries 0x${checksum.toString(16).padStart(2, '0')})`,
        };
    }
    return { ok: true, address, length, data, checksum };
}

/** Status byte of a parsed response, or undefined when it carried no data. */
export function statusOf(response: Ds2Response): number | undefined {
    return response.data?.[0];
}

/** True when the frame parsed cleanly and the DME answered ACK. */
export function isPositive(response: Ds2Response): boolean {
    return response.ok && statusOf(response) === Ds2Status.Ack;
}

/** Format bytes as spaced uppercase hex - the form every reference log and doc uses. */
export function toHex(bytes: Uint8Array): string {
    return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}
