/**
 * The calibration restore, as the wizard decides about it: where it is offered, and what the
 * operator is left able to do when it stops.
 *
 * Separate from `App.tsx` for the reason `wizard.ts` is. These are decisions that render as a
 * button being there or not, and a wrong one does not look wrong on the screen: it looks like a
 * RESTORE button under a refusal that can never change, or like no way back on the one screen
 * where the operator is looking for it. Here they are data, and `restoreChoice.test.ts` checks
 * every stop code the executor can give.
 */
import type { RestoreReached, RestoreStop } from 'dme-flash';
import type { StepId } from './wizard';

/** The step the restore was chosen on, which is the step it returns to. */
export type RestoreOrigin = 'PLAN' | 'BACKUP';

export interface RestoreOfferState {
    readonly step: StepId;
    readonly connected: boolean;
    /** A capture is held, and whether it was compared with this DME and matched. */
    readonly hasBackup: boolean;
    readonly backupVerified: boolean;
    /** The restore is already the stage in front of the operator. */
    readonly restoring: boolean;
    /** A run failed in a way that needs a reconnect before anything else is written. */
    readonly runFailed: boolean;
    /** A stage that erases the calibration has been started in this session. */
    readonly calibrationTouched: boolean;
    readonly allDone: boolean;
    /** The master's bootloader is the CSL one: it is waiting for a program, or already has it. */
    readonly masterReplaced: boolean;
    /**
     * A loaded file was compared with the whole DME and differs only the way a stopped conversion
     * makes it differ: the calibration, with or without the slave's replaced bootloader.
     */
    readonly stoppedConversion: boolean;
}

/**
 * Where the restore is offered, if anywhere.
 *
 * On PLAN, in the session that erased the calibration: a stage ran, the conversion is not
 * finished, and the operator is stopping. Not once the master's bootloader is replaced - the
 * master is then in program mode, the restore refuses, and the plan above already says the
 * program stage is next.
 *
 * On BACKUP, after a reconnect: the saved file was compared with the whole DME and differs only
 * where a stopped conversion would make it differ. PLAN is not reachable with that file, so this
 * is the only screen the offer can be on.
 *
 * Never after a run that failed. That state means "reconnect and look first", and the restore
 * begins with an erase.
 */
export function restoreOfferedOn(state: RestoreOfferState): RestoreOrigin | null {
    if (!state.connected || !state.hasBackup || state.restoring || state.runFailed) return null;
    if (state.step === 'PLAN') {
        return state.backupVerified && state.calibrationTouched && !state.allDone && !state.masterReplaced
            ? 'PLAN' : null;
    }
    if (state.step === 'BACKUP') {
        return !state.backupVerified && state.stoppedConversion ? 'BACKUP' : null;
    }
    return null;
}

/** The two buttons that take the capture again. */
export type Recapture = 'retry' | 'fast-entry';

export interface RecaptureState {
    /** The restore is the stage in front of the operator (REVIEW or RUN). */
    readonly restoring: boolean;
    /** A stage that erases the calibration has been started in this session. */
    readonly calibrationTouched: boolean;
    readonly allDone: boolean;
}

/**
 * Whether a button that replaces the held capture is on the screen.
 *
 * Neither while the restore is being reviewed or run: what the operator ticked the box for names
 * one source, and a capture taken under it would put another in its place.
 *
 * The FAST ENTRY recapture also not between the first stage and the end of a conversion in this
 * session. The session declines FAST ENTRY in any programming mode (docs/fast-entry.md), so the
 * press could only capture again at 9600 - and that capture, of a calibration holding what a
 * loader stage left there, would replace the first backup, the one thing the restore on PLAN is
 * written from. After the last stage it is offered again: a capture of the converted DME is worth
 * having. "Retry" stays in that window, because on BACKUP it is how another file is loaded.
 */
export function recaptureOffered(kind: Recapture, state: RecaptureState): boolean {
    if (state.restoring) return false;
    if (kind === 'fast-entry') return !(state.calibrationTouched && !state.allDone);
    return true;
}

export interface RestoreStopAction {
    /** Nothing on the DME changed: a caution. Otherwise the calibration is not as it should be. */
    readonly tone: 'warn' | 'error';
    /**
     * Leave the restore and go back to where it was chosen.
     *
     * True for a refusal that a second press cannot change. Leaving RESTORE lit under one of those
     * would promise something the button cannot do.
     */
    readonly leave: boolean;
    /** The session is what failed. Nothing more is sent until the operator reconnects. */
    readonly needsReconnect: boolean;
    /** The DME itself said its calibration is already the backup's: stop offering the restore. */
    readonly calibrationIsBackup: boolean;
}

/**
 * What a stop leaves the operator able to do.
 *
 * Three cases, by how far the run had got. Before the erase, nothing changed: a refusal about the
 * DME or the backup ends the attempt, and only a read that could not be trusted is worth the same
 * press again. After the erase, the calibration is not there and the same button is what puts it
 * back - so the restore stays where it is, lit. After both sectors read back right, there is
 * nothing left to write: a Finish the DME did not accept is asked again by the same button, and a
 * DME that did not come back after the ignition cycle needs a reconnect, not an erase.
 */
export function afterRestoreStop(code: RestoreStop, reached: RestoreReached): RestoreStopAction {
    const unchanged = reached === 'nothing-erased';
    const worthRepeating = code === 'reads-disagree' || code === 'check-failed';
    return {
        tone: unchanged ? 'warn' : 'error',
        leave: unchanged && !worthRepeating,
        needsReconnect: code === 'reconnect-failed',
        calibrationIsBackup: code === 'nothing-to-restore',
    };
}
