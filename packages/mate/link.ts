import { permitProblem, type Gate, type WritePermit } from './gate.ts';
import { asError, quiet } from './inbox.ts';
import { Exchanges, ownStepsProblem, SteppedAside, type Steps } from './exchange.ts';
import { ExchangeTimes, type ExchangeTimesReport } from './exchangeTimes.ts';
import { LinkError, type LinkErrorCode } from './linkError.ts';
import { Meter, type LinkStatistics } from './meter.ts';
import { askedInARow, type OwnSteps, type Peer, type ReadOptions, type Sent, type Talk, type UnknownReason, type WriteRun, type WriteTalk } from './peer.ts';
import { CableError, type CablePort } from './port.ts';
import { runPermitProblem, type WriteRunPermit } from './writeRun.ts';

export interface LinkOptions {
    readonly cable: CablePort;
    /**
     * The speed the devices are first addressed at. The link sets its own side back to it after a
     * hold or a write run that changed it, and after the cable was opened again.
     */
    readonly baudRate: number;
    /** Whether everything that is sent comes back first, as on a single wire used both ways. */
    readonly returnsOwnBytes: boolean;
    /**
     * The waits and counts of a repeat and of clearing the line (`exchange.ts`). They are the
     * app's, with their source: the link has no number of its own.
     */
    readonly steps: Steps;
    /** Asked before every send. There is no link without one. */
    readonly gate: Gate;
    /** How many times a read is sent in all before it fails. A write is always sent once. */
    readonly readTries: number;
    /**
     * Lets the link open a cable again that went away, without showing a chooser. Off when absent:
     * then a lost cable is reported at once.
     */
    readonly reopen?: { readonly tries: number; readonly everyMs: number };
    /**
     * Lets this link carry write runs (`writeRun`). Off when absent, and then no permit opens one:
     * an app that only reads builds its link without this and cannot change a device by mistake.
     */
    readonly writeRuns?: true;
    readonly onEvent?: (event: LinkEvent) => void;
}

export type LinkEvent =
    | { readonly kind: 'repeat'; readonly peer: string; readonly after: LinkErrorCode; readonly attempt: number }
    | { readonly kind: 'silent'; readonly peer: string }
    | { readonly kind: 'reopening'; readonly attempt: number }
    | { readonly kind: 'reopened' }
    | { readonly kind: 'lost' }
    /** A write run is over. `leaveProblem` says why the way out did not go as it should, or is null. */
    | { readonly kind: 'run-ended'; readonly peer: string; readonly worked: boolean; readonly leaveProblem: string | null };

export interface WriteOptions {
    readonly signal?: AbortSignal;
    /** For a request that is known to take longer than the device's `answerMs`. */
    readonly answerMs?: number;
    /** For a write that is cleared for in a way of its own. Nothing of it makes the link send twice. */
    readonly steps?: OwnSteps;
}

export interface AtOnceOptions {
    /** For a request that is known to take longer than the device's `answerMs`. */
    readonly answerMs?: number;
    /**
     * Lets the link send the same message a second time. It is used only when what came back to
     * the first could not be told from an earlier answer and the device has a `marker`: then the
     * marker goes out, what arrives in front of its answer is thrown away, and the message goes
     * out again, so that the answer that counts can only be its own. Only for a message that does
     * no harm twice, such as switching something off.
     */
    readonly again?: WritePermit;
}

/** What became of a write that was sent ahead of everything else (`Link.writeAtOnce`). */
export type SentAhead =
    /**
     * The device answered, and the answer can only be this message's. `body` is what it said, also
     * when that is "no". `sends` is how often the message went out: 2 when `again` was used.
     */
    | { readonly kind: 'answered'; readonly body: Uint8Array; readonly sends: 1 | 2 }
    /**
     * It left. `reply` is the first whole message that came back, or null. It cannot be told from
     * the answer to an earlier request that is still open, or nothing whole came, so it proves
     * nothing by itself: read the device's state to learn what it did.
     */
    | { readonly kind: 'left'; readonly reply: Uint8Array | null; readonly message: string };

/** A stretch in which nobody else gets a turn on the line. */
export interface Hold extends Talk {
    write(body: Uint8Array, permit: WritePermit, options?: WriteOptions): Promise<Uint8Array>;
    /**
     * Changes the speed of the cable only. What has to be said to the other side before and after is
     * the protocol's business. The first speed comes back when the hold ends. Requests that got no
     * answer in the hold stay open across that.
     */
    changeBaudRate(baudRate: number): Promise<void>;
}

interface Job {
    readonly peer: Peer;
    readonly body: Uint8Array;
    readonly permit: WritePermit | null;
    readonly tries: number;
    readonly answerMs: number | undefined;
    readonly steps?: OwnSteps;
    readonly label?: string;
    readonly signal: AbortSignal | undefined;
    /** The hold this job belongs to, or null. */
    readonly holder: object | null;
    /** Jobs of `prepare` and the keep-alive must not start a `prepare` themselves, and do not give way. */
    readonly bare: boolean;
    /** The caller says that this request needs no `prepare`. */
    readonly unprepared: boolean;
    readonly background: boolean;
    /** Part of a write run: no marker, and the link does not open a lost cable again in the middle of it. */
    readonly alone: boolean;
    resolve(body: Uint8Array): void;
    reject(error: unknown): void;
}

interface PeerState {
    prepared: boolean;
    /** When this peer was last sent something that it answered. */
    talkedAt: number;
}

/**
 * Everything between "the cable is open" and "here is the answer": one exchange at a time, in a
 * fair order, with reads repeated and writes not, and the line brought back after a failure.
 *
 * How an exchange goes, how a read is repeated and how the line is cleared is `exchange.ts`: the
 * steps the apps take on the car today. This file adds who is next, what may be sent, the
 * preparation of a device, its keep-alive, and the cable that went away.
 */
export class Link {
    private readonly options: LinkOptions;
    private readonly exchanges: Exchanges;
    private readonly meter = new Meter();
    private readonly peers = new Map<Peer, PeerState>();
    private readonly usedPermits = new WeakSet<object>();
    private times: ExchangeTimes | null = null;
    private baudNow: number;
    /** A write run has the line: no keep-alive, no `prepare`. */
    private alone = false;
    /** What goes ahead of every queue (`writeAtOnce`). */
    private first: (() => Promise<void>)[] = [];
    private urgent: Job[] = [];
    private background: Job[] = [];
    private held: Job[] = [];
    private holder: object | null = null;
    private running = false;
    private closed = false;
    private keepAliveTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(options: LinkOptions) {
        if (!Number.isInteger(options.readTries) || options.readTries < 1) throw new Error('readTries must be 1 or more');
        if (!Number.isFinite(options.baudRate) || options.baudRate <= 0) throw new Error('baudRate must be the speed the devices are first addressed at');
        this.options = options;
        this.baudNow = options.baudRate;
        this.exchanges = new Exchanges(options.cable, options.steps, {
            returnsOwnBytes: options.returnsOwnBytes,
            // Nobody asked for a marker, so the gate is asked here whether it may go out as a read.
            mayMark: (peer, body) => !this.closed && options.gate(peer, body) === 'read',
            onRepeat: (peer, after, attempt) => {
                this.meter.failed(after.code);
                this.meter.repeated();
                options.onEvent?.({ kind: 'repeat', peer: peer.name, after: after.code, attempt });
            },
        });
    }

    /** Asks something that may be asked twice. Repeated up to `readTries` times. */
    read(peer: Peer, body: Uint8Array, options: ReadOptions = {}): Promise<Uint8Array> {
        return this.enqueue(peer, body, null, options, null, false);
    }

    /** As `read`, but waits behind every `read` and `write`. For values that are polled. */
    readWhenFree(peer: Peer, body: Uint8Array, options: ReadOptions = {}): Promise<Uint8Array> {
        return this.enqueue(peer, body, null, options, null, true);
    }

    /**
     * Sends something that changes the other side. Sent once and never repeated: when the error says
     * `outcome: 'unknown'`, the caller reads back what happened before deciding anything.
     *
     * While an earlier request of this device may still be answered, its `marker` goes out first,
     * so that the answer to the write can only be its own. When the marker gets no answer, the
     * write is not sent.
     */
    write(peer: Peer, body: Uint8Array, permit: WritePermit, options: WriteOptions = {}): Promise<Uint8Array> {
        return this.enqueue(peer, body, permit, options, null, false);
    }

    /**
     * Sends one write ahead of everything: ahead of what waits in the queue, and ahead of the
     * pauses and repeats of a read that is in trouble. For what must not wait, such as switching an
     * output off. An exchange whose request is already on the wire is finished first, for at most
     * the time of one answer; one that has not sent yet gives way and takes its turn afterwards.
     * So does a read whose try before got no answer at all: it lets go of the wait for this try's
     * answer and is asked again afterwards.
     *
     * It is a write like any other: the gate is asked, the permit is used up, it goes out once. It
     * does not run `prepare`, and no marker goes in front of it. It rejects only when it never
     * left. A write run keeps the line to itself, so there it is refused.
     *
     * Going first has a price. While an earlier answer could still come, what comes back cannot be
     * told from it, and the link does not guess: see `SentAhead`, and `AtOnceOptions.again` for the
     * way to a certain answer.
     */
    writeAtOnce(peer: Peer, body: Uint8Array, permit: WritePermit, options: AtOnceOptions = {}): Promise<SentAhead> {
        return new Promise((resolve, reject) => {
            if (this.closed) return reject(new LinkError('closed', 'The link was closed'));
            if (this.alone) return reject(new LinkError('gate-closed', 'A write run has the line to itself'));
            const base = { peer, body: body.slice(), tries: 1, answerMs: options.answerMs, signal: undefined, holder: null, bare: true, unprepared: true, background: false, alone: false, resolve: () => {} };
            const job: Job = { ...base, permit, reject };
            this.first.push(async () => {
                try {
                    this.check(job, false);
                    const { reply, certain, problem } = await this.exchanges.ahead(peer, job.body, () => this.check(job, true), { answerMs: options.answerMs });
                    if (problem?.code === 'lost') {
                        this.forgetPeers();
                        this.options.onEvent?.({ kind: 'lost' });
                    }
                    if (problem) this.meter.failed(problem.code);
                    if (reply && certain) {
                        this.state(peer).talkedAt = performance.now();
                        this.meter.answered();
                        return resolve({ kind: 'answered', body: reply.body, sends: 1 });
                    }
                    let message = problem?.message ?? (reply ? 'An earlier answer could still come, so what came back is not taken for the answer' : `${peer.name} did not answer`);
                    if (options.again && peer.marker && problem?.code !== 'lost') {
                        // The marker, and then the same message once more: its answer can only be its own.
                        const second: Job = { ...base, permit: options.again, reject: () => {} };
                        try {
                            const sure = await this.exchanges.repeated(peer, second.body, () => this.check(second, true), {
                                tries: 1, answerMs: options.answerMs, before: () => this.check(second, false),
                            });
                            this.state(peer).talkedAt = performance.now();
                            this.meter.answered();
                            return resolve({ kind: 'answered', body: sure.body, sends: 2 });
                        } catch (e) {
                            const error = this.asLinkError(e);
                            this.meter.failed(error.code);
                            message = `${message}. Sent behind a marker once more: ${error.message}`;
                        }
                    }
                    resolve({ kind: 'left', reply: reply?.body ?? null, message });
                } catch (e) {
                    reject(e);
                } finally {
                    this.exchanges.goOn();
                }
            });
            this.exchanges.makeWay();
            this.run();
        });
    }

    /**
     * Makes the next request to this device start with its `prepare` again. Nothing is sent, and
     * the keep-alive goes on: for a device that has forgotten the preparation but not the talk.
     */
    prepareAgain(peer: Peer): void {
        const state = this.peers.get(peer);
        if (state) state.prepared = false;
    }

    /**
     * How many requests of this device got no answer that may still come. While there are any, an
     * answer cannot always be told from a late one: see `Peer.marker` and `Timing.forgetMs`.
     */
    openRequests(peer: Peer): number {
        return this.exchanges.owedBy(peer);
    }

    /**
     * Takes the requests of this device that got no answer as over. Nothing is sent. For an app
     * that knows that no answer to them can come any more: it switched the device off and on, or
     * it waited a time that it has on record for this device. The link has no such time itself.
     */
    forgetOpen(peer: Peer): void {
        this.exchanges.forgetOf(peer);
    }

    /** The same three calls, with the peer filled in. */
    talkTo(peer: Peer): Talk & Pick<Hold, 'write'> {
        return {
            read: (body, options) => this.read(peer, body, options),
            write: (body, permit, options) => this.write(peer, body, permit, options),
        };
    }

    /**
     * Runs `work` with the line to itself: no other request is sent to anyone until it returns. Only
     * keep-alives still go out, in the gaps. For steps that only make sense together.
     */
    async hold<T>(peer: Peer, work: (hold: Hold) => Promise<T>): Promise<T> {
        const token = {};
        const release = await this.takeHold(token);
        let changedSpeed = false;
        try {
            return await work({
                read: (body, options = {}) => this.enqueue(peer, body, null, options, token, false),
                write: (body, permit, options = {}) => this.enqueue(peer, body, permit, options, token, false),
                changeBaudRate: async (baudRate) => {
                    changedSpeed = true;
                    await this.whenIdle();
                    await this.setSpeed(baudRate);
                },
            });
        } finally {
            if (changedSpeed) {
                await this.whenIdle();
                await this.firstSpeed().catch(() => {});
            }
            release();
        }
    }

    /**
     * One run that changes a device, with the line to itself from the first message to the last.
     *
     * It starts only on a link built with `writeRuns`, with a permit made for this peer that has not
     * been used. Inside, `sendOnce` puts each message on the wire one time and never again, and only
     * if the gate does not refuse it and the permit covers it. Nothing else goes out meanwhile: other
     * requests wait, keep-alives stop, and the link does not run `prepare`, also not after a silence.
     *
     * `leave` runs however `work` ended. After a lost cable the link first tries to open it again.
     * Then the link sets its own side back to the first speed, and every device starts with
     * `prepare` again at its next request. A run that says `goesOn`, and that ended well, leaves
     * both as they are.
     *
     * The end of a run does not close the requests that got no answer in it: their answers can
     * still come, to the read that follows the run as well.
     */
    async writeRun<T>(peer: Peer, permit: WriteRunPermit, run: WriteRun<T>): Promise<T> {
        if (this.options.writeRuns !== true) throw new LinkError('gate-closed', 'This link was built without write runs');
        const refuse = () => {
            const problem = this.usedPermits.has(permit) ? 'The permit was used already' : runPermitProblem(permit, peer);
            if (problem) throw new LinkError('no-permit', problem);
        };
        refuse();
        const release = await this.takeHold({});
        let phase: 'work' | 'leave' | 'over' = 'work';
        let lost = false;
        let turn: Promise<unknown> = Promise.resolve();
        // One thing at a time, also when the run does not wait for its own calls.
        const inTurn = <R>(leaving: boolean, step: () => Promise<R>): Promise<R> => {
            const next = turn.then(async () => {
                if (phase === 'over' || (phase === 'leave' && !leaving)) throw new LinkError('closed', 'This part of the write run has ended');
                if (!leaving && run.signal?.aborted) throw new LinkError('cancelled', 'The write run was cancelled');
                try {
                    return await step();
                } catch (e) {
                    if (e instanceof LinkError && e.code === 'lost') lost = true;
                    throw e;
                }
            });
            turn = next.catch(() => {});
            return next;
        };
        const talk = (leaving: boolean): WriteTalk => ({
            read: (body, options = {}) =>
                inTurn(leaving, () =>
                    this.perform({
                        peer, body: body.slice(), permit: null, tries: options.tries ?? this.options.readTries, answerMs: options.answerMs, steps: usable(options.steps),
                        signal: leaving ? undefined : run.signal, holder: null, bare: true, unprepared: true, background: false, alone: true,
                        resolve: () => {}, reject: () => {},
                    }),
                ),
            sendOnce: (body, options) =>
                inTurn(leaving, async () => {
                    const sent = await this.once(peer, body.slice(), options?.answerMs, usable(options?.steps), permit, leaving ? undefined : run.signal);
                    if (sent.kind === 'unknown' && sent.reason === 'lost') lost = true;
                    return sent;
                }),
            setSpeed: (baudRate) =>
                inTurn(leaving, async () => {
                    if (!Number.isFinite(baudRate) || baudRate <= 0) throw new Error('setSpeed needs a speed in bits per second');
                    await this.setSpeed(baudRate);
                }),
        });

        let result: { worked: true; value: T } | { worked: false; error: unknown };
        let leaveProblem: unknown = null;
        let goesOn = false;
        try {
            // The wait for the line may have outlasted the permit, and someone else may have used it.
            refuse();
            this.usedPermits.add(permit);
            this.alone = true;
            this.scheduleKeepAlive();
            try {
                result = { worked: true, value: await run.work(talk(false)) };
            } catch (error) {
                result = { worked: false, error };
            }
            phase = 'leave';
            await turn;
            try {
                if (lost && !(await this.reopen())) this.options.onEvent?.({ kind: 'lost' });
                await run.leave(talk(true));
            } catch (error) {
                leaveProblem = error;
            }
            phase = 'over';
            await turn;
            goesOn = run.goesOn === true && result.worked && leaveProblem === null && !lost;
            // This side goes back to the first speed, whatever was reached of the device.
            if (!goesOn) await this.firstSpeed().catch((error: unknown) => (leaveProblem ??= error));
        } finally {
            phase = 'over';
            this.alone = false;
            if (goesOn) {
                // The same talk goes on: the run was the last word to this device.
                this.state(peer).talkedAt = performance.now();
            } else {
                // The device may have started anew, and then it has forgotten the preparation.
                for (const state of this.peers.values()) {
                    state.prepared = false;
                    state.talkedAt = -Infinity;
                }
            }
            release();
            this.scheduleKeepAlive();
        }
        this.options.onEvent?.({
            kind: 'run-ended', peer: peer.name, worked: result.worked,
            leaveProblem: leaveProblem === null ? null : asError(leaveProblem).message,
        });
        if (!result.worked) throw result.error;
        if (leaveProblem !== null) throw leaveProblem;
        return result.value;
    }

    /** One message, one time. Rejects only when it is known that it never left. */
    private async once(peer: Peer, body: Uint8Array, answerMs: number, steps: OwnSteps | undefined, permit: WriteRunPermit, signal: AbortSignal | undefined): Promise<Sent> {
        if (!Number.isFinite(answerMs) || answerMs <= 0) throw new Error('sendOnce needs answerMs: how long to wait for this answer');
        const mayGo = () => {
            if (this.closed) throw new LinkError('closed', 'The link was closed');
            if (signal?.aborted) throw new LinkError('cancelled', 'The write run was cancelled');
            const verdict = this.options.gate(peer, body);
            if (typeof verdict === 'object') throw new LinkError('gate-closed', verdict.refused);
            if (permit.covers(body) !== true) throw new LinkError('no-permit', 'The permit of this run does not cover these bytes');
        };
        try {
            // One try: onto a line that was cleared if it had to be, and cleared behind it when it failed.
            const reply = await this.exchanges.repeated(peer, body, mayGo, { tries: 1, answerMs, steps, marker: false, before: mayGo });
            if (!reply.certain) {
                // No marker inside a run, so the link cannot rule the earlier answer out. It says so and does not guess.
                this.meter.failed('line-disturbed');
                return { kind: 'unknown', reason: 'line-disturbed', message: `An earlier answer of ${peer.name} could still come, so what came back is not taken for the answer`, reply: reply.body };
            }
            this.meter.answered();
            return { kind: 'answered', body: reply.body };
        } catch (e) {
            const error = this.asLinkError(e);
            if (error.outcome === 'not-sent') throw error;
            this.meter.failed(error.code);
            return { kind: 'unknown', reason: error.code as UnknownReason, message: error.message };
        }
    }

    /**
     * Ends the talk with one device: sends its `parting` once, if it has one, and stops its
     * keep-alive. The next request to it starts with `prepare` again. A device that does not answer
     * the parting is left as it is.
     */
    async end(peer: Peer): Promise<void> {
        const state = this.peers.get(peer);
        if (!state) return;
        try {
            if (peer.parting && state.talkedAt > -Infinity) await this.read(peer, peer.parting, { tries: 1, unprepared: true });
        } catch (e) {
            if (!(e instanceof LinkError)) throw e;
        } finally {
            state.prepared = false;
            state.talkedAt = -Infinity;
            this.scheduleKeepAlive();
        }
    }

    statistics(): LinkStatistics {
        return this.meter.read(this.exchanges.counts);
    }

    /**
     * Starts taking exchanges apart, one by one: the send, the request on the wire, the device's
     * thinking, the answer on the wire, the waiting, and the time between exchanges. Room for
     * `exchanges` of them is set aside now, so that nothing is allocated while they run; those past
     * it are counted and not kept. It takes the cable's observer for itself until `finishTiming`.
     */
    startTiming(exchanges: number): void {
        this.times = new ExchangeTimes(exchanges);
        this.exchanges.watch = this.times;
        this.options.cable.observe(this.times);
    }

    /** Ends what `startTiming` began and says where the time went. Null when nothing was being timed. */
    finishTiming(): ExchangeTimesReport | null {
        const times = this.times;
        if (!times) return null;
        this.times = null;
        this.exchanges.watch = null;
        this.options.cable.observe(null);
        return times.report();
    }

    /** Fails everything that waits. The cable stays open: whoever opened it closes it. */
    close(): void {
        this.closed = true;
        if (this.keepAliveTimer) clearTimeout(this.keepAliveTimer);
        const error = new LinkError('closed', 'The link was closed');
        for (const job of [...this.held, ...this.urgent, ...this.background]) job.reject(error);
        this.held = this.urgent = this.background = [];
        // Each of these finds the link closed and rejects.
        for (const ahead of this.first.splice(0)) void ahead();
        this.exchanges.makeWay();
    }

    private state(peer: Peer): PeerState {
        let state = this.peers.get(peer);
        if (!state) {
            state = { prepared: false, talkedAt: -Infinity };
            this.peers.set(peer, state);
        }
        return state;
    }

    private enqueue(peer: Peer, body: Uint8Array, permit: WritePermit | null, options: ReadOptions & WriteOptions, holder: object | null, background: boolean): Promise<Uint8Array> {
        return new Promise((resolve, reject) => {
            if (this.closed) return reject(new LinkError('closed', 'The link was closed'));
            if (holder !== null && holder !== this.holder) return reject(new LinkError('closed', 'This hold has ended'));
            const tries = permit ? 1 : (options.tries ?? this.options.readTries);
            const problem = options.steps ? ownStepsProblem(options.steps) : null;
            if (problem) return reject(new TypeError(problem));
            const job: Job = {
                peer, body: body.slice(), permit, tries, answerMs: options.answerMs, steps: options.steps, label: options.label, signal: options.signal,
                holder, bare: false, unprepared: options.unprepared === true, background, alone: false, resolve, reject,
            };
            (holder ? this.held : background ? this.background : this.urgent).push(job);
            this.run();
        });
    }

    private next(): Job | undefined {
        if (this.holder) return this.held.shift();
        return this.urgent.shift() ?? this.background.shift();
    }

    private run(): void {
        if (this.running) return;
        this.running = true;
        void (async () => {
            try {
                for (;;) {
                    const ahead = this.first.shift();
                    if (ahead) {
                        await ahead();
                        continue;
                    }
                    const job = this.next();
                    if (!job) break;
                    await this.carry(job);
                }
            } finally {
                this.running = false;
                this.idleWaiters.splice(0).forEach((wake) => wake());
                this.scheduleKeepAlive();
            }
        })();
    }

    /** Runs one job to its end. One that gave way before it sent anything goes back to the head of its queue. */
    private async carry(job: Job): Promise<void> {
        try {
            job.resolve(await this.perform(job));
        } catch (e) {
            if (!(e instanceof SteppedAside) || this.closed) {
                this.dropRowOf(job);
                return job.reject(this.closed && e instanceof SteppedAside ? new LinkError('closed', 'The link was closed') : e);
            }
            const lane = this.laneOf(job);
            if (lane === null) return job.reject(new LinkError('closed', 'This hold has ended'));
            lane.unshift(job);
        }
    }

    /** The reads that were asked in a row with a failed one do not go out after it. */
    private dropRowOf(failed: Job): void {
        const { signal } = failed;
        if (!signal || !askedInARow.has(signal)) return;
        const cancelled = new LinkError('cancelled', 'The read before this one failed');
        for (const lane of [this.held, this.urgent, this.background]) {
            for (let i = lane.length - 1; i >= 0; i--) {
                if (lane[i]!.signal === signal) lane.splice(i, 1)[0]!.reject(cancelled);
            }
        }
    }

    private laneOf(job: Job): Job[] | null {
        if (job.holder) return job.holder === this.holder ? this.held : null;
        return job.background ? this.background : this.urgent;
    }

    private idleWaiters: (() => void)[] = [];

    private whenIdle(): Promise<void> {
        if (!this.running) return Promise.resolve();
        return new Promise((resolve) => this.idleWaiters.push(resolve));
    }

    private holdWaiters: (() => void)[] = [];

    private async takeHold(token: object): Promise<() => void> {
        while (this.holder) await new Promise<void>((resolve) => this.holdWaiters.push(resolve));
        if (this.closed) throw new LinkError('closed', 'The link was closed');
        this.holder = token;
        // What is in flight belongs to someone else and finishes first.
        await this.whenIdle();
        return () => {
            this.holder = null;
            const error = new LinkError('closed', 'This hold has ended');
            this.held.splice(0).forEach((job) => job.reject(error));
            this.holdWaiters.shift()?.();
            this.run();
        };
    }

    /**
     * A read or a write, with the device prepared first where it has to be. A read is repeated and
     * cleared for as `exchange.ts` says; a write goes out once. What the answer means is judged
     * here, outside the repeat: a refusal is the device's word and is not asked again.
     */
    private async perform(job: Job): Promise<Uint8Array> {
        const { peer } = job;
        const state = this.state(peer);
        const write = job.permit !== null;
        let reopened = false;
        for (;;) {
            try {
                this.check(job, false);
                let checkedAt = performance.now();
                if (!state.prepared && !job.bare && !job.unprepared && peer.prepare !== undefined) {
                    checkedAt = -Infinity;
                    try {
                        await peer.prepare({ read: (body, options = {}) => this.bareRead(peer, body, options) });
                    } catch (e) {
                        // The preparation repeated what it could by itself. The request never went out.
                        const error = this.asLinkError(e);
                        throw new LinkError(error.code, `Preparing ${peer.name} failed: ${error.message}`, { cause: error, reply: error.reply, preparing: true, received: error.received });
                    }
                    state.prepared = true;
                }
                const reply = await this.exchanges.repeated(peer, job.body, () => this.check(job, true), {
                    tries: job.tries,
                    answerMs: job.answerMs,
                    steps: job.steps,
                    label: job.label,
                    yields: !job.bare && !job.alone,
                    yieldsWhenSilent: !write,
                    askWhileBusy: !write,
                    marker: !job.alone,
                    once: write,
                    // Asked a moment ago, unless the preparation took its time in between.
                    before: () => {
                        if (checkedAt !== performance.now()) this.check(job, false);
                    },
                });
                state.talkedAt = performance.now();
                this.meter.answered();
                const judgement = peer.judge(job.body, reply);
                if (judgement === 'answer') return reply.body;
                throw new LinkError('declined', `${peer.name} ${judgement === 'declined' ? 'refused the request' : 'is busy'}`, { outcome: 'answered', reply: reply.body });
            } catch (e) {
                if (e instanceof SteppedAside) throw e;
                const error = this.asLinkError(e);
                if (error.outcome !== 'answered') this.meter.failed(error.code);
                if (error.preparing) throw error;
                if (error.code === 'lost') {
                    this.forgetPeers();
                    // A write that may have gone out is not sent again, whatever happened to the cable.
                    const maySendAgain = !write || error.outcome === 'not-sent';
                    if (maySendAgain && !job.alone && !reopened && (await this.reopen())) {
                        reopened = true;
                        continue;
                    }
                    this.options.onEvent?.({ kind: 'lost' });
                } else if (error.code === 'no-answer' && !job.bare) {
                    // It may have been switched off and on, and then it has forgotten the preparation.
                    state.prepared = false;
                    state.talkedAt = -Infinity;
                    this.options.onEvent?.({ kind: 'silent', peer: peer.name });
                }
                throw error;
            }
        }
    }

    /** One read for `prepare` and the keep-alive, in the turn that is already running. */
    private bareRead(peer: Peer, body: Uint8Array, options: ReadOptions): Promise<Uint8Array> {
        return this.perform({
            peer, body: body.slice(), permit: null, tries: options.tries ?? this.options.readTries, answerMs: options.answerMs, steps: usable(options.steps), label: options.label, signal: options.signal,
            holder: null, bare: true, unprepared: true, background: false, alone: this.alone,
            resolve: () => {}, reject: () => {},
        });
    }

    /**
     * Throws unless this job may be sent now. Runs when the job's turn comes and again right before
     * every send; only the second one uses the permit up.
     */
    private check(job: Job, sending: boolean): void {
        if (this.closed) throw new LinkError('closed', 'The link was closed');
        if (job.signal?.aborted) throw new LinkError('cancelled', 'The request was cancelled');
        const verdict = this.options.gate(job.peer, job.body);
        if (typeof verdict === 'object') throw new LinkError('gate-closed', verdict.refused);
        if (job.permit) {
            const problem = this.usedPermits.has(job.permit) ? 'The permit was used already' : permitProblem(job.permit, job.peer, job.body);
            if (problem) throw new LinkError('no-permit', problem);
            if (sending) this.usedPermits.add(job.permit);
        } else if (verdict === 'write') {
            throw new LinkError('no-permit', 'The gate calls this a write, and it came without a permit');
        }
    }

    private forgetPeers(): void {
        for (const state of this.peers.values()) state.prepared = false;
    }

    /** Changes the speed of this side. */
    private async setSpeed(baudRate: number): Promise<void> {
        try {
            await this.options.cable.changeBaudRate(baudRate);
        } catch (e) {
            if (!(e instanceof CableError)) throw e;
            throw new LinkError('lost', e.message, { outcome: 'unknown', cause: e });
        }
        this.baudNow = baudRate;
    }

    /** After the cable was opened again: forgets what the last connection was waiting for, and goes back to the first speed. */
    private async restart(): Promise<void> {
        this.exchanges.forget();
        // The cable opens again at the last speed; the other side is addressed at the first one.
        await this.firstSpeed();
    }

    /** Sets this side back to the speed the link was built with. What is still owed an answer stays owed. */
    private async firstSpeed(): Promise<void> {
        if (this.baudNow !== this.options.baudRate) await this.setSpeed(this.options.baudRate);
    }

    private async reopen(): Promise<boolean> {
        const { cable, reopen } = this.options;
        if (!reopen || !cable.reopen) return false;
        for (let attempt = 1; attempt <= reopen.tries && !this.closed; attempt++) {
            this.options.onEvent?.({ kind: 'reopening', attempt });
            await quiet(reopen.everyMs);
            try {
                await cable.reopen();
                await this.restart();
                this.meter.reconnected();
                this.options.onEvent?.({ kind: 'reopened' });
                return true;
            } catch {
                // Still gone. The next attempt, or the caller, finds out.
            }
        }
        return false;
    }

    private scheduleKeepAlive(): void {
        if (this.keepAliveTimer) clearTimeout(this.keepAliveTimer);
        this.keepAliveTimer = null;
        if (this.closed || this.alone) return;
        let soonest = Infinity;
        for (const [peer, state] of this.peers) {
            if (peer.keepAlive && state.talkedAt > -Infinity) {
                soonest = Math.min(soonest, state.talkedAt + peer.keepAlive.everyMs);
            }
        }
        if (soonest === Infinity) return;
        this.keepAliveTimer = setTimeout(() => this.keepAlive(), Math.max(0, soonest - performance.now()));
    }

    /** Sent only into a line that nobody is using: a request that is waiting goes first. */
    private keepAlive(): void {
        this.keepAliveTimer = null;
        if (this.running || this.closed || this.alone) return;
        const now = performance.now();
        this.running = true;
        void (async () => {
            try {
                for (const [peer, state] of this.peers) {
                    const due = state.talkedAt > -Infinity && state.talkedAt + (peer.keepAlive?.everyMs ?? Infinity) <= now;
                    if (!peer.keepAlive || !due) continue;
                    // A device that stays silent is found out by the next real request.
                    await this.bareRead(peer, peer.keepAlive.body, { tries: 1 }).catch(() => {
                        state.talkedAt = -Infinity;
                        state.prepared = false;
                    });
                }
            } finally {
                this.running = false;
                this.idleWaiters.splice(0).forEach((wake) => wake());
                if (this.hasWork()) this.run();
                else this.scheduleKeepAlive();
            }
        })();
    }

    private hasWork(): boolean {
        if (this.first.length > 0) return true;
        return this.holder ? this.held.length > 0 : this.urgent.length + this.background.length > 0;
    }

    private asLinkError(e: unknown): LinkError {
        if (e instanceof LinkError) return e;
        // Not a line problem: a mistake in a protocol or here. It must not be repeated or hidden.
        throw asError(e);
    }
}

/** The steps of a request as they were given, or a `TypeError` that says what is wrong with them. */
function usable(steps: OwnSteps | undefined): OwnSteps | undefined {
    const problem = steps ? ownStepsProblem(steps) : null;
    if (problem) throw new TypeError(problem);
    return steps;
}
