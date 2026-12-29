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

/** With `not-returned`: what the wire gave back instead of the request. */
export type Returned = 'nothing' | 'part' | 'other';

export class LinkError extends Error {
    readonly code: LinkErrorCode;
    readonly outcome: Outcome;
    readonly reply: Uint8Array | null;
    /**
     * True when it was the device's `prepare` that failed, before the request itself. `code` and
     * `reply` are then those of the step of the preparation that failed, and `outcome` says
     * `not-sent`, because the request never went out.
     */
    readonly preparing: boolean;
    /**
     * Set with `not-returned`. `nothing`: no byte came back, as with a cable that is not on the
     * car. `part`: it began and stopped. `other`: as many bytes came back, and they differ.
     */
    readonly returned: Returned | null;
    /**
     * The bytes that came where the answer should have been, as far as the link took them: with
     * `cut-short` and `broken-answer` what arrived of the answer, damage included; with
     * `not-returned` what the wire gave back instead of the request. Null when there were none.
     * They are for showing and for records. Nothing in them is checked.
     */
    readonly received: Uint8Array | null;

    constructor(
        code: LinkErrorCode,
        message: string,
        details: { outcome?: Outcome; reply?: Uint8Array | null; cause?: unknown; preparing?: boolean; returned?: Returned; received?: Uint8Array | null } = {},
    ) {
        super(message, details.cause === undefined ? undefined : { cause: details.cause });
        this.name = 'LinkError';
        this.code = code;
        this.outcome = details.outcome ?? 'not-sent';
        this.reply = details.reply ?? null;
        this.preparing = details.preparing === true;
        this.returned = details.returned ?? null;
        this.received = details.received && details.received.length > 0 ? details.received.slice() : null;
    }
}
