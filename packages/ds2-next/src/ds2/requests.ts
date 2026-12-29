import { Ds2Failure } from '../failure.ts';
import { body } from './framing.ts';

export const COMMAND = { memory: 0x06, login: 0x90 } as const;

/**
 * Read-side requests only, as bodies. Several modules have the same ones.
 */
export const request = {
    identity: () => body(0x00),
    /** 0 asks how many there are, n for the n-th. What comes back differs from module to module. */
    faults: (from: number) => body(0x04, from),
    /** Segment, three address bytes with the highest first, count. */
    memory: (segment: number, address: number, count: number) => {
        if (!Number.isInteger(address) || address < 0 || address > 0xffffff) {
            throw new Ds2Failure('bad-request', `${address} is not a three-byte address`);
        }
        return body(COMMAND.memory, segment, address >>> 16, (address >>> 8) & 0xff, address & 0xff, count);
    },
    checksums: () => body(0x0a),
    /** The numbers of the blocks differ from module to module. */
    liveBlock: (block: number) => body(0x0b, block),
    systemAddresses: () => body(0x0d),
    makerAddresses: () => body(0x53),
    /** The first telegram of the login: "BMW" and a number the key depends on. */
    loginChallenge: (number: number) => body(COMMAND.login, 0x42, 0x4d, 0x57, number),
    /** The second one. */
    loginKey: (key: readonly number[]) => {
        if (key.length !== 4) throw new Ds2Failure('bad-request', 'a login key is four bytes');
        return body(COMMAND.login, ...key);
    },
    keepDiagnosis: () => body(0x9e),
    endDiagnosis: () => body(0x9f),
} as const;

/** What a memory request asked for: its second and its last byte. */
export const memoryAsked = (sent: Uint8Array): { segment: number; count: number } => ({ segment: sent[1]!, count: sent[5]! });
/** The key telegram has four bytes after the command, the challenge has "BMW" there and the same length. */
export const isLoginChallenge = (sent: Uint8Array): boolean =>
    sent[0] === COMMAND.login && sent[1] === 0x42 && sent[2] === 0x4d && sent[3] === 0x57;
