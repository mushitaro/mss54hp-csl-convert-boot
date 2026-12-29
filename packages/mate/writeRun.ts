/**
 * The permit for a write run, kept out of the package's front door: an app that never imports this
 * file cannot start one.
 */
import type { Peer } from './peer.ts';

/**
 * Allows one run that changes this device. It carries the app's own answer to "may these bytes be
 * sent once?", which is asked right before every `sendOnce`: only the app knows which places of a
 * device may be changed, and without that answer nothing is sent.
 */
export interface WriteRunPermit {
    readonly peer: Peer;
    readonly covers: (body: Uint8Array) => boolean;
    /** `performance.now()` milliseconds. The run must have begun by then; it may last longer. */
    readonly expiresAt: number;
}

/** Made where the approval happened, for example behind the button a person pressed. */
export function permitWriteRun(peer: Peer, covers: (body: Uint8Array) => boolean, startWithinMs: number): WriteRunPermit {
    return Object.freeze({ peer, covers, expiresAt: performance.now() + startWithinMs });
}

/** Why the permit does not open a run for this peer, or null when it does. */
export function runPermitProblem(permit: WriteRunPermit, peer: Peer): string | null {
    if (typeof permit?.covers !== 'function') return 'The permit does not say what may be sent';
    if (permit.peer !== peer) return `The permit is for ${permit.peer.name}`;
    if (performance.now() > permit.expiresAt) return 'The permit has run out';
    return null;
}
