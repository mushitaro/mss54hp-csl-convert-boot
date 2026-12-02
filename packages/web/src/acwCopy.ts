/**
 * The sentences an ACW build (AGENTS Co-WORKS) says about who it is for and what it sends — the same
 * in every app of the family, so they live in one file that is copied whole. What an app sends, and
 * its disclaimer, are its own (`previewNotice.ts`).
 *
 * The words are the privacy policy's (m3, `#preview`): open to everyone; nothing is sent while not
 * signed in; those who have bought MOROMI sign in to use the AI features.
 * A change here is checked against that section, and the other way round.
 *
 * `ai` takes the names of this app's AI features, because not every app has the same ones.
 * `work` is the one line about MOROMI in an app (MESH's plan §2.1), shown where the AI features
 * are and nowhere else. No banner, no popup.
 */

export interface AcwText {
    /** Who can use it, and what leaves the device without a sign-in. Opens the first-run notice. */
    open: string;
    /** Who can use what, in the notice. */
    ai: (features: string) => string;
    /** Between the lines above and the list of what is sent. */
    sentWhenSignedIn: string;
    /** Where a control needs a sign-in and there never was one on this device. */
    signInToUse: (features: string) => string;
    /** The same, where there was one. */
    lapsed: (features: string) => string;
    /** The header's short form of `lapsed`, in two halves — a phone sets them as two lines. */
    lapsedShort: readonly [string, string];
    /** Beside the sign-in: the one line about MOROMI, then the link to MESH. */
    work: (features: string) => string;
    mesh: string;
}

export const ACW_COPY: Record<'ja' | 'en', AcwText> = {
    ja: {
        open: 'この ACW 版は、どなたでもそのままお使いいただけます。サインインしていないときは、何も送信しません。',
        ai: f => `AI を使える機能（${f}）は、MOROMI を仕込んだ方がサインインして使います。`,
        sentWhenSignedIn: 'サインインしているときは、保存した記録を別の端末でも開けるよう、また不具合を調べられるよう、次のものを運営者のサーバーへ送ります。',
        signInToUse: f => `${f}は、サインインすると使えます。サインインしていないときは、何も送信しません。`,
        lapsed: f => `サインインが切れています。サインインし直すと、${f}が使えます。この端末のデータはすべて残っています。`,
        lapsedShort: ['サインインが', '切れています。'],
        work: f => `AI を使える機能（${f}）は、MOROMI を仕込んだ方の機能です。`,
        mesh: 'MESH で見る',
    },
    en: {
        open: 'This ACW build is free for everyone to use, as it is. When you are not signed in, it sends nothing.',
        ai: f => `Those who have bought MOROMI sign in to use the AI features (${f}).`,
        sentWhenSignedIn: 'While you are signed in, so that what you save opens on your other devices and so that faults can be investigated, it sends the following to our server.',
        signInToUse: f => `Sign in to use ${f}. When you are not signed in, nothing is sent.`,
        lapsed: f => `Your sign-in has lapsed. Sign in again to use ${f}. Everything on this device is still here.`,
        lapsedShort: ['Your sign-in', ' has lapsed.'],
        work: f => `For those who have bought MOROMI: the AI features (${f}).`,
        mesh: 'See MESH',
    },
};
