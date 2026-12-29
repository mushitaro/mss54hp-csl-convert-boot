import type { Frame, Judgement, Peer, Talk, Timing } from '../peer.ts';
import { ds2Framing } from './framing.ts';
import { logIn, type LoginRules } from './login.ts';
import { COMMAND, isLoginChallenge, memoryAsked, request } from './requests.ts';

/** The same in MSS54, SMG2, KOMBI46 and KOMBI46R. Every other status is a refusal. */
const ACCEPTED = 0xa0;
const WORKING = 0xa1;

/** What sets one module apart from another. All of them share the framing and one question, one answer. */
export interface Ds2Device {
    readonly name: string;
    readonly address: number;
    /**
     * What the module's SGBD sets for the line. There is no `busy`: the SGBDs ask again without end, and no
     * source says when to stop.
     */
    readonly timing: Timing;
    /**
     * Instead of `timing`, where the peer logs in. A link has one rest for all requests, and a rest
     * shown to do for reads (`shownRest`) has not been tried on a login.
     */
    readonly loginTiming?: Timing;
    /** How many bytes a memory request brings, where that is known. */
    readonly memoryBytes?: (segment: number, count: number) => number | null;
    readonly login?: LoginRules;
}

export interface Ds2Options {
    /** The module's own unless given. */
    readonly timing?: Timing;
    /** How often to send `keepDiagnosis`. No source says how often is enough, so there is no default. */
    readonly keepAliveMs?: number;
}

export interface Ds2LoginOptions extends Ds2Options {
    /**
     * Log in before the first request. Reading the identity goes without, and did on the car.
     * The key has not met a car yet, and a refused login ends the connection.
     */
    readonly login: boolean;
    /** The number for the login challenge; drawn at random unless given. */
    readonly loginNumber?: () => number;
}

export function ds2Peer(device: Ds2Device, options: Ds2Options | Ds2LoginOptions = {}): Peer {
    const { name, address, memoryBytes, login } = device;
    const { keepAliveMs } = options;
    const logsIn = login !== undefined && 'login' in options && options.login;
    const timing = logsIn ? (device.loginTiming ?? device.timing) : device.timing;
    return {
        name,
        address,
        framing: ds2Framing,
        timing: options.timing ?? timing,
        judge: (sent, reply) => judge(sent, reply, address, memoryBytes),
        // An answer begins with the address of the module that sends it.
        isOwn: (bytes) => bytes[0] === address,
        parting: request.endDiagnosis(),
        ...(logsIn && {
            prepare: (talk: Talk) => logIn(talk, address, login, options.loginNumber),
        }),
        ...(keepAliveMs !== undefined && { keepAlive: { body: request.keepDiagnosis(), everyMs: keepAliveMs } }),
    };
}

/** `sent` is the body of the request, without address, length and check. */
function judge(sent: Uint8Array, reply: Frame, address: number, memoryBytes: Ds2Device['memoryBytes']): Judgement {
    if (reply.address !== address) return 'unrelated';
    const [status] = reply.body;
    if (status === ACCEPTED) {
        // DS2 does not say what it answers; memory is the one request that tells the size to expect.
        if (sent[0] !== COMMAND.memory) return 'answer';
        const { segment, count } = memoryAsked(sent);
        const expected = memoryBytes?.(segment, count) ?? null;
        return expected === null || reply.body.length - 1 === expected ? 'answer' : 'unrelated';
    }
    // The SGBD's jobs send the same request again on A1. Only the login key they send once.
    const isKey = sent[0] === COMMAND.login && !isLoginChallenge(sent);
    return status === WORKING && !isKey ? 'ask-again' : 'declined';
}
