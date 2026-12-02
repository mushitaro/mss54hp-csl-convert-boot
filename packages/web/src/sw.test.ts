/**
 * The service worker's install, when the gate is open and the bundled files are for owners only.
 *
 * Before the gate opened, an install took everything or nothing. Now one refusal is allowed - a 401 to
 * a file that is for signed-in owners - and no other, or the app would not install for anyone without
 * a sign-in, or would install half of itself. The worker is run as it is written, on fakes.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PRECACHE = ['/', '/assets/index-a.js', '/spdaten/7837340A.0PA', '/bootloader/csl-sa0.bin'];
const TYPE: Record<string, string> = { '/': 'text/html', '/assets/index-a.js': 'text/javascript' };

/** Run one install. `refuse` answers instead of the file; `kept` is in a cache from an older build. */
async function install(refuse: (path: string) => number | null, kept: string[] = []) {
    const stored = new Map<string, string>();
    /** The refused answers whose connection was let go: unread, they hold it, and the install hangs. */
    const released: string[] = [];
    const handlers: Record<string, (event: unknown) => void> = {};
    const self = {
        addEventListener: (name: string, fn: (event: unknown) => void) => { handlers[name] = fn; },
        clients: { matchAll: async () => [] },
        location: { origin: 'https://boot.example' },
    };
    const caches = {
        open: async () => ({ put: async (key: string, r: { body: string }) => { stored.set(key, r.body); } }),
        match: async (key: string) => (kept.includes(key) ? { body: 'kept' } : undefined),
        delete: async () => { stored.clear(); },
    };
    const fetch = async (path: string) => {
        const status = refuse(path) ?? 200;
        const type = status === 200 ? TYPE[path] ?? 'application/octet-stream' : 'application/json';
        const body = status === 200 ? 'fresh' : { cancel: async () => { released.push(path); } };
        return { ok: status === 200, status, type: 'basic', redirected: false, body, headers: { get: () => type } };
    };
    const source = readFileSync(join(__dirname, '..', 'sw-template.js'), 'utf8')
        .replace('__BUILD_ID__', 'b1').replace('__PRECACHE__', JSON.stringify(PRECACHE));
    new Function('self', 'caches', 'fetch', source)(self, caches, fetch);
    let work: Promise<unknown> = Promise.resolve();
    handlers.install!({ waitUntil: (p: Promise<unknown>) => { work = p; } });
    const error = await work.then(() => null, (e: unknown) => e);
    return { error, stored, released };
}

const ownerOnly = (path: string) => (/^\/(spdaten|bootloader)\//.test(path) ? 401 : null);

describe('installing a build', () => {
    it('takes everything, signed in', async () => {
        const { error, stored } = await install(() => null);
        expect(error).toBeNull();
        expect([...stored.keys()]).toEqual(PRECACHE);
    });

    it('does without the files that are for owners, not signed in', async () => {
        const { error, stored, released } = await install(ownerOnly);
        expect(error).toBeNull();
        expect([...stored.keys()]).toEqual(['/', '/assets/index-a.js']);
        expect(released).toEqual(PRECACHE.filter((p) => ownerOnly(p)));
    });

    it('carries the copies this device already had, for an owner whose sign-in lapsed', async () => {
        const { error, stored } = await install(ownerOnly, ['/bootloader/csl-sa0.bin']);
        expect(error).toBeNull();
        expect(stored.get('/bootloader/csl-sa0.bin')).toBe('kept');
        expect(stored.has('/spdaten/7837340A.0PA')).toBe(false);
    });

    it('still takes nothing when anything else is refused - the app itself, or an owner file that failed', async () => {
        for (const refuse of [
            (p: string) => (p === '/' ? 401 : null),
            (p: string) => (p.startsWith('/assets/') ? 401 : null),
            (p: string) => (p.startsWith('/spdaten/') ? 503 : null),
            (p: string) => (p.startsWith('/bootloader/') ? 404 : null),
        ]) {
            const { error, stored } = await install(refuse);
            expect(error).toBeInstanceOf(Error);
            expect(stored.size).toBe(0);
        }
    });
});
