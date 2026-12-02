/**
 * The ACW build's first-run dialog: the disclaimer, and what the build sends, when, what for and who
 * can see it - in front of everyone, signed in or not.
 *
 * ## Why it is here and not on m3
 *
 * The notice used to be a page on m3.tsunagi.app that a first visit passed through before the app
 * was given its session. The operator decided (2026-09-24) that it belongs in the app, as TUNER's
 * disclaimer does. Since the build opened to everyone (the operator, 2026-12-02; GATE_MODE=open)
 * nobody passes through m3 on the way in, so the disclaimer is here too: five lines that are agreed
 * to, and under them the notice, which is told and not agreed to (tsunagi-m-ux §6). Neither depends
 * on a sign-in, and this file asks the gate nothing.
 *
 * ## The rule
 *
 * Nothing leaves the device until the dialog (`PreviewNotice` in cloud.tsx) has been answered, and
 * not then either unless the gate says this browser is signed in (ownerApi.ts). The dialog is one
 * half of that and is not trusted to be the whole: `syncAllowed()` is the first question every
 * request path asks.
 *
 * ## Two keys, versioned
 *
 * `preview-notice:v2` in localStorage, holding when the notice was confirmed; `v2` since the build
 * opened, so everyone reads the new text once. `disclaimer:v1` is kept only when 今後表示しない is
 * ticked: unticked, the answer holds for this page and the dialog comes back on the next launch (the
 * operator, 2026-10-28, for every tool of the family). The version is in each key so that a text
 * which says something new can be put in front of everyone again.
 *
 * Storage that is missing or throws (a private window, site data blocked) counts as not answered:
 * the dialog is shown, and an answer given then holds for this page only. The alternative - reading a
 * failure as consent - would send from exactly the browsers that can never remember the answer.
 *
 * Production never shows it and never asks: it sends nothing, so there is nothing to confirm.
 */
import { isPreviewBuild } from './owner-sync';

/** Where the notice's confirmation is kept. Change the version when what the notice says changes. */
export const NOTICE_KEY = 'preview-notice:v2';

/** Where the disclaimer's answer is kept, when 今後表示しない was ticked. A changed text is a new key. */
export const DISCLAIMER_KEY = 'disclaimer:v1';

/** Answered on this page - all there is when storage could not keep it, or was not asked to. */
let acknowledgedHere = false;

function kept(key: string): boolean {
    if (acknowledgedHere) return true;
    try {
        return localStorage.getItem(key) !== null;
    } catch {
        return false;
    }
}

/** Whether the notice has been confirmed in this browser - or on this page, if storage failed. */
export function noticeAcknowledged(): boolean {
    return kept(NOTICE_KEY);
}

/** Whether the disclaimer has been agreed to: on this page, or kept by 今後表示しない. */
export function disclaimerAgreed(): boolean {
    return kept(DISCLAIMER_KEY);
}

/**
 * 同意して続ける. The notice's confirmation is kept when storage allows, the disclaimer's only when
 * 今後表示しない is ticked; either way both hold until the page goes. Never throws.
 */
export function acknowledgeNotice(dontShowAgain = false): void {
    acknowledgedHere = true;
    const now = new Date().toISOString();
    try {
        localStorage.setItem(NOTICE_KEY, now);
        if (dontShowAgain) localStorage.setItem(DISCLAIMER_KEY, now);
    } catch {
        // Nowhere to keep it: answered for this page, and asked again on the next launch.
    }
}

/** The dialog stands in front of the app: an ACW build, not yet answered - signed in or not. */
export function noticeRequired(): boolean {
    return isPreviewBuild() && !(noticeAcknowledged() && disclaimerAgreed());
}

/**
 * Whether this page may send anything of the reader's at all: an ACW build whose dialog has been
 * answered. The gate's own answer comes after this one (ownerApi.ts).
 */
export function syncAllowed(): boolean {
    return isPreviewBuild() && !noticeRequired();
}

/** A send refused because the notice has not been confirmed. Nothing was sent. */
export class NoticeNotAcknowledged extends Error {
    constructor() {
        super('The notice has not been confirmed in this browser, so nothing was sent.');
        this.name = 'NoticeNotAcknowledged';
    }
}
