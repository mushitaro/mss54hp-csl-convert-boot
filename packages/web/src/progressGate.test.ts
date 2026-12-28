/**
 * Which progress updates reach the screen: rate-limited within a phase, never across one.
 */
import { describe, it, expect } from 'vitest';
import { progressDue } from './progressGate';

const INTERVAL = 100;

describe('which progress updates reach the screen', () => {
    it('the first one', () => {
        expect(progressDue({ at: 0, phase: null }, 'write', 0, INTERVAL)).toBe(true);
    });

    it('within a phase, not more often than the interval', () => {
        const last = { at: 1000, phase: 'write' };
        expect(progressDue(last, 'write', 1001, INTERVAL)).toBe(false);
        expect(progressDue(last, 'write', 1099, INTERVAL)).toBe(false);
        expect(progressDue(last, 'write', 1100, INTERVAL)).toBe(true);
    });

    it('a new phase at once, however soon after the last update', () => {
        // The practice restore: the last read-back tick, Finish and the wait for the ignition all
        // inside one interval. The wait is what the operator has to see.
        const last = { at: 1000, phase: 'verify' };
        expect(progressDue(last, 'finish', 1001, INTERVAL)).toBe(true);
        expect(progressDue({ at: 1001, phase: 'finish' }, 'reset', 1002, INTERVAL)).toBe(true);
    });

    it('a forced one, always', () => {
        expect(progressDue({ at: 1000, phase: 'write' }, 'write', 1001, INTERVAL, true)).toBe(true);
    });
});
