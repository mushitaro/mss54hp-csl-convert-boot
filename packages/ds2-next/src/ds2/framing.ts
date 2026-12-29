import { Ds2Failure } from '../failure.ts';
import type { Framing, FrameStep } from '../peer.ts';

/*
 * address, length, body..., check. The length counts every byte of the telegram, and the check is the XOR of
 * all bytes before it. In an answer the first body byte is the status. All 61 modules with this form
 * on record are framed the same way, whatever their address.
 */

/** Address, length and check. */
const FRAME_BYTES = 3;
/** A body has at least the command or the status: `12 04 A0 B6`. */
const SHORTEST = FRAME_BYTES + 1;
const LENGTH_AT = 1;

const isByte = (value: number) => Number.isInteger(value) && value >= 0 && value <= 0xff;
const xor = (bytes: Uint8Array) => bytes.reduce((sum, b) => sum ^ b, 0);

/** The content of a request. Checked here, because a `Uint8Array` would quietly cut a number down to a byte. */
export function body(...content: number[]): Uint8Array {
    if (!content.every(isByte)) {
        throw new Ds2Failure('bad-request', 'a telegram is made of whole numbers from 0 to 255');
    }
    return Uint8Array.from(content);
}

export const ds2Framing: Framing = {
    encode(address, content) {
        if (content.length === 0) throw new Ds2Failure('bad-request', 'a telegram needs a command');
        const head = body(address, content.length + FRAME_BYTES, ...content); // too much does not fit the length byte
        return Uint8Array.from([...head, xor(head)]);
    },

    examine(bytes): FrameStep {
        const total = bytes[LENGTH_AT];
        if (total === undefined) return { kind: 'more', total: LENGTH_AT + 1 };
        if (total < SHORTEST) return { kind: 'broken', reason: `a telegram cannot be ${total} bytes long` };
        if (bytes.length < total) return { kind: 'more', total };
        const whole = bytes.subarray(0, total);
        if (xor(whole) !== 0) return { kind: 'broken', reason: 'the check does not come out' };
        return { kind: 'frame', total, frame: { address: whole[0]!, body: whole.slice(LENGTH_AT + 1, -1) } };
    },
};
