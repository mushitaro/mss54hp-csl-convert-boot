/**
 * Drives the app from its own buttons, on a line that fails: a backup over the USB cable, with a late answer
 * and with the cable pulled out, then a conversion's stages in PRACTICE, with an answer that is lost, one
 * that is late, and an erase that never reaches the DME.
 *
 *   npm run test:ui [-- folder for screenshots]
 *
 * ROOT=<another checkout> builds and walks that one instead. The DME is the app's own simulated one: behind
 * `navigator.usb` for the backup, and in PRACTICE's place for the writes, which the write lock refuses on a
 * cable. Nothing here shows how a real DME or a real cable behaves. The page's clock runs 20 times as fast,
 * because the app waits two minutes for a loader. Needs a browser: Playwright is found locally or globally.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const load = () => {
    try { return require('playwright'); } catch {
        return require(path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'playwright'));
    }
};
const { chromium } = load();
const root = path.resolve(process.env.ROOT ?? path.resolve(import.meta.dirname, '../..'));
const shots = process.argv[2];
const SPEED = 20;

let failed = 0;
const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : ` — ${detail}`}`);
};

// --- the app, with the simulated DME within reach of this script. Built aside, never served to anyone. ---
const out = mkdtempSync(path.join(tmpdir(), 'boot-ui-'));
const { build, loadConfigFromFile, mergeConfig } = await import('vite');
const web = path.join(root, 'packages/web');
process.chdir(root);
const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(web, 'vite.config.ts'));
await build(mergeConfig(config, {
    root: web, configFile: false, logLevel: 'error', build: { outDir: out, emptyOutDir: true },
    plugins: [{
        name: 'dme-within-reach', enforce: 'pre',
        transform(code, id) {
            if (!id.endsWith('dme-flash/src/practiceEcu.ts')) return null;
            const from = 'export function practiceProgrammingTransport(';
            if (!code.includes(from)) throw new Error('practiceEcu.ts has changed: this test cannot reach the DME');
            return code.replace(from, 'function original(') + `
                (globalThis as any).makeDme = () => { const image = practiceEcuImage(); return { image, dme: new PracticeDme(image) }; };
                export function practiceProgrammingTransport(image: Uint8Array, _options?: { batchMs?: number }): { transport: ByteTransport; dme: PracticeDme } {
                    return (globalThis as any).sim.practice({ image, dme: new PracticeDme(image) });
                }
                void original;`;
        },
    }],
}));

// --- inside the page, before the app ---------------------------------------------------------------------
function inThePage(speed) {
    const { setTimeout: later, performance: clock } = window;
    const real = { now: clock.now.bind(clock), date: Date.now.bind(Date), start: Date.now() };
    window.setTimeout = (fn, ms = 0, ...rest) => later(fn, ms / speed, ...rest);
    clock.now = () => real.now() * speed;
    Date.now = () => real.start + (real.date() - real.start) * speed;

    const frame = (data) => {
        const bytes = [0x12, data.length + 3, ...data];
        return [...bytes, bytes.reduce((a, b) => a ^ b, 0)];
    };
    const kindOf = (d) => (d[0] === 7 ? { 6: 'erase', 2: 'write', 15: 'finish' }[d[1]] ?? 'control' : d[0] === 6 ? 'read' : 'other');
    /** One DME on one line: the bytes come back, then the answer, in the order it was asked. */
    const line = ({ image, dme }) => {
        let free = 0;
        const w = {
            image, dme, sent: [], rx: [], heard: () => {},
            /** What happens to a telegram: { what, after, late | lost | unanswered | unplug }. Once. */
            fault: null,
            ask(bytes) {
                const data = Uint8Array.from(bytes.slice(2, -1));
                const what = kindOf(data);
                w.sent.push({ what, telegram: what === 'write' ? data.join() : '' });
                const hit = w.fault && w.fault.what === what && w.fault.after-- <= 0 ? w.fault : {};
                if (hit.what) w.fault = null;
                if (hit.unplug) sim.unplug();
                if (hit.unplug || hit.lost) return;
                w.put([...bytes]);
                if (dme.silent) return;
                const answer = frame(dme.respond(data));
                if (hit.unanswered) return;
                const at = Math.max(clock.now(), free) + (hit.late ?? 0);
                free = at;
                if (at <= clock.now()) w.put(answer); else window.setTimeout(() => w.put(answer), at - clock.now());
            },
            put(bytes) { w.rx.push(...bytes); w.heard(); },
        };
        return w;
    };

    const sim = window.sim = {
        usb: null, dme: null, gone: false,
        practice(made) {
            const w = sim.dme = line(made);
            return { dme: made.dme, transport: {
                simulated: true,
                write: async (bytes) => { w.ask(bytes); },
                read: async (count, timeoutMs) => {
                    const by = clock.now() + timeoutMs;
                    while (w.rx.length < count) {
                        const left = by - clock.now();
                        if (left <= 0) throw new Error(`timed out after ${timeoutMs} ms`);
                        await new Promise((done) => { w.heard = done; window.setTimeout(done, left); });
                    }
                    return Uint8Array.from(w.rx.splice(0, count));
                },
                drain: async () => { w.rx.length = 0; },
            } };
        },
        unplug() { sim.gone = true; sim.goneAt = clock.now(); sim.usb?.heard(); for (const told of listeners) told({ device }); },
        plug() { sim.gone = false; },
    };

    const listeners = new Set();
    const alive = () => { if (sim.gone) throw new DOMException('The device was disconnected.', 'NetworkError'); };
    const device = {
        vendorId: 0x0403, productId: 0x6001, deviceVersionMajor: 6, opened: false,
        configuration: { interfaces: [{ interfaceNumber: 0, alternate: { endpoints: [
            { direction: 'in', type: 'bulk', endpointNumber: 1, packetSize: 64 },
            { direction: 'out', type: 'bulk', endpointNumber: 2, packetSize: 64 }] } }] },
        async open() { alive(); device.opened = true; sim.usb ??= line(window.makeDme()); },
        async close() { device.opened = false; sim.usb?.heard(); },
        async selectConfiguration() {}, async claimInterface() { alive(); }, async releaseInterface() {}, async clearHalt() {},
        async controlTransferOut(setup) { alive(); if (setup.request === 0 && setup.value === 2) sim.usb.rx.length = 0; return { status: 'ok' }; },
        async transferOut(_, data) { alive(); sim.usb.ask([...new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)]); return { status: 'ok' }; },
        async transferIn() {
            const w = sim.usb;
            alive();
            if (!w.rx.length) await new Promise((done) => { w.heard = done; window.setTimeout(done, 16); });
            alive();
            if (!device.opened) throw new DOMException('The device was closed.', 'NetworkError');
            return { status: 'ok', data: new DataView(Uint8Array.from([0x01, 0x60, ...w.rx.splice(0, 62)]).buffer) };
        },
    };
    Object.defineProperty(navigator, 'usb', { value: {
        getDevices: async () => (sim.gone ? [] : [device]),
        requestDevice: async () => { alive(); return device; },
        addEventListener: (_, told) => listeners.add(told), removeEventListener: (_, told) => listeners.delete(told),
    } });
    Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'Android' } });
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/json' };
const server = createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(out, name.endsWith('/') ? `${name}index.html` : name);
    readFile(file).then(
        (body) => res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(body),
        () => res.writeHead(404).end());
}).listen(0);
await new Promise((done) => server.once('listening', done));

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en-US', serviceWorkers: 'block', deviceScaleFactor: 2 });
context.setDefaultTimeout(120_000);
const page = await context.newPage();
page.on('pageerror', (e) => check('no page error', false, e.message));
page.on('dialog', (d) => void d.accept());
await page.addInitScript(inThePage, SPEED);

const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const press = async (name) => button(name).click();
const said = async (what) => { await page.getByText(what).filter({ visible: true }).first().waitFor(); };
const text = async () => (await page.innerText('main')).replace(/\s+/g, ' ');
const slot = async () => (await page.locator('[data-controls] [role=status]').first().innerText()).replace(/\s+/g, ' ');
let picture = 0;
const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${++picture}-${name}.png`) }); };
const sim = (work, arg) => page.evaluate(work, arg);
const fault = (where, what) => sim(([on, f]) => { window.sim[on].fault = f; }, [where, what]);
const count = (where, what) => sim(([on, kind]) => window.sim[on].sent.filter((s) => s.what === kind).length, [where, what]);
const met = (where) => sim((on) => window.sim[on].fault === null, where);
const bytes = async (where) => Buffer.from(await sim((on) => {
    let s = '';
    for (const b of window.sim[on].image) s += String.fromCharCode(b);
    return btoa(s);
}, where), 'base64');
/** BACKUP, and the file it hands over. */
const backup = async () => {
    const [file] = await Promise.all([page.waitForEvent('download'), press('BACKUP')]);
    return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
};
const identify = async () => { await press('IDENTIFY'); await button('NEXT').waitFor(); };
/** From PLAN through REVIEW to the end of the stage's writes, where the app waits for the ignition. */
const toTheKey = async (label) => {
    await press('NEXT');
    await page.getByRole('checkbox').check();
    await press(label);                                       // REVIEW leads to RUN
    await press(label);                                       // and RUN starts it
};

try {
    const url = `http://localhost:${server.address().port}/`;
    console.log('\n[a backup over the cable, with one answer two and a half seconds late]');
    await page.goto(url);
    await press('CONNECT');
    await identify();
    await shot('ident');
    await press('NEXT');
    await fault('usb', { what: 'read', after: 3000, late: 2500 });
    const capture = await backup();
    const ecu = await bytes('usb');
    const off = [...capture.bytes.keys()].filter((i) => capture.bytes[i] !== ecu[i] && !(i % 0x80000 >= 0x4000 && i % 0x80000 < 0x4018));
    check('the answer was late', await met('usb'));
    check('the file is the DME\'s, byte for byte outside what OBD cannot read', capture.bytes.length === ecu.length && off.length === 0, `${off.length} differ, from 0x${off[0]?.toString(16)}`);
    check('and it is named a verified one', /_verified_/.test(capture.name), capture.name);
    await shot('backup');

    console.log('\n[the cable comes out during a backup]');
    await page.goto(url);
    await press('CONNECT');
    await identify();
    await press('NEXT');
    await fault('usb', { what: 'read', after: 500, unplug: true });
    await press('BACKUP');
    await said(/USB device disconnected|unplug and replug/);
    console.log(`        on the screen after ${Math.round(await sim(() => performance.now() - window.sim.goneAt))} ms: ${await slot()}`);
    check('the screen says what happened and what to do', /unplug and replug the cable, then reconnect/.test(await slot()));
    await shot('unplugged');
    await sim(() => window.sim.plug());
    await press('DISCONNECT');
    await press('CONNECT');
    await identify();
    check('the cable back in, CONNECT and IDENTIFY work', true);
    check('nothing was erased or written over the cable', await count('usb', 'erase') + await count('usb', 'write') === 0);

    console.log('\n[PRACTICE: the first loader, and the answer to a write is lost]');
    await page.goto(url);
    await press('PRACTICE');
    await identify();
    await press('NEXT');
    await backup();
    const before = await bytes('dme');
    await press('NEXT');
    await fault('dme', { what: 'write', after: 40, unanswered: true });
    await toTheKey('FLASH');
    await button('POWER CYCLED').waitFor();
    check('the answer was lost', await met('dme'));
    check('the sector was erased once', await count('dme', 'erase') === 1);
    const writes = await count('dme', 'write');
    check('and no write went out twice', writes === await sim(() => new Set(window.sim.dme.sent.filter((s) => s.what === 'write').map((s) => s.telegram)).size));
    await shot('power-cycle');
    await press('POWER CYCLED');
    await button('NEXT').waitFor();
    check('the stage passed', !/failed|differ/i.test(await slot()), await slot());
    console.log(`        ${writes} writes; ${await slot()}`);

    console.log('\n[the next loader, and its erase never reaches the DME]');
    await fault('dme', { what: 'erase', after: 0, lost: true });
    const asked = await count('dme', 'write');
    await toTheKey('FLASH');
    await said(/Further writes are blocked|no reply within/);
    check('the run stops', !await button('FLASH').isEnabled());
    check('with nothing written', await count('dme', 'write') === asked);
    console.log(`        ${await slot()}`);
    await shot('erase-lost');

    console.log('\n[the calibration, written back from the backup, and a write answers late]');
    await page.goto(url);
    await press('PRACTICE');
    await identify();
    await press('NEXT');
    await backup();
    await press('NEXT');
    await toTheKey('FLASH');
    await press('POWER CYCLED');
    await button('NEXT').waitFor();
    await press('Write the calibration back');
    await page.getByRole('checkbox').check();
    await press('RESTORE');
    await fault('dme', { what: 'write', after: 100, late: 15_600 });
    await press('RESTORE');
    await press('POWER CYCLED');
    await button('NEXT').waitFor();
    check('the answer was late', await met('dme'));
    const now = await bytes('dme');
    const same = (a, b) => now.subarray(a, b).equals(before.subarray(a, b));
    check('both calibrations are the backup\'s again', same(0x8000, 0x10000) && same(0x88000, 0x90000));
    check('the bootloaders and the program were not touched', same(0, 0x4000) && same(0x80000, 0x84000) && same(0x10000, 0x80000) && same(0x90000, 0x100000));
    console.log(`        ${await slot()}`);
    await shot('restored');
} catch (error) {
    failed++;
    console.log(`  FAIL  ${error.message.split('\n')[0]}\n        ${(await text().catch(() => '')).slice(0, 900)}`);
    await shot('failed');
} finally {
    await browser.close();
    server.close();
    rmSync(out, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
