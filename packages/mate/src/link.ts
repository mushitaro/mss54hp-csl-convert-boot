import { permitProblem, type Gate, type WritePermit } from './gate.ts';
import { asError, quiet } from './inbox.ts';
import { LinkError, type LinkErrorCode } from './linkError.ts';
import { Meter, type LinkStatistics } from './meter.ts';
import { Pace, type AskedRest } from './pace.ts';
import type { Peer, ReadOptions, Sent, Talk, UnknownReason, WriteRun, WriteTalk } from './peer.ts';
import type { CablePort } from './port.ts';
import { BusyOrDeclined, Wire, type WireSettings } from './wire.ts';
import { runPermitProblem, type WriteRunPermit } from './writeRun.ts';

export interface LinkOptions {
    readonly cable: CablePort;
    readonly wire: WireSettings;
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
    /** Answers went missing at this rest, so reads of this device now get a longer one. */
    | { readonly kind: 'rest-raised'; readonly peer: string; readonly fromMs: number; readonly toMs: number }
    /** Reads went well for long enough at the longer rest, so the recorded shorter one is tried again. */
    | { readonly kind: 'rest-returned'; readonly peer: string; readonly fromMs: number; readonly toMs: number }
    /** A write run is over. `leaveProblem` says why the way out did not go as it should, or is null. */
    | { readonly kind: 'run-ended'; readonly peer: string; readonly worked: boolean; readonly leaveProblem: string | null };

export interface WriteOptions {
    readonly signal?: AbortSignal;
    /** For a request that is known to take longer than the device's `answerMs`. */
    readonly answerMs?: number;
}

/** A stretch in which nobody else gets a turn on the line. */
export interface Hold extends Talk {
    write(body: Uint8Array, permit: WritePermit, options?: WriteOptions): Promise<Uint8Array>;
    /**
     * Changes the speed of the cable only. What has to be said to the other side before and after is
     * the protocol's business. The first speed comes back when the hold ends.
     */
    changeBaudRate(baudRate: number): Promise<void>;
}

interface Job {
    readonly peer: Peer;
    readonly body: Uint8Array;
    readonly permit: WritePermit | null;
    readonly tries: number;
    readonly answerMs: number | undefined;
    /** The rest the caller named for this request. */
    readonly rest?: AskedRest;
    readonly signal: AbortSignal | undefined;
    /** The hold this job belongs to, or null. */
    readonly holder: object | null;
    /** Jobs of `prepare` and the keep-alive must not start a `prepare` themselves. */
    readonly bare: boolean;
    /** The caller says that this request needs no `prepare`. */
    readonly unprepared: boolean;
    readonly background: boolean;
    /** Part of a write run: the link does not open a lost cable again in the middle of it. */
    readonly alone: boolean;
    /** How many times it has been sent so far. */
    spent?: number;
    resolve(body: Uint8Array): void;
    reject(error: unknown): void;
}

interface PeerState {
    readonly pace: Pace;
    prepared: boolean;
    /** When this peer was last sent something that it answered. */
    talkedAt: number;
}

/** These say something about the line, not about the request, so asking again can help. */
const WORTH_REPEATING: ReadonlySet<LinkErrorCode> = new Set([
    'no-answer',
    'cut-short',
    'broken-answer',
    'not-returned',
    'line-disturbed',
]);

/**
 * Everything between "the cable is open" and "here is the answer": one exchange at a time, in a
 * fair order, with reads repeated and writes not, and the line brought back after a failure.
 */
export class Link {
    private readonly options: LinkOptions;
    private readonly wire: Wire;
    private readonly meter = new Meter();
    private readonly peers = new Map<Peer, PeerState>();
    private readonly usedPermits = new WeakSet<object>();
    /** A write run has the line: no keep-alive, no `prepare`. */
    private alone = false;
    private urgent: Job[] = [];
    private background: Job[] = [];
    private held: Job[] = [];
    private holder: object | null = null;
    private running = false;
    private closed = false;
    private keepAliveTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(options: LinkOptions) {
        if (!Number.isInteger(options.readTries) || options.readTries < 1) throw new Error('readTries must be 1 or more');
        this.options = options;
        this.wire = new Wire(options.cable, options.wire, this.meter);
    }

    /** Asks something that may be asked twice. Repeated up to `readTries` times. */
    read(peer: Peer, body: Uint8Array, options: ReadOptions = {}): Promise<Uint8Array> {
        return this.enqueue(peer, body, null, options, null, false, false);
    }

    /** As `read`, but waits behind every `read` and `write`. For values that are polled. */
    readWhenFree(peer: Peer, body: Uint8Array, options: ReadOptions = {}): Promise<Uint8Array> {
        return this.enqueue(peer, body, null, options, null, false, true);
    }

    /**
     * Sends something that changes the other side. Sent once and never repeated: when the error says
     * `outcome: 'unknown'`, the caller reads back what happened before deciding anything.
     */
    write(peer: Peer, body: Uint8Array, permit: WritePermit, options: WriteOptions = {}): Promise<Uint8Array> {
        return this.enqueue(peer, body, permit, options, null, false, false);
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
                read: (body, options = {}) => this.enqueue(peer, body, null, options, token, false, false),
                write: (body, permit, options = {}) =>
                    this.enqueue(peer, body, permit, options, token, false, false),
                changeBaudRate: async (baudRate) => {
                    changedSpeed = true;
                    await this.whenIdle();
                    await this.wire.changeBaudRate(baudRate);
                },
            });
        } finally {
            if (changedSpeed) {
                await this.whenIdle();
                await this.wire.restart().catch(() => {});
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
     * `prepare` again at its next request.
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
                        peer, body: body.slice(), permit: null, tries: options.tries ?? this.options.readTries, answerMs: options.answerMs,
                        signal: leaving ? undefined : run.signal, holder: null, bare: true, unprepared: true, background: false, alone: true,
                        resolve: () => {}, reject: () => {},
                    }),
                ),
            sendOnce: (body, options) =>
                inTurn(leaving, async () => {
                    const sent = await this.once(peer, body.slice(), options?.answerMs, permit, leaving ? undefined : run.signal);
                    if (sent.kind === 'unknown' && sent.reason === 'lost') lost = true;
                    return sent;
                }),
            setSpeed: (baudRate) =>
                inTurn(leaving, async () => {
                    if (!Number.isFinite(baudRate) || baudRate <= 0) throw new Error('setSpeed needs a speed in bits per second');
                    await this.wire.changeBaudRate(baudRate);
                }),
        });

        let result: { worked: true; value: T } | { worked: false; error: unknown };
        let leaveProblem: unknown = null;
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
            // This side goes back to the first speed, whatever was reached of the device.
            await this.wire.restart().catch((error: unknown) => (leaveProblem ??= error));
        } finally {
            phase = 'over';
            this.alone = false;
            // The device may have started anew, and then it has forgotten the preparation.
            for (const state of this.peers.values()) {
                state.prepared = false;
                state.talkedAt = -Infinity;
            }
            release();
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
    private async once(peer: Peer, body: Uint8Array, answerMs: number, permit: WriteRunPermit, signal: AbortSignal | undefined): Promise<Sent> {
        if (!Number.isFinite(answerMs) || answerMs <= 0) throw new Error('sendOnce needs answerMs: how long to wait for this answer');
        const mayGo = () => {
            if (this.closed) throw new LinkError('closed', 'The link was closed');
            if (signal?.aborted) throw new LinkError('cancelled', 'The write run was cancelled');
            const verdict = this.options.gate(peer, body);
            if (typeof verdict === 'object') throw new LinkError('gate-closed', verdict.refused);
            if (permit.covers(body) !== true) throw new LinkError('no-permit', 'The permit of this run does not cover these bytes');
        };
        try {
            mayGo();
            const frame = await this.wire.exchange(peer, body, { restMs: peer.timing.restMs, answerMs, once: true }, mayGo);
            return { kind: 'answered', body: frame.body };
        } catch (e) {
            const error = this.asLinkError(e);
            if (error.outcome === 'not-sent') throw error;
            if (error.code !== 'lost') await this.wire.settle(peer, error).catch(() => {});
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
        return this.meter.read();
    }

    /** What the link has settled on for this peer, in milliseconds: the rest between reads, the silence inside a message. */
    tempoOf(peer: Peer): { restMs: number; betweenBytesMs: number } {
        return { restMs: this.state(peer).pace.restMs, betweenBytesMs: this.wire.pauseOf(peer) };
    }

    /** Fails everything that waits. The cable stays open: whoever opened it closes it. */
    close(): void {
        this.closed = true;
        if (this.keepAliveTimer) clearTimeout(this.keepAliveTimer);
        const error = new LinkError('closed', 'The link was closed');
        for (const job of [...this.held, ...this.urgent, ...this.background]) job.reject(error);
        this.held = this.urgent = this.background = [];
    }

    private state(peer: Peer): PeerState {
        let state = this.peers.get(peer);
        if (!state) {
            state = { pace: new Pace(peer.timing), prepared: false, talkedAt: -Infinity };
            this.peers.set(peer, state);
        }
        return state;
    }

    private enqueue(
        peer: Peer,
        body: Uint8Array,
        permit: WritePermit | null,
        options: ReadOptions,
        holder: object | null,
        bare: boolean,
        background: boolean,
    ): Promise<Uint8Array> {
        return new Promise((resolve, reject) => {
            if (this.closed) return reject(new LinkError('closed', 'The link was closed'));
            if (holder !== null && holder !== this.holder) return reject(new LinkError('closed', 'This hold has ended'));
            const tries = permit ? 1 : (options.tries ?? this.options.readTries);
            const job: Job = {
                peer, body: body.slice(), permit, tries, answerMs: options.answerMs, rest: options.rest, signal: options.signal,
                holder, bare, unprepared: options.unprepared === true, background, alone: false, resolve, reject,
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
                for (let job = this.next(); job; job = this.next()) await this.carry(job);
            } finally {
                this.running = false;
                this.idleWaiters.splice(0).forEach((wake) => wake());
                this.scheduleKeepAlive();
            }
        })();
    }

    /**
     * Runs one job until the wire is free again. For a read that can be before its answer is
     * handed over: nothing may follow a whole answer, and whether anything did shows for free when
     * the next request comes back from the wire. So the next job goes out, and this one resolves
     * when that is known. Alone, it waits as long as the cable can hold a byte back.
     */
    private async carry(job: Job): Promise<void> {
        let unsure: Promise<boolean> | null = null;
        let body: Uint8Array;
        try {
            body = await this.perform(job, job.permit === null ? (sure) => (unsure = sure) : undefined);
        } catch (e) {
            return job.reject(e);
        }
        const sure = unsure as Promise<boolean> | null;
        if (!sure) return job.resolve(body);
        void sure.then((nothingFollowed) => {
            if (nothingFollowed) return job.resolve(body);
            // One check byte passes one damaged message in 256, and bytes behind a message are how
            // that shows. This answer is not used; the question goes back to the head of its queue.
            const error = new LinkError('broken-answer', `More bytes followed the answer of ${job.peer.name}`, { outcome: 'unknown' });
            const lane = job.holder ? (job.holder === this.holder ? this.held : null) : job.background ? this.background : this.urgent;
            if (this.closed || lane === null || (job.spent ?? 1) >= job.tries || job.signal?.aborted) return job.reject(error);
            this.meter.failed(error.code);
            this.meter.repeated();
            this.options.onEvent?.({ kind: 'repeat', peer: job.peer.name, after: error.code, attempt: job.spent ?? 1 });
            lane.unshift(job);
            this.run();
        });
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
     * With `unsure`, the answer of a read may come back before it is known that nothing followed
     * it; the promise handed to `unsure` says so later. Without it that is known on return.
     */
    private async perform(job: Job, unsure?: (nothingFollowed: Promise<boolean>) => void): Promise<Uint8Array> {
        const { peer } = job;
        const state = this.state(peer);
        const write = job.permit !== null;
        let reopened = 0;

        for (let attempt = (job.spent ?? 0) + 1; ; attempt++) {
            const mayGo = () => this.check(job, true);
            let preparing = false;
            let usedRestMs = peer.timing.restMs;
            try {
                this.check(job, false);
                const prepares = !state.prepared && !job.bare && !job.unprepared && peer.prepare !== undefined;
                if (prepares) {
                    preparing = true;
                    await peer.prepare!({
                        read: (body, options = {}) => this.bareExchange(peer, body, options),
                    });
                    preparing = false;
                    state.prepared = true;
                }
                const restMs = write ? peer.timing.restMs : state.pace.restFor(job.rest);
                usedRestMs = restMs;
                const later = write || job.bare || job.alone ? undefined : unsure;
                const frame = await this.wire.exchange(peer, job.body, { restMs, answerMs: job.answerMs, changes: write, later }, mayGo);
                job.spent = attempt;
                state.talkedAt = performance.now();
                const lowered = write ? null : state.pace.succeeded();
                if (lowered !== null) this.options.onEvent?.({ kind: 'rest-returned', peer: peer.name, fromMs: lowered, toMs: state.pace.restMs });
                return frame.body;
            } catch (e) {
                const error = this.asLinkError(e);
                if (preparing) {
                    // The preparation repeated what it could by itself. The request never went out.
                    state.prepared = false;
                    if (error.code === 'lost') this.options.onEvent?.({ kind: 'lost' });
                    throw new LinkError(error.code, `Preparing ${peer.name} failed: ${error.message}`, { cause: error });
                }
                if (error.code === 'no-answer' && !write) {
                    const now = state.pace.missed();
                    if (now !== null) this.options.onEvent?.({ kind: 'rest-raised', peer: peer.name, fromMs: usedRestMs, toMs: now });
                }

                if (error.code === 'lost') {
                    this.forgetPeers();
                    // A write that may have gone out is not sent again, whatever happened to the cable.
                    const maySendAgain = !write || error.outcome === 'not-sent';
                    if (maySendAgain && !job.alone && reopened === 0 && (await this.reopen())) {
                        reopened++;
                        attempt--;
                        continue;
                    }
                    this.options.onEvent?.({ kind: 'lost' });
                    throw error;
                }
                if (error.outcome !== 'not-sent') await this.wire.settle(peer, error).catch(() => {});

                if (error instanceof BusyOrDeclined && error.askAgain && !write && peer.timing.busy) {
                    const answer = await this.askUntilFree(job);
                    if (answer) return answer;
                    throw error;
                }
                if (write || !WORTH_REPEATING.has(error.code) || attempt >= job.tries || job.signal?.aborted) {
                    if (error.code === 'no-answer' && !job.bare) {
                        // It may have been switched off and on, and then it has forgotten the preparation.
                        state.prepared = false;
                        state.talkedAt = -Infinity;
                        this.options.onEvent?.({ kind: 'silent', peer: peer.name });
                    }
                    throw error;
                }
                this.meter.repeated();
                this.options.onEvent?.({ kind: 'repeat', peer: peer.name, after: error.code, attempt });
            }
        }
    }

    /** One exchange for `prepare` and the keep-alive, in the turn that is already running. */
    private bareExchange(peer: Peer, body: Uint8Array, options: ReadOptions): Promise<Uint8Array> {
        const job: Job = {
            peer, body: body.slice(), permit: null, tries: options.tries ?? this.options.readTries, answerMs: options.answerMs, rest: options.rest, signal: options.signal,
            holder: null, bare: true, unprepared: true, background: false, alone: this.alone,
            resolve: () => {}, reject: () => {},
        };
        return this.perform(job);
    }

    /** Null when it stayed busy for as long as its timing allows. */
    private async askUntilFree(job: Job): Promise<Uint8Array | null> {
        const { everyMs, forMs } = job.peer.timing.busy!;
        const until = performance.now() + forMs;
        while (performance.now() + everyMs <= until && !job.signal?.aborted) {
            await quiet(everyMs);
            try {
                const times = { restMs: job.peer.timing.restMs, answerMs: job.answerMs };
                const frame = await this.wire.exchange(job.peer, job.body, times, () => this.check(job, true));
                this.state(job.peer).talkedAt = performance.now();
                return frame.body;
            } catch (e) {
                const error = this.asLinkError(e);
                if (!(error instanceof BusyOrDeclined && error.askAgain)) throw error;
                await this.wire.settle(job.peer, error).catch(() => {});
            }
        }
        return null;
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

    private async reopen(): Promise<boolean> {
        const { cable, reopen } = this.options;
        if (!reopen || !cable.reopen) return false;
        for (let attempt = 1; attempt <= reopen.tries && !this.closed; attempt++) {
            this.options.onEvent?.({ kind: 'reopening', attempt });
            await quiet(reopen.everyMs);
            try {
                await cable.reopen();
                await this.wire.restart();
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
                    await this.bareExchange(peer, peer.keepAlive.body, { tries: 1 }).catch(() => {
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
        return this.holder ? this.held.length > 0 : this.urgent.length + this.background.length > 0;
    }

    private asLinkError(e: unknown): LinkError {
        if (e instanceof LinkError) return e;
        // Not a line problem: a mistake in a protocol or here. It must not be repeated or hidden.
        throw asError(e);
    }
}
