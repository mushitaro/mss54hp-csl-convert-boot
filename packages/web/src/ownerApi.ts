/**
 * The one way this app talks to its own API: `api()` (owner-sync.ts), asked of the gate first.
 *
 * **Why it exists.** The ACW build is open to everyone (GATE_MODE=open). Someone who has not signed
 * in can use all of it, and the privacy policy says that then nothing is sent. The API would answer
 * 401 — but by then the request, and whatever it carries, has left the device. So the question is
 * asked before anything goes: the gate's own status says whether this browser is signed in with the
 * right, and only `active` lets a request out. Asking it carries nothing of the owner's, and the
 * policy names it ("checking whether you are signed in").
 *
 * **Not the same as "lapsed".** The gate answers `expired` both for a lapsed sign-in and for someone
 * who never signed in. `signedInBefore()` tells the two apart on this device, which is what the words
 * on screen and the outbox need: a lapsed owner's records wait for them, a stranger's are not kept
 * for anyone.
 *
 * `unknown` — offline, m3 not answering — is neither: nothing is sent, and nobody is told they are
 * signed out.
 *
 * Every module that sends imports `ownerApi` (or `ownerBytes`, for an answer that is a file) and never
 * `api`; `previewNotice.test.ts` reads the source and says so. Written to be copied: it needs only the
 * canonical owner-sync.ts and this app's `syncAllowed()`. `ownerBytes` is this app's own.
 */

import { api, gateStatus, type ApiResult, type GateState } from './owner-sync';
import { syncAllowed } from './previewNotice';

/** May something of the owner's leave this device now? `notice`: the first-run dialog comes first. */
export async function sendGate(): Promise<GateState | 'notice'> {
    if (!syncAllowed()) return 'notice';
    return (await gateStatus()).state;
}

export interface OwnerResult<T> extends ApiResult<T> {
    /** No request was made, and why. */
    refused?: 'notice' | 'signed-out' | 'unknown';
}

/** `api()`, when the gate says who is asking — and no request at all when it does not. Never throws. */
export async function ownerApi<T = unknown>(
    path: string, init: { method?: string; body?: unknown } = {},
): Promise<OwnerResult<T>> {
    const state = await sendGate();
    if (state === 'active') return api<T>(path, init);
    const none = { ok: false, status: 0, data: null, expired: false, tooLarge: false };
    if (state === 'expired') return { ...none, expired: true, refused: 'signed-out' };
    return { ...none, refused: state };
}

/** A file from this app's API, under the same rule: no request unless the gate says who is asking. */
export async function ownerBytes(path: string): Promise<{ status: number; response: Response | null }> {
    const state = await sendGate();
    if (state !== 'active') return { status: state === 'expired' ? 401 : 0, response: null };
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store' });
    return { status: response.status, response };
}

/**
 * Whether an account was ever confirmed on this device. The key is the canonical outbox's
 * (owner-sync.ts `ACCOUNT_KEY`): the account it stamps a waiting record with.
 */
export function signedInBefore(): boolean {
    try {
        return localStorage.getItem('owner-sync:account') !== null;
    } catch {
        return false;
    }
}
