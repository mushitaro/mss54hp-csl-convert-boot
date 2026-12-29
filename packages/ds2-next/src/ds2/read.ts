import { Ds2Failure } from '../failure.ts';
import type { ReadOptions, Talk } from '../peer.ts';
import { request } from './requests.ts';

/** What follows the status. The peer has judged the status by the time an answer gets here. */
export const ask = async (talk: Talk, body: Uint8Array, options?: ReadOptions): Promise<Uint8Array> =>
    (await talk.read(body, options)).slice(1);

/** The identity is what tells which module this is, so it must not hang on a login. */
export const askIdentity = (talk: Talk): Promise<Uint8Array> => ask(talk, request.identity(), { unprepared: true });

/** For a module that does not take as much at once as the one on record. */
export interface PieceOption {
    readonly mostAtOnce?: number;
}

export interface MemoryRead {
    readonly segment: number;
    readonly address: number;
    /** In the module's own unit, as `address`. */
    readonly count: number;
    /** The most to ask for at once. */
    readonly piece: number;
    /** The first address that is not there. */
    readonly end?: number;
    readonly bytesPerUnit?: number;
}

const THREE_BYTES_END = 0x1000000;
/** What an answer has room for: its length byte also counts address, length, status and check. */
const MOST_IN_ANSWER = 0xff - 4;

/** Longer reads go in pieces, so memory that changes meanwhile is not seen at one moment. */
export async function readMemory(talk: Talk, what: MemoryRead): Promise<Uint8Array> {
    const { segment, address, count, piece, end = THREE_BYTES_END, bytesPerUnit = 1 } = what;
    if (!Number.isInteger(count) || count < 1 || address + count > end) {
        throw new Ds2Failure('bad-request', `${count} from ${address} are not in the memory`);
    }
    if (!(piece >= 1) || piece * bytesPerUnit > MOST_IN_ANSWER) {
        throw new Ds2Failure('bad-request', `${piece} at once does not fit in an answer`);
    }
    const all = new Uint8Array(count * bytesPerUnit);
    for (let done = 0; done < count; done += piece) {
        const size = Math.min(piece, count - done);
        const got = await ask(talk, request.memory(segment, address + done, size));
        if (got.length !== size * bytesPerUnit) {
            throw new Ds2Failure('wrong-size', `asked for ${size * bytesPerUnit} bytes and got ${got.length}`);
        }
        all.set(got, done * bytesPerUnit);
    }
    return all;
}
