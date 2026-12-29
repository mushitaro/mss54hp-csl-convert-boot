import { Ds2Failure } from '../failure.ts';
import type { Talk } from '../peer.ts';
import { ds2Framing } from './framing.ts';
import { request } from './requests.ts';

/** Where the modules differ in the same login. */
export interface LoginRules {
    /** The number to send is 0 up to one less than this. */
    readonly numbers: number;
    /** Whether a first data byte of 0 says that no key is wanted. */
    readonly zeroMeansNoKey: boolean;
    readonly answerMs: number;
}

/*
 * MSS54 and SMG II have the same formula. Positions count from the start of the telegram, address
 * first, because the middle one can fall on any byte of it.
 */
const KEY_BYTES = 4;
const FIRST = 18;
const THIRD = 41;
const WRAP = 46;

export function loginKey(challengeAnswer: Uint8Array, number: number): number[] {
    // The jobs look at no length: a longer answer goes through the same formula.
    const at = (i: number) => {
        const value = challengeAnswer[i];
        if (value === undefined) throw new Ds2Failure('wrong-size', `the login answer has no byte ${i}, which the key needs`);
        return value;
    };
    return Array.from({ length: KEY_BYTES }, (_, n) => (at(FIRST + n) + at((number + n) % WRAP) + at(THIRD + n)) & 0xff);
}

export async function logIn(talk: Talk, address: number, rules: LoginRules, chosen?: () => number): Promise<void> {
    const { numbers, zeroMeansNoKey, answerMs } = rules;
    const number = chosen?.() ?? Math.floor(Math.random() * numbers);
    if (number >= numbers) throw new Ds2Failure('bad-request', `the login number ${number} is not 0 to ${numbers - 1}`);
    const answer = await talk.read(request.loginChallenge(number), { answerMs });
    if (zeroMeansNoKey && answer[1] === 0) return;
    // The key is made from the telegram as it was on the line, which the framing gives back exactly.
    const key = loginKey(ds2Framing.encode(address, answer), number);
    await talk.read(request.loginKey(key), { answerMs, tries: 1 }); // a key fits only the answer it was made from
}
