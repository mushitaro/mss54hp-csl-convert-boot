/**
 * One request and its answer, and the repeat of a read: the steps the apps take on the car today.
 *
 * The order of the steps, what is cleared when, and where the waits stand were worked out on a
 * vehicle, fault by fault. This file keeps them as they are and knows nothing of a protocol: where
 * a message begins and ends comes from the `Framing`, what an answer means from the `Peer`, and
 * every number from the app (`Steps`).
 *
 * What it does not do: it does not clear the line when a single exchange fails. Clearing belongs
 * to the repeat, because a write must not be followed by a silent clean-up and a second try.
 */
import { LinkError, type LinkErrorCode, type Outcome } from './linkError.ts';
import type { Frame, OwnSteps, Peer } from './peer.ts';
import { CableError, isLineFault, type CablePort } from './port.ts';

/**
 * The waits and counts of the steps, in milliseconds. There are no defaults: each number belongs
 * to a device and a cable, and the app says where it is on record.
 */
export interface Steps {
    /** The pause before a read is asked again, times the number of the try that failed. */
    readonly againAfterMs: number;
    /** That pause when the receiver holds a fault, and the silence a faulted line is given, times the round. */
    readonly faultRestMs: number;
    /** How often the receiver is started again before the clearing gives up. */
    readonly faultRounds: number;
    /** The pause between clearing the line and sending, when there was something to clear or a try failed before. */
    readonly settleMs: number;
    /** A time with no new byte that counts as silence, and how often it is waited for. */
    readonly quietMs: number;
    readonly quietRounds: number;
    /** The pause inside the cable after its receiver was started again. */
    readonly resumeMs: number;
    /** Where these numbers are on record. */
    readonly source: string;
}

/** An answer, with the bytes it came as. */
export interface Reply extends Frame {
    readonly bytes: Uint8Array;
    /**
     * Whether it can only be the answer to this request: nothing else was open when the request
     * went out, or the device's own `judge` tells it from every older request that was. False
     * means that it may be the late answer to an older request.
     */
    readonly certain: boolean;
}

/** How one request is asked. */
export interface AskOptions {
    /** For a request that is known to take longer than the device's `answerMs`. */
    readonly answerMs?: number;
    /** What a stopwatch counts it under. The device's name when absent. */
    readonly label?: string;
    /**
     * While nothing of it is on the wire, it gives way to what must go first (`makeWay`): it then
     * throws `SteppedAside`, and whoever asked asks again afterwards.
     */
    readonly yields?: boolean;
    /**
     * With `yields`, for a request that may be asked again: the wait for its answer to begin
     * gives way as well. The request is out by then and stays in the books; it throws
     * `SteppedAside` all the same.
     */
    readonly yieldsWaiting?: boolean;
    /**
     * When the time of this try is over, where a marker went in front of the request: the answer
     * has to begin by then. Without it the answer has the device's time to begin, from when the
     * request is out.
     */
    readonly until?: number;
}

export interface RepeatOptions extends AskOptions {
    /** How often it is sent in all. 1 for what must not be sent twice. */
    readonly tries: number;
    /** Where this request is cleared for, paused for or settled for in a way of its own. */
    readonly steps?: OwnSteps;
    /** A busy device is asked again on its own count (`Timing.busy`) instead of failing the try. */
    readonly askWhileBusy?: boolean;
    /**
     * False inside a run that has the device in a state of its own: then the device's marker is
     * not used, and the request is asked as if no earlier answer could still come.
     */
    readonly marker?: boolean;
    /**
     * The request is one that is sent a single time. Where a request to the same device is in doubt
     * (nothing of it came back from the line), it counts as open before this one goes: the marker
     * is asked first, and without its answer this request stays unsent.
     */
    readonly once?: boolean;
    /**
     * For a read, with `yields`: after a try that got no answer at all, the wait for the next
     * try's answer gives way to what must go first, as the pauses between the tries do. A
     * device that said nothing to the last try is not one whose answer is about to begin.
     */
    readonly yieldsWhenSilent?: boolean;
    /** Asked once before anything is paused for or cleared, in place of `mayGo`. Throws to keep the request back. */
    readonly before?: () => void;
}

/** What became of a request that went ahead of answers that were still owed (`ahead`). */
export interface WentAhead {
    /** The first whole message that came back, or null. */
    readonly reply: Reply | null;
    /** Whether that message can only be the answer to this request. */
    readonly certain: boolean;
    readonly problem: LinkError | null;
}

/** Marks an exchange for a stopwatch. All of it is optional and none of it changes what is sent. */
export interface ExchangeWatch {
    began(label: string, at: number): void;
    sent(returns: boolean): void;
    ended(answered: boolean, at: number): void;
}

/** A request that went out and whose answer was not taken: it may still come. */
interface Owed {
    readonly body: Uint8Array;
    readonly sentAt: number;
    /** After this it counts as over: `sentAt` plus the `forgetMs` of the peer that sent it, or never. */
    readonly until: number;
    /** How the peer that sent it reads an answer to it. */
    readonly judge: Peer['judge'];
    /** The call that sent it: the tries of one request share theirs. */
    readonly ask: object;
    /** A marker of the link's own: its answer is a value for nobody. */
    readonly marker?: true;
}

/**
 * A request whose own bytes did not come back from the line at all. Mostly it never went out: the
 * cable is not on the vehicle. But a computer or a cable that stood still for a while returns
 * nothing either, and then the device heard the request, and what was sent and its answer arrive
 * later. Which of the two it was shows only afterwards, so the request is kept aside until then.
 */
interface Doubted {
    readonly address: number;
    /** As it was sent, to know it when the line returns it. */
    readonly request: Uint8Array;
    readonly entry: Owed;
}

/**
 * How many requests of one device are kept as open at the most. It bounds what is remembered of a
 * device that stays silent for hours; it is not a wait. Beyond it the oldest is dropped.
 */
const MOST_OPEN = 256;

/** These say something about the line, not about the request, so asking again can help. */
const WORTH_REPEATING: ReadonlySet<LinkErrorCode> = new Set(['no-answer', 'cut-short', 'broken-answer', 'not-returned', 'line-disturbed']);

/** Why these steps cannot be used, or null. */
export function ownStepsProblem(own: OwnSteps): string | null {
    if (typeof own.source !== 'string' || own.source.trim() === '') return 'The steps of a request need a source';
    for (const ms of [own.againAfterMs, own.faultRestMs, own.markAgainAfterMs]) {
        if (ms !== undefined && !(Number.isFinite(ms) && ms >= 0)) return 'A pause is a number of milliseconds, 0 or more';
    }
    return null;
}

/**
 * Thrown by an exchange that gave way: before it sent anything (`AskOptions.yields`), or while
 * it waited for an answer that had not begun (`AskOptions.yieldsWaiting`).
 */
export class SteppedAside extends LinkError {
    constructor() {
        super('cancelled', 'Gave way to a request that goes first', { outcome: 'not-sent' });
    }
}

export interface ExchangesOptions {
    /** Whether everything that is sent comes back first, as on a single wire used both ways. */
    readonly returnsOwnBytes: boolean;
    /** Whether the app's gate lets a marker go out as a read. Nobody asked for it, so it is asked here. */
    readonly mayMark?: (peer: Peer, body: Uint8Array) => boolean;
    /** Told when a try failed and another one follows. */
    readonly onRepeat?: (peer: Peer, after: LinkError, attempt: number) => void;
}

export class Exchanges {
    watch: ExchangeWatch | null = null;
    /** How often a marker went out, and how many late answers were thrown away behind one. */
    readonly counts = { markers: 0, thrownAway: 0 };
    readonly steps: Steps;
    private readonly cable: CablePort;
    private readonly returns: boolean;
    private readonly mayMark: (peer: Peer, body: Uint8Array) => boolean;
    private readonly onRepeat: ExchangesOptions['onRepeat'];
    /**
     * By address, not by `Peer`: a late answer does not know which description of the device the
     * app was using when it asked.
     */
    private readonly owed = new Map<number, Owed[]>();
    /**
     * Requests that may or may not have gone out, oldest first. They are not open: no marker is
     * asked for them and nothing waits for them, so a cable that is not on the vehicle costs what
     * it costs today. They become open when the line shows that it carried them (`lineSpoke`),
     * and they are over when it shows that it did not (`cameBack`).
     */
    private doubted: Doubted[] = [];
    /** The call whose request came back from the line while the same request of another call was in doubt. */
    private sharedBy: object | null = null;
    /** When the last exchange ended, whoever it was with. */
    private heardAt = -Infinity;
    private aside = false;
    /** True while a wait may be ended by `makeWay`: for a request that yields, the wait for the answer to begin of a marker, or of a read after a try without any answer. */
    private endable = false;
    private wake: (() => void) | null = null;

    constructor(cable: CablePort, steps: Steps, options: ExchangesOptions = { returnsOwnBytes: true }) {
        if (steps.source.trim() === '') throw new TypeError('The steps need a source for their numbers');
        this.cable = cable;
        this.steps = steps;
        this.returns = options.returnsOwnBytes;
        this.mayMark = options.mayMark ?? (() => false);
        this.onRepeat = options.onRepeat;
    }

    /**
     * One request, one answer. First the request as the line returns it, then the start of the
     * answer, then exactly as much as the answer says it has. `mayGo` is asked right before the
     * request goes out and throws to keep it back.
     */
    once(peer: Peer, body: Uint8Array, mayGo: (request: Uint8Array) => void, options: AskOptions = {}): Promise<Reply> {
        return this.exchange(peer, body, mayGo, options, {});
    }

    private async exchange(peer: Peer, body: Uint8Array, mayGo: (request: Uint8Array) => void, options: AskOptions, ask: object): Promise<Reply> {
        const answerMs = options.answerMs ?? peer.timing.answerMs;
        const yields = options.yields === true;
        const request = peer.framing.encode(peer.address, body);
        await this.rest(peer, yields);
        if (yields && this.aside) throw new SteppedAside();
        mayGo(request);
        this.watch?.began(options.label ?? peer.name, now());
        let answered = false;
        let alone = false;
        // Whether what came back may as well be an earlier request with the same bytes.
        let shared = false;
        this.sharedBy = null;
        const mine = this.entry(peer, body, ask);
        try {
            try {
                await this.cable.send(request);
            } catch (e) {
                throw this.translate(e, e instanceof CableError && e.code === 'not-connected' ? 'not-sent' : 'unknown');
            }
            // With nothing open, whatever comes first can only answer this request.
            alone = this.owes(peer).length === 0;
            this.owe(peer, mine);

            if (this.returns) {
                await this.takeReturned(request, answerMs, 'unknown');
                if (this.cameBack(peer, request, ask)) {
                    shared = true;
                    this.sharedBy = ask;
                }
                // A request that was in doubt may be open now, and then this one is not alone.
                alone &&= !shared && this.owes(peer).length === 1;
            }
            this.watch?.sent(this.returns);

            let worksUntil = Infinity;
            // One wait for the answer to begin, as today. Late answers to other requests that
            // are thrown away in between do not start it again: a try takes no longer than it
            // does today, however much the device still has to say.
            let beginBy = Math.min(now() + answerMs, options.until ?? Infinity);
            for (;;) {
                const { frame, bytes } = await this.takeMessage(peer, answerMs, Math.max(0, beginBy - now()), yields && options.yieldsWaiting === true);
                // "Working on it, the answer follows": where the device's timing allows for that,
                // the request stays open and the next message is waited for.
                if (peer.timing.busy && peer.judge(body, frame) === 'wait') {
                    if (worksUntil === Infinity) worksUntil = now() + peer.timing.busy.forMs;
                    if (now() < worksUntil) {
                        beginBy = now() + answerMs;
                        continue;
                    }
                }
                let certain = alone;
                if (alone) this.drop(peer, mine);
                else {
                    const closed = this.settle(peer, frame);
                    if (closed && closed.ask !== ask && (closed.marker || peer.judge(body, frame) === 'unrelated')) {
                        // The late answer to a marker that had been given up, or to an older
                        // request, and by the device's own measure not to this one. Nobody
                        // gets it; the answer to this request is still to come.
                        this.counts.thrownAway++;
                        continue;
                    }
                    certain = !shared && closed !== null && closed.ask === ask;
                }
                answered = true;
                return { address: frame.address, body: frame.body, bytes, certain };
            }
        } catch (e) {
            if (e instanceof LinkError && e.code === 'not-returned' && e.returned === 'nothing' && this.cable.queued === 0 && this.cable.fault === null) {
                // Nothing came back at all. Most likely the request did not reach the wire, and then
                // nobody owes an answer to it. A line that only stood still shows that later.
                this.drop(peer, mine);
                this.doubt(peer.address, request, mine);
            }
            throw e;
        } finally {
            this.heardAt = now();
            this.watch?.ended(answered, now());
        }
    }

    /**
     * A request with its repeats. Within a try the order is: clear, pause, ask. After a failed try
     * the pause comes first and the clearing second, so that an answer that comes late arrives
     * before the line is cleared and not after. The pause grows with every try and is left out
     * after the last one.
     *
     * More than one try only for a request that may be sent twice. With one try it is the way a
     * write goes out: onto a line that was cleared if it had to be, one time, and cleared behind it
     * when it failed. What an answer means is judged outside, but for one thing: an answer that
     * the device's own `judge` calls unrelated to the request is not handed over.
     *
     * `options.steps` changes when the line is cleared and how long the pauses are, for a kind of
     * request that an app asks in a way of its own. The order stays, and so does what is kept of
     * requests without an answer.
     */
    async repeated(peer: Peer, body: Uint8Array, mayGo: (request: Uint8Array) => void, options: RepeatOptions): Promise<Reply> {
        const yields = options.yields === true;
        const ask = {};
        const own = options.steps;
        const clearWhen = own?.clear ?? 'every-try';
        const settleWhen = own?.settle ?? 'after-trouble';
        const lightly = own?.afterFault === 'started-again';
        // Before the first try: a request that is kept back is not paused for and cleared for.
        if (options.before) options.before();
        else mayGo(peer.framing.encode(peer.address, body));
        let lastError: unknown;

        for (let attempt = 1; attempt <= options.tries; attempt++) {
            try {
                if (yields && this.aside) throw new SteppedAside();
                // The rest comes first: what arrives during it is seen by the look at the line that follows.
                await this.rest(peer, yields);
                // Clearing costs nothing on a clean line. The pause after it is for a line that
                // was disturbed, so a clean first try does not pay it.
                const dirty = this.cable.fault !== null || this.cable.queued > 0;
                // Something arrived that nobody was waiting for: a request in doubt went out after all.
                if (dirty) this.lineSpoke();
                if (clearWhen === 'every-try' || (clearWhen === 'after-a-failure' ? attempt > 1 : dirty)) await this.clear(peer, lightly);
                if (settleWhen === 'always' || (settleWhen === 'after-trouble' && (attempt > 1 || dirty))) await this.pause(this.steps.settleMs, yields);
                // Requests that got no answer may still get one, and an answer does not say which
                // question it belongs to. Where a request from before this one is still open, a
                // device that has a marker is asked it first. Where only earlier tries of this
                // request are open, whatever comes answers it, and nothing more is sent than today.
                let until: number | undefined;
                // A request that cannot be asked again does not go onto a line that is in doubt: a
                // device that heard the request before may answer it into this one, or the line
                // may stand still and take this one along without saying so.
                if (options.once === true && options.marker !== false && peer.marker) this.lineSpoke(peer.address);
                if (options.marker !== false && peer.marker && this.owes(peer).some((entry) => entry.ask !== ask && !entry.marker)) {
                    if (yields && this.aside) throw new SteppedAside();
                    // The marker and the request share the time one try has today.
                    until = await this.clearBehind(peer, body, options.answerMs ?? peer.timing.answerMs, yields, own?.markAgainAfterMs);
                    if (now() >= until) {
                        throw new LinkError('line-disturbed', `Earlier answers of ${peer.name} took the time of this try`, { outcome: 'not-sent' });
                    }
                }
                // Nothing at all came to the try before: this one's wait is not worth more than what must go first.
                const yieldsWaiting = options.yieldsWhenSilent === true && lastError instanceof LinkError && lastError.code === 'no-answer';
                let reply = await this.exchange(peer, body, mayGo, { ...options, until, yieldsWaiting }, ask);
                if (this.sharedBy === ask && !reply.certain && options.marker !== false && peer.marker) {
                    // The same request went out before and nothing came back from the line then. Whether
                    // this answers that one or this one cannot be told; the next try has the marker in front.
                    throw new LinkError('line-disturbed', `${peer.name} may have answered the same request from before, which the line had not returned`, { outcome: 'unknown', received: reply.bytes });
                }
                if (options.askWhileBusy) reply = await this.whileBusy(peer, body, reply, mayGo, options, ask);
                if (peer.judge(body, reply) === 'unrelated') {
                    // Not an answer to this question, by the device's own measure. The right one may still come.
                    throw new LinkError('broken-answer', `${peer.name} sent something that answers another request`, { outcome: 'unknown', received: reply.bytes });
                }
                return reply;
            } catch (e) {
                // Not a line problem: a mistake in a protocol or here. It must not be repeated or hidden.
                if (!(e instanceof LinkError)) throw e;
                // The app said no, the cable is gone, or something goes first: asking again changes none of that.
                if (e instanceof SteppedAside || !WORTH_REPEATING.has(e.code)) throw e;
                lastError = e;
                if (attempt < options.tries) {
                    this.onRepeat?.(peer, e, attempt);
                    // Longer when the receiver holds a fault: the line needs real silence.
                    const base = this.cable.fault !== null ? (own?.faultRestMs ?? this.steps.faultRestMs) : (own?.againAfterMs ?? this.steps.againAfterMs);
                    await this.pause(base * attempt, yields);
                }
            }
        }

        // Cleared once more, so that what comes next does not start out of step. A failure of
        // this does not replace the error that is reported.
        if (own?.clearAtEnd !== false) {
            try {
                await this.clear(peer, lightly);
            } catch {
                /* the first error stands */
            }
        }
        throw lastError;
    }

    /**
     * Sends one request ahead of answers that are still owed, and listens once. For what must not
     * wait, such as switching something off. Nothing is paused for and no marker goes in front.
     *
     * The price is in what comes back: while an earlier answer could still come, a message that
     * arrives cannot be told from it. `certain` says whether it can only be the answer to this
     * request. It rejects only when the request never left.
     */
    async ahead(peer: Peer, body: Uint8Array, mayGo: (request: Uint8Array) => void, options: AskOptions = {}): Promise<WentAhead> {
        this.aside = false;
        try {
            await this.clear(peer);
        } catch (e) {
            const error = this.translate(e, 'not-sent');
            throw error.outcome === 'not-sent' ? error : new LinkError(error.code, error.message, { outcome: 'not-sent', cause: error });
        }
        try {
            const reply = await this.once(peer, body, mayGo, { answerMs: options.answerMs, label: options.label });
            return { reply, certain: reply.certain && peer.judge(body, reply) !== 'unrelated', problem: null };
        } catch (e) {
            if (!(e instanceof LinkError)) throw e;
            if (e.outcome === 'not-sent') throw e;
            return { reply: null, certain: false, problem: e };
        }
    }

    /**
     * Asks an exchange to give way: one that pauses before a try, or rests, is about to send, or
     * waits for the answer to a marker to begin. One whose own request is on the wire goes on
     * until its answer or the end of its wait, but for a read whose try before got no answer at
     * all (`RepeatOptions.yieldsWhenSilent`): its wait ends as a marker's does.
     */
    makeWay(): void {
        this.aside = true;
        this.wake?.();
        // The wait for an answer that has not begun, to a marker or to a read that was not
        // answered the last time either: nobody needs that answer now, and the request stays
        // in the books.
        if (this.endable) this.cable.endWait?.();
    }

    /** Ends what `makeWay` began: what follows does not give way any more. */
    goOn(): void {
        this.aside = false;
    }

    /** Forgets what the last connection was waiting for. */
    forget(): void {
        this.owed.clear();
        this.doubted = [];
        this.heardAt = -Infinity;
        this.aside = false;
    }

    /** How many requests of this device may still be answered. */
    owedBy(peer: Peer): number {
        return this.owes(peer).length;
    }

    /** Takes the requests of this device that got no answer as over. */
    forgetOf(peer: Peer): void {
        this.owed.delete(peer.address);
        this.doubted = this.doubted.filter((doubt) => doubt.address !== peer.address);
    }

    /**
     * Sends the device's marker and throws away what arrives until its answer is here. The device
     * answers in the order it was asked, so everything it was asked before is over then, and the
     * next answer can only belong to the next request. All of it has the time of one answer to
     * begin, counted from when the marker goes out, and that moment plus that time is what this
     * returns: the try the marker stands in front of takes no longer than a try takes today. When
     * the marker's answer has not come by then, this fails, and the request it stood in front of
     * (`next`) is not sent.
     *
     * A marker that got no answer stays open like any request. Its answer may still come, also
     * after this is done: it is told by its form and thrown away wherever it arrives.
     *
     * With `againAfterMs` (`OwnSteps.markAgainAfterMs`), for a device that may not hear a marker
     * while it works on an earlier request: a late answer starts the time again, and silence that
     * long behind it sends another marker. Then the try can take longer than a try takes today.
     * It still ends: no more messages are waited for than can be owed, and each further marker
     * needs a late answer before it.
     */
    private async clearBehind(peer: Peer, next: Uint8Array, answerMs: number, yields: boolean, againAfterMs?: number): Promise<number> {
        const owed = this.owes(peer);
        // The marker must be told from the questions that are open and from the one that follows it.
        const questions = [...owed.filter((entry) => !entry.marker).map((entry) => entry.body), next];
        const choose = (): Uint8Array => {
            const body = peer.marker?.([...owed.map((entry) => entry.body), next]) ?? peer.marker?.(questions) ?? null;
            if (!body || questions.some((question) => sameBytes(question, body)) || !this.mayMark(peer, body)) {
                throw new LinkError('line-disturbed', `Earlier answers of ${peer.name} may still come, and it has no read that tells them apart`, { outcome: 'not-sent' });
            }
            return body;
        };
        let until = 0;
        const mark = async (body: Uint8Array) => {
            const request = peer.framing.encode(peer.address, body);
            await this.rest(peer, false);
            this.watch?.began('marker', now());
            // The time of the try runs from the first marker, or from the last late answer.
            until ||= now() + answerMs;
            try {
                await this.cable.send(request);
            } catch (e) {
                throw this.translate(e, 'not-sent');
            }
            const ask = {};
            this.owe(peer, this.entry(peer, body, ask, true));
            this.counts.markers++;
            if (this.returns) {
                await this.takeReturned(request, answerMs, 'not-sent');
                this.cameBack(peer, request, ask);
            }
            this.watch?.sent(this.returns);
        };
        // More messages than this cannot be owed: the open requests, this marker, and a few that nobody knows of.
        let mayStillCome = owed.length + 1 + 4;
        const first = choose();
        let answered = false;
        try {
            for (let body = first; ; body = choose()) {
                try {
                    await mark(body);
                    break;
                } catch (e) {
                    // Only where the app asked for it: the end of a late answer stood where the
                    // marker was to come back. The marker is out and stays in the books.
                    if (againAfterMs === undefined || !(e instanceof LinkError) || e.returned !== 'other' || this.cable.fault !== null || mayStillCome-- === 0) throw e;
                    // Until nothing more arrives, and no longer than an answer may take to begin.
                    const quietBy = now() + answerMs;
                    for (let queued = -1; queued !== this.cable.queued; ) {
                        if (now() >= quietBy) throw e;
                        queued = this.cable.queued;
                        await this.pause(againAfterMs, yields);
                    }
                    await this.clear(peer);
                    until = now() + answerMs;
                    if (!owed.some((open) => !open.marker)) {
                        // What was waiting held the answer that ends the earlier requests.
                        answered = true;
                        return until;
                    }
                }
            }
            // How long nothing may arrive before another marker goes out. Only after a late answer, and only where the app asked for it.
            let silenceMs = Infinity;
            for (;;) {
                if (mayStillCome-- === 0) throw new LinkError('line-disturbed', `${peer.name} keeps sending, and none of it answers the marker`, { outcome: 'not-sent' });
                const left = Math.max(0, until - now());
                let frame: Frame;
                try {
                    ({ frame } = await this.takeMessage(peer, answerMs, Math.min(left, silenceMs), yields));
                } catch (e) {
                    if (silenceMs >= left || !(e instanceof LinkError) || e.code !== 'no-answer') throw e;
                    // The device was at an earlier request when the marker went out, and may not have heard it.
                    silenceMs = Infinity;
                    await mark(choose());
                    continue;
                }
                const entry = this.settle(peer, frame);
                if (!entry?.marker) {
                    // A late answer to a request before the marker, or something nobody asked for. Nobody gets it.
                    this.counts.thrownAway++;
                    if (againAfterMs !== undefined) {
                        silenceMs = againAfterMs;
                        until = now() + answerMs;
                    }
                }
                // A marker was answered: what was asked before it is over. A request that went out
                // after that marker, ahead of everything, is waited for as well.
                else if (!owed.some((open) => !open.marker)) break;
            }
            answered = true;
            return until;
        } catch (e) {
            if (e instanceof SteppedAside) throw e;
            // The request this stood in front of did not go out, whatever happened to the marker.
            if (e instanceof LinkError && e.outcome !== 'not-sent') throw new LinkError(e.code, e.message, { outcome: 'not-sent', cause: e, received: e.received, returned: e.returned ?? undefined });
            throw e;
        } finally {
            this.heardAt = now();
            this.watch?.ended(answered, now());
        }
    }

    /**
     * One whole message of this device, whatever it answers. The framing is asked before the
     * length in the message is trusted: out of step, a wrong length would swallow the next answer
     * or cost a whole wait.
     *
     * A message that came in its whole length and fails its check is still a message the device
     * sent. It was its answer to the oldest request that is open, so that request is over: the
     * repeat that follows is then asked with one request fewer behind it.
     *
     * Its first bytes have `beginMs` to arrive; once it has begun, each further part has `answerMs`.
     * With `yields`, the wait for it to begin ends when something must go first (`makeWay`).
     */
    private async takeMessage(peer: Peer, answerMs: number, beginMs = answerMs, yields = false): Promise<{ frame: Frame; bytes: Uint8Array }> {
        let have: Uint8Array = new Uint8Array(0);
        let began = false;
        for (;;) {
            const step = peer.framing.examine(have, peer.address);
            if (step.kind === 'frame') return { frame: step.frame, bytes: have };
            if (step.kind === 'broken') {
                if (began) this.owes(peer).shift();
                throw new LinkError('broken-answer', `${peer.name} sent something that is not an answer: ${step.reason}`, { outcome: 'unknown', received: have });
            }
            // The framing took what is here for the beginning of a message and says how long it is.
            began = have.length > 0;
            if (began || !yields) have = join(have, await this.take(step.total - have.length, began ? answerMs : beginMs, have));
            else {
                // Nothing of a message is here yet: this wait gives way to what must go first.
                if (this.aside) throw new SteppedAside();
                this.endable = true;
                try {
                    have = join(have, await this.take(step.total - have.length, beginMs, have));
                } catch (e) {
                    if (this.aside && e instanceof LinkError && e.code === 'no-answer') throw new SteppedAside();
                    throw e;
                } finally {
                    this.endable = false;
                }
            }
        }
    }

    /** The requests of this device that may still be answered, oldest first. */
    private owes(peer: Peer): Owed[] {
        return this.owesAt(peer.address);
    }

    private owesAt(address: number): Owed[] {
        let list = this.owed.get(address);
        if (!list) this.owed.set(address, (list = []));
        const at = now();
        for (let i = list.length - 1; i >= 0; i--) if (at > list[i]!.until) list.splice(i, 1);
        return list;
    }

    private entry(peer: Peer, body: Uint8Array, ask: object, marker?: true): Owed {
        const sentAt = now();
        return { body, sentAt, until: sentAt + (peer.timing.forgetMs ?? Infinity), judge: peer.judge, ask, ...(marker ? { marker } : {}) };
    }

    private owe(peer: Peer, entry: Owed): void {
        const list = this.owes(peer);
        list.push(entry);
        if (list.length > MOST_OPEN) list.shift();
    }

    /** Keeps a request whose own bytes did not come back: not open, and not forgotten. */
    private doubt(address: number, request: Uint8Array, entry: Owed): void {
        this.doubted.push({ address, request, entry });
        if (this.doubted.length > MOST_OPEN) this.doubted.shift();
    }

    /** The requests in doubt whose time is not over. */
    private inDoubt(): Doubted[] {
        const at = now();
        if (this.doubted.some((doubt) => at > doubt.entry.until)) this.doubted = this.doubted.filter((doubt) => at <= doubt.entry.until);
        return this.doubted;
    }

    /**
     * The line carried something nobody was waiting for: bytes that lay there before a request,
     * a receiver fault, or other bytes where a request was to come back. A request in doubt then
     * went out after all, and its answer may come like that of any request without one. They are
     * open from here on, in the order they were sent. `only` keeps it to one device.
     */
    private lineSpoke(only?: number): void {
        const stay: Doubted[] = [];
        for (const doubt of this.inDoubt()) {
            if (only !== undefined && doubt.address !== only) {
                stay.push(doubt);
                continue;
            }
            const list = this.owesAt(doubt.address);
            let at = list.length;
            while (at > 0 && list[at - 1]!.sentAt > doubt.entry.sentAt) at--;
            list.splice(at, 0, doubt.entry);
            if (list.length > MOST_OPEN) list.shift();
        }
        this.doubted = stay;
    }

    /**
     * A request's own bytes came back from the line, right. A line hands on what it carries in
     * the order it carried it, so a request in doubt with other bytes did not go out: its bytes
     * would have come first. Those are over.
     *
     * Where a request in doubt has the same bytes, what came back may be that one, and then the
     * answer to one of the two is still to come. A device that has a marker has its requests in
     * doubt as open ones from here on, so that a marker settles it before another call is asked;
     * within the tries of one call a late answer to an earlier try answers the call, as always.
     * Returns whether the same bytes were in doubt from another call: then what is answered now
     * may be the answer to that one.
     */
    private cameBack(peer: Peer, request: Uint8Array, ask: object): boolean {
        const same = this.inDoubt().filter((doubt) => sameBytes(doubt.request, request));
        if (same.length === 0) {
            this.doubted = [];
            return false;
        }
        if (peer.marker) this.lineSpoke(peer.address);
        return same.some((doubt) => doubt.entry.ask !== ask);
    }

    private drop(peer: Peer, entry: Owed): void {
        const list = this.owes(peer);
        const index = list.indexOf(entry);
        if (index >= 0) list.splice(index, 1);
    }

    /**
     * A whole message came while more than one request was open. It closes the oldest open request
     * that it is an answer to by the device's own measure, and what was asked before that one: a
     * device answers in the order it was asked. Returns the request it closed, or null.
     *
     * Only an answer closes a request. A refusal looks the same for every question, and so does
     * what a disturbed line makes of other bytes; taking one of those for the end of a request
     * would let that request's real answer through later, as the answer to another question. So
     * they close nothing, and the requests stay open until a marker's answer says they are over.
     */
    private settle(peer: Peer, frame: Frame): Owed | null {
        const open = this.owes(peer);
        const index = open.findIndex((entry) => entry.judge(entry.body, frame) === 'answer');
        if (index < 0) return null;
        const entry = open[index]!;
        open.splice(0, index + 1);
        return entry;
    }

    /** A busy device is working, not failing. It is asked again on a count of its own. */
    private async whileBusy(peer: Peer, body: Uint8Array, first: Reply, mayGo: (request: Uint8Array) => void, options: AskOptions, ask: object): Promise<Reply> {
        const busy = peer.timing.busy;
        if (!busy) return first;
        let current = first;
        for (let i = 0; i < Math.floor(busy.forMs / busy.everyMs); i++) {
            if (peer.judge(body, current) !== 'ask-again') return current;
            await this.pause(busy.everyMs, options.yields === true);
            current = await this.exchange(peer, body, mayGo, options, ask);
        }
        return current;
    }

    /**
     * Makes the receiving side ready for a new try. A receiver that holds a fault is started again
     * and given silence; otherwise what is waiting is dropped. Nothing is sent, so it is safe
     * between the steps of a write. A cable that is gone is said to be gone at once.
     *
     * `lightly` starts a faulted receiver again and leaves it at that (`OwnSteps.afterFault`).
     */
    async clear(peer?: Peer, lightly = false): Promise<void> {
        const fault = this.cable.fault;
        if (fault !== null || this.cable.queued > 0) this.lineSpoke();
        if (fault === null) {
            const dropped = this.cable.discard();
            if (peer && dropped) this.readDropped(peer, dropped);
            return;
        }
        if (!isLineFault(fault)) throw new LinkError('lost', fault.message, { outcome: 'not-sent', cause: fault });
        try {
            if (lightly) await this.cable.resume(this.steps.resumeMs);
            else await this.untilQuiet();
        } catch (e) {
            throw this.translate(e, 'not-sent');
        }
    }

    /**
     * What was thrown away is read first, where the cable hands it over. A whole message of this
     * device in it is an answer that came too late to be taken: the request it answers is over,
     * and so is what was asked before it. Nothing is waited for and nobody gets the message.
     */
    private readDropped(peer: Peer, bytes: Uint8Array): void {
        if (this.owes(peer).length === 0) return;
        for (let from = 0; from < bytes.length; ) {
            const step = peer.framing.examine(bytes.subarray(from), peer.address);
            if (step.kind !== 'frame') {
                from++;
                continue;
            }
            if (this.settle(peer, step.frame)) this.counts.thrownAway++;
            from += step.total;
        }
    }

    /**
     * A receiver that is started again at once takes the same fault again. So the line is given
     * real silence, longer every round, and after a few rounds this gives up.
     */
    private async untilQuiet(): Promise<void> {
        for (let round = 1; round <= this.steps.faultRounds; round++) {
            await this.cable.resume(this.steps.resumeMs);
            if (this.cable.fault === null) {
                // Until nothing new arrives, not only until the receiver runs.
                for (let i = 0; i < this.steps.quietRounds; i++) {
                    const before = this.cable.queued;
                    await delay(this.steps.quietMs);
                    if (this.cable.queued === before) {
                        this.cable.discard();
                        return;
                    }
                    this.cable.discard();
                }
                return;
            }
            await delay(this.steps.faultRestMs * round);
        }
    }

    /** A device that needs silence after an exchange on the line gets it. With no such need nothing waits. */
    private async rest(peer: Peer, yields: boolean): Promise<void> {
        if (peer.timing.restMs <= 0) return;
        await this.pause(this.heardAt + peer.timing.restMs - now(), yields);
    }

    /** A wait that `makeWay` ends early, for an exchange that yields. */
    private async pause(ms: number, yields: boolean): Promise<void> {
        if (ms <= 0) return;
        if (!yields) return delay(ms);
        if (this.aside) throw new SteppedAside();
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, ms);
            this.wake = () => {
                clearTimeout(timer);
                resolve();
            };
        });
        this.wake = null;
        if (this.aside) throw new SteppedAside();
    }

    /** Takes back what was just sent, on a line that returns it. */
    private async takeReturned(request: Uint8Array, answerMs: number, outcome: Outcome): Promise<void> {
        let returned: Uint8Array;
        try {
            returned = await this.cable.take(request.length, answerMs);
        } catch (e) {
            if (!(e instanceof CableError) || e.code !== 'timeout') throw this.translate(e, outcome);
            const nothing = this.cable.queued === 0;
            if (!nothing) this.lineSpoke();
            throw new LinkError(
                'not-returned',
                nothing ? 'The line did not return what was sent: nothing came back. Is the cable on the car, and the ignition on?' : 'The line returned only a part of what was sent',
                { outcome, returned: nothing ? 'nothing' : 'part', cause: e },
            );
        }
        if (sameBytes(returned, request)) return;
        this.lineSpoke();
        const fault = this.cable.fault;
        throw new LinkError(
            'not-returned',
            `The line returned other bytes than were sent (${this.cable.queued} more waiting${fault ? `, receiver fault ${fault.name}` : ''})`,
            { outcome, returned: 'other', received: returned },
        );
    }

    private async take(count: number, timeoutMs: number, have: Uint8Array): Promise<Uint8Array> {
        try {
            return await this.cable.take(count, timeoutMs);
        } catch (e) {
            if (e instanceof CableError && e.code === 'timeout') {
                throw new LinkError(have.length === 0 ? 'no-answer' : 'cut-short', e.message, { outcome: 'unknown', received: have, cause: e });
            }
            const error = this.translate(e, 'unknown');
            throw have.length > 0 ? new LinkError(error.code, error.message, { outcome: 'unknown', received: have, cause: e }) : error;
        }
    }

    /** A cable's error in the link's words. A disturbed line can be asked again; a cable that is gone cannot. */
    private translate(e: unknown, outcome: Outcome): LinkError {
        if (e instanceof LinkError) return e;
        if (e instanceof CableError || (e instanceof Error && e === this.cable.fault)) {
            const disturbed = isLineFault(this.cable.fault);
            return new LinkError(disturbed ? 'line-disturbed' : 'lost', e.message, { outcome, cause: e });
        }
        // A mistake in a protocol or in this file. Hiding it as a line problem would repeat it.
        throw e;
    }
}

function join(a: Uint8Array, b: Uint8Array): Uint8Array {
    const joined = new Uint8Array(a.length + b.length);
    joined.set(a, 0);
    joined.set(b, a.length);
    return joined;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

function delay(ms: number): Promise<void> {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function now(): number {
    return performance.now();
}
