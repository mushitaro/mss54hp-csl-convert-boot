// The owner gate — the whole-origin guard in front of a preview app.
//
// CANONICAL COPY for the five M tools' preview apps. This file lives in
// tsunagi-m3/tools/owner-gate/server/ and is copied, byte for byte, into each of
// them as functions/_owner-gate/gate.ts. The app's `gate:verify` script fails when
// its copy differs. Change it here, run the tests here
// (node --test tools/owner-gate/test/), then copy it out. A Mainstay's app on the
// M platform copies tsunagi-m-platform/gate/ instead: the same gate with a
// `requiredScope` and an issuer. A rule changed here is changed there too.
//
// What it does, in one sentence: closed (the default), nothing on this origin is
// served to a browser that m3 has not confirmed holds `owner_preview` — except the
// web app manifest and its icons, which browsers fetch without cookies, and the
// gate's own /_gate/* routes; open (GATE_MODE=open), everyone is let through, and
// only those m3 confirms get an owner.
//
//   first visit ─→ 302 /_gate/start ─→ clock page (the device's clock checked,
//        below) ─→ /_gate/start?t ─→ 302 m3 /api/access/authorize (state +
//        PKCE, sealed tx cookie)
//   m3 ─→ /_gate/callback?code&state ─→ clock page ─→ /_gate/callback?…&t ─→
//        POST m3 /api/access/token (client secret + verifier) ─→ __Host-owner
//        cookie ─→ 302 back to where they were going
//   every request ─→ POST m3 /api/access/introspect (≤60 s cache) ─→ next()
//
// ## Closed and open (GATE_MODE)
//
// The app's deployment sets GATE_MODE. Only the exact word `open` opens the gate;
// absent, or anything else, it is closed — so taking the setting away closes it
// exactly as it was. Open changes three things and nothing else:
//   - no session, a lapsed one, one without the right, or m3 not answering:
//     the request goes to the app with no owner on it (closed: start, 401 or 503);
//   - a session that holds the right still gets its owner, as when closed;
//   - the page at /_gate/denied says what signing in is for.
// A handler that needs an owner answers 401 itself when there is none (`ownerOf`).
// While m3 cannot be asked, an owner is let through without their owner too:
// /_gate/status says `unknown` then, not `expired`. Other hosts, the missing
// secret, an exception, the origin of writes and the caching are as when closed.
//
// ## The device's clock
//
// A browser works out a cookie's expiry from the device's own clock (Max-Age is
// added to it; Expires is shifted onto it by the Date header) and caps it at 400
// days. A cookie set while the clock is years behind therefore expires the
// moment the clock is put right, and nothing the server sends can prevent it.
// The car's head unit boots at 2006-12-18 every time and GPS can set it to
// 2007-03-15; on 2026-10-29 every sign-in it held vanished that way, and its
// ACW builds went on running the cached build in silence. The owner does not
// set that clock — the head unit does.
//
// So no cookie of this gate's is set or extended without the device's clock
// in hand and right to within a day (`t`, ms since the epoch, put on the URL by
// the clock page's script or by the app). While it is out, the clock page waits
// and carries on by itself when the device puts its clock right; after two
// minutes it offers to go on anyway (`anyway=1`), for a device whose clock never
// comes right. m3 does the same for its own cookie (tsunagi-m3
// functions/_lib/clock.ts), and is passed `client_time` so that the trip
// through it extends its cookie too. The daily extension moved from "any page
// load" — which, on a head unit fresh from boot, would re-stamp the cookie in
// 2006 — to /_gate/status?t, which the apps call.
//
// The rules it keeps, each for a reason written where it is kept:
//   - non-canonical hosts (deployment hashes, branch aliases) answer 404;
//   - closed, a navigation without a session is sent to authorize; anything else gets
//     401 JSON — never a login page a service worker could cache as the app;
//   - closed, m3 unreachable, rate-limited or erroring → 503, never "let it through";
//   - any exception → 503; passThroughOnException is never used, because Pages
//     implements it by serving the asset;
//   - state-changing /api/* requests must come from this origin;
//   - responses that pass are re-marked private: nothing shared may cache them.
//
// Deployment: the Pages project must be set to FAIL CLOSED (Settings → Runtime,
// or the API's deployment_configs.*.fail_open = false). When the daily Functions
// quota runs out this code does not run at all, and a fail-open project would
// then serve every asset to anyone.
//
// No imports and no runtime types from @cloudflare/workers-types, so the same
// bytes compile in every app whatever its tsconfig.

export interface GateConfig {
  /** access_clients.id on m3, e.g. 'tuner-preview'. */
  clientId: string;
  /** The one host this app answers on, e.g. 'mss54hp-csl-convert-tuner-preview.pages.dev'. */
  canonicalHost: string;
  /** What the denied page calls the app. */
  name: string;
  /** Paths served without a session: the manifest and the icons it names. */
  publicPaths: readonly string[];
  /** Browser-facing m3 (authorize). Default https://m3.tsunagi.app. */
  m3Browser?: string;
  /** Server-to-server m3 (token, introspect) — resolved inside Cloudflare. Default https://tsunagi-m3.pages.dev. */
  m3Server?: string;
}

export interface GateEnv {
  M3_CLIENT_SECRET?: string;
  /** `open` lets everyone through; absent, or anything else, the gate is closed. See "Closed and open" above. */
  GATE_MODE?: string;
  /** Local development only: an account id the gate pretends is signed in. Ignored on any non-localhost host. */
  GATE_DEV_ACCOUNT?: string;
  /** Local development only: point at a local m3 (e.g. http://localhost:8790). Ignored off localhost. */
  GATE_DEV_M3?: string;
}

export interface GateContext {
  request: Request;
  env: GateEnv;
  next: () => Promise<Response>;
  data: Record<string, unknown>;
}

/** What the SYNC handlers read: context.data.owner. */
export interface GateOwner {
  id: string;
  label: string;
}

/** Test seam: the fetch used to reach m3 and the cache used for introspection. */
export interface GateDeps {
  fetch?: typeof fetch;
  cache?: { match(key: string): Promise<Response | undefined>; put(key: string, res: Response): Promise<void> } | null;
  now?: () => number;
}

export const SESSION_COOKIE = '__Host-owner';
const REFRESH_COOKIE = '__Host-owner_r';
const TX_PREFIX = '__Host-owner_tx_';
const SESSION_MAX_AGE = 180 * 86_400;
const TX_MAX_AGE = 600;
const INTROSPECT_TTL_MS = 60_000;
const MAX_TX = 3;
/** How far the device's clock may be from this server's before no cookie is set. */
const CLOCK_TOLERANCE_MS = 86_400_000;
/** How long the clock page waits before it offers to go on with the clock as it is. */
const CLOCK_ANYWAY_AFTER_MS = 120_000;
/** Round trips to m3 started again by the gate itself, per transaction chain. */
const MAX_RESTARTS = 1;

const enc = new TextEncoder();
const dec = new TextDecoder();

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const fromB64url = (s: string): Uint8Array =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

function random(n: number): string {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b64url(b);
}

async function sha256(s: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
}

async function hkdf(secret: string, info: string, algo: 'AES-GCM' | 'HMAC', usage: KeyUsage[]): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('tsunagi-owner-gate'), info: enc.encode(info) },
    base,
    algo === 'HMAC' ? { name: 'HMAC', hash: 'SHA-256', length: 256 } : { name: 'AES-GCM', length: 256 },
    false,
    usage
  );
}

// ── cookies ────────────────────────────────────────────────────────────────

function readCookies(req: Request): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return out;
}

const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`;
const clear = (name: string) => `${name}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`;

// ── the sealed transaction cookie ────────────────────────────────────────────

interface Tx {
  id: string;
  state: string;
  verifier: string;
  ret: string;
  iat: number;
  /** How many times the gate has already restarted this round trip by itself. */
  n?: number;
}

async function seal(secret: string, name: string, host: string, tx: Tx): Promise<string> {
  const key = await hkdf(secret, 'tx', 'AES-GCM', ['encrypt']);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(`${name}|${host}`) }, key, enc.encode(JSON.stringify(tx)))
  );
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64url(out);
}

async function open(secret: string, name: string, host: string, sealed: string): Promise<Tx | null> {
  try {
    const bytes = fromB64url(sealed);
    if (bytes.length <= 12) return null;
    const key = await hkdf(secret, 'tx', 'AES-GCM', ['decrypt']);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: enc.encode(`${name}|${host}`) },
      key,
      bytes.slice(12)
    );
    const tx = JSON.parse(dec.decode(pt)) as Tx;
    return typeof tx.state === 'string' && typeof tx.verifier === 'string' && typeof tx.ret === 'string' ? tx : null;
  } catch {
    return null;
  }
}

// ── small responses ──────────────────────────────────────────────────────────

const NO_STORE = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };

function jsonRes(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...NO_STORE, 'content-type': 'application/json; charset=utf-8', ...extra },
  });
}

function redirect(location: string, cookies: string[] = []): Response {
  const h = new Headers({ ...NO_STORE, location, 'referrer-policy': 'no-referrer' });
  for (const c of cookies) h.append('set-cookie', c);
  return new Response(null, { status: 302, headers: h });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A plain page from the gate itself. Japanese or English by Accept-Language. */
function page(
  req: Request,
  status: number,
  ja: { title: string; body: string[] },
  en: { title: string; body: string[] },
  cookies: string[] = [],
  script = ''
): Response {
  const isJa = (req.headers.get('accept-language') ?? 'ja').toLowerCase().startsWith('ja');
  const t = isJa ? ja : en;
  const html = `<!doctype html><html lang="${isJa ? 'ja' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(t.title)}</title><style>body{margin:0;background:#000;color:#e8e6e3;font:15px/1.8 system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:560px;margin:0 auto;padding:64px 20px}h1{font-size:18px;letter-spacing:.04em;margin:0 0 20px}p{margin:0 0 14px}a,button{color:#e8e6e3}button{font:inherit;background:none;border:0;padding:0;text-decoration:underline;cursor:pointer}[hidden]{display:none}</style></head><body><main><h1>${esc(t.title)}</h1>${t.body.map((p) => `<p>${p}</p>`).join('')}</main>${script ? `<script>${script}</script>` : ''}</body></html>`;
  const h = new Headers({ ...NO_STORE, 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer' });
  for (const c of cookies) h.append('set-cookie', c);
  return new Response(html, { status, headers: h });
}

// ── the gate ─────────────────────────────────────────────────────────────────

type Session = { owner: GateOwner } | null | 'error';
type GateMode = 'closed' | 'open';

export function createGate(config: GateConfig, deps: GateDeps = {}) {
  const now = deps.now ?? (() => Date.now());
  const doFetch = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const memo = new Map<string, { owner: GateOwner; exp: number }>();
  const publicPaths = new Set(config.publicPaths);

  const cacheFor = () => {
    if (deps.cache !== undefined) return deps.cache;
    const c = (globalThis as { caches?: { default?: GateDeps['cache'] } }).caches?.default;
    return c ?? null;
  };

  return async function onRequest(ctx: GateContext): Promise<Response> {
    try {
      return await handle(ctx);
    } catch (e) {
      console.error('owner gate failed:', e instanceof Error ? e.name : typeof e);
      return jsonRes({ error: 'unavailable' }, 503);
    }
  };

  async function handle(ctx: GateContext): Promise<Response> {
    const { request, env } = ctx;
    const url = new URL(request.url);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';

    // A deployment hash or a branch alias is not this app. 404, and no cookie
    // is ever set on those hosts.
    if (!local && url.host !== config.canonicalHost) return new Response('Not found', { status: 404, headers: NO_STORE });

    const secret = env.M3_CLIENT_SECRET;
    if (!secret || secret.length < 32) return jsonRes({ error: 'unavailable' }, 503);

    const origin = local ? url.origin : `https://${config.canonicalHost}`;
    const m3Browser = (local && env.GATE_DEV_M3) || config.m3Browser || 'https://m3.tsunagi.app';
    const m3Server = (local && env.GATE_DEV_M3) || config.m3Server || 'https://tsunagi-m3.pages.dev';
    const callback = `${origin}/_gate/callback`;
    const path = url.pathname;
    const mode: GateMode = env.GATE_MODE === 'open' ? 'open' : 'closed';

    // ── the gate's own routes ──────────────────────────────────────────────
    if (path === '/_gate/start') {
      // Nothing is set until the device's clock is known to be right (see the header).
      const clock = clockOf(url);
      if (!clock.go) return clockPage(request, url);
      return start(request, secret, url.host, m3Browser, callback, safeReturn(url.searchParams.get('return')), 0, clock.ok ? clock.t : null);
    }
    if (path === '/_gate/callback') return finish(ctx, secret, url, m3Browser, m3Server, callback);
    if (path === '/_gate/status') {
      const s = await resolve(ctx, secret, local, m3Server);
      if (s === 'error') return jsonRes({ state: 'unknown' }, 200);
      if (!s) return jsonRes({ state: 'expired' }, 200);
      // The daily extension. Here rather than on page loads because only here
      // does the request say what time the device thinks it is (the apps add
      // `t`): re-stamped under a clock that is years out, the cookie would die
      // the moment the clock is put right.
      const cookies = readCookies(request);
      const token = cookies.get(SESSION_COOKIE);
      const last = Number(cookies.get(REFRESH_COOKIE) ?? 0);
      const extend =
        token && clockOf(url).ok && now() - last > 86_400_000
          ? [cookie(SESSION_COOKIE, token, SESSION_MAX_AGE), cookie(REFRESH_COOKIE, String(now()), SESSION_MAX_AGE)]
          : [];
      const res = jsonRes({ state: 'active', account_label: s.owner.label }, 200);
      for (const c of extend) res.headers.append('set-cookie', c);
      return res;
    }
    if (path === '/_gate/denied') return denied(request, mode);
    if (path.startsWith('/_gate/')) return new Response('Not found', { status: 404, headers: NO_STORE });

    // ── what browsers fetch without cookies ────────────────────────────────
    if ((request.method === 'GET' || request.method === 'HEAD') && publicPaths.has(path)) return ctx.next();

    // ── everything else needs a session, unless the gate is open ───────────
    const s = await resolve(ctx, secret, local, m3Server);
    if (s === 'error' && mode === 'closed') return jsonRes({ error: 'unavailable' }, 503);
    if (!s && mode === 'closed') {
      // By way of /_gate/start, whose clock page every way in goes through.
      if (isNavigation(request)) return redirect(`/_gate/start?return=${encodeURIComponent(safeReturn(path + url.search))}`);
      return jsonRes({ error: 'unauthorized' }, 401);
    }

    // Writes to the app's API only from the app's own pages. SameSite=Lax is
    // not enough on its own: a deployment hash is same-site with this host.
    if (path.startsWith('/api/') && request.method !== 'GET' && request.method !== 'HEAD') {
      const from = request.headers.get('origin');
      if (from !== origin) return jsonRes({ error: 'bad_origin' }, 403);
    }

    // Open, this may be no one: no owner is put on the request, and the app's own
    // handlers refuse what needs one.
    if (s && s !== 'error') ctx.data.owner = s.owner;
    const res = await ctx.next();
    const out = new Response(res.body, res);
    out.headers.set('cache-control', privateCaching(res, path));
    // No cookie is re-issued here, page load or not: this request does not say
    // what time the device thinks it is. The daily extension is /_gate/status?t.
    return out;
  }

  /**
   * The device's clock as the request states it. `go` — a cookie may be set:
   * the clock is right, or the owner chose to go on with it as it is.
   */
  function clockOf(url: URL): { t: number; ok: boolean; go: boolean } {
    const raw = url.searchParams.get('t');
    const t = raw && /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
    const ok = Number.isFinite(t) && Math.abs(t - now()) <= CLOCK_TOLERANCE_MS;
    return { t, ok, go: ok || (Number.isFinite(t) && url.searchParams.get('anyway') === '1') };
  }

  /**
   * Find out what time this device thinks it is, and come back with it as `t`.
   *
   * Sets nothing and spends nothing, so it can be shown as often as needed: the
   * script reads the device's clock, compares it with this server's (followed
   * on the monotonic clock, not on the device clock being waited for), and goes
   * on by itself the moment the two agree. The page is the gate's own, served
   * no-store from a /_gate/ route that the service workers never answer.
   */
  function clockPage(request: Request, url: URL): Response {
    const target = new URL(url.toString());
    target.searchParams.delete('t');
    target.searchParams.delete('anyway');
    const conf = JSON.stringify({
      server: now(),
      tolerance: CLOCK_TOLERANCE_MS,
      anywayAfter: CLOCK_ANYWAY_AFTER_MS,
      target: target.pathname + target.search,
    }).replace(/</g, '\\u003c');
    const script = `(function(){var c=${conf},p0=performance.now();function right(){return c.server+(performance.now()-p0)}function ok(){return Math.abs(Date.now()-right())<=c.tolerance}function go(any){var u=new URL(c.target,location.origin);u.searchParams.set('t',String(Date.now()));if(any)u.searchParams.set('anyway','1');location.replace(u.pathname+u.search)}if(ok())return go(false);function ymd(ms){var d=new Date(ms),p=function(n){return(n<10?'0':'')+n};return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())}document.getElementById('clock-device').textContent=ymd(Date.now());document.getElementById('clock-right').textContent=ymd(right());document.getElementById('clock-check').hidden=true;document.getElementById('clock-wait').hidden=false;document.getElementById('clock-go').onclick=function(){go(true)};var t0=performance.now(),iv=setInterval(function(){if(ok()){clearInterval(iv);go(false)}else if(performance.now()-t0>=c.anywayAfter){document.getElementById('clock-anyway').hidden=false}},2000)})();`;
    return page(
      request,
      200,
      {
        title: config.name,
        body: [
          '<span id="clock-check">確認しています…</span><noscript>このページを使うには JavaScript を有効にしてください。</noscript>',
          '<span id="clock-wait" hidden>この端末の時計が <b id="clock-device"></b> を指しています（正しくは <b id="clock-right"></b>）。時計がずれたまま進めると、時計が直ったときに使えなくなるため、時計が合うのを待っています。合えば、このまま自動で続きます。</span>',
          '<span id="clock-anyway" hidden>※ 時計が合わないまま進めると、時計が直ったときに、もう一度開き直す必要があります。<br><button id="clock-go" type="button">時計が合わないまま進める →</button></span>',
        ],
      },
      {
        title: config.name,
        body: [
          '<span id="clock-check">Checking…</span><noscript>Please enable JavaScript to use this page.</noscript>',
          '<span id="clock-wait" hidden>This device&#39;s clock says <b id="clock-device"></b> (it is <b id="clock-right"></b>). Signed in with its clock that far out, this device would stop working the moment the clock is put right, so this is waiting for the clock. It carries on by itself once the clock is right.</span>',
          '<span id="clock-anyway" hidden>Note: if you go on with the clock as it is, you will need to open it again once the clock is put right.<br><button id="clock-go" type="button">Go on with the clock as it is →</button></span>',
        ],
      },
      [],
      script
    );
  }

  /** Who is this — from the cookie, through m3, cached for up to a minute. */
  async function resolve(ctx: GateContext, secret: string, local: boolean, m3Server: string): Promise<Session> {
    if (local && ctx.env.GATE_DEV_ACCOUNT) return { owner: { id: ctx.env.GATE_DEV_ACCOUNT, label: '#DEV0' } };

    const token = readCookies(ctx.request).get(SESSION_COOKIE);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;

    const t = now();
    const hit = memo.get(token);
    if (hit && hit.exp > t) return { owner: hit.owner };

    // The cache key is an HMAC of the token under a key only this app holds:
    // nobody without the secret can compute it, target it, or read it back.
    const hkey = await hkdf(secret, 'introspect-cache', 'HMAC', ['sign']);
    const keyId = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', hkey, enc.encode(token))));
    const cacheKey = `https://${config.canonicalHost}/_gate/cache/${keyId}`;
    const cache = cacheFor();
    if (cache) {
      const cached = await cache.match(cacheKey).catch(() => undefined);
      if (cached) {
        const v = (await cached.json().catch(() => null)) as { owner?: GateOwner; exp?: number } | null;
        if (v?.owner && typeof v.exp === 'number' && v.exp > t) {
          memo.set(token, { owner: v.owner, exp: v.exp });
          return { owner: v.owner };
        }
      }
    }

    let res: Response;
    try {
      res = await doFetch(`${m3Server}/api/access/introspect`, {
        method: 'POST',
        headers: { authorization: basic(config.clientId, secret), 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
    } catch {
      return 'error';
    }
    if (res.status !== 200) return 'error';
    const body = (await res.json().catch(() => null)) as {
      active?: boolean;
      account_id?: string;
      account_label?: string;
      scopes?: string[];
    } | null;
    if (!body || typeof body.active !== 'boolean') return 'error';
    // Inactive, or active without the right: treated alike, and never cached,
    // so a right granted a moment ago works on the next request.
    if (!body.active || !body.account_id || !(body.scopes ?? []).includes('owner_preview')) return null;

    const owner: GateOwner = { id: body.account_id, label: body.account_label ?? '' };
    const exp = t + INTROSPECT_TTL_MS;
    if (memo.size > 500) memo.clear();
    memo.set(token, { owner, exp });
    if (cache) {
      await cache
        .put(cacheKey, new Response(JSON.stringify({ owner, exp }), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=60' } }))
        .catch(() => {});
    }
    return { owner };
  }

  /**
   * Begin a round trip to m3: a fresh state and verifier, sealed in a cookie of
   * their own. Only reached with the device's clock checked (see the header).
   * `n` counts the restarts the gate has made by itself; `clientTime`, when the
   * clock is right, goes on to m3 so that the trip extends m3's cookie as well.
   */
  async function start(
    request: Request,
    secret: string,
    host: string,
    m3Browser: string,
    callback: string,
    ret: string,
    n: number,
    clientTime: number | null,
    spent: string[] = []
  ): Promise<Response> {
    const cookies: string[] = [...spent];
    // At most MAX_TX transactions in flight per browser: the oldest go first,
    // so repeated launches cannot grow the Cookie header without bound.
    const txs: { name: string; iat: number }[] = [];
    for (const [name, value] of readCookies(request)) {
      if (!name.startsWith(TX_PREFIX) || spent.some((c) => c.startsWith(`${name}=`))) continue;
      const tx = await open(secret, name, host, value);
      txs.push({ name, iat: tx?.iat ?? 0 });
    }
    txs.sort((a, b) => b.iat - a.iat);
    for (const old of txs.slice(MAX_TX - 1)) cookies.push(clear(old.name));

    const tx: Tx = { id: random(6), state: random(32), verifier: random(32), ret, iat: now(), n };
    const name = TX_PREFIX + tx.id;
    cookies.push(cookie(name, await seal(secret, name, host, tx), TX_MAX_AGE));

    const q = new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      redirect_uri: callback,
      state: tx.state,
      code_challenge: await sha256(tx.verifier),
      code_challenge_method: 'S256',
      scope: 'owner_preview',
    });
    if (clientTime !== null) q.set('client_time', String(clientTime));
    return redirect(`${m3Browser}/api/access/authorize?${q}`, cookies);
  }

  /** Back from m3: match the state to a sealed transaction, exchange the code, set the session. */
  async function finish(ctx: GateContext, secret: string, url: URL, m3Browser: string, m3Server: string, callback: string): Promise<Response> {
    const { request } = ctx;
    const state = url.searchParams.get('state') ?? '';
    const cookies = readCookies(request);

    // The transaction this answers, in date or not: one that has run out is
    // still where the owner was going, if the gate starts the trip again.
    let found: { name: string; tx: Tx; fresh: boolean } | null = null;
    for (const [name, value] of cookies) {
      if (!name.startsWith(TX_PREFIX)) continue;
      const tx = await open(secret, name, url.host, value);
      if (tx && tx.state === state) {
        found = { name, tx, fresh: now() - tx.iat <= TX_MAX_AGE * 1000 };
        break;
      }
    }
    const spent = found ? [clear(found.name)] : [];

    if (url.searchParams.get('error') === 'access_denied') return redirect('/_gate/denied', spent);

    // No session cookie until the device's clock is known (see the header). The
    // clock page sets and spends nothing; it comes back here with `t`.
    const clock = clockOf(url);
    if (!clock.go) return clockPage(request, url);

    // When this cannot finish and nobody is signed in here, the gate starts the
    // trip again by itself — once. The usual reason is the clock page: m3's
    // code lives a minute, and a head unit can take longer than that to set its
    // clock. Once, because more could loop. With no transaction at all (a
    // callback this browser did not start, or a second load of one that already
    // finished) it says so instead.
    const fail = async (): Promise<Response> => {
      const s = await resolve(ctx, secret, false, m3Server);
      if (s && s !== 'error') return redirect(found?.tx.ret ?? '/', spent);
      const n = found?.tx.n ?? 0;
      if (found && n < MAX_RESTARTS) {
        return start(request, secret, url.host, m3Browser, callback, found.tx.ret, n + 1, clock.ok ? clock.t : null, spent);
      }
      return retryPage(request, spent);
    };

    const code = url.searchParams.get('code') ?? '';
    if (!found || !found.fresh || !/^[A-Za-z0-9_-]{43}$/.test(code)) return fail();

    let res: Response;
    try {
      res = await doFetch(`${m3Server}/api/access/token`, {
        method: 'POST',
        headers: { authorization: basic(config.clientId, secret), 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'authorization_code', code, code_verifier: found.tx.verifier, redirect_uri: callback }),
      });
    } catch {
      return jsonRes({ error: 'unavailable' }, 503);
    }
    if (res.status === 400 || res.status === 401) return fail();
    if (res.status !== 200) return jsonRes({ error: 'unavailable' }, 503);
    const body = (await res.json().catch(() => null)) as { access_token?: string } | null;
    if (!body?.access_token || !/^[A-Za-z0-9_-]{43}$/.test(body.access_token)) return jsonRes({ error: 'unavailable' }, 503);

    return redirect(found.tx.ret, [
      ...spent,
      cookie(SESSION_COOKIE, body.access_token, SESSION_MAX_AGE),
      cookie(REFRESH_COOKIE, String(now()), SESSION_MAX_AGE),
    ]);
  }

  function retryPage(request: Request, cookies: string[]): Response {
    return page(
      request,
      400,
      {
        title: config.name,
        body: [
          '確認に時間がかかったため、もう一度開き直してください。',
          `<a href="/_gate/start?return=%2F">${esc(config.name)} を開く</a>`,
        ],
      },
      {
        title: config.name,
        body: ['That took too long to confirm. Please open it again.', `<a href="/_gate/start?return=%2F">Open ${esc(config.name)}</a>`],
      },
      cookies
    );
  }

  function denied(request: Request, mode: GateMode): Response {
    // Open, the app itself is for everyone: this account was refused only what needs a sign-in.
    if (mode === 'open') {
      return page(
        request,
        403,
        {
          title: config.name,
          body: [
            'この ACW 版のアプリは、どなたでもお使いいただけます。<a href="/">このまま使う</a>',
            'AI を使える機能は、MOROMI を仕込んだ方にお使いいただいています。',
            '仕込んだ方は、<a href="https://m3.tsunagi.app/restore">この端末で使えるように</a>してから、<a href="/_gate/start?return=%2F">サインイン</a>してください。',
            '<a href="https://m3.tsunagi.app/mesh">MOROMI について</a>',
          ],
        },
        {
          title: config.name,
          body: [
            'This ACW build is open to everyone. <a href="/">Go on using it</a>',
            'The features that work with your AI are for those who have added MOROMI.',
            'If you have added MOROMI, <a href="https://m3.tsunagi.app/restore?lang=en">set this device up</a> and then <a href="/_gate/start?return=%2F">sign in</a>.',
            '<a href="https://m3.tsunagi.app/en/mesh">About MOROMI</a>',
          ],
        }
      );
    }
    return page(
      request,
      403,
      {
        title: config.name,
        body: [
          'この ACW 版は、MOROMI を仕込んだ方と、施工をご依頼いただいたオーナーさんにお使いいただいています。',
          '仕込んだ方は、<a href="https://m3.tsunagi.app/restore">この端末で使えるように</a>してから開き直してください。',
          `施工をご依頼いただいたオーナーさんは、<a href="${CONTACT_JA}">お問い合わせフォーム</a>からお申し出ください。確認できたら、この端末で開けるリンクをお送りします。`,
          '<a href="https://m3.tsunagi.app/mesh">MOROMI について</a>',
        ],
      },
      {
        title: config.name,
        body: [
          'This ACW build is for those who have added MOROMI and for owners whose cars we have worked on.',
          'If you have added MOROMI, <a href="https://m3.tsunagi.app/restore?lang=en">set this device up</a> and open it again.',
          `If we have worked on your car, <a href="${CONTACT_EN}">tell us through the contact form</a> and we will send you a link that opens it on this device.`,
          '<a href="https://m3.tsunagi.app/en/mesh">About MOROMI</a>',
        ],
      }
    );
  }
}

// The enquiry form, opened on its MESH-access topic — where an owner whose car
// was worked on, but who added no MOROMI, asks for access. Copied from
// tsunagi-m3's data/contact.json (the apps cannot import it); the topic text has
// to match the form's choice exactly for the prefill to take.
const CONTACT_JA =
  'https://docs.google.com/forms/d/e/1FAIpQLScBCN0uhg1b78Gjt2aAZmL_06HW5MQedWqlf2YptlmOag_tBg/viewform?usp=pp_url&amp;entry.1292632065=MESH%20%E3%81%AE%E3%82%A2%E3%82%AF%E3%82%BB%E3%82%B9%EF%BC%88%E9%96%8B%E3%81%91%E3%81%AA%E3%81%84%E3%83%BB%E6%96%BD%E5%B7%A5%E3%82%AA%E3%83%BC%E3%83%8A%E3%83%BC%E3%81%95%E3%82%93%E3%81%AE%E3%81%8A%E7%94%B3%E3%81%97%E5%87%BA%EF%BC%89';
const CONTACT_EN =
  'https://docs.google.com/forms/d/e/1FAIpQLSfQe6s3L871-tg6DYGVkCAhN7fmDAVcl4e_uDv9hBQNlvgBtQ/viewform?usp=pp_url&amp;entry.1292632065=MESH%20access%20(can%27t%20open%20it%20on%20this%20device)';

// ── helpers with no state ────────────────────────────────────────────────────

function basic(id: string, secret: string): string {
  return 'Basic ' + btoa(`${id}:${secret}`);
}

/**
 * A place on this site to come back to, or '/'.
 * One leading slash, not two, no backslash, not the gate's own routes — so the
 * value can never name another host, however it is encoded.
 */
export function safeReturn(raw: string | null): string {
  if (!raw || raw.length > 1000) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  try {
    const u = new URL(raw, 'https://gate.invalid');
    if (u.origin !== 'https://gate.invalid' || u.pathname.startsWith('/_gate/')) return '/';
    return u.pathname + u.search;
  } catch {
    return '/';
  }
}

/** A top-level page load — the one kind of request that may be redirected to m3. */
export function isNavigation(req: Request): boolean {
  if (req.method !== 'GET') return false;
  const mode = req.headers.get('sec-fetch-mode');
  if (mode) return mode === 'navigate';
  // Older browsers without Fetch Metadata: a document request asks for HTML.
  return (req.headers.get('accept') ?? '').includes('text/html');
}

/**
 * The Cache-Control a passed response leaves with. Nothing a shared cache may
 * keep: `public` becomes `private`; documents, the service worker and the
 * manifest must be revalidated every time.
 */
export function privateCaching(res: Response, path: string): string {
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('text/html') || path === '/sw.js' || path.endsWith('.webmanifest')) return 'private, no-cache';
  const cc = res.headers.get('cache-control');
  if (!cc) return 'private, no-cache';
  return cc.replace(/\bpublic\b/gi, 'private').replace(/\bs-maxage=\d+\s*,?\s*/gi, '');
}
