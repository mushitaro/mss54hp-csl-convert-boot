import { quiet } from './inbox.ts';
import type { Link } from './link.ts';
import { LinkError } from './linkError.ts';
import type { Peer } from './peer.ts';

/** Something to ask again and again. */
export interface Watched {
    readonly peer: Peer;
    readonly body: Uint8Array;
    /** How often it is wanted, in milliseconds. 0 means as often as the line allows. */
    readonly everyMs: number;
}

export interface RotaOptions {
    readonly link: Link;
    /** `at` is `performance.now()` when the answer was handed over. */
    readonly onAnswer: (item: Watched, body: Uint8Array, at: number) => void;
    readonly onTrouble?: (item: Watched, error: LinkError) => void;
    /** Longest pause for an item that keeps failing, in milliseconds. */
    readonly longestPauseMs: number;
}

interface Entry {
    readonly item: Watched;
    dueAt: number;
    pauseMs: number;
    /** Asks of this item that are not answered yet. */
    asking: number;
    askedAt: number;
}

/**
 * Decides which watched value is asked next. The line carries one exchange at a time, so every
 * value that nobody looks at slows down the ones somebody does look at: the set can be changed
 * while it runs.
 *
 * Each ask is sent once. For a value that is polled, the next sample is worth more than a repeat of
 * the last one. An item that fails is asked less often, so that a device that is switched off does
 * not take the line from the others.
 *
 * It keeps one ask waiting behind the one on the wire. The link then need not wait after an answer
 * to see that nothing follows it: the next request shows that when the wire returns it.
 */
export class Rota {
    private readonly options: RotaOptions;
    private entries: Entry[] = [];
    private running: Promise<void> | null = null;
    private stopping = false;
    private wake: (() => void) | null = null;
    private cancel = new AbortController();

    constructor(options: RotaOptions) {
        this.options = options;
    }

    /** Replaces what is watched. Items that stay keep their place in the order. */
    watch(items: readonly Watched[]): void {
        const now = performance.now();
        this.entries = items.map((item) => this.entries.find((e) => e.item === item) ?? { item, dueAt: now, pauseMs: 0, asking: 0, askedAt: -Infinity });
        this.wake?.();
    }

    start(): void {
        if (this.running) return;
        this.stopping = false;
        this.cancel = new AbortController();
        this.running = this.loop();
    }

    /** Resolves when the exchange in flight, if any, has finished. */
    async stop(): Promise<void> {
        this.stopping = true;
        // The ask that waits behind the one on the wire is not sent any more.
        this.cancel.abort();
        this.wake?.();
        await this.running;
        this.running = null;
    }

    private async loop(): Promise<void> {
        /** The ask before the newest one. It is waited for once the newest is behind it. */
        let before: Promise<void> | null = null;
        while (!this.stopping) {
            const entry = this.mostOverdue();
            const now = performance.now();
            if (!entry || entry.dueAt > now) {
                if (before) {
                    await before;
                    before = null;
                } else {
                    await this.sleep(entry ? entry.dueAt - now : Infinity);
                }
                continue;
            }
            const asked = this.ask(entry, now);
            await before;
            before = asked;
        }
        await before;
    }

    private async ask(entry: Entry, now: number): Promise<void> {
        const { item } = entry;
        // Counted from when it was due, so that a slow line does not make a slow value slower.
        entry.dueAt = item.everyMs === 0 ? now : Math.max(entry.dueAt + item.everyMs, now - item.everyMs);
        entry.asking++;
        entry.askedAt = now;
        try {
            const body = await this.options.link.readWhenFree(item.peer, item.body, { tries: 1, signal: this.cancel.signal });
            entry.pauseMs = 0;
            this.options.onAnswer(item, body, performance.now());
        } catch (e) {
            if (!(e instanceof LinkError)) throw e;
            if (e.code === 'cancelled' && this.stopping) return;
            if (e.code === 'closed') {
                this.stopping = true;
                this.wake?.();
                return;
            }
            const at = performance.now();
            // Two asks of one item can fail together. That is one failure, not two.
            if (entry.pauseMs === 0 || at >= entry.dueAt) {
                entry.pauseMs = Math.min(this.options.longestPauseMs, Math.max(250, entry.pauseMs * 2));
                entry.dueAt = at + entry.pauseMs;
            }
            this.options.onTrouble?.(item, e);
            // After a failure, give way once: a loop of instant failures must not starve the page.
            await quiet(0);
        } finally {
            entry.asking--;
        }
    }

    /** The one that has waited longest past its time. Ties go to the one asked longest ago, then to the one listed first. */
    private mostOverdue(): Entry | undefined {
        let best: Entry | undefined;
        for (const entry of this.entries) {
            // An item in trouble is asked once at a time; so is one that is already asked twice.
            if (entry.asking > (entry.pauseMs > 0 ? 0 : 1)) continue;
            if (!best || entry.dueAt < best.dueAt || (entry.dueAt === best.dueAt && entry.askedAt < best.askedAt)) best = entry;
        }
        return best;
    }

    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const done = () => {
                if (timer) clearTimeout(timer);
                this.wake = null;
                resolve();
            };
            if (ms !== Infinity) timer = setTimeout(done, ms);
            this.wake = done;
        });
    }
}
