export type LinkErrorCode =
    /** The app's gate said no. Nothing was sent. */
    | 'gate-closed'
    /** A write without a valid permit. Nothing was sent. */
    | 'no-permit'
    | 'no-answer'
    /** An answer began and stopped in the middle. */
    | 'cut-short'
    /** An answer came and was damaged, or belonged to something else. */
    | 'broken-answer'
    /** The wire did not return the bytes that were sent. */
    | 'not-returned'
    /** The receiver reported a break, framing, parity or overrun error, or the wire never went quiet. */
    | 'line-disturbed'
    /** The other side understood and refused, or stayed busy. `reply` holds what it said. */
    | 'declined'
    /** The cable is gone. */
    | 'lost'
    | 'cancelled'
    | 'closed';

/**
 * What is known about the other side after a failure.
 * - `not-sent`: it never got the request.
 * - `unknown`: it may have acted on it. After a write, find out by reading; do not write again blindly.
 * - `answered`: it got the request and said no.
 */
export type Outcome = 'not-sent' | 'unknown' | 'answered';

export class LinkError extends Error {
    readonly code: LinkErrorCode;
    readonly outcome: Outcome;
    readonly reply: Uint8Array | null;

    constructor(
        code: LinkErrorCode,
        message: string,
        details: { outcome?: Outcome; reply?: Uint8Array; cause?: unknown } = {},
    ) {
        super(message, details.cause === undefined ? undefined : { cause: details.cause });
        this.name = 'LinkError';
        this.code = code;
        this.outcome = details.outcome ?? 'not-sent';
        this.reply = details.reply ?? null;
    }
}
