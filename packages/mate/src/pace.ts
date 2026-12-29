import type { Timing } from './peer.ts';

/** Clean exchanges before the next, shorter rest is tried. */
const STEADY = 8;
/** Failures at one length of rest that make it too short. A single one may be noise. */
const TOO_MANY = 2;
/** Clean exchanges after which an earlier failure at the same length no longer counts. */
const FORGIVEN = 64;
/** Clean exchanges at the documented rest before the recorded one is tried again, the first time. */
const BACK_AFTER = 64;
/** The most that number grows to. Each return that fails doubles it. */
const BACK_AFTER_AT_MOST = 4096;

/** A rest that the caller names for one request. With a `source` it is a recorded one. */
export interface AskedRest {
    readonly ms: number;
    readonly source?: string;
}

/**
 * How much rest one device gets between reads.
 *
 * It starts with the rest the device is on record to get by with (`shownRest`), else with the
 * documented one. Where the timing allows it (`restFloorMs`) it shortens by a quarter at a time
 * while nothing is lost. A rest that lost answers twice is not tried again until the next connect,
 * so the link does not keep paying for the same discovery.
 *
 * A recorded rest is different: something speaks for it. That is the device's `shownRest` and any
 * rest a request brings with a source. When answers go missing at one, the documented rest comes
 * back at once, for all of them, and after a stretch of clean exchanges they get another try. Each
 * try that fails doubles the stretch before the next, so the two do not take turns; a try that
 * holds for as long as the stretch before it sets the count back.
 */
export class Pace {
    private readonly longest: number;
    /** The recorded rest this pace started from, or null. */
    private readonly shown: number | null;
    private lowest: number;
    private rest: number;
    private clean = 0;
    private misses = 0;
    /** Away from the recorded rests: clean exchanges since, and how many it takes to go back. */
    private away: number | null = null;
    private backAfter = BACK_AFTER;
    /** Back at the recorded rests on trial: clean exchanges still to go before they count as holding. */
    private onTrial = 0;
    /** What the last rest that was handed out rested on. */
    private last: { kind: 'recorded' | 'found' | 'asked'; ms: number };

    constructor(timing: Timing) {
        this.longest = timing.restMs;
        const shown = timing.shownRest;
        this.shown = shown !== undefined && this.speaksFor(shown) ? shown.ms : null;
        this.rest = this.shown ?? timing.restMs;
        this.lowest = Math.min(timing.restFloorMs ?? this.rest, this.rest);
        this.last = { kind: 'found', ms: this.rest };
    }

    /** The rest reads of this device get when they bring none. */
    get restMs(): number {
        return this.rest;
    }

    /**
     * The rest before the next read. A rest the request brings without a source is the caller's
     * documented number for that request and is used as it is. One with a source is used while
     * recorded rests hold for this device, and the documented one otherwise.
     */
    restFor(asked?: AskedRest): number {
        if (asked === undefined) {
            const recorded = this.shown !== null && this.rest <= this.shown;
            this.last = { kind: recorded ? 'recorded' : 'found', ms: this.rest };
        } else if (asked.source === undefined) {
            this.last = { kind: 'asked', ms: Math.max(0, asked.ms) };
        } else if (this.speaksFor(asked as { ms: number; source: string })) {
            this.last = { kind: 'recorded', ms: this.away !== null ? this.longest : asked.ms };
        } else {
            this.last = { kind: 'asked', ms: this.longest };
        }
        return this.last.ms;
    }

    private speaksFor(rest: { readonly ms: number; readonly source: string }): boolean {
        return rest.source.trim() !== '' && rest.ms >= 0 && rest.ms < this.longest;
    }

    /** Returns the rest it had before, when this brought the recorded rests back; else null. */
    succeeded(): number | null {
        this.clean++;
        if (this.clean >= FORGIVEN) this.misses = 0;
        if (this.away !== null) {
            if (++this.away < this.backAfter) return null;
            const before = this.rest;
            this.away = null;
            this.onTrial = this.backAfter;
            this.rest = this.shown ?? this.longest;
            this.lowest = this.rest;
            this.clean = 0;
            this.misses = 0;
            return before;
        }
        if (this.onTrial > 0 && --this.onTrial === 0) this.backAfter = BACK_AFTER;
        if (this.last.kind !== 'found' || this.clean % STEADY !== 0 || this.rest <= this.lowest || this.misses > 0) return null;
        this.rest = Math.max(this.lowest, Math.floor(this.rest * 0.75));
        this.clean = 0;
        return null;
    }

    /**
     * Only for answers that never came: a damaged one says nothing about the rest. Returns the new
     * rest when this made it longer, else null.
     */
    missed(): number | null {
        this.clean = 0;
        // A line that loses answers at the documented rest too is in trouble of another kind.
        if (this.away !== null) this.away = 0;
        if (this.last.kind === 'asked' || this.last.ms >= this.longest) return null;
        this.misses++;
        // A rest that is back on trial has lost answers before: there one is enough.
        if (this.misses < (this.onTrial > 0 ? 1 : TOO_MANY)) return null;
        this.misses = 0;
        if (this.last.kind === 'recorded') {
            // At a recorded rest there is no step in between that anything speaks for.
            this.rest = this.longest;
            this.away = 0;
            if (this.onTrial > 0) this.backAfter = Math.min(BACK_AFTER_AT_MOST, this.backAfter * 2);
            this.onTrial = 0;
        } else {
            this.rest = Math.min(this.longest, Math.max(this.rest + 1, Math.ceil(this.rest / 0.75)));
        }
        this.lowest = this.rest;
        return this.rest;
    }
}
