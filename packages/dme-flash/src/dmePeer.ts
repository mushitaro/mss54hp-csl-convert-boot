/**
 * What Mate's link has to be told about this DME: where a DS2 telegram begins and ends, which answer belongs
 * to which request, and which read tells a late answer from the next one. Mate knows none of it. The
 * telegrams are built and checked by `ported/ds2-tool`, which stays here.
 *
 * A body, here and in the link, is the frame without its address, length and checksum: a command byte or a
 * status byte first.
 */
import type { Frame, FrameStep, Framing, Judgement, Peer } from '../../mate/index';
import { buildDs2Frame, DME_DS2_ADDRESS, Ds2Status, parseDs2Frame, toHex } from './ported/ds2-tool/ds2';
import { Segment } from './ported/ds2-tool/programming';
import { SEED_RESPONSE_LENGTH } from './ported/ds2-tool/seedKey';
import { SERVICE_BLOCK_DS2, ServiceBlock } from './ported/ds2-tool/serviceBlock';
import { buildReadTelegram, Command } from './telegrams';

export const DS2_FRAMING: Framing = {
    encode: (address, body) => buildDs2Frame(address, body),
    examine(bytes: Uint8Array, from?: number): FrameStep {
        if (bytes.length < 2) return { kind: 'more', total: 2 };
        // The address is checked BEFORE the length byte is believed. Out of frame, a bogus length would
        // consume up to 253 further bytes, which swallows the answer that was actually coming and leaves
        // every exchange after it one frame behind.
        if (from !== undefined && bytes[0] !== from) {
            return { kind: 'broken', reason: 'response out of frame: expected address'
                + ` 0x${from.toString(16).padStart(2, '0')}, got ${toHex(bytes.subarray(0, 2))}` };
        }
        const total = bytes[1]!;
        if (total < 3) return { kind: 'broken', reason: `response declared a length of ${total}, which cannot be a DS2 frame` };
        if (bytes.length < total) return { kind: 'more', total };
        const full = bytes.subarray(0, total);
        const parsed = parseDs2Frame(full);
        if (!parsed.ok) return { kind: 'broken', reason: `${parsed.error}\n  frame: ${toHex(full)}` };
        return { kind: 'frame', total, frame: { address: parsed.address!, body: parsed.data! } };
    },
};

/** Data an acknowledgement carries at most. The longest is a flash write's verdict, 6 bytes. */
const LONGEST_SHORT_ANSWER = 8;

/**
 * The lengths a marker can have: longer than any acknowledgement, and a whole number of words. A read that
 * is waited for never shares its length with the marker in front of it.
 */
const MARKER_LENGTHS = Array.from({ length: 16 }, (_, i) => 10 + 2 * i);

/**
 * The marker: a small read that goes out before the next request once an answer failed to come.
 *
 * A memory answer does not say which address it is for, so one that comes late fits the next read of the
 * same length. The DME answers in turn: when a length arrives that nobody else waits for, everything asked
 * before it is over.
 *
 * It reads the programming counter's place, through the segment that needs no access level: a read the DME
 * would refuse could not be told from an earlier refusal.
 */
export function markerFor(open: readonly Uint8Array[]): Uint8Array | null {
    const waitedFor = new Set(open.filter((body) => body[0] === Command.ReadMemory).map((body) => body[5]));
    const length = MARKER_LENGTHS.find((n) => !waitedFor.has(n));
    return length === undefined ? null : buildReadTelegram(0x00, SERVICE_BLOCK_DS2.master + ServiceBlock.counterOffset, length);
}

/**
 * One of this tool's own requests, back from the line too late to be taken as its echo. The DME's address is
 * the same in both directions, so the first byte is all that tells the two apart: every command is below
 * 0xA0, every status is not.
 */
export const isOwnRequest = (body: Uint8Array): boolean => body[0]! < Ds2Status.Ack;

/**
 * What an answer is to a request. "Unrelated" only decides whether it closes the request: an intact answer
 * that comes when nothing else is open still reaches the caller, who says what is wrong with it.
 */
function judge(request: Uint8Array, { body }: Frame): Judgement {
    if (isOwnRequest(body)) return 'unrelated';
    if (body[0] === Ds2Status.Busy) return 'ask-again';
    if (body[0] !== Ds2Status.Ack) return 'declined';
    const length = body.length - 1;
    const fits = (yes: boolean): Judgement => (yes ? 'answer' : 'unrelated');
    switch (request[0]) {
        case Command.ReadMemory:
            return fits(length === request[5]);
        case Command.Ident:
            return fits(length > 0 && body.subarray(1).every((byte) => byte >= 0x20 && byte < 0x7f));
        case Command.Login:
            // Both steps of the login share the command. The request for the seed is the one that begins with "BMW".
            return fits(request[1] === 0x42 && request[2] === 0x4d && request[3] === 0x57
                ? body.length === SEED_RESPONSE_LENGTH - 3 : length <= LONGEST_SHORT_ANSWER);
        case Command.ProgramControl: {
            if (length === 0) return 'answer';
            if (length < 6 || length > LONGEST_SHORT_ANSWER || body[1] !== request[1]) return 'unrelated';
            const at = (bytes: Uint8Array): number => (bytes[2]! << 16) | (bytes[3]! << 8) | bytes[4]!;
            // A write's answer names the place behind it, a control command's the place it was given.
            return fits(at(body) === at(request) + (request[1] === Segment.Write ? request[5]! : 0));
        }
        default:
            return fits(length <= LONGEST_SHORT_ANSWER);
    }
}

const plain: Peer = {
    name: 'The DME', address: DME_DS2_ADDRESS, framing: DS2_FRAMING, judge,
    // The app gives each request its own time. No silence after an answer: the DME takes the next request at once.
    timing: { answerMs: 2000, restMs: 0 },
};

/**
 * One DME, described twice. IDENT, the login and the change of speed go out without a marker: they are asked
 * of a DME that was just powered up, or whose speed is in doubt, and their answers cannot be taken for one
 * another.
 */
export const dmeAt = (address: number): { readonly plain: Peer; readonly marked: Peer } => {
    const here = { ...plain, address };
    return { plain: here, marked: { ...here, marker: markerFor } };
};
