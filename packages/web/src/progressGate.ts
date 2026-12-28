/**
 * Which progress updates reach the screen.
 *
 * Updates are rate-limited (see `showProgress` in `App.tsx` for why: a render per chunk is how a
 * main-thread stall becomes a receive overrun). The limit is on updates WITHIN a phase. A change
 * of phase always goes through, because the phase is what the line above the bar says the DME is
 * doing: dropped, the bar keeps the last phase's name and number under the next phase's
 * instruction. Seen in a practice restore on 2026-12-28 - "cycle the ignition" over a bar that
 * still read "verifying, 97.3%", because the Finish and the wait for the ignition were both
 * reported inside the same 100 ms as the last read-back tick. On a car an exchange takes longer
 * than the interval and it would not have shown; in PRACTICE it always did.
 *
 * A run has about ten phases, so this adds about ten renders to it.
 */
export interface ProgressShown {
    /** When the last update was let through, in `performance.now()` terms. */
    readonly at: number;
    /** The phase it carried, or null before the first one. */
    readonly phase: string | null;
}

export function progressDue(
    last: ProgressShown, phase: string, now: number, intervalMs: number, force = false,
): boolean {
    if (force) return true;
    if (phase !== last.phase) return true;
    return now - last.at >= intervalMs;
}
