/**
 * Where the calibration restore is offered, and what each way it can stop leaves on the screen.
 *
 * The executor's own behaviour is proven in `dme-flash` against a simulated DME and against BMW's
 * bootloader. What is checked here is the part between it and the operator: that the button is
 * offered where the DME can be put back and nowhere it cannot, that a stop after the erase leaves
 * the button there, and that no sentence tells somebody with an erased calibration that nothing
 * has changed.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import type { RestoreReached, RestoreStop } from 'dme-flash';
import { afterRestoreStop, recaptureOffered, restoreOfferedOn, type RestoreOfferState } from './restoreChoice';
import { t } from './copy';

afterEach(() => { vi.unstubAllGlobals(); });

/** Every stop the executor can give, with how far the run can have got when it gives it. */
const STOPS: Record<RestoreStop, readonly RestoreReached[]> = {
    'backup-not-full': ['nothing-erased'],
    'backup-not-calibration': ['nothing-erased'],
    'backup-checksum': ['nothing-erased'],
    'other-ecu': ['nothing-erased'],
    'program-differs': ['nothing-erased'],
    'newer-calibration': ['nothing-erased'],
    'nothing-to-restore': ['nothing-erased'],
    'program-mode': ['nothing-erased'],
    counter: ['nothing-erased'],
    // The magic and the first bytes are read twice after the erase as well as before it.
    'reads-disagree': ['nothing-erased', 'erased'],
    'check-failed': ['nothing-erased'],
    interrupted: ['erased'],
    'readback-unreliable': ['erased'],
    'readback-differs': ['erased'],
    'finish-refused': ['written'],
    'reconnect-failed': ['written'],
};
const CASES = Object.entries(STOPS).flatMap(([code, reached]) =>
    reached.map((at) => [code as RestoreStop, at] as const));

describe('what a restore that stopped leaves the operator able to do', () => {
    it.each(CASES)('%s, having got as far as %s', (code, reached) => {
        const next = afterRestoreStop(code, reached);
        if (reached === 'nothing-erased') {
            expect(next.tone).toBe('warn');
        } else {
            // The calibration is gone, or the session is still open: the restore stays where it
            // is, so the same button is there to finish the job.
            expect(next.tone).toBe('error');
            expect(next.leave).toBe(false);
        }
    });

    it('goes back to where it was chosen only for a refusal a second press cannot change', () => {
        const leaves = CASES.filter(([code, reached]) => afterRestoreStop(code, reached).leave).map(([code]) => code);
        expect(leaves.sort()).toEqual([
            'backup-checksum', 'backup-not-calibration', 'backup-not-full', 'counter', 'newer-calibration',
            'nothing-to-restore', 'other-ecu', 'program-differs', 'program-mode',
        ]);
    });

    it('stays for a read that could not be trusted: that is worth the same press again', () => {
        expect(afterRestoreStop('reads-disagree', 'nothing-erased').leave).toBe(false);
        expect(afterRestoreStop('check-failed', 'nothing-erased').leave).toBe(false);
    });

    it('asks for a reconnect only when the DME did not come back after the ignition cycle', () => {
        const reconnects = CASES.filter(([code, reached]) => afterRestoreStop(code, reached).needsReconnect);
        expect(reconnects).toEqual([['reconnect-failed', 'written']]);
    });

    it('stops offering the restore once the DME itself says the calibration is the backup\'s', () => {
        const settled = CASES.filter(([code, reached]) => afterRestoreStop(code, reached).calibrationIsBackup);
        expect(settled).toEqual([['nothing-to-restore', 'nothing-erased']]);
    });
});

describe.each(['ja-JP', 'en-US'])('what the screen says when a restore stops (%s)', (language) => {
    const text = (code: RestoreStop, reached: RestoreReached): string => {
        vi.stubGlobal('navigator', { language });
        return t().restoreStopped(code, reached);
    };
    const UNCHANGED = language.startsWith('ja') ? 'DME は何も変わっていません' : 'Nothing on the DME has changed';
    const PRESS_AGAIN = language.startsWith('ja') ? 'もう一度 RESTORE を押してください' : 'press RESTORE again';

    it.each(CASES)('%s at %s', (code, reached) => {
        const said = text(code, reached);
        expect(said.length).toBeGreaterThan(20);
        // The one claim that must track the DME and not the code.
        expect(said.includes(UNCHANGED), said).toBe(reached === 'nothing-erased');
    });

    it('after the erase it always says how to put the calibration back', () => {
        for (const [code, reached] of CASES) {
            if (reached !== 'erased') continue;
            expect(text(code, reached), code).toContain(PRESS_AGAIN);
        }
    });

    it('does not ask for another erase once both sectors have read back right and Finish was taken', () => {
        const said = text('reconnect-failed', 'written');
        expect(said).not.toContain(PRESS_AGAIN);
        expect(said).toContain('IDENT');
    });

    it('says something different for each stop before the erase that has its own cause', () => {
        const own: RestoreStop[] = ['backup-checksum', 'other-ecu', 'program-differs', 'newer-calibration',
            'nothing-to-restore', 'program-mode', 'counter', 'reads-disagree'];
        const said = own.map((code) => text(code, 'nothing-erased'));
        expect(new Set(said).size).toBe(own.length);
    });
});

describe('where the restore is offered', () => {
    /** PLAN, in the session whose stages erased the calibration. */
    const onPlan: RestoreOfferState = {
        step: 'PLAN', connected: true, hasBackup: true, backupVerified: true, restoring: false,
        runFailed: false, calibrationTouched: true, allDone: false, masterReplaced: false, stoppedConversion: false,
    };
    /** BACKUP, with a loaded file that differs from the DME only in the calibration. */
    const onBackup: RestoreOfferState = {
        step: 'BACKUP', connected: true, hasBackup: true, backupVerified: false, restoring: false,
        runFailed: false, calibrationTouched: false, allDone: false, masterReplaced: false, stoppedConversion: true,
    };

    it('on PLAN after a stage has erased the calibration', () => {
        expect(restoreOfferedOn(onPlan)).toBe('PLAN');
    });

    it('not on PLAN before any stage has run: there is nothing to put back', () => {
        expect(restoreOfferedOn({ ...onPlan, calibrationTouched: false })).toBeNull();
    });

    it('not once the master\'s bootloader is replaced: the only way on is the program stage', () => {
        expect(restoreOfferedOn({ ...onPlan, masterReplaced: true })).toBeNull();
    });

    it('not when the conversion is finished', () => {
        expect(restoreOfferedOn({ ...onPlan, allDone: true, masterReplaced: true })).toBeNull();
        expect(restoreOfferedOn({ ...onPlan, allDone: true })).toBeNull();
    });

    it('on BACKUP when a loaded file differs from the DME the way a stopped conversion makes it', () => {
        expect(restoreOfferedOn(onBackup)).toBe('BACKUP');
    });

    it('not on BACKUP for a file that differs anywhere else, or has not been compared', () => {
        expect(restoreOfferedOn({ ...onBackup, stoppedConversion: false })).toBeNull();
    });

    it('not on BACKUP for a capture that matched: PLAN is where that goes', () => {
        expect(restoreOfferedOn({ ...onBackup, backupVerified: true })).toBeNull();
    });

    it.each(['LINK', 'IDENT', 'PATCH', 'SPEED', 'REVIEW', 'RUN'] as const)('never on %s', (step) => {
        expect(restoreOfferedOn({ ...onPlan, step })).toBeNull();
        expect(restoreOfferedOn({ ...onBackup, step })).toBeNull();
    });

    it.each([
        ['after a run that failed', { runFailed: true }],
        ['while it is already chosen', { restoring: true }],
        ['without a backup', { hasBackup: false }],
        ['without a connection', { connected: false }],
    ] as const)('never %s', (_name, change) => {
        expect(restoreOfferedOn({ ...onPlan, ...change })).toBeNull();
        expect(restoreOfferedOn({ ...onBackup, ...change })).toBeNull();
    });
});

describe('whether a button that replaces the held capture is on the screen', () => {
    const idle = { restoring: false, calibrationTouched: false, allDone: false };

    it('both before any stage has run', () => {
        expect(recaptureOffered('retry', idle)).toBe(true);
        expect(recaptureOffered('fast-entry', idle)).toBe(true);
    });

    it('neither while the restore is being reviewed or run, whatever else is true', () => {
        for (const calibrationTouched of [false, true]) {
            for (const allDone of [false, true]) {
                const state = { restoring: true, calibrationTouched, allDone };
                expect(recaptureOffered('retry', state)).toBe(false);
                expect(recaptureOffered('fast-entry', state)).toBe(false);
            }
        }
    });

    it('no FAST ENTRY recapture between the first stage and the end of the conversion', () => {
        // It would be declined (programming mode) and capture again at 9600, replacing the first
        // backup with a capture whose calibration is what a loader stage left there.
        expect(recaptureOffered('fast-entry', { ...idle, calibrationTouched: true })).toBe(false);
    });

    it('retry stays in that window: on BACKUP it is how another file is loaded', () => {
        expect(recaptureOffered('retry', { ...idle, calibrationTouched: true })).toBe(true);
    });

    it('the FAST ENTRY recapture comes back once every stage is done', () => {
        expect(recaptureOffered('fast-entry', { ...idle, calibrationTouched: true, allDone: true })).toBe(true);
    });
});
