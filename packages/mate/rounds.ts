import { quiet } from './inbox.ts';
import type { Link } from './link.ts';
import { LinkError } from './linkError.ts';
import type { Peer, ReadOptions } from './peer.ts';

/** One request of a round, with how often it is wanted. */
export interface RoundItem {
    readonly peer: Peer;
    readonly body: Uint8Array;
    /**
     * Asked in the rounds whose number it divides: 8 means rounds 0, 8, 16. 1 when absent. Which
     * request is worth every round and which every eighth is the app's knowledge of its values.
     */
    readonly every?: number;
    /**
     * In place of `every`: asked in the first round that begins this many milliseconds after it was
     * last asked. For a value that is wanted by the clock, however long a round takes.
     */
    readonly everyMs?: number;
    /** How it is asked: tries, a way of its own, a longer wait, a label for `Link.startTiming`. As for `Link.read`. */
    readonly read?: Omit<ReadOptions, 'signal'>;
}

/** One request of a round, as it went. */
export interface Asked {
    readonly item: RoundItem;
    /** What the device answered. Absent when the read failed. */
    readonly body?: Uint8Array;
    /** Why there is no answer. */
    readonly error?: LinkError;
    /** `performance.now()` when the request was handed to the link, and when the link was done with it. */
    readonly askedAt: number;
    readonly endedAt: number;
}

export interface Round {
    /** Counted from 0, from `start`. */
    readonly number: number;
    readonly startedAt: number;
    readonly endedAt: number;
    /** What was due in this round, in the order of the list. */
    readonly asked: readonly Asked[];
}

export interface RoundsOptions {
    readonly link: Link;
    /**
     * Called after the last request of each round. The next round waits for it to return, so what
     * it does is paid by every sample: keep it to taking the answers in.
     */
    readonly onRound: (round: Round) => void;
}

interface Entry {
    readonly item: RoundItem;
    /** `performance.now()` when it was last asked. Null while it has never been asked. */
    askedAt: number | null;
}

/**
 * Asks a list of requests round after round, as fast as the line allows, each as often as the app
 * said. For a recording: a round is one sample, its requests go out in the order of the list, and
 * the app gets them together with the times they took.
 *
 * It decides nothing about the values. A request that is never asked before is asked in the next
 * round, so the first round holds everything and no value is missing from the start of a recording.
 * After that the count decides, not what happened before: a slow request that failed is asked again
 * when its turn comes, and what stands in for it until then is the app's.
 *
 * Nothing is added on the wire. A round is the same reads, in the same order and at the same
 * moments, as a loop that calls `Link.readWhenFree` for each of them; a request that must go first,
 * such as switching something off, goes between two of them.
 *
 * `Rota` is the other tool of this kind. It is for values on a display: each has a time of its own,
 * the set changes while it runs, and a value that fails is asked less often.
 */
export class Rounds {
    private readonly options: RoundsOptions;
    private entries: Entry[] = [];
    private running: Promise<void> | null = null;
    private stopping = false;
    private cancel = new AbortController();

    constructor(options: RoundsOptions) {
        this.options = options;
    }

    /**
     * Replaces the list, from the next round on. Items that stay keep their count; new ones are
     * asked in the next round. One item at least must be asked in every round.
     */
    watch(items: readonly RoundItem[]): void {
        for (const item of items) {
            if (item.every !== undefined && item.everyMs !== undefined) throw new RangeError('An item is counted by rounds or by time, not by both');
            if (item.every !== undefined && !(Number.isInteger(item.every) && item.every >= 1)) throw new RangeError('`every` is a whole number of rounds, 1 or more');
            if (item.everyMs !== undefined && !(item.everyMs > 0)) throw new RangeError('`everyMs` is a time above 0');
        }
        if (items.length > 0 && !items.some(inEveryRound)) throw new RangeError('Without an item that is asked in every round, some rounds would hold nothing');
        this.entries = items.map((item) => this.entries.find((e) => e.item === item) ?? { item, askedAt: null });
    }

    /** Begins with round 0. Nothing happens while the list is empty. */
    start(): void {
        if (this.running) return;
        this.stopping = false;
        this.cancel = new AbortController();
        const run = this.loop();
        this.running = run;
        // Over by itself (a closed link, an empty list): it can be started again. A failure stays for `stop` to report.
        run.then(() => {
            if (this.running === run) this.running = null;
        }, () => {});
    }

    /**
     * Resolves when the request on the wire, if any, has finished. The rest of its round is not
     * asked, and a round that is not whole is not handed over.
     */
    async stop(): Promise<void> {
        this.stopping = true;
        this.cancel.abort();
        const running = this.running;
        this.running = null;
        await running;
    }

    private async loop(): Promise<void> {
        const { link, onRound } = this.options;
        for (let number = 0; !this.stopping; number++) {
            const entries = this.entries;
            if (entries.length === 0) return;
            const startedAt = performance.now();
            const asked: Asked[] = [];
            let closed = false;
            for (const entry of entries) {
                const { item } = entry;
                if (!due(entry, number, startedAt)) continue;
                const askedAt = performance.now();
                entry.askedAt = askedAt;
                try {
                    const body = await link.readWhenFree(item.peer, item.body, { ...item.read, signal: this.cancel.signal });
                    asked.push({ item, body, askedAt, endedAt: performance.now() });
                } catch (e) {
                    if (!(e instanceof LinkError)) throw e;
                    if (this.stopping) return;
                    asked.push({ item, error: e, askedAt, endedAt: performance.now() });
                    closed = e.code === 'closed';
                    if (closed) break;
                }
                if (this.stopping) return;
            }
            onRound({ number, startedAt, endedAt: performance.now(), asked });
            // A closed link answers nothing any more. The round that says so is the last one.
            if (closed) return;
            // A round of failures can be over at once. The page must still get its turn.
            if (asked.every((a) => a.error)) await quiet(0);
        }
    }
}

function inEveryRound(item: RoundItem): boolean {
    return item.everyMs === undefined && (item.every ?? 1) === 1;
}

function due(entry: Entry, number: number, now: number): boolean {
    if (entry.askedAt === null) return true;
    const { every, everyMs } = entry.item;
    if (everyMs !== undefined) return now - entry.askedAt >= everyMs;
    return number % (every ?? 1) === 0;
}
