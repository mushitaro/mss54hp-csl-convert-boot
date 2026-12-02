/**
 * The owner gate, in front of everything this origin serves - and, behind it, the files that are not
 * ours to hand to everyone.
 *
 * The ACW build is open to everyone: `GATE_MODE` is `open` in wrangler.jsonc, so `createGate` lets
 * every browser through and puts an owner on the request only when m3 confirms one. The API answers
 * 401 without an owner. Without the setting the gate is closed: a browser m3.tsunagi.app has not
 * confirmed as an `owner_preview` holder gets a redirect to sign in (a page load) or a 401 (anything
 * else), never a byte of the app.
 *
 * The gate itself is `_owner-gate/gate.ts`, a byte-for-byte copy of tsunagi-m3's
 * tools/owner-gate/server/gate.ts; `npm run gate:verify` fails if it drifts. What is decided here is
 * this app's identity, the files below, and - for the closed gate - which files browsers must be able
 * to fetch without a cookie: the manifest and the icons it and index.html name. Browsers fetch those
 * credential-less, and an install prompt that 401s on its own icon is broken, not safe. The build
 * checks that every icon it emits for the preview is in that list, and that every folder of files the
 * app carries is in `OWNER_ONLY` (packages/web/vite.config.ts), so they cannot drift.
 */
import { createGate } from './_owner-gate/gate';
import { ownerOf, unauthorized } from './_owner-gate/owner';

const gate = createGate({
    clientId: 'boot-preview',
    canonicalHost: 'mss54hp-csl-convert-boot-preview.pages.dev',
    name: 'MSS54HP CSL CONVERT /// BOOT — ACW',
    publicPaths: [
        '/manifest.webmanifest',
        '/icons/migration-dev-192.png',
        '/icons/migration-dev-512.png',
        '/icons/migration-dev-maskable-192.png',
        '/icons/migration-dev-maskable-512.png',
        '/icons/migration-dev-256.png',
        '/icons/migration-dev-32.png',
    ],
});

/**
 * Served to a signed-in owner only, whether the gate is open or closed (the operator, 2026-12-02;
 * THIRD-PARTY-NOTICES.md §5): BMW's SP-DATEN, the CSL bootloader and the patched program. Nobody else
 * gets them by opening the address either. The app says what a sign-in adds, and takes the reader's
 * own files instead.
 */
const OWNER_ONLY = ['/spdaten/', '/program/', '/bootloader/'];

const ownerOnlyFiles: PagesFunction<unknown, string, Record<string, unknown>> = async (context) => {
    // Decoded, backslashes read as slashes, case folded, and the folder looked for anywhere in the path:
    // the asset server is more forgiving than a prefix test (`/%5cbootloader/...` and
    // `/x%2f..%2fbootloader/...` reached the file under `wrangler pages dev`). No other address of this
    // app has a folder of these names.
    const path = new URL(context.request.url).pathname
        // Byte by byte, not decodeURIComponent: that gives up on the whole path over one bad escape.
        .replace(/%([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
        .replaceAll('\\', '/').toLowerCase();
    if (OWNER_ONLY.some((dir) => path.includes(dir)) && !ownerOf(context.data)) return unauthorized();
    return context.next();
};

export const onRequest = [gate, ownerOnlyFiles];
