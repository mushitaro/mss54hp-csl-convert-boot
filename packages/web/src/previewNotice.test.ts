/**
 * The ACW build's first-run dialog - the disclaimer and the notice - and the promise it carries:
 * nothing leaves the phone before it is answered, and nothing without a sign-in. The build is open to
 * everyone, so the gate and the files that are for owners only are checked here too. And the other
 * half of it - the production build, which sends nothing, shows nothing new.
 *
 * The sends are checked by counting requests, as in sync.test.ts. The screen is checked by rendering
 * the whole app: "production shows nothing" is a claim about App, not about a helper App happens to
 * call, and a helper test would still pass the day App opened the dialog from some other branch.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { REQUIRED_BINARIES } from '../bundled-files.mjs';
import { ACW_COPY } from './acwCopy';
import App from './App';
import { t } from './copy';
import { noticeRequired } from './previewNotice';

const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) '
    + 'Chrome/140.0.0.0 Mobile Safari/537.36';
const IMAGE = new Uint8Array(2048).fill(0xff);
const FACTS = { label: 'test', createdAt: 1_700_000_000_000 };
const FAILURE = { stage: 'IDENT', error: 'login refused', log: ['LINE'], practice: false };

type Seen = { method: string; url: string };
let seen: Seen[];
let realFetch: typeof globalThis.fetch;
/** What the gate says of this browser. `expired` is not signed in: lapsed, or never. */
let gate: 'active' | 'expired';

beforeEach(() => {
    realFetch = globalThis.fetch;
    seen = [];
    gate = 'active';
    // A server that takes everything, behind a gate that knows this browser as owner-a.
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        seen.push({ method: init?.method ?? 'GET', url });
        const body = url.startsWith('/_gate/status?') ? (gate === 'active' ? { state: gate, account_label: 'owner-a' } : { state: gate })
            : url === '/api/runs' ? { id: 'r1', imageBytes: 1, logBytes: 1 }
                : { ok: true };
        return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    vi.stubGlobal('navigator', { language: 'ja-JP', userAgent: ANDROID });
});

afterEach(() => {
    globalThis.fetch = realFetch;
    vi.unstubAllGlobals();
    delete (globalThis as { document?: unknown }).document;
    delete (globalThis as { localStorage?: unknown }).localStorage;
});

/**
 * The page the build wrote. `app-variant` is the only thing the app reads to know which it is;
 * `app-label` is only what it is called, and production carries none (vite.config.ts).
 */
function page(variant: '' | 'preview') {
    const metas: Record<string, string> = variant ? { 'app-variant': variant, 'app-label': 'ACW' } : { 'app-variant': '' };
    (globalThis as { document?: unknown }).document = {
        querySelector: (selector: string) => {
            const content = metas[/name="([^"]+)"/.exec(selector)?.[1] ?? ''];
            return content === undefined ? null : { getAttribute: () => content };
        },
    };
}

/**
 * This browser's localStorage, holding `kept`. `'blocked'` is a browser that refuses it - a private
 * window, site data blocked - where, as in Chrome, even reaching for `localStorage` throws.
 */
function storage(kept: Record<string, string> | 'blocked'): Map<string, string> {
    const map = new Map(kept === 'blocked' ? [] : Object.entries(kept));
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get() {
            if (kept === 'blocked') throw new DOMException('The operation is insecure.', 'SecurityError');
            return {
                getItem: (key: string) => map.get(key) ?? null,
                setItem: (key: string, value: string) => { map.set(key, String(value)); },
                removeItem: (key: string) => { map.delete(key); },
            };
        },
    });
    return map;
}

/**
 * Just enough IndexedDB for the outbox in owner-sync.ts - one store, keyPath `key`, autoIncrement -
 * so that a record which waits can be seen waiting. Requests answer on a microtask, after their
 * handlers are attached, as real ones do.
 */
function fakeIndexedDb(): { rows: (name: string) => Record<string, unknown>[] } {
    type Req<T> = { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void; onupgradeneeded?: () => void };
    const databases = new Map<string, Map<number, Record<string, unknown>>>();
    let nextKey = 1;
    const answer = <T>(run: () => T): Req<T> => {
        const req: Req<T> = {};
        queueMicrotask(() => {
            try {
                req.result = run();
                req.onsuccess?.();
            } catch (error) {
                req.error = error;
                req.onerror?.();
            }
        });
        return req;
    };
    vi.stubGlobal('indexedDB', {
        open(name: string): Req<unknown> {
            const req: Req<unknown> = {};
            queueMicrotask(() => {
                const created = !databases.has(name);
                const rows = databases.get(name) ?? new Map<number, Record<string, unknown>>();
                databases.set(name, rows);
                req.result = {
                    createObjectStore: () => ({}),
                    close: () => {},
                    transaction: () => ({
                        objectStore: () => ({
                            add: (value: Record<string, unknown>) => answer(() => {
                                const key = nextKey++;
                                rows.set(key, { ...value, key });
                                return key;
                            }),
                            getAll: () => answer(() => [...rows.values()]),
                            getAllKeys: () => answer(() => [...rows.keys()]),
                            delete: (key: number) => answer(() => { rows.delete(key); }),
                            count: () => answer(() => rows.size),
                        }),
                    }),
                };
                if (created) req.onupgradeneeded?.();
                req.onsuccess?.();
            });
            return req;
        },
    });
    return { rows: (name) => [...(databases.get(name)?.values() ?? [])] };
}

/**
 * The send path as a page that has just been opened has it. A confirmation given while storage is
 * refused lives in the module, for that page only - so each of these starts from a fresh load, the
 * way a relaunch does, instead of inheriting the previous test's page.
 */
async function launch() {
    vi.resetModules();
    const notice = await import('./previewNotice');
    const sync = await import('./sync');
    const upload = await import('./upload');
    return { ...notice, ...sync, ...upload };
}

/** Let every pending promise, fake IndexedDB request and response body run out. */
async function settle() {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** The whole app, as the first render of a page draws it. */
const render = () => renderToStaticMarkup(createElement(App));

/** Everything the notice draws. It is App's last element, so it runs to the end of the markup. */
const dialogIn = (html: string) => html.slice(html.indexOf('role="dialog"'));

describe('the production build', () => {
    it('opens on the app, with no notice and nothing inert, whatever this browser has kept', () => {
        page('');
        for (const kept of [{}, 'blocked'] as const) {
            storage(kept);
            expect(noticeRequired()).toBe(false);
            const html = render();
            expect(html, 'the app itself rendered').toContain('CONNECT');
            expect(html).not.toContain('role="dialog"');
            expect(html).not.toContain(ACW_COPY.ja.open);
            expect(html).not.toContain(t().disclaimerIntro);
            expect(html).not.toMatch(/<main[^>]*\binert/);
            expect(html, 'no build badge').not.toContain('>ACW</span>');
        }
    });
});

describe('the preview, on its first launch', () => {
    it('opens on the notice, over an app that cannot be operated', () => {
        page('preview');
        storage({});
        const c = t();
        const html = render();

        expect(html).toMatch(/<main inert=""/);
        expect(html, 'the header badge names the build').toContain('>ACW</span>');
        const dialog = dialogIn(html);
        expect(dialog).toContain('aria-modal="true"');
        expect(dialog).toContain('aria-labelledby="disclaimer-title"');
        expect(dialog).toMatch(/<h3[^>]*>MSS54HP CSL CONVERT .*BOOT — ACW<\/span><\/h3>/);
        expect(dialog).toContain(c.disclaimerTitle);
        expect(dialog).toContain(c.disclaimerIntro);
        expect(c.disclaimerLines).toHaveLength(5);
        for (const part of c.disclaimerLines.flat()) expect(dialog).toContain(typeof part === 'string' ? part : part.b);
        // "The above" is the five lines: the notice is under the agree note, never over it.
        expect(dialog.indexOf(c.disclaimerAgreeNote)).toBeGreaterThan(0);
        expect(dialog.indexOf(ACW_COPY.ja.open)).toBeGreaterThan(dialog.indexOf(c.disclaimerAgreeNote));
        expect(dialog).toContain(c.disclaimerDontShow);
        for (const text of [
            ACW_COPY.ja.open, c.noticeLimits, ACW_COPY.ja.ai(c.aiFeatures), ACW_COPY.ja.sentWhenSignedIn,
            c.noticeSessionsTitle, c.noticeSessions, c.noticeSessionsWhen,
            c.noticeRecordsTitle, c.noticeRecords, c.noticeRecordsWhen,
            c.noticeAlsoSent,
            c.noticePurposeTitle, c.noticePurpose,
            c.noticeWhereTitle, c.noticeWhere,
            c.noticeDeleteTitle, c.noticeDelete,
            c.noticePolicy,
        ]) expect(dialog).toContain(text);

        // One way on, and it says what it does. No close control of any other kind.
        expect(dialog).toContain(`${c.noticeConfirm}</button>`);
        expect(dialog.match(/<button/g)).toHaveLength(1);

        // The policy in a new tab, so the cable and whatever was read over it stay where they are.
        const link = /<a [^>]*href="https:\/\/m3\.tsunagi\.app\/privacy-policy#preview"[^>]*>/.exec(dialog)?.[0];
        expect(link).toBeDefined();
        expect(link).toContain('target="_blank"');
        expect(link).toContain('rel="noopener noreferrer"');
    });

    it('says it in English to an English browser, and links the English policy', () => {
        vi.stubGlobal('navigator', { language: 'en-US', userAgent: ANDROID });
        page('preview');
        storage({});
        const dialog = dialogIn(render());
        expect(dialog).toContain('lang="en"');
        expect(dialog).toContain(ACW_COPY.en.open);
        expect(dialog).toContain('so that what you save opens on your other devices');
        expect(dialog).toContain('DISCLAIMER');
        expect(dialog).toContain('Agree &amp; Continue</button>');
        expect(dialog).toContain('href="https://m3.tsunagi.app/en/privacy-policy#preview"');
    });

    it('asks where storage is refused, since the answer could not have been kept', () => {
        page('preview');
        storage('blocked');
        expect(noticeRequired()).toBe(true);
        expect(render()).toContain('role="dialog"');
    });

    it('does not ask again once this browser has answered both - and does, for an older notice', () => {
        page('preview');
        storage({ 'preview-notice:v2': '2026-12-02T00:00:00.000Z', 'disclaimer:v1': '2026-12-02T00:00:00.000Z' });
        expect(noticeRequired()).toBe(false);
        const html = render();
        expect(html).not.toContain('role="dialog"');
        expect(html).not.toMatch(/<main[^>]*\binert/);

        // Confirmed before the build opened: the new text has not been read, nor the disclaimer agreed to.
        storage({ 'preview-notice:v1': '2026-09-24T00:00:00.000Z', 'disclaimer:v1': '2026-12-02T00:00:00.000Z' });
        expect(noticeRequired()).toBe(true);
        storage({ 'preview-notice:v2': '2026-12-02T00:00:00.000Z' });
        expect(noticeRequired()).toBe(true);
    });

    it('keeps the disclaimer only when asked to, so without the box it comes back next time', async () => {
        page('preview');
        const kept = storage({});
        let app = await launch();
        app.acknowledgeNotice();
        expect(app.noticeRequired()).toBe(false);
        expect(kept.has('disclaimer:v1')).toBe(false);

        app = await launch();
        expect(app.noticeRequired()).toBe(true);
        expect(app.syncAllowed()).toBe(false);
        app.acknowledgeNotice(true);
        app = await launch();
        expect(app.noticeRequired()).toBe(false);
    });
});

describe('the preview, before the notice is confirmed', () => {
    it('sends nothing: a failure waits in the outbox, nothing flushes, and UPLOAD refuses', async () => {
        page('preview');
        // A browser whose gate has already said who it is, so a waiting record is filed to someone.
        storage({ 'owner-sync:account': 'owner-a' });
        const idb = fakeIndexedDb();
        const app = await launch();

        app.recordDiagnostic(FAILURE);
        app.flushDiagnostics();
        const refused = await app.uploadRun(IMAGE, ['LINE'], FACTS).then(() => null, (e: unknown) => e);
        await settle();

        expect(seen, 'not a record, not a run, not even the gate check a flush starts with').toEqual([]);
        expect(refused).toBeInstanceOf(app.NoticeNotAcknowledged);
        const waiting = idb.rows('boot-outbox');
        expect(waiting).toHaveLength(1);
        expect(waiting[0]).toMatchObject({ account: 'owner-a', record: { stage: 'IDENT', error: 'login refused' } });
    });
});

describe('the preview, once the notice is confirmed', () => {
    it('keeps the confirmation, sends what waited, and sends what comes after', async () => {
        page('preview');
        const kept = storage({ 'owner-sync:account': 'owner-a' });
        const idb = fakeIndexedDb();
        const app = await launch();
        app.recordDiagnostic(FAILURE);
        await settle();
        expect(idb.rows('boot-outbox')).toHaveLength(1);

        app.acknowledgeNotice();
        expect(kept.get('preview-notice:v2'), 'versioned, and when').toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
        expect(app.noticeRequired()).toBe(false);

        app.flushDiagnostics();
        await vi.waitFor(() => expect(idb.rows('boot-outbox')).toHaveLength(0));
        // The gate is asked by the outbox, and again by the send itself.
        expect(seen).toEqual([
            { method: 'GET', url: expect.stringMatching(/^\/_gate\/status\?t=\d+$/) },
            { method: 'GET', url: expect.stringMatching(/^\/_gate\/status\?t=\d+$/) },
            { method: 'POST', url: '/api/diagnostics' },
        ]);

        await app.uploadRun(IMAGE, ['LINE'], FACTS);
        expect(seen.at(-1)).toEqual({ method: 'POST', url: '/api/runs' });
    });
});

describe('a browser that cannot keep the confirmation', () => {
    it('sends after it is given on this page, and asks again on the next launch', async () => {
        page('preview');
        storage('blocked');
        fakeIndexedDb();
        let app = await launch();
        expect(app.noticeRequired()).toBe(true);

        expect(() => app.acknowledgeNotice()).not.toThrow();
        expect(app.noticeRequired()).toBe(false);
        app.recordDiagnostic(FAILURE);
        await vi.waitFor(() => expect(seen).toContainEqual({ method: 'POST', url: '/api/diagnostics' }));

        app = await launch();
        expect(app.noticeRequired()).toBe(true);
    });
});

describe('nothing is sent without a sign-in', () => {
    const ANSWERED = { 'preview-notice:v2': '2026-12-02T00:00:00.000Z', 'disclaimer:v1': '2026-12-02T00:00:00.000Z' };

    /** Everything the app calls, as a run through PRACTICE reaches it. */
    async function everything(app: Awaited<ReturnType<typeof launch>>) {
        app.recordDiagnostic(FAILURE);
        app.flushDiagnostics();
        const results = {
            runs: await app.listRuns(),
            records: await app.listDiagnostics(),
            uploaded: await app.uploadRun(IMAGE, ['LINE'], FACTS).then(() => null, (e: unknown) => e),
            image: await app.fetchRunPart('r1', 'image').then(() => null, (e: unknown) => e),
            log: await app.fetchDiagnosticLog('d1').then(() => null, (e: unknown) => e),
            deleted: await app.deleteRun('r1'),
            deletedRecord: await app.deleteDiagnostic('d1'),
        };
        await settle();
        return results;
    }
    const apiCalls = () => seen.filter((s) => s.url.startsWith('/api/'));

    it('makes no /api/ request at all, asks only the gate, and says that a sign-in is what it takes', async () => {
        page('preview');
        storage(ANSWERED);
        gate = 'expired';
        const idb = fakeIndexedDb();
        const app = await launch();

        const r = await everything(app);
        expect(apiCalls()).toEqual([]);
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((s) => s.method === 'GET' && s.url.startsWith('/_gate/status?'))).toBe(true);
        expect(r.runs.expired).toBe(true);
        expect(r.records.expired).toBe(true);
        expect((r.uploaded as { expired?: boolean }).expired).toBe(true);
        // Refused at the door, before the capture is compressed into a request.
        expect((r.uploaded as Error).message).toBe('Not signed in, so nothing was sent.');
        expect((r.image as { expired?: boolean }).expired).toBe(true);
        expect((r.log as { expired?: boolean }).expired).toBe(true);
        expect(r.deleted.ok || r.deletedRecord.ok).toBe(false);
        // Nobody ever signed in here: nothing is left waiting for whoever signs in first.
        expect(idb.rows('boot-outbox')).toHaveLength(0);
    });

    it('keeps a lapsed owner\'s records for them, still sending nothing', async () => {
        page('preview');
        storage({ ...ANSWERED, 'owner-sync:account': 'owner-a' });
        gate = 'expired';
        const idb = fakeIndexedDb();
        await everything(await launch());
        expect(apiCalls()).toEqual([]);
        expect(idb.rows('boot-outbox').map((row) => row.account)).toEqual(['owner-a']);
    });

    it('sends nothing while the gate cannot be asked', async () => {
        page('preview');
        storage({ ...ANSWERED, 'owner-sync:account': 'owner-a' });
        fakeIndexedDb();
        globalThis.fetch = (async (url: string, init?: RequestInit) => {
            seen.push({ method: init?.method ?? 'GET', url });
            return new Response('', { status: 503 });
        }) as unknown as typeof globalThis.fetch;
        await everything(await launch());
        expect(apiCalls()).toEqual([]);
    });

    it('signed in, the same run sends', async () => {
        page('preview');
        storage({ ...ANSWERED, 'owner-sync:account': 'owner-a' });
        fakeIndexedDb();
        await everything(await launch());
        expect(seen.filter((s) => s.method === 'POST').map((s) => s.url).sort()).toEqual(['/api/diagnostics', '/api/runs']);
    });

    it('has one way out: only ownerApi.ts calls the API, and everything else goes through it', () => {
        const src = __dirname;
        const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
            .filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f))
            .map((f) => ({ name: f.replaceAll('\\', '/'), text: readFileSync(join(src, f), 'utf8') }));
        const importsApi = files.filter((f) => /import\s*\{[^}]*\bapi\b[^}]*\}\s*from\s*'[^']*owner-sync'/.test(f.text));
        expect(importsApi.map((f) => f.name)).toEqual(['ownerApi.ts']);
        // A path to the API written in code is handed to ownerApi or ownerBytes, or it is a second way out.
        let calls = 0;
        for (const f of files.filter((x) => x.name !== 'owner-sync.ts')) {
            for (const line of f.text.split('\n')) {
                if (/^\s*(\*|\/\/|\/\*)/.test(line) || !/['"`]\/api\//.test(line)) continue;
                calls++;
                expect(line, f.name).toMatch(/\bowner(Api(<.*>)?|Bytes)\(/);
            }
        }
        expect(calls).toBeGreaterThanOrEqual(8);
    });

    it('is deployed open, and the first-run dialog does not depend on a sign-in', () => {
        expect(readFileSync('wrangler.jsonc', 'utf8')).toMatch(/"GATE_MODE"\s*:\s*"open"/);
        expect(readFileSync(join(__dirname, 'previewNotice.ts'), 'utf8')).not.toMatch(/gateStatus|ownerApi'/);
        page('preview');
        gate = 'expired';
        storage({});
        expect(render()).toContain(t().disclaimerIntro);
        storage({ 'owner-sync:account': 'owner-a' });
        expect(render()).toContain(t().disclaimerIntro);
    });
});

describe('the gate, as this app builds it', () => {
    /** One request through every handler in functions/_middleware.ts; the last `next` is the file. */
    async function through(path: string, env: Record<string, string>, cookie?: string) {
        // A variable path: the functions have their own tsconfig, and are not this project's to check.
        const module = '../../../functions/_middleware';
        const { onRequest } = await import(/* @vite-ignore */ module) as { onRequest: ((ctx: unknown) => Promise<Response>)[] };
        vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => {} } });
        const request = new Request(`http://localhost:8789${path}`, cookie ? { headers: { cookie } } : {});
        const data: Record<string, unknown> = {};
        const run = (i: number): Promise<Response> => (i === onRequest.length
            ? Promise.resolve(new Response('the file', { status: 200 }))
            : onRequest[i]!({
                request, data, env: { M3_CLIENT_SECRET: 'x'.repeat(40), ...env },
                next: () => run(i + 1), waitUntil: () => {}, params: {}, functionPath: '',
            }));
        return (await run(0)).status;
    }
    const OPEN = { GATE_MODE: 'open' };
    const OWNER = { GATE_DEV_ACCOUNT: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };

    it('opens the app to everyone, and only with the setting', async () => {
        for (const path of ['/', '/sw.js', '/assets/index-abc.js']) {
            expect(await through(path, OPEN), path).toBe(200);
            expect(await through(path, {}), `${path}, closed`).not.toBe(200);
        }
    });

    const NOT_OURS = [
        ...REQUIRED_BINARIES.map((f) => `/${f}`),
        // The same files, spelled other ways, and what else is in those folders.
        '/SPDATEN/7837340A.0PA', '//spdaten/7837340A.0PA', '/%73pdaten/7837340A.0PA', '/spdaten%2F7837340A.0PA',
        '/./bootloader/csl-sa0.bin', '/%62ootloader/csl-sa0.bin', '/bootloader/csl-sa0.bin?x=1', '/\\program/README.txt',
        '/%5cbootloader/csl-sa0.bin', '/bootloader%5ccsl-sa0.bin', '/x%2f..%2fbootloader%2fcsl-sa0.bin',
        '/x%5c..%5cspdaten%5c7837340A.0PA', '/.%2fbootloader/csl-sa0.bin', '/%ff%2f..%2fbootloader%2fcsl-sa0.bin',
    ];

    it('gives the files that are not ours to a signed-in owner, and to nobody who opens their address', async () => {
        for (const path of NOT_OURS) {
            expect(await through(path, OPEN), path).toBe(401);
            expect(await through(path, { ...OPEN, ...OWNER }), path).toBe(200);
        }
    });

    it('nor to a sign-in without the right, one m3 ended, or while m3 cannot be asked', async () => {
        const answers: [string, () => Response | Promise<Response>, number][] = [
            ['the right', () => Response.json({ active: true, account_id: OWNER.GATE_DEV_ACCOUNT, scopes: ['owner_preview'] }), 200],
            ['no right', () => Response.json({ active: true, account_id: OWNER.GATE_DEV_ACCOUNT, scopes: ['account'] }), 401],
            ['ended', () => Response.json({ active: false }), 401],
            ['m3 down', () => Promise.reject(new Error('down')), 401],
        ];
        let n = 0;
        for (const [what, answer, status] of answers) {
            vi.stubGlobal('fetch', vi.fn(async () => answer()));
            // A token of its own each time: the gate remembers the ones it let in for a minute.
            const cookie = `__Host-owner=${'abcd'[n++]!.repeat(43)}`;
            expect(await through('/spdaten/7837340A.0PA', OPEN, cookie), what).toBe(status);
            expect(await through('/bootloader/csl-sa0.bin', OPEN, cookie), what).toBe(status);
            expect(await through('/', OPEN, cookie), `${what}: the app itself`).toBe(200);
        }
    });

    it('answers 401 from every API handler when there is no owner, before it touches the database', async () => {
        let handlers = 0;
        for (const file of ['runs/index', 'runs/[id]', 'diagnostics/index', 'diagnostics/[id]']) {
            const path = `../../../functions/api/${file}`;
            const module = await import(/* @vite-ignore */ path) as Record<string, (ctx: unknown) => Promise<Response>>;
            for (const [name, handler] of Object.entries(module)) {
                if (!name.startsWith('onRequest')) continue;
                handlers++;
                const env = { RUNS_DB: new Proxy({}, { get() { throw new Error('the database was reached'); } }) };
                const ctx = { request: new Request('http://localhost:8789/api/x', { method: name === 'onRequestPost' ? 'POST' : 'GET', body: name === 'onRequestPost' ? '{}' : undefined }), env, data: {}, params: { id: 'abcd1234' } };
                expect((await handler(ctx)).status, `${file} ${name}`).toBe(401);
            }
        }
        expect(handlers).toBe(8);
    });
});

describe('the one line about MOROMI', () => {
    it('is in the SYNC panel, with the link to MESH, and nowhere else on screen', () => {
        const users = readdirSync(__dirname, { recursive: true, encoding: 'utf8' })
            .filter((f) => /\.tsx$/.test(f) && /\bacw\.work\(|\.work\(/.test(readFileSync(join(__dirname, f), 'utf8')));
        expect(users).toEqual(['cloud.tsx']);
        expect(readFileSync(join(__dirname, 'copy.ts'), 'utf8')).not.toMatch(/MOROMI/);
    });
});
