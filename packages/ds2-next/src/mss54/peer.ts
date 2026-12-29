import type { LoginRules } from '../ds2/login.ts';
import { ds2Peer, type Ds2Device, type Ds2LoginOptions } from '../ds2/peer.ts';
import type { Peer, Timing } from '../peer.ts';

const DOCUMENTED: Timing = { answerMs: 500, betweenBytesMs: 50, restMs: 100 };
/** One car: 5,380 reads of 122 bytes and 13,600 reads in a row, none missing. */
export const MSS54_TIMING: Timing = {
    ...DOCUMENTED,
    shownRest: { ms: 1, source: 'a recording of one car' },
};
/** What the SGBD waits for the checksums and the login. */
export const MSS54_SLOW_MS = 2000;

/** The numbers are 0 to 44, and BMW's job stops with OKAY when the first byte is 0. */
const LOGIN: LoginRules = { numbers: 45, zeroMeansNoKey: true, answerMs: MSS54_SLOW_MS };

const MSS54: Ds2Device = {
    name: 'MSS54',
    address: 0x12,
    timing: MSS54_TIMING,
    loginTiming: DOCUMENTED,
    memoryBytes: (_segment, count) => count,
    login: LOGIN,
};

export const mss54Peer = (options: Ds2LoginOptions): Peer => ds2Peer(MSS54, options);
