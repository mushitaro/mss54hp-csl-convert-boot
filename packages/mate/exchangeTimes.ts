import type { CableObserver } from './port.ts';

/**
 * Where the time of one exchange went, in milliseconds, as the page saw it. Bytes reach the page in
 * the pieces the cable delivers them in, so every part is exact only to the cable's delivery time.
 */
export interface TimeParts {
    /** Inside the cable's `send`. Near 0 for a short request; a long one waits for room in the cable. */
    readonly sendMs: number;
    /** From the end of `send` to the first byte that came back. Only on a wire that returns what is sent. */
    readonly returnDelayMs: number;
    /** From the first to the last byte of the request as the wire returned it. */
    readonly requestWireMs: number;
    /**
     * From the last byte of the request to the first byte of the answer: the device, and nothing a
     * page can shorten. On a wire that does not return what is sent, from the end of `send`.
     */
    readonly thinkMs: number;
    /** From the first to the last byte of the answer. */
    readonly answerWireMs: number;
    /** How long the page waited for bytes that were not there yet. */
    readonly waitingMs: number;
    /** How many times the cable handed bytes over. */
    readonly arrivals: number;
    /** From the start of `send` to the last byte of the answer. */
    readonly totalMs: number;
    /** From the end of the exchange before it to the start of this one: the app, the rest, the queue. */
    readonly betweenMs: number;
}

/** The middle value and the value that 19 of 20 stay under. Null where the part was never seen. */
export type Spread = { readonly median: number; readonly slowestTwentieth: number } | null;

export interface TimesSummary {
    /** Exchanges that were sent. */
    readonly exchanges: number;
    /** Those of them whose answer was not handed over. Their parts are not in the spreads. */
    readonly notAnswered: number;
    readonly parts: { readonly [K in keyof TimeParts]: Spread };
}

export interface ExchangeTimesReport {
    /** From the start of the measurement to its end, waits and repeats included. */
    readonly elapsedMs: number;
    /** Exchanges that were sent after the room was full. They are in no summary. */
    readonly notKept: number;
    readonly all: TimesSummary;
    /** By the label the request brought, or else the name of the device. */
    readonly byLabel: Readonly<Record<string, TimesSummary>>;
    /**
     * For a few exchanges, the time from each arrival to the next: the first five, and five from
     * the middle of the room. They show what a middle value cannot, such as whether the cable hands
     * bytes over one by one or in bursts. `exchange` counts the kept exchanges from 0.
     */
    readonly arrivalGaps: readonly { readonly exchange: number; readonly label: string; readonly gapsMs: readonly number[] }[];
}

/** How many exchanges have their gaps kept at the start and again in the middle, and how many gaps of one. */
const GAPS_OF = 5;
const MOST_GAPS = 300;

const PARTS = ['sendMs', 'returnDelayMs', 'requestWireMs', 'thinkMs', 'answerWireMs', 'waitingMs', 'arrivals', 'totalMs', 'betweenMs'] as const;

/**
 * Takes exchanges apart while they run. It allocates once, at the start, and keeps numbers only:
 * anything it did per exchange would land inside the time it measures.
 */
export class ExchangeTimes implements CableObserver {
    private readonly room: number;
    private readonly lanes: Float64Array[];
    private readonly labelOf: Uint16Array;
    private readonly answered: Uint8Array;
    private readonly labels: string[] = [];
    private readonly startedAt = performance.now();
    private kept = 0;
    private notKept = 0;
    private open = false;
    private keeping = false;
    private returned = false;
    private returns = false;
    private label = 0;
    private between = 0;
    private lastEndAt = NaN;
    private sendStartAt = NaN;
    private sendEndAt = NaN;
    private firstAt = NaN;
    private lastAt = NaN;
    private requestEndAt = NaN;
    private answerStartAt = NaN;
    private waitStartAt = NaN;
    private waiting = 0;
    private arrivals = 0;
    private readonly gaps = new Float64Array(MOST_GAPS);
    private gapCount = 0;
    private readonly middle: number;
    private readonly arrivalGaps: { exchange: number; label: string; gapsMs: number[] }[] = [];

    constructor(room: number) {
        this.room = Math.max(0, Math.floor(room));
        this.middle = Math.max(GAPS_OF, Math.floor(this.room / 2));
        this.lanes = PARTS.map(() => new Float64Array(this.room));
        this.labelOf = new Uint16Array(this.room);
        this.answered = new Uint8Array(this.room);
    }

    /** A request is about to be sent. One that was open is closed as not answered. */
    began(label: string, at: number): void {
        if (this.open) this.ended(false, at);
        this.open = true;
        this.keeping = this.kept < this.room;
        if (!this.keeping) {
            this.notKept++;
            return;
        }
        let index = this.labels.indexOf(label);
        if (index < 0) index = this.labels.push(label) - 1;
        this.label = index;
        this.between = Number.isNaN(this.lastEndAt) ? 0 : at - this.lastEndAt;
        this.returned = this.returns = false;
        this.sendStartAt = this.sendEndAt = this.firstAt = this.lastAt = this.requestEndAt = this.answerStartAt = this.waitStartAt = NaN;
        this.waiting = 0;
        this.arrivals = 0;
        this.gapCount = 0;
    }

    /** The request is out. `returns`: the wire gave all of it back, and what comes now is the answer. */
    sent(returns: boolean): void {
        this.returned = true;
        this.returns = returns;
        this.requestEndAt = this.lastAt;
    }

    ended(answered: boolean, at: number): void {
        if (!this.open) return;
        this.open = false;
        this.lastEndAt = at;
        if (!this.keeping) return;
        const i = this.kept++;
        const positive = (ms: number) => (ms > 0 ? ms : NaN);
        const values: Record<(typeof PARTS)[number], number> = {
            sendMs: this.sendEndAt - this.sendStartAt,
            // The first byte can be back before `send` returns, for a long request. Then there is no such delay.
            returnDelayMs: this.returns && this.firstAt >= this.sendEndAt ? this.firstAt - this.sendEndAt : NaN,
            // One arrival has one time: it says nothing about how long the bytes took.
            requestWireMs: this.returns ? positive(this.requestEndAt - this.firstAt) : NaN,
            thinkMs: this.answerStartAt - (this.returns ? this.requestEndAt : this.sendEndAt),
            answerWireMs: positive(this.lastAt - this.answerStartAt),
            waitingMs: this.waiting,
            arrivals: this.arrivals,
            totalMs: (answered ? this.lastAt : at) - this.sendStartAt,
            betweenMs: this.between,
        };
        PARTS.forEach((part, lane) => (this.lanes[lane]![i] = values[part]));
        this.labelOf[i] = this.label;
        this.answered[i] = answered ? 1 : 0;
        if (this.gapCount > 0) this.arrivalGaps.push({ exchange: i, label: this.labels[this.label]!, gapsMs: Array.from(this.gaps.subarray(0, this.gapCount)) });
    }

    arrived(at: number): void {
        if (!this.open || !this.keeping) return;
        if (this.arrivals > 0 && this.gapCount < MOST_GAPS && (this.kept < GAPS_OF || (this.kept >= this.middle && this.kept < this.middle + GAPS_OF))) {
            this.gaps[this.gapCount++] = at - this.lastAt;
        }
        this.arrivals++;
        if (Number.isNaN(this.firstAt)) this.firstAt = at;
        if (this.returned && Number.isNaN(this.answerStartAt)) this.answerStartAt = at;
        this.lastAt = at;
    }

    sendStarted(at: number): void {
        if (this.open && Number.isNaN(this.sendStartAt)) this.sendStartAt = at;
    }

    sendFinished(at: number): void {
        if (this.open && Number.isNaN(this.sendEndAt)) this.sendEndAt = at;
    }

    waitStarted(at: number): void {
        this.waitStartAt = at;
    }

    waitFinished(at: number): void {
        if (this.open && !Number.isNaN(this.waitStartAt)) this.waiting += at - this.waitStartAt;
        this.waitStartAt = NaN;
    }

    report(): ExchangeTimesReport {
        const byLabel: Record<string, TimesSummary> = {};
        this.labels.forEach((label, index) => (byLabel[label] = this.summary((i) => this.labelOf[i] === index)));
        return { elapsedMs: performance.now() - this.startedAt, notKept: this.notKept, all: this.summary(() => true), byLabel, arrivalGaps: this.arrivalGaps };
    }

    private summary(wanted: (index: number) => boolean): TimesSummary {
        let exchanges = 0;
        let notAnswered = 0;
        const values: number[][] = PARTS.map(() => []);
        for (let i = 0; i < this.kept; i++) {
            if (!wanted(i)) continue;
            exchanges++;
            if (!this.answered[i]) {
                notAnswered++;
                continue;
            }
            PARTS.forEach((_, lane) => {
                const value = this.lanes[lane]![i]!;
                if (!Number.isNaN(value)) values[lane]!.push(value);
            });
        }
        const spread = (list: number[]): Spread => {
            if (list.length === 0) return null;
            list.sort((a, b) => a - b);
            const at = (share: number) => list[Math.min(list.length - 1, Math.floor(list.length * share))]!;
            return { median: at(0.5), slowestTwentieth: at(0.95) };
        };
        const parts = Object.fromEntries(PARTS.map((part, lane) => [part, spread(values[lane]!)])) as TimesSummary['parts'];
        return { exchanges, notAnswered, parts };
    }
}
