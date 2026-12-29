import { sameBytes } from './gate.ts';
import { asError, quiet } from './inbox.ts';
import { LinkError, type Outcome } from './linkError.ts';
import type { Meter } from './meter.ts';
import type { Frame, Peer } from './peer.ts';
import { CableError, type CablePort, type LineSettings } from './port.ts';

export interface WireSettings {
    readonly line: LineSettings;
    /** Whether everything that is sent comes back first, as on a single wire used both ways. */
    readonly returnsOwnBytes: boolean;
    /**
     * Longest time the cable and the browser may hold bytes that have already arrived. It is added
     * to every wait, so that a slow cable is not taken for a silent device.
     */
    readonly deliveryMs: number;
}

/** The names both cables give to a disturbed line. Anything else means the cable is gone. */
const LINE_FAULTS = new Set(['BreakError', 'FramingError', 'ParityError', 'BufferOverrunError']);
/** A timer this late was held up by a busy page, and the bytes were held up with it. */
const PAGE_STALLED_MS = 20;
/** How long the wire may keep talking before it counts as disturbed. */
const NEVER_QUIET_MS = 3000;
/** Answers in time, one after another, after which a device no longer counts as a late one. */
const IN_TIME_AGAIN = 16;
/** How often a device must be seen to do something its timing does not say, before the link counts on it. */
const SEEN_TWICE = 2;

/**
 * One request and its answer on a cable: no repeats, no queue. It leaves the line in a known state
 * after every failure, which is what makes repeating safe for the layer above.
 */
export class Wire {
    private readonly cable: CablePort;
    private readonly settings: WireSettings;
    private readonly meter: Meter;
    private baudRate: number;
    /** When the line was last heard, in `performance.now()` time, and who was talked to then. */
    private heardAt = -Infinity;
    private heardWith: Peer | null = null;
    /** Answers to requests that were sent may still come, this many at most and until then. */
    private owed = 0;
    private owedUntil = -Infinity;
    /** How long after one of them the next may still come. */
    private owedEachMs = 0;
    /** Whose answers they are, and when the last of those requests was sent. */
    private owedBy: { peer: Peer; lastSentAt: number; learns: boolean; firstTookMs?: number } | null = null;
    /** How much later than its timing says a device has been seen to answer, and how many answers came in time since. */
    private readonly lateness = new Map<Peer, { ms: number; inTime: number }>();
    /** Reads in a row that were answered once for two requests, and how long after the first request. */
    private readonly oneForTwo = new Map<Peer, { count: number; ms: number }>();
    /** The address this device's whole messages have carried. */
    private readonly addresses = new Map<Peer, number>();
    /** A whole answer that was handed on before it was sure that nothing follows it. */
    private unconfirmed: { settle(ok: boolean): void; timer: ReturnType<typeof setTimeout>; sure: Promise<boolean> } | null = null;
    /** The wire was just heard to be silent for as long as a message may pause. */
    private knownQuiet = false;
    /** Requests to a device that went unanswered while the same question was being repeated. */
    private readonly unanswered = new Map<Peer, { body: Uint8Array; count: number; firstAt: number; lastAt: number }>();
    /** What arrived of the last message that was waited for, whole or not. */
    private lastSeen: Uint8Array = new Uint8Array(0) as Uint8Array;
    /** The silence each device has been seen to need inside a message, where that is more than documented. */
    private readonly pauses = new Map<Peer, number>();
    /** Whole messages that went on after a longer silence than that, and the longest of those silences. */
    private readonly pausesSeen = new Map<Peer, { count: number; ms: number }>();
    /** The longest over-long silence inside the message that is being taken. */
    private pausedFor = 0;
    /** The message that was just given up was whole and this device's own. */
    private wholeButPaused = false;

    constructor(cable: CablePort, settings: WireSettings, meter: Meter) {
        this.cable = cable;
        this.settings = settings;
        this.meter = meter;
        this.baudRate = settings.line.baudRate;
    }

    /** Forgets what the last connection was waiting for. */
    async restart(): Promise<void> {
        this.owed = 0;
        this.owedUntil = -Infinity;
        this.owedBy = null;
        this.settlePrior(false);
        this.unanswered.clear();
        this.lateness.clear();
        this.oneForTwo.clear();
        this.heardAt = -Infinity;
        this.heardWith = null;
        // The cable opens again at the last speed; the other side is addressed at the first one.
        if (this.baudRate !== this.settings.line.baudRate) await this.changeBaudRate(this.settings.line.baudRate);
    }

    async changeBaudRate(baudRate: number): Promise<void> {
        await this.unconfirmed?.sure;
        try {
            await this.cable.changeBaudRate(baudRate);
        } catch (e) {
            throw this.translate(e, 'unknown');
        }
        this.baudRate = baudRate;
    }

    /**
     * Sends one message and returns the message that answers it.
     *
     * `mayGo` is asked at the last moment, after every wait: what was allowed when a request was
     * queued may not be allowed when its turn comes.
     *
     * `changes` says that the message changes the device: then nothing is taken on trust about what
     * a damaged answer was. With `once`, whatever the device says to this request is returned as it is: busy and refused
     * too. The caller reads the meaning, and nothing here waits for a better answer.
     */
    async exchange(
        peer: Peer,
        body: Uint8Array,
        times: {
            restMs: number;
            answerMs?: number;
            once?: boolean;
            changes?: boolean;
            /**
             * Another read goes out right behind this one. Then its answer can be handed on at once,
             * and whether anything followed it shows when the next request comes back from the wire:
             * `later` gets a promise of that. Without it, the wire waits before it returns.
             */
            later?: (nothingFollowed: Promise<boolean>) => void;
        },
        mayGo: () => void,
    ): Promise<Frame> {
        const { restMs } = times;
        const answerMs = times.answerMs ?? peer.timing.answerMs;
        let lateMs = this.lateOf(peer);
        const message = peer.framing.encode(peer.address, body);
        try {
            // A message that changes the device is not used to find out what followed the last answer.
            if (times.once || times.changes) await this.unconfirmed?.sure;
            this.doubtPrior();
            const before = this.unanswered.get(peer);
            if (before && !sameBytes(before.body, body)) {
                // That question was given up, and its answers could now meet this one. The moment to be
                // careful is cheap here: the device is in trouble anyway. It gets one more listening time.
                const each = 2 * (answerMs + lateMs);
                this.owe(peer, before.count, before.lastAt + each, each, before.lastAt, true);
                this.unanswered.delete(peer);
            }
            await this.waitOutOwed(peer);
            // What was heard just now may have shown that this device answers later than its timing says.
            lateMs = this.lateOf(peer);
            await this.rest(this.heardWith === peer ? restMs : (peer.timing.afterOthersMs ?? peer.timing.restMs));
            this.heardWith = peer;
            this.doubtPrior();
            if (this.cable.fault) await this.recoverLine();
            if (this.cable.queued > 0) {
                // Nobody was asked anything. Either noise, or an answer that came later than `lateMs`.
                this.meter.strayed(this.cable.queued);
                this.cable.discard();
            }
            mayGo();
        } catch (e) {
            // Nothing of this request has left yet, whatever went wrong while the line was made ready.
            const error = this.translate(e, 'not-sent');
            if (error.outcome === 'not-sent') throw error;
            throw new LinkError(error.code, error.message, { outcome: 'not-sent', cause: error });
        }

        let outcome: Outcome = 'unknown';
        const startedAt = performance.now();
        // An answer before this one that is not confirmed yet: whatever followed it stands in front
        // of this request when the wire returns it.
        const prior = this.unconfirmed;
        if (prior) {
            clearTimeout(prior.timer);
            this.unconfirmed = null;
        }
        const resync = !times.once && !times.changes;
        this.knownQuiet = false;
        try {
            let inFront = 0;
            try {
                await this.cable.send(message);
                if (this.settings.returnsOwnBytes) inFront = await this.takeOwnBytes(message, peer);
            } catch (e) {
                prior?.settle(false);
                throw e;
            }
            prior?.settle(inFront === 0);
            const sentAt = performance.now();
            const onTheWay = this.settings.returnsOwnBytes ? 0 : message.length * this.byteMs;

            const busyUntil = sentAt + (peer.timing.busy?.forMs ?? 0);
            let firstMs = onTheWay + answerMs + lateMs;
            for (;;) {
                const { frame, total } = await this.takeFrame(peer, firstMs, resync);
                const late = performance.now() - sentAt > onTheWay + answerMs + total * this.byteMs + this.settings.deliveryMs;
                if (late) this.meter.late();
                const judgement = peer.judge(body, frame);
                if (judgement === 'unrelated') {
                    throw new LinkError('broken-answer', `${peer.name} sent something that answers another request`, { outcome });
                }
                outcome = 'answered';
                this.addresses.set(peer, frame.address);
                const learned = this.lateness.get(peer);
                if (learned && late) learned.inTime = 0;
                else if (learned && ++learned.inTime >= IN_TIME_AGAIN) this.lateness.delete(peer);
                if (times.once) {
                    if (await this.moreFollows()) {
                        throw new LinkError('broken-answer', `More bytes followed the answer of ${peer.name}`, { outcome: 'unknown' });
                    }
                    const now = performance.now();
                    this.meter.answered({
                        totalMs: now - startedAt,
                        waitMs: Math.max(0, now - sentAt - total * this.byteMs),
                        wireMs: (message.length + total) * this.byteMs,
                        bytes: message.length + total,
                    });
                    return frame;
                }
                if (judgement === 'wait' && peer.timing.busy && performance.now() < busyUntil) {
                    outcome = 'unknown';
                    firstMs = busyUntil - performance.now();
                    continue;
                }
                if (judgement !== 'answer') {
                    const said = judgement === 'declined' ? 'refused the request' : 'is busy';
                    throw new BusyOrDeclined(judgement === 'ask-again', `${peer.name} ${said}`, frame.body);
                }
                // One check byte passes one damaged message in 256. Stray bytes inside a message push its
                // end out of it, and those are caught here: nothing may follow a whole message.
                // Unless the same question went unanswered before: then its other answers may follow.
                const earlier = this.unanswered.get(peer);
                if (!earlier) {
                    if (this.cable.queued > 0) {
                        throw new LinkError('broken-answer', `More bytes followed the answer of ${peer.name}`, { outcome: 'unknown' });
                    }
                    if (times.later && this.settings.returnsOwnBytes) times.later(this.confirmLater());
                    else if (await this.moreFollows()) {
                        throw new LinkError('broken-answer', `More bytes followed the answer of ${peer.name}`, { outcome: 'unknown' });
                    }
                }
                const now = performance.now();
                if (earlier) {
                    // This may be the answer to the first of several sends of the same question. If the
                    // device answers each of them, the others are still to come, and they must not meet
                    // another question. A device that works through its requests in order needs, for
                    // each of them, as long as it took for this one, counted from now.
                    const each = now - earlier.firstAt + answerMs;
                    this.owe(peer, earlier.count, now + each, each, startedAt, true);
                    this.owedBy!.firstTookMs = now - earlier.firstAt;
                    this.unanswered.delete(peer);
                } else {
                    this.oneForTwo.delete(peer);
                }
                const wireMs = (message.length + total) * this.byteMs;
                this.meter.answered({
                    totalMs: now - startedAt,
                    waitMs: Math.max(0, now - sentAt - total * this.byteMs),
                    wireMs,
                    bytes: message.length + total,
                });
                return frame;
            }
        } catch (e) {
            const error = this.translate(e, outcome);
            this.meter.failed(error.code);
            // The request may have arrived, and its answer was not seen whole. After a silence that
            // lasted the whole time nothing is owed; after anything else the answer can still come.
            // That includes a damaged message: it may have been stray bytes, with the answer behind
            // them. Only the device's protocol can tell (`isOwn`), and for a message that changes
            // the device the link does not rely on that either.
            const damaged = error.code === 'cut-short' || error.code === 'broken-answer';
            const wasTheAnswer = damaged && !times.once && !times.changes && (this.wholeButPaused || peer.isOwn?.(this.lastSeen) === true);
            if (error.outcome === 'unknown' && !wasTheAnswer && (damaged || error.code === 'not-returned' || error.code === 'line-disturbed')) {
                this.owe(peer, 1, startedAt + message.length * this.byteMs + answerMs + lateMs, 0, startedAt, false);
            }
            if (error.code === 'no-answer' && times.once) {
                // It will not be asked again, so there is no repeat for a late answer to meet. Whatever
                // is asked next waits one more listening time, and what comes in it is thrown away.
                this.owe(peer, 1, performance.now() + answerMs + lateMs, 0, startedAt, false);
            } else if (error.code === 'no-answer') {
                const earlier = this.unanswered.get(peer);
                this.unanswered.set(peer, { body, count: (earlier?.count ?? 0) + 1, firstAt: earlier?.firstAt ?? startedAt, lastAt: startedAt });
            }
            throw error;
        }
    }

    /** How long after `answerMs` this device's answers are listened for, in milliseconds. */
    lateOf(peer: Peer): number {
        return Math.max(peer.timing.lateMs ?? peer.timing.answerMs, this.lateness.get(peer)?.ms ?? 0);
    }

    /** Listens for as long as `learned` says, from now on, if that is longer than before. */
    private listenLonger(peer: Peer, tookMs: number): void {
        const late = Math.ceil(tookMs * 1.25) - peer.timing.answerMs;
        if (late > this.lateOf(peer)) this.lateness.set(peer, { ms: late, inTime: 0 });
    }

    private owe(peer: Peer, count: number, until: number, eachMs: number, lastSentAt: number, learns: boolean): void {
        this.owed = count;
        this.owedUntil = until;
        this.owedEachMs = eachMs;
        this.owedBy = { peer, lastSentAt, learns };
    }

    /**
     * Promises whether nothing followed the answer that was just taken. The next request settles it
     * when the wire returns that request; when none comes in time, the silence does.
     */
    private confirmLater(): Promise<boolean> {
        let settle!: (ok: boolean) => void;
        const sure = new Promise<boolean>((resolve) => (settle = resolve));
        const pending = {
            settle,
            sure,
            timer: setTimeout(
                () => {
                    if (this.unconfirmed !== pending) return;
                    this.unconfirmed = null;
                    settle(this.cable.queued === 0 && this.cable.fault === null);
                },
                Math.ceil(this.settings.deliveryMs + 2 * this.byteMs),
            ),
        };
        this.unconfirmed = pending;
        return sure;
    }

    /** Something arrived, or the receiver stopped, behind an answer that is not confirmed yet. */
    private doubtPrior(): void {
        if (this.unconfirmed && (this.cable.queued > 0 || this.cable.fault !== null)) this.settlePrior(false);
    }

    private settlePrior(ok: boolean): void {
        const prior = this.unconfirmed;
        if (!prior) return;
        clearTimeout(prior.timer);
        this.unconfirmed = null;
        prior.settle(ok);
    }

    /**
     * Whether another byte comes right behind a message. It waits as long as the cable can hold a
     * byte back; the rest before the next request runs meanwhile, so this costs little.
     */
    private async moreFollows(): Promise<boolean> {
        if (this.cable.queued > 0) return true;
        try {
            await this.cable.take(1, this.settings.deliveryMs + 2 * this.byteMs);
            return true;
        } catch (e) {
            if (e instanceof CableError && e.code === 'timeout') return false;
            throw e;
        }
    }

    /** Clears the line after a failed exchange, so that the next one starts clean. */
    async settle(peer: Peer, _after: LinkError): Promise<void> {
        if (this.cable.fault) await this.recoverLine();
        // Where the failure itself was a silence, the wire has just been heard to be quiet.
        if (this.knownQuiet && this.cable.queued === 0) return;
        // Its answer may be on the way. Hearing it out ends the wait; throwing it away would not.
        if (this.owed > 0 && this.owedBy?.peer === peer) return this.waitOutOwed(peer);
        await this.untilQuiet(this.silenceMs(peer), this.silenceMs(peer));
    }

    /** The silence this device gets inside a message right now, in milliseconds. */
    pauseOf(peer: Peer): number {
        return this.pauses.get(peer) ?? peer.timing.betweenBytesMs;
    }

    private get byteMs(): number {
        const { dataBits, parity, stopBits } = this.settings.line;
        return ((1 + dataBits + (parity === 'none' ? 0 : 1) + stopBits) * 1000) / this.baudRate;
    }

    /** A silence this long means that nothing more of the message is coming. */
    private silenceMs(peer: Peer): number {
        return this.pauseOf(peer) + this.settings.deliveryMs;
    }

    /** The longest silence inside a message that this device is allowed, before the message counts as cut. */
    private longestSilenceMs(peer: Peer): number {
        return Math.max(this.pauseOf(peer), peer.timing.betweenBytesCeilingMs ?? peer.timing.answerMs) + this.settings.deliveryMs;
    }

    private async rest(restMs: number): Promise<void> {
        const left = this.heardAt + restMs - performance.now();
        if (left <= 0) return;
        const from = performance.now();
        await quiet(Math.ceil(left));
        this.meter.rested(performance.now() - from);
    }

    /**
     * Takes back what was just sent. Returns how many stray bytes stood in front of it: they were on
     * the wire before the request, so the request itself went out whole.
     */
    private async takeOwnBytes(message: Uint8Array, peer: Peer): Promise<number> {
        const notReturned = (e: unknown) => {
            if (e instanceof LinkError && (e.code === 'no-answer' || e.code === 'cut-short')) {
                throw new LinkError('not-returned', 'The wire did not return what was sent. Is the cable plugged into the car, and the ignition on?', { outcome: 'unknown' });
            }
            throw e;
        };
        const wait = message.length * this.byteMs + this.silenceMs(peer);
        const back = await this.collect(message.length, wait, peer, 0, false).catch(notReturned);
        if (sameBytes(back, message)) return 0;
        for (let skip = 1; skip < message.length; skip++) {
            if (!sameBytes(back.subarray(skip), message.subarray(0, message.length - skip))) continue;
            const rest = await this.collect(skip, this.silenceMs(peer), peer, message.length - skip, false).catch(notReturned);
            if (!sameBytes(rest, message.subarray(message.length - skip))) break;
            this.meter.strayed(skip);
            return skip;
        }
        throw new LinkError('not-returned', 'The wire returned something else than what was sent', { outcome: 'unknown' });
    }

    private async takeFrame(peer: Peer, firstMs: number, resync: boolean): Promise<{ frame: Frame; total: number }> {
        this.pausedFor = 0;
        this.wholeButPaused = false;
        const found = await this.findFrame(peer, firstMs, resync);
        if (this.pausedFor === 0) return found;
        // It stopped for longer than its timing allows and then went on to a whole message. A cut
        // message that noise happened to complete looks the same, and one check byte lets one in
        // 256 of those through, so this one is not used. A device that does it again is believed:
        // from then on it gets that silence, and its messages are taken as they come.
        const seen = this.pausesSeen.get(peer) ?? { count: 0, ms: 0 };
        seen.count++;
        seen.ms = Math.max(seen.ms, this.pausedFor);
        this.pausesSeen.set(peer, seen);
        if (seen.count >= SEEN_TWICE) {
            const longest = this.longestSilenceMs(peer) - this.settings.deliveryMs;
            this.pauses.set(peer, Math.min(longest, Math.max(this.pauseOf(peer), Math.ceil(seen.ms * 1.25))));
            this.pausesSeen.delete(peer);
        }
        this.wholeButPaused = true;
        this.knownQuiet = false;
        throw new LinkError('cut-short', `${peer.name} stopped for ${this.pausedFor} ms inside its answer, longer than its timing says`, { outcome: 'unknown' });
    }

    private async findFrame(peer: Peer, firstMs: number, resync: boolean): Promise<{ frame: Frame; total: number }> {
        let bytes: Uint8Array = new Uint8Array(0);
        for (;;) {
            const step = peer.framing.examine(bytes);
            this.lastSeen = bytes;
            if (step.kind === 'frame') return { frame: step.frame, total: step.total };
            if (step.kind === 'broken') {
                // Stray bytes may stand in front of the answer. The rest of what is coming shows it.
                const more = resync ? await this.hear(this.silenceMs(peer), this.silenceMs(peer), peer.timing.answerMs) : null;
                const found = resync ? this.behindStrayBytes(peer, join(bytes, more ?? new Uint8Array(0))) : null;
                if (found) return found;
                throw new LinkError('broken-answer', `Damaged answer from ${peer.name}: ${step.reason}`, { outcome: 'unknown' });
            }
            const missing = step.total - bytes.length;
            if (missing <= 0) throw new Error(`The framing of ${peer.name} asks for bytes it already has`);
            const wait = bytes.length === 0 ? firstMs + this.settings.deliveryMs : this.silenceMs(peer);
            const sofar = bytes;
            const seen = (part: Uint8Array) => (this.lastSeen = join(sofar, part));
            // At a silence: is a whole message standing here already, behind stray bytes?
            const whole = (part: Uint8Array) => resync && this.behindStrayBytes(peer, seen(part), false) !== null;
            const more = await this.collect(missing, wait, peer, bytes.length, whole, seen).catch((e: unknown) => {
                if (!(e instanceof LinkError) || e.code !== 'cut-short') throw e;
                // It ended in a silence, so everything that was coming is here.
                const found = resync ? this.behindStrayBytes(peer, this.lastSeen) : null;
                if (!found) throw e;
                return found;
            });
            if (!(more instanceof Uint8Array)) return more;
            bytes = join(bytes, more);
        }
    }

    /**
     * A whole message that begins after the first byte and ends exactly where the bytes end: the
     * answer with stray bytes in front of it. The caller still judges whether it belongs to the
     * request. Null when there is none.
     */
    private behindStrayBytes(peer: Peer, seen: Uint8Array, counts = true): { frame: Frame; total: number } | null {
        // Without a whole message of this device to compare with, nothing is taken out of a jumble.
        const address = this.addresses.get(peer);
        if (address === undefined) return null;
        for (let skip = 1; skip < seen.length; skip++) {
            const rest = seen.subarray(skip);
            if (peer.isOwn && !peer.isOwn(rest)) continue;
            const step = peer.framing.examine(rest);
            if (step.kind !== 'frame' || step.total !== rest.length || step.frame.address !== address) continue;
            if (counts) this.meter.strayed(skip);
            return { frame: step.frame, total: step.total };
        }
        return null;
    }

    /**
     * Takes `count` bytes. Waits `firstMs` for the first ones, then for as long as bytes keep coming:
     * how many are missing says nothing about whether they will come, a silence does. That way a
     * damaged length costs one silence, not the time of the bytes it promised.
     */
    private async collect(
        count: number,
        firstMs: number,
        peer: Peer,
        already: number,
        /** False: the usual silence ends it. Else asked at that silence whether what is here is enough. */
        enough: false | ((got: Uint8Array) => boolean),
        cutShort?: (got: Uint8Array) => void,
    ): Promise<Uint8Array> {
        const bytes = new Uint8Array(count);
        let got = 0;
        let wait = firstMs;
        let forgiven = false;
        /** How long the silence in front of the next byte has lasted, when it outlasted the usual one. */
        let silentFor = 0;
        while (got < count) {
            const deadline = performance.now() + wait;
            try {
                // Whatever is here already, or else the next byte: every arrival starts the silence anew.
                const part = await this.cable.take(Math.min(count - got, Math.max(1, this.cable.queued)), wait);
                if (silentFor > 0) {
                    // It had not finished: it paused for longer than expected, and went on.
                    this.pausedFor = Math.max(this.pausedFor, Math.ceil(silentFor + (performance.now() - (deadline - wait))));
                    silentFor = 0;
                }
                bytes.set(part, got);
                got += part.length;
                this.heardAt = performance.now();
                wait = this.silenceMs(peer);
            } catch (e) {
                if (!(e instanceof CableError) || e.code !== 'timeout') throw e;
                if (performance.now() - deadline > PAGE_STALLED_MS && !forgiven) {
                    // The page was held up, and the bytes with it. They get one more silence.
                    forgiven = true;
                    wait = this.silenceMs(peer);
                    continue;
                }
                if (got + already === 0) {
                    this.knownQuiet = true;
                    throw new LinkError('no-answer', `${peer.name} did not answer`, { outcome: 'unknown' });
                }
                const longer = this.longestSilenceMs(peer) - wait;
                if (enough && silentFor === 0 && longer > 0 && !enough(bytes.subarray(0, got))) {
                    // This device may pause for longer inside a message. Sending now could fall into
                    // the middle of its answer, so the message is not given up before that time.
                    silentFor = wait;
                    wait = longer;
                    continue;
                }
                cutShort?.(bytes.subarray(0, got));
                this.knownQuiet = true;
                throw new LinkError('cut-short', `The message from ${peer.name} stopped after ${got + already} byte(s)`, { outcome: 'unknown' });
            }
        }
        return bytes;
    }

    /** Listens until every answer that is still owed has come and gone, or can no longer come. */
    private async waitOutOwed(next: Peer): Promise<void> {
        const by = this.owedBy;
        const peer = by?.peer ?? next;
        let came = 0;
        while (this.owed > 0) {
            const left = this.owedUntil - performance.now();
            if (left <= 0) break;
            const heard = await this.hear(Math.ceil(left), this.silenceMs(peer));
            if (heard === null) break;
            // Stray bytes do not settle it: the answer can still be behind them. A whole message does.
            if (peer.framing.examine(heard).kind !== 'frame') continue;
            const now = performance.now();
            // An answer that came after the link had stopped listening for it: this device is
            // slower than its timing says. From now on its answers are listened for that long.
            if (came === 0 && by?.learns) this.listenLonger(peer, now - by.lastSentAt);
            came++;
            this.owed--;
            // The next one may be as far behind this one as this one was behind its request.
            if (this.owedEachMs > 0) this.owedUntil = now + this.owedEachMs;
        }
        if (by?.firstTookMs !== undefined && came === 0 && this.owed > 0) {
            // Two requests, one answer. Either the first request was lost, or the device was still
            // busy with it and never heard the second. A device that does this again and again is
            // taken for a slow one, because requests are not lost in step.
            const seen = this.oneForTwo.get(peer) ?? { count: 0, ms: 0 };
            seen.count++;
            seen.ms = Math.max(seen.ms, by.firstTookMs);
            this.oneForTwo.set(peer, seen);
            if (seen.count >= SEEN_TWICE) {
                this.listenLonger(peer, seen.ms);
                this.oneForTwo.delete(peer);
            }
        }
        this.owed = 0;
        this.owedBy = null;
    }

    /**
     * What arrives in one piece: waits `firstMs` for its beginning and then until nothing came for
     * `thenMs`. Null when nothing came at all. All of it is thrown away.
     */
    private async hear(firstMs: number, thenMs: number, atMostMs?: number): Promise<Uint8Array | null> {
        const giveUpAt = performance.now() + firstMs + NEVER_QUIET_MS;
        const enoughAt = atMostMs === undefined ? Infinity : performance.now() + firstMs + atMostMs;
        let wait = firstMs;
        let heard: Uint8Array | null = null;
        for (;;) {
            try {
                const part = await this.cable.take(Math.max(1, this.cable.queued), wait);
                heard = join(heard ?? new Uint8Array(0), part);
            } catch (e) {
                if (e instanceof CableError && e.code === 'timeout') return heard;
                const error = this.translate(e, 'unknown');
                if (error.code !== 'line-disturbed') throw error;
                await this.recoverLine();
                // Something came and was lost with the error. It cannot be told what it was.
                heard = new Uint8Array(0);
            }
            this.heardAt = performance.now();
            wait = thenMs;
            if (performance.now() > enoughAt) return heard;
            if (performance.now() > giveUpAt) {
                throw new LinkError('line-disturbed', 'The wire does not go quiet', { outcome: 'unknown' });
            }
        }
    }

    /**
     * Throws arriving bytes away until none came for `firstMs`, or for `thenMs` once some did.
     * Returns how many arrived while it waited.
     */
    private async untilQuiet(firstMs: number, thenMs: number): Promise<number> {
        const giveUpAt = performance.now() + firstMs + NEVER_QUIET_MS;
        let wait = firstMs;
        let arrived = 0;
        for (;;) {
            this.cable.discard();
            try {
                await this.cable.take(1, wait);
                arrived += 1 + this.cable.queued;
            } catch (e) {
                if (e instanceof CableError && e.code === 'timeout') return arrived;
                const error = this.translate(e, 'unknown');
                if (error.code !== 'line-disturbed') throw error;
                await this.recoverLine();
            }
            this.heardAt = performance.now();
            wait = thenMs;
            if (performance.now() > giveUpAt) {
                throw new LinkError('line-disturbed', 'The wire does not go quiet', { outcome: 'unknown' });
            }
        }
    }

    private async recoverLine(): Promise<void> {
        if (!LINE_FAULTS.has(this.cable.fault?.name ?? '')) throw this.translate(this.cable.fault, 'not-sent');
        try {
            await this.cable.resume(this.settings.deliveryMs);
        } catch (e) {
            throw new LinkError('lost', asError(e).message, { cause: e });
        }
    }

    private translate(e: unknown, outcome: Outcome): LinkError {
        if (e instanceof LinkError) return e;
        if (e instanceof CableError || e === this.cable.fault) {
            const fault = this.cable.fault;
            const disturbed = fault !== null && LINE_FAULTS.has(fault.name);
            const message = asError(e).message;
            return new LinkError(disturbed ? 'line-disturbed' : 'lost', message, { outcome, cause: e });
        }
        // A mistake in a protocol or in this file. Hiding it as a line problem would repeat it.
        throw e;
    }
}

function join(a: Uint8Array, b: Uint8Array): Uint8Array {
    const joined = new Uint8Array(a.length + b.length);
    joined.set(a);
    joined.set(b, a.length);
    return joined;
}

/** Internal: lets the layer above see whether a refusal means "ask me again". Callers see a `declined` error. */
export class BusyOrDeclined extends LinkError {
    readonly askAgain: boolean;

    constructor(askAgain: boolean, message: string, reply: Uint8Array) {
        super('declined', message, { outcome: 'answered', reply });
        this.askAgain = askAgain;
    }
}
