/**
 * The seam between the link and a protocol.
 *
 * The link knows time, order and failure. A protocol knows bytes. A protocol is added by writing a
 * `Framing` and a `Peer`; nothing in the link changes for it. Both are plain values and pure
 * functions: no cable, no clock, no state, so they can be tested without either.
 *
 * "Body" is what a message carries once the framing is taken off. The link never looks into it.
 */

/** How one protocol marks where a message begins and ends. */
export interface Framing {
    /** The whole message as it goes on the wire. */
    encode(address: number, body: Uint8Array): Uint8Array;
    /**
     * Looks at what has arrived since the message began, from its first byte. Called again with more
     * bytes until it answers something other than `more`; called with none to learn the first size.
     * `from` is the address the answer is waited for from, where the caller knows it: a framing can
     * then call a message of another address `broken` before it trusts the length in it.
     */
    examine(bytes: Uint8Array, from?: number): FrameStep;
}

export type FrameStep =
    /** Not decided yet. `total` is how many bytes from the start are needed to say more. */
    | { readonly kind: 'more'; readonly total: number }
    /** Whole and intact. `total` is its size on the wire. */
    | { readonly kind: 'frame'; readonly total: number; readonly frame: Frame }
    /** These bytes cannot be a message, or are a damaged one. */
    | { readonly kind: 'broken'; readonly reason: string };

export interface Frame {
    /** The address in the message, whichever side the protocol names there. */
    readonly address: number;
    readonly body: Uint8Array;
}

/** What an intact message means for the request that is waiting. */
export type Judgement =
    /** It answers the request. */
    | 'answer'
    /** The other side says no. The caller gets the message with the error. */
    | 'declined'
    /** The other side is working and will send another message by itself. */
    | 'wait'
    /** The other side is working and wants to be asked again. Never done for a write. */
    | 'ask-again'
    /** It cannot belong to this request: another address, or a size that was not asked for. */
    | 'unrelated';

/**
 * What the other side is known to need, in milliseconds. There are no defaults: each number belongs
 * to one device and must have a source.
 */
export interface Timing {
    /**
     * How long each part of an exchange is waited for: the request as the line returns it, the
     * start of the answer, the rest of it. On a line that does not return what is sent, the time
     * the request takes on the wire is part of it.
     */
    readonly answerMs: number;
    /**
     * Silence the other side needs after an exchange on the line before it hears the next request.
     * 0 for a device that needs none: then nothing waits.
     */
    readonly restMs: number;
    /**
     * How long after a request that got no answer its answer still counts as possible, in
     * milliseconds. Nothing waits for it. While such a request is open, a read of another question
     * is not sent before the device's `marker` has been answered. Absent, such a request stays open
     * until a marker's answer, a new connection or `Link.forgetOpen` closes it: that is the safe
     * reading for a device nobody has timed. With a number, an answer that comes later than it can
     * be taken for the answer to another question, so the number is the limit of what the link
     * promises about late answers.
     */
    readonly forgetMs?: number;
    /**
     * How a device that answers `ask-again` is asked again: every `everyMs`, for `forMs` at the
     * longest, without using up a try. Without it `wait` and `ask-again` count as `declined`.
     */
    readonly busy?: { readonly everyMs: number; readonly forMs: number };
}


/** One device on the wire, as the link sees it. */
export interface Peer {
    /** For messages and statistics. */
    readonly name: string;
    readonly address: number;
    readonly framing: Framing;
    readonly timing: Timing;
    /** `request` is the body that was asked with, without the framing. */
    judge(request: Uint8Array, reply: Frame): Judgement;
    /**
     * Runs before the first request after every connect, and again after the device went silent.
     * A request that works without it says so (`ReadOptions.unprepared`), so that a device that
     * refuses the preparation can still be identified.
     */
    prepare?(talk: Talk): Promise<void>;
    /**
     * A read to put behind requests that got no answer, so that their answers cannot be taken for
     * the answer to the next request. It is given the bodies of the requests of this device that
     * may still be answered, and returns the body of a read whose answer `judge` tells from the
     * answer to every one of them (it calls the one an `answer` and the others `unrelated`), such
     * as a check of the connection, or a read of a few bytes of another length. Null when it has
     * none for these.
     *
     * The request the marker goes in front of is among the bodies, and so are markers that got no
     * answer themselves. A device that can vary its marker returns one that differs from those
     * too. When it returns null, it is asked once more without the earlier markers.
     *
     * Have it only for a device that answers in the order it was asked. The link then sends this
     * read, throws away what arrives until its answer is here, and takes the earlier requests as
     * done: none of them can be answered after it. A device that answers out of order, or several
     * devices behind one address, must not have it. The read must be allowed in every state the
     * device is talked to in, and the gate must call it a read. It is not used inside a write run.
     * Without it the link asks as if no earlier answer could still come.
     */
    marker?(open: readonly Uint8Array[]): Uint8Array | null;
    /** Sent when nothing else was for `everyMs`, once the device has been talked to. */
    readonly keepAlive?: { readonly body: Uint8Array; readonly everyMs: number };
    /** Sent once by `Link.end`, which also stops the keep-alive. */
    readonly parting?: Uint8Array;
}

/**
 * What the code that knows a device's requests is given. It asks with a body and gets the body of
 * the answer. Everything about waiting, repeating and failing has happened by then.
 */
export interface Talk {
    /**
     * Resolves with the body of the answer. Every failure is a `LinkError`. When the device said no,
     * its `code` is `declined` and its `reply` is the body the device sent, so the protocol can read
     * the reason out of it.
     */
    read(body: Uint8Array, options?: ReadOptions): Promise<Uint8Array>;
}

/**
 * Asks one question after another and hands the answers over in the same order, for many reads
 * in a row such as a stretch of memory.
 *
 * It keeps one question waiting behind the one that is on the wire, so the next request leaves as
 * soon as an answer is whole, before the caller has had its turn with that answer. A loop of
 * `await talk.read(...)` puts whatever the caller does with each answer between two requests.
 *
 * `bodies` is read one ahead of the answers. Leaving the loop early, or a failure, cancels the
 * question that was waiting; one that is already on the wire is finished.
 */
/**
 * Internal. Reads that were asked in a row with `readAhead` share their signal. When one of them
 * fails, the link takes those that still wait out of its queue before it sends anything else.
 */
export const askedInARow = new WeakSet<AbortSignal>();

export async function* readAhead(talk: Talk, bodies: Iterable<Uint8Array>, options: ReadOptions = {}): AsyncGenerator<Uint8Array, void, void> {
    const stop = new AbortController();
    askedInARow.add(stop.signal);
    const outer = options.signal;
    const stopToo = () => stop.abort();
    if (outer?.aborted) stop.abort();
    outer?.addEventListener('abort', stopToo, { once: true });
    let ahead: Promise<Uint8Array> | null = null;
    try {
        for (const body of bodies) {
            const next = talk.read(body, { ...options, signal: stop.signal });
            // It is awaited below. This keeps a failure from being reported as one nobody handled.
            next.catch(() => {});
            if (ahead) yield await ahead;
            ahead = next;
        }
        if (ahead) yield await ahead;
    } finally {
        stop.abort();
        outer?.removeEventListener('abort', stopToo);
    }
}

/**
 * The steps around one kind of request, where they differ from the link's `Steps`. What is left
 * out is as the link has it. An app has operations that are asked each in their own way: a value
 * that is polled has no time for a pause before its second try, and a long read does not clear a
 * clean line before every piece. Like `Steps` it says where it is on record.
 */
export interface OwnSteps {
    /** The pause before the request is asked again, times the number of the try that failed. 0 for none. */
    readonly againAfterMs?: number;
    /** That pause when the receiver holds a fault. 0 for none. */
    readonly faultRestMs?: number;
    /**
     * When the line is cleared before a try. `every-try` is the link's way. `after-a-failure`
     * leaves the first try as the line is. `when-waiting` clears only when bytes are waiting or
     * the receiver holds a fault.
     */
    readonly clear?: 'every-try' | 'after-a-failure' | 'when-waiting';
    /**
     * When the pause before sending (`Steps.settleMs`) is taken. `after-trouble` is the link's
     * way: on a later try, and when there was something to clear.
     */
    readonly settle?: 'after-trouble' | 'always' | 'never';
    /**
     * What is done about a receiver that holds a fault. `until-quiet` is the link's way: started
     * again and given silence, longer every round. `started-again` starts it again, pauses for
     * `Steps.resumeMs`, and leaves it at that.
     */
    readonly afterFault?: 'until-quiet' | 'started-again';
    /** False leaves the line as it is when the last try failed. The link clears it once more. */
    readonly clearAtEnd?: boolean;
    /**
     * For a device that may not hear a marker while it works on an earlier request. After a late
     * answer the marker gets its time again, and this much silence behind that answer sends
     * another marker. A try can then take longer than the time of one answer. Without it one
     * marker goes out per try, and the marker and the request share the time of that try.
     */
    readonly markAgainAfterMs?: number;
    /** Where this way of asking is on record. */
    readonly source: string;
}

export interface ReadOptions {
    /** How many times to send it in all before giving up. The link's `readTries` by default. */
    readonly tries?: number;
    /** For a kind of request that is asked in a way of its own. */
    readonly steps?: OwnSteps;
    /** For a request that is known to take longer than the device's `answerMs`. */
    readonly answerMs?: number;
    /** Sends it without running the device's `prepare` first. */
    readonly unprepared?: boolean;
    /**
     * What this read is counted under while the link takes exchanges apart (`Link.startTiming`),
     * such as the kind of request. The device's name when absent. It changes nothing on the wire.
     */
    readonly label?: string;
    readonly signal?: AbortSignal;
}

/**
 * What the code that changes a device is given, for one run from its first message to its last.
 * It is separate from `Talk` on purpose: nothing that holds a `Talk` can reach it, and a link hands
 * it out only where the app switched that on and gave a permit for this one run.
 *
 * While the run lasts, nobody else is sent anything: no other request, no keep-alive, and no
 * `prepare` by the link, also not after a silence. What is said, and in which order, is the run's.
 */
export interface WriteTalk {
    /** For what may be asked twice. Repeated like `Talk.read`; the gate must call it a read. */
    read(body: Uint8Array, options?: Pick<ReadOptions, 'tries' | 'answerMs' | 'steps'>): Promise<Uint8Array>;
    /**
     * Puts the message on the wire one time, whatever happens then, and says what came back. It
     * rejects only when the message never left: no permit, the gate said no, the cable was gone
     * before the first byte.
     *
     * `answerMs` is how long to wait for this answer. There is no default. `steps` is for a message
     * that is cleared for in a way of its own; of its pauses none is used, as nothing is repeated.
     *
     * Sending the same bytes again after `unknown` is the run's decision, never the link's: the
     * permit is asked again, and the link sends what it is given. An answer that then comes may be
     * the late answer to the first copy. Where the device does not answer later than a time that is
     * on record, its `Timing.forgetMs` says so, and the first copy is over when that time has passed.
     */
    sendOnce(body: Uint8Array, options: { readonly answerMs: number; readonly steps?: OwnSteps }): Promise<Sent>;
    /**
     * Changes the speed of this side only. It resolves when the next byte will leave at the new
     * speed and rejects when the cable did not take it. What the device has to be told before, and
     * whether the cable passes that speed on, is the run's to know.
     */
    setSpeed(baudRate: number): Promise<void>;
}

/** What became of a message that was sent once. */
export type Sent =
    /**
     * The device sent a whole message back. That includes "busy" and "no": `body` is what it said,
     * and reading it is the caller's work. The link does not ask again.
     */
    | { readonly kind: 'answered'; readonly body: Uint8Array }
    /**
     * The message left, and no whole answer of this device was seen that can only be the answer to
     * it. The device may have acted on it. Find out by asking it; do not send the same thing again
     * blindly.
     *
     * `reply` is there when a whole message did come back while an earlier message of the run was
     * still without its answer: it may be that late answer, so the link does not take it for this
     * one (`reason` is `line-disturbed`). It stays so until the device's `judge` can tell the
     * answers apart, or the earlier message is older than the device's `forgetMs`.
     */
    | { readonly kind: 'unknown'; readonly reason: UnknownReason; readonly message: string; readonly reply?: Uint8Array };

/** The `LinkErrorCode`s that leave it open whether the device acted. */
export type UnknownReason = 'no-answer' | 'cut-short' | 'broken-answer' | 'not-returned' | 'line-disturbed' | 'lost';

/**
 * One run that changes a device, as the code that knows the device hands it to the link
 * (`Link.writeRun`). Both halves get the same kind of `WriteTalk`. `leave` is not optional, so that
 * it cannot be forgotten.
 */
export interface WriteRun<T> {
    /** The run itself. What it resolves with is what `Link.writeRun` resolves with. */
    work(talk: WriteTalk): Promise<T>;
    /**
     * The way out. It runs after `work`, however that ended: returned, threw, was cancelled, or
     * lost the cable (the link first tries to open it again, without a chooser, and then this side
     * is back at the first speed). This is where the device is asked back to its first speed; when
     * the run never left that speed there is nothing to do. Afterwards the link sets its own side
     * to the first speed, so `leave` need not call `setSpeed` for that.
     *
     * It does not learn how `work` ended; a run that needs to know keeps that itself. When it
     * rejects, `Link.writeRun` rejects with the error of `work` if that failed, else with this one.
     */
    leave(talk: WriteTalk): Promise<void>;
    /** Stops `work` from sending more. `leave` still runs and may send. */
    readonly signal?: AbortSignal;
    /**
     * The same talk goes on after the run: this side stays at the speed that `leave` ended at, and
     * no device is prepared again. For a run after which the app goes on with the same device at
     * once, such as reading back what was written. It counts only when `work` and `leave` both
     * ended well and the cable was not lost; otherwise the run ends as one without it. The app then
     * has to bring both sides back to the first speed itself, in a `Link.hold` or a later run.
     */
    readonly goesOn?: true;
}
