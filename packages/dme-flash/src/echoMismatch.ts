/**
 * What a wrong echo says about the line.
 *
 * "Unexpected K-line echo" was the single most common failure on real vehicles, and the message
 * alone could not tell the operator which of two completely different problems they had. One is
 * repaired by clearing a buffer; the other is repaired by getting under the dashboard. This project's
 * own diagnosis, first written for the tuner.
 */
import { DME_DS2_ADDRESS, Ds2Status } from './ported/ds2-tool/ds2';

/** What a mismatched echo appears to have been. */
export type EchoFaultKind = 'desync' | 'electrical' | 'unclassified';

export interface EchoMismatchAnalysis {
    /** Byte offset into what we sent that best lines up with what came back. */
    readonly lag: number;
    /** How many byte pairs that alignment actually compared. */
    readonly compared: number;
    /** True when every returned bit is a subset of the sent bits, i.e. only 1→0 flips. */
    readonly allSubset: boolean;
    readonly flips1to0: number;
    readonly flips0to1: number;
    readonly trailingZeroRun: number;
    /** True when the bytes read look like a DS2 response rather than a corrupted echo. */
    readonly looksLikeResponse: boolean;
    readonly kind: EchoFaultKind;
    /** One sentence for the operator, naming the fault and whether software can fix it. */
    readonly verdict: string;
}

function popcount(byte: number): number {
    let n = byte & 0xff;
    let c = 0;
    while (n) { c += n & 1; n >>>= 1; }
    return c;
}

/**
 * Decide whether a bad echo was a buffer desync or an electrical event.
 *
 * The discriminator is bit direction, and it is physics rather than heuristics. Another driver on
 * a K-line can only pull it **low**, so an interfering device turns 1 bits into 0 bits and never
 * the reverse. An echo whose every difference is 1→0 was therefore corrupted on the wire; one
 * that has 0→1 flips cannot have been, and is far more likely to be a stale frame read out of the
 * buffer where the echo belonged.
 *
 * Small alignments are tried because a single dropped leading byte shifts everything by one and
 * would otherwise look like total corruption. The alignment that best fits the "only pulled low"
 * model wins.
 *
 * The two answers lead to opposite advice, which is the whole point of separating them: a desync
 * is repaired by clearing the buffer and retrying, and telling someone to check their cable is a
 * wasted trip. An electrical fault is not repaired by retrying at all, and "check the connection
 * and retry" is the only advice that can work.
 */
export function classifyEchoMismatch(sent: Uint8Array, got: Uint8Array): EchoMismatchAnalysis {
    let trailingZeroRun = 0;
    for (let i = got.length - 1; i >= 0 && got[i] === 0; i--) trailingZeroRun++;

    const looksLikeResponse = got.length >= 3
        && got[0] === DME_DS2_ADDRESS
        && (got[2] === Ds2Status.Ack || got[2] === Ds2Status.Busy || got[2] === Ds2Status.Rejected);

    let best: { lag: number; compared: number; allSubset: boolean; flips1to0: number; flips0to1: number } | null = null;
    for (let lag = 0; lag < Math.min(4, sent.length); lag++) {
        let compared = 0;
        let flips1to0 = 0;
        let flips0to1 = 0;
        let subset = true;
        for (let i = 0; i + lag < sent.length && i < got.length; i++) {
            const s = sent[i + lag] ?? 0;
            const g = got[i] ?? 0;
            compared++;
            flips1to0 += popcount(s & ~g);
            flips0to1 += popcount(~s & g & 0xff);
            if ((g & ~s & 0xff) !== 0) subset = false;
        }
        if (compared === 0) continue;
        const candidate = { lag, compared, allSubset: subset, flips1to0, flips0to1 };
        // Prefer an alignment with no 0→1 flips (physically impossible from an interfering driver),
        // then the one covering the most bytes, then the one with the fewest corrupted bits.
        if (!best
            || (candidate.allSubset && !best.allSubset)
            || (candidate.allSubset === best.allSubset && candidate.compared > best.compared)
            || (candidate.allSubset === best.allSubset && candidate.compared === best.compared
                && candidate.flips1to0 < best.flips1to0)) {
            best = candidate;
        }
    }

    const a = best ?? { lag: 0, compared: 0, allSubset: false, flips1to0: 0, flips0to1: 0 };
    // Needs enough bytes to mean anything: one or two matching bytes prove nothing either way.
    const pulledLow = a.compared >= 3 && a.allSubset && a.flips0to1 === 0;

    const kind: EchoFaultKind = looksLikeResponse ? 'desync'
        : pulledLow || trailingZeroRun >= 2 ? 'electrical'
            : 'unclassified';

    const verdict = looksLikeResponse
        ? 'a stale DS2 response was read where the echo belonged - the buffer is out of frame,'
          + ' which software can repair'
        : pulledLow
            ? 'the K-line was pulled low during our own transmission - an electrical fault in the'
              + ' cable, connector, ground or the DME itself. Retrying cannot repair this.'
            : trailingZeroRun >= 2
                ? 'the line was held low (break / framing errors) - electrical, not a buffer desync'
                : 'unclassified - either a buffer desync or line noise';

    return { ...a, trailingZeroRun, looksLikeResponse, kind, verdict };
}
