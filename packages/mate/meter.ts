import type { LinkErrorCode } from './linkError.ts';

export interface LinkStatistics {
    /** Milliseconds since the meter started. */
    readonly elapsedMs: number;
    /** Requests that got their answer, also when that took more than one try. */
    readonly answers: number;
    /** Tries that failed and were followed by another one. */
    readonly repeats: number;
    /** Tries that failed, by reason. A try that was followed by one that worked is counted here too. */
    readonly failures: Readonly<Partial<Record<LinkErrorCode, number>>>;
    readonly reconnects: number;
    /** Reads that were put behind unanswered requests, so that their answers could not be taken for another (`Peer.marker`). */
    readonly markers: number;
    /** Late answers that arrived in front of a marker's answer and were given to nobody. */
    readonly thrownAway: number;
}

/** Counts what happened on the line. Where the time of an exchange goes is `ExchangeTimes`' business. */
export class Meter {
    private startedAt = performance.now();
    private answers = 0;
    private repeats = 0;
    private failures: Partial<Record<LinkErrorCode, number>> = {};
    private reconnects = 0;

    answered(): void {
        this.answers++;
    }

    failed(code: LinkErrorCode): void {
        this.failures[code] = (this.failures[code] ?? 0) + 1;
    }

    repeated(): void {
        this.repeats++;
    }

    reconnected(): void {
        this.reconnects++;
    }

    read(counts: { readonly markers: number; readonly thrownAway: number }): LinkStatistics {
        return {
            elapsedMs: performance.now() - this.startedAt,
            answers: this.answers,
            repeats: this.repeats,
            failures: { ...this.failures },
            reconnects: this.reconnects,
            markers: counts.markers,
            thrownAway: counts.thrownAway,
        };
    }
}
