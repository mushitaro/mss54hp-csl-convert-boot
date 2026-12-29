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
     */
    examine(bytes: Uint8Array): FrameStep;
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
    /** Longest time from the end of a request to the first byte of its answer, as documented. */
    readonly answerMs: number;
    /**
     * How much longer than `answerMs` the link keeps listening before it takes a request for lost.
     * `answerMs` again when absent. An answer in that time is used like any other. Until it is over,
     * nothing else is sent: most protocols do not say which question an answer belongs to, so a new
     * question must not be on the wire while an old answer can still come. A device that is known to
     * answer later than this needs a larger number here. Where the link sees an answer come after it
     * had stopped listening, it listens that much longer from then on, until answers come in time
     * again; that costs one repeat to find out, and a number here costs none.
     */
    readonly lateMs?: number;
    /** Longest silence inside one message, as documented. */
    readonly betweenBytesMs: number;
    /**
     * The longest silence after which a message that has begun may still go on. `answerMs` when
     * absent. The link does not send into such a silence, because that would fall into the middle
     * of an answer. A device that is seen twice to go on after more than `betweenBytesMs` gets that
     * silence from then on; until then such a message is not used and the read is asked again. Set
     * it lower for a device that is known not to pause: a message that lost a byte is then given up
     * that much sooner.
     */
    readonly betweenBytesCeilingMs?: number;
    /** Silence the other side needs after its answer before it hears the next request. */
    readonly restMs: number;
    /**
     * Silence it needs after a message of another device on the same wire. `restMs` when absent,
     * which is the safe reading. Where a device only needs the rest after its own answers, a smaller
     * number lets requests to two devices alternate without waiting.
     */
    readonly afterOthersMs?: number;
    /**
     * A shorter rest that this device is on record to have answered with, on the real thing, and
     * where that record is. Reads start with it. When answers go missing at it, the link goes back to
     * `restMs`; after a stretch of reads without trouble it tries the recorded rest again, and each
     * try that fails doubles that stretch. Without a `source` it is not used. Writes always get
     * `restMs`.
     */
    readonly shownRest?: { readonly ms: number; readonly source: string };
    /**
     * Set this to let the link shorten the rest for reads, step by step, while nothing fails. It
     * never goes below this, and goes back up when answers go missing. Writes always get `restMs`.
     */
    readonly restFloorMs?: number;
    /** How to treat `wait` and `ask-again`. Without it both count as `declined`. */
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
     * Whether a damaged or unfinished message, as far as it arrived, came from this device. With it
     * the link can ask again at once after a damaged answer. Without it the link first listens for
     * as long as an answer could still come, because the damaged bytes may have been stray ones with
     * the answer still behind them. Say yes only where the bytes show it, such as the device's own
     * address in its place.
     */
    isOwn?(bytes: Uint8Array): boolean;
    /**
     * Runs before the first request after every connect, and again after the device went silent.
     * A request that works without it says so (`ReadOptions.unprepared`), so that a device that
     * refuses the preparation can still be identified.
     */
    prepare?(talk: Talk): Promise<void>;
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
 * It keeps one question waiting behind the one that is on the wire. That is what makes it faster
 * than a loop of `await talk.read(...)`: after a whole answer the link has to see that nothing
 * follows it, and with the next request already waiting, that request shows it when the wire
 * returns it. A question asked alone waits for as long as the cable can hold a byte back, each time.
 *
 * `bodies` is read one ahead of the answers. Leaving the loop early, or a failure, cancels the
 * question that was waiting; one that is already on the wire is finished.
 */
export async function* readAhead(talk: Talk, bodies: Iterable<Uint8Array>, options: ReadOptions = {}): AsyncGenerator<Uint8Array, void, void> {
    const stop = new AbortController();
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

export interface ReadOptions {
    /** How many times to send it in all before giving up. The link's `readTries` by default. */
    readonly tries?: number;
    /** For a request that is known to take longer than the device's `answerMs`. */
    readonly answerMs?: number;
    /**
     * The rest before this request, in milliseconds, where it differs from what the device's timing
     * gives its reads. Without a `source` it is the documented rest for this request and is used
     * as it is, such as the full rest for the steps of `prepare`. With a `source` it is a shorter
     * rest that this request is on record to have been answered with, on the real thing, and where
     * that record is: it is used while such rests hold for this device, and the device's `restMs`
     * otherwise, by the same rule as `Timing.shownRest`.
     */
    readonly rest?: { readonly ms: number; readonly source?: string };
    /** Sends it without running the device's `prepare` first. */
    readonly unprepared?: boolean;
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
    read(body: Uint8Array, options?: Pick<ReadOptions, 'tries' | 'answerMs'>): Promise<Uint8Array>;
    /**
     * Puts the message on the wire one time, whatever happens then, and says what came back. It
     * rejects only when the message never left: no permit, the gate said no, the cable was gone
     * before the first byte.
     *
     * `answerMs` is how long to wait for this answer. There is no default.
     */
    sendOnce(body: Uint8Array, options: { readonly answerMs: number }): Promise<Sent>;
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
     * The message left, and no whole answer of this device was seen. The device may have acted on
     * it. Find out by asking it; do not send the same thing again blindly.
     */
    | { readonly kind: 'unknown'; readonly reason: UnknownReason; readonly message: string };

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
}
