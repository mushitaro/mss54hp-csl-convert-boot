import type { LinkErrorCode } from './linkError.ts';

const KEPT = 512;

export interface LinkStatistics {
    /** Milliseconds since the meter started. */
    readonly elapsedMs: number;
    readonly answers: number;
    readonly repeats: number;
    /** Attempts that failed, by reason. A repeat that then worked is counted here too. */
    readonly failures: Readonly<Partial<Record<LinkErrorCode, number>>>;
    readonly reconnects: number;
    /** Answers that came later than the documented time and were still used. */
    readonly lateAnswers: number;
    /** Bytes that arrived while nobody had been asked anything. */
    readonly strayBytes: number;
    /** Bytes of requests and answers that did their job. */
    readonly usefulBytes: number;
    /** Time those bytes take at the line's speed. No code can go below this. */
    readonly wireMs: number;
    /** Time from the end of a request to the end of its answer, minus the answer's own wire time. */
    readonly answerWaitMs: number;
    /** Time spent leaving the line quiet between exchanges. */
    readonly restMs: number;
    /** Whole exchanges, from the first byte out to the last byte in. */
    readonly medianMs: number;
    readonly slowestTwentiethMs: number;
}

/** Counts where the time goes, so that "slow" can be answered with a number. */
export class Meter {
    private startedAt = performance.now();
    private answers = 0;
    private repeats = 0;
    private failures: Partial<Record<LinkErrorCode, number>> = {};
    private reconnects = 0;
    private lateAnswers = 0;
    private strayBytes = 0;
    private usefulBytes = 0;
    private wireMs = 0;
    private answerWaitMs = 0;
    private restMs = 0;
    private durations: number[] = [];

    answered(times: { totalMs: number; waitMs: number; wireMs: number; bytes: number }): void {
        this.durations[this.answers % KEPT] = times.totalMs;
        this.answers++;
        this.usefulBytes += times.bytes;
        this.wireMs += times.wireMs;
        this.answerWaitMs += times.waitMs;
    }

    failed(code: LinkErrorCode): void {
        this.failures[code] = (this.failures[code] ?? 0) + 1;
    }

    repeated(): void {
        this.repeats++;
    }

    rested(ms: number): void {
        this.restMs += ms;
    }

    late(): void {
        this.lateAnswers++;
    }

    strayed(bytes: number): void {
        this.strayBytes += bytes;
    }

    reconnected(): void {
        this.reconnects++;
    }

    read(): LinkStatistics {
        const sorted = [...this.durations].sort((a, b) => a - b);
        const at = (share: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
        return {
            elapsedMs: performance.now() - this.startedAt,
            answers: this.answers,
            repeats: this.repeats,
            failures: { ...this.failures },
            reconnects: this.reconnects,
            lateAnswers: this.lateAnswers,
            strayBytes: this.strayBytes,
            usefulBytes: this.usefulBytes,
            wireMs: this.wireMs,
            answerWaitMs: this.answerWaitMs,
            restMs: this.restMs,
            medianMs: at(0.5),
            slowestTwentiethMs: at(0.95),
        };
    }
}
