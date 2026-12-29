import { CableError, type CableObserver } from './port.ts';

/**
 * The bytes that have arrived, and the one caller who may be waiting for them.
 *
 * Both ports own one of these. A browser hands bytes over in chunks of its own choosing, so one
 * chunk can hold the end of one answer and the start of the next; the inbox never drops the surplus.
 *
 * The waiting caller is woken by the arrival itself, not by a polling timer: browsers clamp nested
 * timers to about 4 ms, which would be added to every wait.
 */
export class Inbox {
    observer: CableObserver | null = null;

    private chunks: Uint8Array[] = [];
    /** Bytes of `chunks[0]` already taken. */
    private offset = 0;
    private size = 0;
    private failure: Error | null = null;
    private waiting: { count: number; wake: () => void } | null = null;
    private ended = false;

    get queued(): number {
        return this.size;
    }

    get fault(): Error | null {
        return this.failure;
    }

    /** Takes ownership of `bytes`; the caller must not reuse the array. */
    push(bytes: Uint8Array): void {
        if (bytes.length === 0) return;
        this.observer?.arrived?.(performance.now(), bytes.length);
        this.chunks.push(bytes);
        this.size += bytes.length;
        if (this.waiting && this.size >= this.waiting.count) this.wake();
    }

    /** Records why receiving stopped. The first cause wins: later ones are its consequences. */
    fail(error: Error): void {
        this.failure ??= error;
        this.wake();
    }

    /** Empties the queue and returns what was in it. A stored fault stays. */
    discard(): Uint8Array {
        const dropped = new Uint8Array(this.size);
        let at = 0;
        this.chunks.forEach((chunk, i) => {
            const rest = i === 0 ? chunk.subarray(this.offset) : chunk;
            dropped.set(rest, at);
            at += rest.length;
        });
        this.chunks = [];
        this.offset = 0;
        this.size = 0;
        return dropped;
    }

    /** Empties the queue and forgets the fault, for a port that is about to receive again. */
    reset(): void {
        this.discard();
        this.failure = null;
    }

    async take(count: number, timeoutMs: number): Promise<Uint8Array> {
        if (this.waiting) throw new Error('take() is already waiting; calls must not overlap');
        const deadline = performance.now() + timeoutMs;
        while (this.size < count) {
            if (this.failure) {
                // The name is part of the message because it separates a disturbed line (BreakError,
                // FramingError) from a cable that is gone (NetworkError).
                throw new CableError(
                    'receive-failed',
                    `Receiving stopped: ${this.failure.name} (${this.failure.message}); ` +
                        `${this.size} of ${count} byte(s) had arrived`,
                    this.failure,
                );
            }
            const left = deadline - performance.now();
            if (left <= 0) {
                throw new CableError(
                    'timeout',
                    `Timed out after ${Math.round(timeoutMs)} ms with ${this.size} of ${count} byte(s)`,
                );
            }
            this.observer?.waitStarted?.(performance.now());
            await this.arrival(count, left);
            this.observer?.waitFinished?.(performance.now());
            if (this.ended) {
                this.ended = false;
                if (this.size < count) {
                    throw new CableError('timeout', `The wait was ended with ${this.size} of ${count} byte(s)`);
                }
            }
        }
        return this.shift(count);
    }

    /**
     * Ends the `take` that is waiting now, as if its time were over. What has arrived stays
     * queued. Nothing happens when no `take` waits.
     */
    endWait(): void {
        if (!this.waiting) return;
        this.ended = true;
        this.waiting.wake();
    }

    private arrival(count: number, timeoutMs: number): Promise<void> {
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.waiting = null;
                resolve();
            };
            // Rounded up: a timer takes whole milliseconds, and one that fires before the deadline
            // would only be set again.
            const timer = setTimeout(done, Math.ceil(timeoutMs));
            this.waiting = { count, wake: done };
        });
    }

    private wake(): void {
        this.waiting?.wake();
    }

    private shift(count: number): Uint8Array {
        const out = new Uint8Array(count);
        let filled = 0;
        while (filled < count) {
            const first = this.chunks[0]!;
            const part = first.subarray(this.offset, this.offset + count - filled);
            out.set(part, filled);
            filled += part.length;
            this.offset += part.length;
            if (this.offset === first.length) {
                this.chunks.shift();
                this.offset = 0;
            }
        }
        this.size -= count;
        return out;
    }
}

export function asError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}

export function quiet(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
