import type { Peer } from './peer.ts';

/**
 * The app's answer to "may these bytes go out?". It is asked right before every single send,
 * repeats included, and there is no way to build a link without one.
 *
 * `read` means: asking twice does no harm. Only the app can know that, so only the gate can say it.
 * Anything it does not recognise should be refused.
 */
export type Gate = (peer: Peer, body: Uint8Array) => 'read' | 'write' | { readonly refused: string };

/** Allows one write of exactly these bytes to this peer, once, until it runs out. */
export interface WritePermit {
    readonly peer: Peer;
    readonly body: Uint8Array;
    /** `performance.now()` milliseconds. */
    readonly expiresAt: number;
}

/** Made where the approval happened, for example behind the button a person pressed. */
export function permitWrite(peer: Peer, body: Uint8Array, forMs: number): WritePermit {
    // A copy: changing the caller's array afterwards must not change what was approved.
    return Object.freeze({ peer, body: body.slice(), expiresAt: performance.now() + forMs });
}

/** Why the permit does not cover this write, or null when it does. */
export function permitProblem(permit: WritePermit, peer: Peer, body: Uint8Array): string | null {
    if (permit.peer !== peer) return `The permit is for ${permit.peer.name}`;
    if (!sameBytes(permit.body, body)) return 'The permit is for other bytes';
    if (performance.now() > permit.expiresAt) return 'The permit has run out';
    return null;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
