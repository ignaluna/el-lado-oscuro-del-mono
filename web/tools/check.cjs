#!/usr/bin/env node
// Local preview + verification harness for artifact/index.html.
//
//   node tools/check.cjs --syntax                     parse-check the inline module script
//   node tools/check.cjs --serve [--csp]              keep a local server running (real YouTube/Spotify embeds)
//   node tools/check.cjs --scenario smoke,form [--viewport desktop|mobile|both] [--csp] [--headed] [--fast]
//   node tools/check.cjs --serve --dist [--host 0.0.0.0]  serve dist/ (own-domain build) with its _headers; with
//                                                       --host 0.0.0.0 phones on the same Wi-Fi can open it
//   node tools/check.cjs --scenario … --dist             run the scenarios on dist/ with its headers (strict CSP)
//   node tools/check.cjs --scenario … --url https://…    run the scenarios against the deployed site
//   In --dist / --url runs any Content-Security-Policy violation of the page fails the run.
//   Sign-ups never reach the band's real sheet from a test: Google's addresses are answered by a mock sheet. The one
//   exception writes a single row on purpose:
//     node tools/check.cjs --scenario leadslive --url https://… --real-leads --lead-name "PRUEBA …" --lead-email …
//
// The page is served inside the same skeleton claude.ai adds at publish time. `--csp` adds an
// Artifact-like Content-Security-Policy header (third-party frames blocked) to exercise link mode.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ARTIFACT = path.join(ROOT, 'artifact', 'index.html');
const DIST = path.join(ROOT, 'dist');
const SHOTS = path.join(ROOT, 'shots');
const PLAYWRIGHT = 'playwright'; // the repo's devDependency (npm install at the repo root)

// PLATFORMS in src/00-base.html: while Spotify is hidden the scenarios that need it say so and skip it (YouTube coverage stays).
const SPOTIFY_ON = /const PLATFORMS = \[[^\]]*'spotify'/.test(fs.readFileSync(path.join(ROOT, 'src', '00-base.html'), 'utf8'));
const PROVIDERS = SPOTIFY_ON ? ['youtube', 'spotify'] : ['youtube'];
const PROVIDERS_ARG = () => opt('providers', PROVIDERS.join(',')).split(',').filter((x) => PROVIDERS.includes(x));
const skipSpotify = (log, what) => { log(`SKIPPED ${what}: Spotify is hidden (PLATFORMS in src/00-base.html); add 'spotify' there to run it`); };

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const SKELETON_OPEN =
  '<!doctype html><html><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' +
  '<style>:root{color-scheme:light;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}' +
  'body{margin:0;font:14px/1.4 system-ui,sans-serif;background:#fafaf7}img{max-width:100%}[hidden]{display:none!important}</style>' +
  '</head><body>';
const SKELETON_CLOSE = '</body></html>';
const ARTIFACT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://cdn.tailwindcss.com https://code.jquery.com",
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com data:',
  'img-src data: blob:',
  'media-src data: blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  'worker-src blob:',
].join('; ');

function syntaxCheck() {
  const html = fs.readFileSync(ARTIFACT, 'utf8');
  const blocks = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  if (!blocks.length) throw new Error('No <script type="module"> block found');
  const tmp = path.join(__dirname, '.syntax-check.mjs');
  fs.writeFileSync(tmp, blocks.sort((a, b) => b.length - a.length)[0]);
  const r = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8' });
  fs.unlinkSync(tmp);
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  const lines = html.split('\n').length;
  console.log(`syntax OK — ${lines} lines, ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`);
}

/** Headers that dist/_headers assigns to a path (Netlify / Cloudflare Pages format: "/*" and exact paths). */
function distHeaders(urlPath) {
  const out = {};
  let on = false;
  for (const line of fs.readFileSync(path.join(DIST, '_headers'), 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { const pat = line.trim(); on = pat === '/*' || pat === urlPath; continue; }
    if (on) { const i = line.indexOf(':'); out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
  }
  return out;
}
/** The page's early entrance (FRIENDS.path in src/00-base.html): /amigxs serves the same page. */
const FRIENDS_PATH = (/const FRIENDS = \{\s*path: "([a-z0-9-]+)"/.exec(fs.readFileSync(path.join(ROOT, 'src', '00-base.html'), 'utf8')) || [])[1];
/** The file a 200 rewrite in dist/_redirects serves for a path (Netlify matches with or without a trailing slash). */
function distRewrite(urlPath) {
  const file = path.join(DIST, '_redirects');
  if (!fs.existsSync(file)) return null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const [from, to, status] = line.trim().split(/\s+/);
    if (from && !from.startsWith('#') && status === '200' && from.replace(/\/$/, '') === urlPath.replace(/\/$/, '')) return to.replace(/^\//, '');
  }
  return null;
}
/** Netlify's own toolbar, which Netlify injects into deploy previews only (never on the published site): not the page's CSP problem. */
const previewToolbar = (v) => !/app\.netlify\.com/.test(v);
const TYPES = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.js': 'text/javascript', '.png': 'image/png', '.webp': 'image/webp' };

/**
 * Metricool, answered locally: be.js behaves like the real one (beTracker.t() reports with an image pixel) and also
 * records when it ran; the pixel is a 1×1 GIF. Every request is kept in `hits`. The browser still applies the page's
 * CSP before a request gets here, so a blocked script or pixel never shows up in `hits`.
 */
const METRICOOL_HASH = (/const METRICOOL_HASH = '([0-9a-f]+)'/.exec(fs.readFileSync(path.join(__dirname, 'build.cjs'), 'utf8')) || [])[1];
const TrackerMock = {
  hits: [],
  BE_JS: 'window.__trackerAt = performance.now(); window.beTracker = { t(a) { a = a || {}; a.u = location.href; a.bw = innerWidth; a.bh = innerHeight; ' +
    'const q = Object.keys(a).map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(a[k])).join("&"); ' +
    'const src = "https://tracker.metricool.com/c3po.jpg?" + q; window.__trackerPixel = src; new Image().src = src; } };',
  GIF: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
  fulfill(route) {
    const u = route.request().url();
    this.hits.push(u);
    if (/\/resources\/be\.js$/.test(u)) return route.fulfill({ status: 200, contentType: 'text/javascript', body: this.BE_JS });
    return route.fulfill({ status: 200, contentType: 'image/gif', body: this.GIF });
  },
};

/**
 * The band's sign-up sheet, on another port like Google's:the real Apps Script (tools/leads/Code.gs) on an
 * in-memory sheet. Like Apps Script it answers a POST with a redirect to the JSON, answers no CORS preflight, and
 * can be made busy (`busy` answers before a success) or unreachable (`down`). Pages opened with ?leads=mock use it.
 */
const LeadsMock = {
  server: null, url: '', sim: null, busy: 0, down: false, requests: [], preflights: 0, answers: [],
  async start() {
    if (!this.server) {
      this.server = http.createServer((req, res) => this.handle(req, res));
      await new Promise((r) => this.server.listen(0, '127.0.0.1', r));
      this.url = `http://127.0.0.1:${this.server.address().port}/exec`;
    }
    this.reset();
    return this;
  },
  reset() { this.sim = require('./leads/sheet-sim.cjs').loadScript(); this.busy = 0; this.down = false; this.requests = []; this.preflights = 0; this.answers = []; },
  rows() { return this.sim.rows(); },
  /** Answers a request a page made to Google's addresses (the real sheet never receives test sign-ups). */
  async fulfill(route) {
    if (!this.sim) this.reset();
    const req = route.request();
    if (req.method() !== 'POST') return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: this.sim.ctx.doGet().body });
    const body = req.postData() || '';
    this.requests.push({ type: req.headers()['content-type'] || '', body, intercepted: true });
    if (this.down) return route.abort('failed');
    let answer;
    if (this.busy > 0) { this.busy--; answer = JSON.stringify({ ok: false, error: 'busy' }); } else answer = this.sim.postRaw(body).body;
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: answer });
  },
  handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const send = (code, body, extra = {}) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', ...extra }); res.end(body); };
    if (req.method === 'OPTIONS') { this.preflights++; res.writeHead(405); return res.end(); }
    const echo = /^\/echo\/(\d+)$/.exec(u.pathname);
    if (echo) return send(200, this.answers[Number(echo[1])] || '{}');
    if (u.pathname !== '/exec') return send(404, '{}');
    if (req.method === 'GET') return send(200, this.sim.ctx.doGet().body);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      this.requests.push({ type: req.headers['content-type'] || '', body });
      if (this.down) { req.socket.destroy(); return; }
      let answer;
      if (this.busy > 0) { this.busy--; answer = JSON.stringify({ ok: false, error: 'busy' }); } else answer = this.sim.postRaw(body).body;
      this.answers.push(answer);
      send(302, '', { location: `/echo/${this.answers.length - 1}` });
    });
  },
};

function startServer(port, csp, dist, host = '127.0.0.1') {
  const server = http.createServer((req, res) => {
    if (dist) {
      const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const rel = p === '/' ? 'index.html' : distRewrite(p) || p.slice(1);
      const file = path.join(DIST, rel);
      if (rel.includes('..') || rel.startsWith('_') || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', ...distHeaders(p) });
      return res.end(fs.readFileSync(file));
    }
    const gal = /^\/galeria\/([\w.-]+\.(jpe?g|png|webp))$/.exec(req.url.split('?')[0]); // the gallery photos, as the build publishes them
    if (gal && fs.existsSync(path.join(ROOT, 'assets', 'galeria', gal[1]))) {
      res.writeHead(200, { 'content-type': TYPES[path.extname(gal[1])] || 'image/jpeg', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(path.join(ROOT, 'assets', 'galeria', gal[1])));
    }
    const at = req.url.split(/[?#]/)[0];
    if (at !== '/' && at.replace(/\/$/, '') !== '/' + FRIENDS_PATH) { // the page, also at the early entrance (/amigxs)
      res.writeHead(404);
      return res.end();
    }
    const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
    if (csp) headers['content-security-policy'] = ARTIFACT_CSP;
    res.writeHead(200, headers);
    let page = fs.readFileSync(ARTIFACT, 'utf8');
    if (/[?&]leads=mock\b/.test(req.url) && LeadsMock.url) page = page.replace(/const LEAD_ENDPOINT = (null|"[^"]*");/, `const LEAD_ENDPOINT = ${JSON.stringify(LeadsMock.url)};`);
    else if (/[?&]leads=none\b/.test(req.url)) page = page.replace(/const LEAD_ENDPOINT = (null|"[^"]*");/, 'const LEAD_ENDPOINT = null;'); // the device-only days
    res.end(SKELETON_OPEN + page + SKELETON_CLOSE);
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (p, fn, arg) => p.evaluate(fn, arg);
const waitPhase = (p, phase, timeout = 30000) =>
  p.waitForFunction((ph) => window.__eldom && window.__eldom.state().phase === ph, phase, { timeout });
const waitFloor = (p, n, timeout = 40000) =>
  p.waitForFunction(
    (f) => window.__eldom && window.__eldom.state().phase === 'floor' && window.__eldom.state().floor === f,
    n,
    { timeout },
  );
const state = (p) => ev(p, () => window.__eldom.state());
/**
 * A hotspot is shown while any part of it is on screen, so `isVisible()` does not say a click can land: on a phone's narrow view a turn that
 * stops as soon as the hotspot is visible can leave its centre past the edge, or under the player or a button, and Playwright then waits 8 s for a
 * click that cannot land (the recurring mobile-only click timeouts of the room checks). hotPoint is the centre of the first hotspot with that
 * label that is inside the viewport with nothing over it (or null): the turn helpers turn until there is one, and clickHot clicks that point.
 */
const hotPoint = (p, prefix) => ev(p, (l) => {
  for (const b of document.querySelectorAll('.hot')) {
    if (b.hidden || !(b.getAttribute('aria-label') || '').startsWith(l)) continue;
    const r = b.getBoundingClientRect();
    // the centre first; if something (the corner player, a button) covers it, any other point of the hotspot that is on screen and free: the visible part of a hotspot is tappable
    for (const [u, v] of [[0.5, 0.5], [0.5, 0.25], [0.5, 0.75], [0.25, 0.5], [0.75, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75], [0.5, 0.1], [0.5, 0.9], [0.5, 0.4], [0.5, 0.6]]) {
      const x = r.x + r.width * u, y = r.y + r.height * v;
      if (x < 8 || y < 8 || x > innerWidth - 8 || y > innerHeight - 8) continue;
      const top = document.elementFromPoint(x, y);
      if (top === b || b.contains(top)) return [x, y];
    }
  }
  return null;
}, prefix);
/**
 * Waits for the page to draw two frames. The game moves the camera and places the hotspots once per frame (`frame()` in 60-director.js, with `dt`
 * capped at 0.1 s), so what the DOM shows is the last frame's, and a frame under load (a release build on a phone-sized view in software GL) can
 * take far longer than a key press.
 */
const frames = (p) => ev(p, () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
/** Waits until the camera has stopped (a close look or a walk takes over a second to settle) and the page has drawn it, so the hotspots shown are the ones where the camera ended. */
const camRest = async (p) => {
  let last = null;
  for (let n = 0; n < 30; n++) {
    await frames(p);
    const c = (await state(p)).cam, key = [c.x, c.y, c.z, c.yaw, c.pitch, c.fov].map((v) => v.toFixed(3)).join();
    if (key === last) return;
    last = key; await wait(120);
  }
};
/**
 * Turns (the way a visitor does, with the keys) until a click can land on the hotspot: a sweep to the left in steps while it is not on screen, and a
 * small nudge toward it once it shows half past an edge, so a phone's narrow view never leaves it stuck at the border.
 * Root cause of the old intermittent "no click can land" misses of the release mobile runs: the sweep was forty wall-clock pulses of 70 to 170 ms, but the
 * camera turns once per frame, so under load a pulse that starts and ends between two frames turns nothing, and a slow frame turns at most 1.9 x 0.1 rad;
 * forty pulses could then fall short of a full turn and never reach a shard or a spinner behind the visitor. Now a step holds the key until the camera
 * has really turned (measured on the camera's yaw), the sweep ends after two full turns, and a hotspot is accepted only after the camera has rested and
 * the page has drawn it (so it is where a click will find it).
 */
const turnTo = async (p, label) => {
  const W = p.viewportSize().width, t0 = Date.now();
  let swept = 0;
  while (swept < 4 * Math.PI && Date.now() - t0 < 120000) {
    if (await hotPoint(p, label)) { await camRest(p); if (await hotPoint(p, label)) return; continue; }
    const x = await ev(p, (l) => { const b = [...document.querySelectorAll('.hot')].find((h) => !h.hidden && (h.getAttribute('aria-label') || '').startsWith(l)); if (!b) return null; const r = b.getBoundingClientRect(); return r.x + r.width / 2; }, label);
    const key = x !== null && x > W - 8 ? 'e' : 'q', want = x === null ? 0.3 : 0.07, y0 = (await state(p)).cam.yaw;
    let turned = 0;
    await p.keyboard.down(key);
    for (let n = 0; n < 40 && turned < want; n++) { await frames(p); turned = Math.abs((await state(p)).cam.yaw - y0); }
    await p.keyboard.up(key);
    swept += turned; await camRest(p);
  }
};
const clickHot = async (p, label) => {
  const t0 = Date.now();
  for (let again = false; ;) {
    const pt = await hotPoint(p, label); if (pt) { await p.mouse.click(pt[0], pt[1]); return; }
    if (!again && Date.now() - t0 > 3000) { again = true; await turnTo(p, label); continue; } // (it moved off screen: look for it again, once)
    if (Date.now() - t0 > 8000) break;
    await wait(150);
  }
  const why = await ev(p, (l) => [...document.querySelectorAll('.hot')].filter((b) => !b.hidden && (b.getAttribute('aria-label') || '').startsWith(l)).map((b) => { const r = b.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { rect: [r.x, r.y, r.width, r.height].map(Math.round), view: [innerWidth, innerHeight], covered: top && top !== b && !b.contains(top) ? top.id || top.className || top.tagName : null }; }), label);
  throw new Error(`no click can land on "${label}" (turned and waited): ${JSON.stringify(why)}`);
};
// The YouTube-only visit (Spotify hidden): no platform question, no Spotify text or control a visitor could see or reach.
// Rendered text only (innerText skips what is hidden), names of visible controls, and the question's own elements.
const youtubeOnlyIssues = (p) => ev(p, () => {
  const out = [];
  const vis = (e) => !!e && !e.hidden && e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const text = document.body.innerText || '';
  if (/spotify/i.test(text)) out.push('visible text mentions Spotify: ' + (text.match(/.{0,30}spotify.{0,30}/i) || [''])[0].replace(/\s+/g, ' '));
  for (const e of document.querySelectorAll('[aria-label],[title],a[href],iframe')) {
    if (!vis(e)) continue;
    const v = [e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('href'), e.getAttribute('src')].filter(Boolean).join(' ');
    if (/spotify/i.test(v)) out.push('visible control names Spotify: ' + v.slice(0, 80));
  }
  for (const id of ['question', 'spn', 'g-spotify', 'q-spotify']) if (vis(document.getElementById(id))) out.push('#' + id + ' is visible');
  if (vis(document.getElementById('gate-ask'))) out.push('the gate asks where to travel');
  if ([...document.querySelectorAll('h2,p')].some((e) => vis(e) && /D[ÓO]NDE QUER[ÉE]S (ESCUCHAR|VIAJAR)/i.test(e.textContent))) out.push('a platform question is visible');
  if (window.__eldom.state().platform !== 'youtube') out.push('platform is ' + window.__eldom.state().platform);
  return out;
});
// GALLERY.enabled in 00-base.html: the gallery scenarios (and the gallery steps of the others) only run while the floor is open
const galleryOn = (p) => ev(p, () => window.__eldom.config().gallery.enabled);
// Official players only: a host may add frames of its own (Netlify's badge on free sites is an empty iframe).
const PLAYER_FRAMES = 'iframe[src*="youtube.com"], iframe[src*="youtube-nocookie.com"], iframe[src*="open.spotify.com"]';
const iframeCount = (p) => ev(p, (sel) => document.querySelectorAll(sel).length, PLAYER_FRAMES);

async function clickSubmit(p) {
  const sel = (await p.$('#lead-submit')) ? '#lead-submit' : '#lead-form button[type=submit]';
  await p.click(sel);
}


/**
 * Plays floor 1's room (En una) with real clicks (hotspots, the plate's buttons, Escape): code from the visor, the clock from the cup,
 * the mirror. `thorough` adds the wrong tries, the hint ladder and the interrupted look. Returns the room's state at the end.
 */
async function playEnUna(p, { check, shot, thorough = false }) {
  const rmState = async () => (await state(p)).room;
  const until = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await rmState(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(150); } };
  const act = (name) => p.locator(`#rm-acts [data-act="${name}"]`).first();
  const hot = (label) => p.locator(`.hot[aria-label^="${label}"]`).first();
  /** A tap on a hotspot; on a phone the figure may be around the corner: turn (E), like a visitor. */
  const tapHot = async (label) => {
    await turnTo(p, label);
    await clickHot(p, label);
  };
  const toWide = async () => { while ((await rmState()).view !== 'wide') { await p.keyboard.press('Escape'); await wait(1300); } };
  const code = [1, 0, 1, 1, 0, 0, 1, 0];
  let s = await rmState();
  check(s.here && s.view === 'wide' && s.stage === 0, `the room: standing in it, stage ${s.stage}`);

  // 1. the screen asks for a code
  await tapHot('La pantalla de la máquina'); s = await until((x) => x.view === 'screen' && x.panel); await wait(900);
  check(s.view === 'screen' && /ASTERISCO/.test(s.title) && s.acts.filter((a) => /^spoke-/.test(a.act)).length === 8 && s.acts.some((a) => a.act === 'probar'), `the screen: eight spokes and PROBAR ("${s.title}")`);
  if (thorough) {
    await shot('room-02-screen');
    await act('probar').click(); await wait(300); s = await rmState();
    check(s.tries === 1 && /El algoritmo ya está escrito/.test(s.status) && s.stage === 0, `a wrong code: gentle feedback, the lock stays ("${s.status}")`);
    await act('spoke-3').click(); await act('spoke-4').click(); await act('probar').click(); await wait(300); s = await rmState();
    check(s.tries === 2 && s.spokes === '00000000' && s.visual.spokes === '00000000', 'a wrong code puts that lock\'s spokes out again (nothing else is lost)');
    // the hint ladder: three tiers, the last one gives the code
    await p.locator('#rm-hint').click(); await wait(200); s = await rmState(); const h1 = s.status;
    check(h1.length > 20 && s.more, `hint 1 of this stage: "${h1}"`);
    await p.locator('#rm-more').click(); await wait(200); const h2 = (await rmState()).status;
    await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(h2 !== h1 && s.status.includes(code.join(' ')) && !s.more && s.hints === 3, `hint 3 gives the whole answer ("${s.status}") and there is no fourth`);
  }
  await toWide();

  // 2. look through the visor: the dots line up
  await tapHot('El que mira'); s = await until((x) => x.view === 'visor'); await wait(900);
  check(s.view === 'visor' && s.acts.some((a) => a.act === 'mirar-visor'), 'the visor: "MIRAR POR SU VISOR" is offered');
  await act('mirar-visor').click(); s = await until((x) => x.view === 'through'); await wait(2400); s = await rmState();
  check(s.view === 'through' && s.status.includes(code.join(' ')) && s.align !== null && s.align < 0.02, `through the visor: "${s.status}" — the code dots sit within ${(s.align * 100).toFixed(2)}% of the ring (real perspective)`);
  if (thorough) await shot('room-03-visor');
  await p.keyboard.press('Escape'); s = await until((x) => x.view === 'visor'); await wait(1300); s = await rmState();
  check(s.view === 'visor' && s.visual.through < 0.05, 'Escape leaves the visor: the dots scatter again');
  await toWide();

  // 3. the cup, turned over, says 11:11
  await tapHot('Una taza de café'); s = await until((x) => x.view === 'cup'); await wait(900);
  await act('taza').click(); await wait(1300); s = await rmState();
  check(s.cupTurned && /11:11/.test(s.status) && s.visual.cup > 0.95, `the cup, turned over: "${s.status}"`);
  if (thorough) await shot('room-04-cup');
  await toWide();

  // 4. the code: spokes lit where there is a 1, then PROBAR
  await tapHot('La pantalla de la máquina'); s = await until((x) => x.view === 'screen' && x.panel); await wait(900);
  for (let i = 0; i < 8; i++) if (code[i]) await act('spoke-' + i).click();
  s = await rmState();
  check(s.spokes === code.join('') && s.visual.spokes === code.join(''), `the spokes are set to ${s.spokes}`);
  if (thorough) await shot('room-05-code');
  await act('probar').click(); s = await until((x) => x.stage === 1 && !x.busy); await wait(500); s = await rmState();
  check(s.stage === 1 && s.visual.mode === 'clock' && s.acts.some((a) => a.act === 'wheel-0'), `the code opens the screen: a stopped clock (${s.clock})`);

  // 5. the clock: a wrong hour first, then 11:11
  if (thorough) {
    await act('hora').click(); await wait(300); s = await rmState();
    check(s.stage === 1 && s.tries >= 3 && /Esa no es la hora/.test(s.status) && s.clock === '0347', `a wrong hour: gentle feedback, the clock goes back ("${s.status}")`);
  }
  const limits = [10, 10, 6, 10];
  for (let i = 0; i < 4; i++) { s = await rmState(); const n = (1 - Number(s.clock[i]) + limits[i]) % limits[i]; for (let k = 0; k < n; k++) await act('wheel-' + i).click(); }
  s = await rmState();
  check(s.clock === '1111' && s.visual.clock === '1111', 'the wheels read 11:11');
  if (thorough) await shot('room-06-clock');
  await act('hora').click(); await wait(600); s = await rmState();
  check(s.busy || s.visual.shut > 0, 'PONER EN HORA at 11:11: the machine starts to stop');
  s = await until((x) => x.stage === 2 && !x.busy, 20000); await wait(600); s = await rmState();
  check(s.stage === 2 && s.visual.shut > 0.98 && s.visual.mode === 'dark' && s.visual.mono > 0.98, 'the machine stopped: data, sparks and hands still, the screen dark, the mono in the glass');
  if (thorough) await shot('room-07-mirror');

  // 6. the mirror: a slow look (one tap starts it, any other tap interrupts it)
  check(s.acts.some((a) => a.act === 'mirar'), 'MIRARLO DE NUEVO is offered');
  if (thorough) {
    await act('mirar').click(); await wait(900); s = await rmState();
    check(s.acts.find((a) => a.act === 'mirar').pressed === 'true', 'one tap starts the count (no holding the finger down)');
    await p.locator('#rm-back').click(); await wait(1500); s = await rmState();
    check(!s.done && s.view === 'wide', 'any other tap interrupts it: nothing is solved');
    await tapHot('La pantalla de la máquina'); await until((x) => x.view === 'screen' && x.panel); await wait(900);
  }
  await act('mirar').click();
  await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 15000 });
  return rmState();
}


/**
 * Plays floor 2's room (the system) with real clicks: the hole and its gauge, the circuit that gives the order, the four feeds cut in
 * that order (a wrong order reopens everything), the silence and three breaths. `thorough` adds the wrong orders and the hint ladder.
 */
async function playSistema(p, { check, shot, thorough = false }) {
  const rmState = async () => (await state(p)).room;
  const until = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await rmState(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(150); } };
  const act = (name) => p.locator(`#rm-acts [data-act="${name}"]`).first();
  const hot = (label) => p.locator(`.hot[aria-label^="${label}"]`).first();
  const tapHot = async (label) => {
    await turnTo(p, label);
    await clickHot(p, label);
  };
  const toWide = async () => { while ((await rmState()).view !== 'wide') { await p.keyboard.press('Escape'); await wait(1300); } };
  const LABEL = { sustancias: 'Cápsulas', amor: 'Una nube', plata: 'Un edificio', exito: 'Un cohete' };
  const order = ['sustancias', 'amor', 'plata', 'exito'];
  /** Looks at a feed and presses its button; waits for the city to answer. */
  const cutFeed = async (id) => {
    await tapHot(LABEL[id]); let s = await until((x) => x.view === id && x.panel); await wait(900);
    check(s.acts.some((a) => a.act === 'cortar-' + id), `${id}: its look offers the cut ("${s.title}")`);
    await act('cortar-' + id).click(); await wait(400); s = await until((x) => !x.busy, 12000); await wait(300);
    return rmState();
  };
  let s = await rmState();
  check(s.here && s.view === 'wide' && s.stage === 0 && s.cuts === '', `the room: standing in it, stage ${s.stage}`);

  // 1. the hole: everything drains into it and its gauge never moves
  await tapHot('El hueco'); s = await until((x) => x.view === 'hole' && x.panel); await wait(900);
  check(s.view === 'hole' && /LLENO: 0 %/.test(s.title) && /no se mueve/.test(s.status) && s.acts.some((a) => a.act === 'mas'), `the hole: "${s.title}" — ${s.status}`);
  if (thorough) await shot('room2-02-hole');
  await act('mas').click(); s = await until((x) => x.visual.v.surge > 0.05, 5000); // (a poll: the surge is an animated value)
  check(/La aguja tiembla y vuelve a cero/.test(s.status) && s.visual.v.surge > 0.05, `pouring more: "${s.status}" (the flow surges, the gauge stays at zero)`);
  s = await until((x) => !x.busy && x.visual.v.surge < 0.02, 8000);
  check(s.stage === 0 && s.cuts === '', 'pouring more changes nothing: still nothing cut');
  await toWide();

  if (thorough) {
    // a wrong order: cut one in the right place, then another out of turn: the system opens everything again
    await tapHot(LABEL.plata); s = await until((x) => x.view === 'plata' && x.panel); await wait(900);
    await act('cortar-plata').click(); await wait(500); s = await rmState();
    check(s.tries === 1 && s.cuts === '' && /El sistema vuelve a abrir todo/.test(s.status), `a wrong order: "${s.status}"`);
    await toWide();
    s = await cutFeed('sustancias');
    check(s.cuts === 'sustancias' && s.visual.v.cut[3] > 0.98, 'the first of the wire (sustancias) stays cut: the chimney is out');
    await toWide();
    s = await cutFeed('exito'); await wait(1400); s = await rmState();
    check(s.cuts === '' && s.tries === 2 && s.visual.v.cut.every((x) => x < 0.05) && /abrir todo/.test(s.status), 'an out-of-turn cut reopens everything that was cut (the chimney smokes again)');
    await toWide();
    // the hint ladder: three tiers, the last gives the order
    await p.locator('#rm-hint').click(); await wait(200); s = await rmState(); const h1 = s.status;
    check(h1.length > 20 && s.more && /LLENO: 0 %/.test(h1), `hint 1 of this stage: "${h1}"`);
    await p.locator('#rm-more').click(); await wait(200); const h2 = (await rmState()).status;
    await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(h2 !== h1 && /sustancias, amor, plata, éxito/.test(s.status) && !s.more && s.hints === 3, `hint 3 gives the whole answer ("${s.status}") and there is no fourth`);
    await p.locator('#rm-close').click(); await wait(300);
  }

  // 2. the circuit: a single wire, four entries, in this order; the order is announced
  await tapHot('Un laberinto'); s = await until((x) => x.view === 'circuit' && x.panel); await wait(900);
  check(s.view === 'circuit' && /sustancias, después amor, después plata y por último éxito/.test(s.status) && s.seen && s.stage === 1, `the circuit announces the order: "${s.status}"`);
  if (thorough) await shot('room2-03-circuit');
  await act('seguir').click(); await wait(300); s = await rmState();
  check(/1, sustancias\. 2, amor\. 3, plata\. 4, éxito\./.test(s.status), `following the wire: "${s.status}"`);
  await p.keyboard.press('Escape'); await until((x) => x.view === 'wide'); await wait(1300);

  // 3. the four feeds, in the wire's order
  for (let i = 0; i < 4; i++) {
    const id = order[i];
    s = await cutFeed(id);
    check(s.cuts === order.slice(0, i + 1).join(',') && s.visual.v.cut[['plata', 'exito', 'amor', 'sustancias'].indexOf(id)] > 0.98, `${i + 1}. ${id} cut: "${s.status}"`);
    if (thorough && id === 'plata') await shot('room2-04-plata');
    if (i < 3) await toWide();
  }
  s = await until((x) => x.visual.v.quiet > 0.98 && !x.busy, 12000);
  check(s.stage === 2 && s.cuts === order.join(',') && /Todo en silencio/.test(s.status), `all four cut: the city goes quiet ("${s.status}")`);
  if (thorough) await shot('room2-05-quiet');
  await toWide();

  // 4. the silence: three breaths, at one's own pace
  await tapHot('El hueco'); s = await until((x) => x.view === 'hole' && x.panel); await wait(900);
  check(/EN SILENCIO/.test(s.title) && s.acts.some((a) => a.act === 'inhalar') && !s.acts.some((a) => a.act === 'mas'), `the hole in silence offers INHALAR ("${s.title}")`);
  if (thorough) await shot('room2-06-breath');
  for (let i = 0; i < 3; i++) {
    await act('inhalar').click(); await wait(i === 0 ? 2200 : 300); s = await rmState();
    if (i === 0) check(s.visual.v.breath > 0.9 && s.acts.some((a) => a.act === 'exhalar') && !s.acts.some((a) => a.act === 'inhalar'), 'INHALAR opens the hole and offers EXHALAR (each press is one slow half, no timing)');
    await act('exhalar').click(); await wait(300); s = await rmState();
    if (i === 0) check(s.breaths === 1 && /En el silencio del aire/.test(s.status), `the first breath: "${s.status}"`);
  }
  await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 15000 });
  return rmState();
}

/**
 * Plays floor 3's room (the scream) with real clicks: the three signs of the body (heat, tension, the word), the slow swallow, the
 * shards on the water (turning and walking to find them), and a shard into each crossed-out tooth. `thorough` adds saved states that
 * must be rejected, the wrong orders, the hint ladder of every stage, an interrupted swallow, a break (one more ✗ and one more shard),
 * a reload in the middle. Returns the room's state at the end.
 */
async function playGrito(p, { check, shot, thorough = false }) {
  const FLOOR = 3, KEY = 'eldom.room.el-lado-oscuro-del-mono.v1';
  const rmState = async () => (await state(p)).room;
  const until = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await rmState(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(150); } };
  const act = (name) => p.locator(`#rm-acts [data-act="${name}"]`).first();
  const hot = (label) => p.locator(`.hot:not([hidden])[aria-label^="${label}"]`).first();
  /** Turns (to the left, in steps) until the hotspot is on screen: what a visitor does to look around. */
  const seeHot = (label) => turnTo(p, label);
  const tapHot = async (label) => { await seeHot(label); await clickHot(p, label); };
  const toWide = async () => { while ((await rmState()).view !== 'wide') { await p.keyboard.press('Escape'); await wait(1300); } };
  const reload = async () => {
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
    await ev(p, () => window.__eldom.dev.released()); await ev(p, (f) => window.__eldom.dev.arrive(f), FLOOR); await waitFloor(p, FLOOR); await wait(2600);
  };
  const SIGN = { calor: ['Salpicaduras', 'tinta'], tension: ['El pelo', 'pelo'], palabra: ['Una firma', 'firma'] };
  /** Looks at a sign and presses its button. */
  const sense = async (id) => { await tapHot(SIGN[id][0]); await until((x) => x.view === SIGN[id][1] && x.panel); await wait(900); await act('sentir-' + id).click(); await wait(300); return rmState(); };
  /** The three tiers of a hint: each one different, the last gives the solution. Returns the first tier. */
  const hintLadder = async (stage, rx, msg) => {
    await p.locator('#rm-hint').click(); await wait(200); let s = await rmState(); const h1 = s.status;
    check(h1.length > 20 && s.more && s.stage === stage, `${msg}: hint 1 "${h1}"`);
    await p.locator('#rm-more').click(); await wait(200); const h2 = (await rmState()).status;
    await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(h2 !== h1 && s.status !== h2 && rx.test(s.status) && !s.more, `${msg}: hint 3 gives the whole answer ("${s.status}") and there is no fourth`);
    if (await p.locator('#rm-close').isVisible()) { await p.locator('#rm-close').click(); await wait(300); }
    return h1;
  };
  let s = await rmState();

  if (thorough) {
    // a saved state that makes no sense is rejected and a valid prefix is kept (each case starts from the room's own fresh state)
    const plant = async (raw) => { await ev(p, ([k, r]) => localStorage.setItem(k, typeof r === 'string' ? r : JSON.stringify(r)), [KEY, raw]); await reload(); return rmState(); };
    s = await plant({ v: 1, stage: 3, noticed: ['palabra', 'calor', 'calor'], swallowed: true, breaks: 99, taken: [0, 0, 77], fixed: 9, done: true });
    check(!s.done && s.stage === 0 && s.noticed === '' && !s.swallowed && s.taken === '' && s.fixed === 0 && s.breaks === 0, `corrupted state (signs out of order, 99 breaks, repeated shards): rejected, a fresh room (${JSON.stringify(s.saved)})`);
    s = await plant({ v: 1, noticed: ['calor', 'tension', 'tension', 'palabra'], swallowed: true, breaks: 1.5, taken: [0], fixed: 1, done: true });
    check(!s.done && s.noticed === 'calor,tension' && !s.swallowed && s.fixed === 0, `a repeated sign stops the saved order: only the valid prefix is kept ("${s.noticed}")`);
    s = await plant({ v: 1, noticed: ['calor', 'tension', 'palabra'], swallowed: true, breaks: 2, taken: [0, 1, 1, 9, 2], fixed: 4, done: true });
    check(!s.done && s.swallowed && s.need === 5 && s.taken === '0,1,2' && s.fixed === 0 && s.stage === 2, `saved shards: repeats and out-of-range ones are dropped, more teeth mended than shards taken is refused, "done" without every tooth mended is refused (taken ${s.taken}, fixed ${s.fixed})`);
    for (const breaks of [99, -1, 'x']) { // three valid signs, then a break count that makes no sense: what follows it says nothing and is dropped
      s = await plant({ v: 1, noticed: ['calor', 'tension', 'palabra'], swallowed: true, breaks, taken: [0, 1, 2], fixed: 3, done: true });
      check(!s.done && s.noticed === 'calor,tension,palabra' && !s.swallowed && s.taken === '' && s.fixed === 0 && s.breaks === 0 && s.need === 3 && s.stage === 1, `three valid signs and ${JSON.stringify(breaks)} breaks: the signs stay, the swallow, the shards and the repairs that follow are dropped (${JSON.stringify(s.saved)})`);
    }
    s = await plant('esto no es json{');
    check(!s.done && s.stage === 0 && s.noticed === '', 'an unreadable saved state: a fresh room');
    // touching the tag again and again: one more ✗ and one more shard each time, up to the eight teeth there are; after that nothing changes
    s = await plant({ v: 1, noticed: ['calor', 'tension', 'palabra'], swallowed: false, breaks: 4 });
    check(s.stage === 1 && s.breaks === 4 && s.need === 7, `a tag half out with 4 breaks is kept (${s.need} teeth with an ✗)`);
    await tapHot('Una firma'); await until((x) => x.view === 'firma' && x.panel); await wait(900);
    for (let i = 0; i < 4; i++) {
      await act('tocar').click(); s = await until((x) => !x.busy, 8000); await wait(200);
      if (i === 0) check(s.breaks === 5 && s.need === 8 && s.visual.v.x.filter((x) => x === 1).length === 8 && s.visual.v.shard.filter((x) => x === 1).length === 8, `the last tooth breaks: ${s.need} with an ✗ and ${s.visual.v.shard.filter((x) => x === 1).length} shards (every spot there is)`);
    }
    check(s.breaks === 5 && s.need === 8 && s.tries === 4 && s.saved.breaks === 5 && s.visual.v.x.filter((x) => x === 1).length === 8 && s.visual.v.shard.filter((x) => x === 1).length === 8 && /Ya no queda diente sano/.test(s.status), `touching it three more times changes nothing: still ${s.need} teeth, ${s.visual.v.shard.filter((x) => x === 1).length} shards ("${s.status}")`);
    await ev(p, () => window.__eldom.dev.roomReset()); await wait(600);
    s = await rmState();
  }
  check(s.here && s.view === 'wide' && s.stage === 0 && s.noticed === '' && s.need === 3, `the room: standing in it, stage ${s.stage}, ${s.need} teeth crossed out`);
  await ev(p, () => window.__eldom.ui.roomTap('rm-pieza-0')); await wait(300); s = await rmState();
  check(s.taken === '' && s.view === 'wide', 'a shard cannot be taken before the word is swallowed');

  // 1. the body warns: heat, tension, the word, in the clue's order (anything else and what was noticed is lost)
  if (thorough) {
    await hintLadder(0, /1, calor.*2, tensión.*3, la palabra/, 'stage 0');
    s = await sense('tension');
    check(s.tries === 1 && s.noticed === '' && /No siempre llego/.test(s.status), `tension before heat: "${s.status}"`);
    await toWide(); s = await sense('calor');
    check(s.noticed === 'calor' && s.visual.v.sign[0] === 1 && /Calor\./.test(s.status), `heat first: "${s.status}"`);
    check(s.acts.length === 1 && await act('sentir-calor').isDisabled(), 'a sign already noticed cannot be noticed twice (its button says so)');
    await toWide(); s = await sense('palabra');
    check(s.tries === 2 && s.noticed === '' && s.visual.v.sign.every((x) => x === 0) && /No siempre llego/.test(s.status), 'the word before tension: everything noticed so far is lost');
    await shot('room3-02-signs');
  }
  await toWide(); s = await sense('calor');
  check(s.noticed === 'calor' && s.visual.v.sign[0] === 1, `1. heat: "${s.status}"`);
  await toWide(); s = await sense('tension');
  check(s.noticed === 'calor,tension' && s.visual.v.sign[1] === 1, `2. tension: "${s.status}"`);
  await toWide(); s = await sense('palabra');
  check(s.noticed === 'calor,tension,palabra' && s.stage === 1 && s.visual.v.tag === 0.6 && s.visual.v.free === 0 && /quieta/.test(s.status), `3. the word pushing: the tag freezes half out ("${s.status}")`);
  check(s.acts.some((a) => a.act === 'tragar') && s.acts.some((a) => a.act === 'tocar'), 'the tag offers swallowing the word or touching it');
  if (thorough) await shot('room3-03-frozen');

  // 2. the word: a slow swallow (one tap starts it, another interrupts it), or touching the tag
  if (thorough) {
    await p.locator('#rm-hint').click(); await wait(200); s = await rmState();
    check(/La firma quedó a medias/.test(s.status) && s.stage === 1 && s.more, `the hint counter starts again when the stage advances: "${s.status}"`);
    await p.locator('#rm-more').click(); await wait(200); await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(/TRAGAR LA PALABRA/.test(s.status) && !s.more, `stage 1: hint 3 gives the whole answer ("${s.status}")`);
    await act('tragar').click(); await wait(900); s = await rmState();
    check(s.acts.find((a) => a.act === 'tragar').pressed === 'true' && !s.swallowed, 'one tap starts the slow swallow (no holding the finger down)');
    await act('tragar').click(); await wait(500); s = await rmState();
    check(!s.swallowed && s.acts.find((a) => a.act === 'tragar').pressed === 'false' && /Soltaste/.test(s.status), `a second tap interrupts it: "${s.status}"`);
    await act('tragar').click(); await wait(900); await act('tocar').click(); await wait(500); s = await rmState();
    check(s.acts.find((a) => a.act === 'tragar').pressed === 'false' && !s.swallowed, 'any other tap interrupts the swallow too');
    check(s.breaks === 1 && s.need === 4 && s.tries === 3 && s.visual.v.x.filter((x) => x === 1).length === 4 && /Callate/.test(s.status), `touching the tag: "${s.status}" (one more ✗: ${s.need} now, one more shard)`);
    await until((x) => !x.busy, 8000); await shot('room3-04-break');
  }
  await act('tragar').click();
  await until((x) => x.swallowed, 12000); s = await until((x) => !x.busy, 8000);
  check(s.swallowed && s.stage === 2 && s.visual.v.tag === 0 && s.visual.v.ready === 1 && /Vuelve adentro/.test(s.status), `the word goes back in: "${s.status}"`);
  await toWide();

  // 3. the teeth with an ✗ and the shards on the water
  await tapHot('La boca'); s = await until((x) => x.view === 'dientes' && x.panel); await wait(900);
  const need = s.need;
  check(s.acts.some((a) => a.act === 'encastrar') && /dientes con una ✗/i.test(s.status) && s.visual.v.x.filter((x) => x === 1).length === need, `the mouth: ${need} teeth with an ✗ ("${s.status}")`);
  if (thorough) { await shot('room3-05-teeth'); await hintLadder(2, /ENCASTRAR UN PEDAZO/, 'stage 2'); }
  await act('encastrar').click(); await wait(300); s = await rmState();
  check(s.fixed === 0 && /No llevás ningún pedazo/.test(s.status), `no shard in hand: "${s.status}"`);
  await toWide();
  if (thorough) { // the visitor walks (the shards are far from where they arrive)
    const z0 = (await state(p)).cam.z; await p.keyboard.down('w'); await wait(900); await p.keyboard.up('w'); await wait(400);
    check(Math.abs((await state(p)).cam.z - z0) > 0.5, 'walking forward moves the visitor');
  }
  for (let i = 0; i < need; i++) {
    await seeHot('Un pedazo');
    const before = (await rmState()).taken;
    await clickHot(p, 'Un pedazo'); await wait(400); s = await rmState();
    check(s.taken.split(',').filter(Boolean).length === i + 1 && s.taken !== before, `shard ${i + 1} of ${need} taken from the water (${s.taken})`);
    if (i === 0) {
      const cap = await p.locator('#cap-hint').innerText();
      check(/pedazo de diente/i.test(cap) && s.view === 'wide', `taking one says so on screen: "${cap}"`);
      if (thorough) { // a reload in the middle keeps what was taken
        await reload(); s = await rmState();
        check(s.swallowed && s.taken.split(',').filter(Boolean).length === 1 && s.stage === 2 && s.visual.v.shard.filter((x) => x === 1).length === need - 1, `a reload keeps the shard taken (${s.taken}) and the rest where they float`);
      }
    }
  }
  check(!(await hot('Un pedazo').isVisible()), 'every shard is taken: none is left to touch');
  if (thorough) await shot('room3-06-gathered');

  // 4. a shard into each crossed-out tooth: gold, the crack in sight; the last one mends the mouth
  await tapHot('La boca'); s = await until((x) => x.view === 'dientes' && x.panel); await wait(900);
  for (let i = 0; i < need; i++) {
    await act('encastrar').click();
    if (i < need - 1) {
      s = await until((x) => x.fixed === i + 1 && !x.busy, 8000);
      check(s.fixed === i + 1 && s.visual.v.fix[i] === 1 && /dorado/.test(s.status) && !s.done, `tooth ${i + 1} of ${need} mended, now gold: "${s.status}"`);
      if (thorough && i === 0) await shot('room3-07-first-gold');
    }
  }
  await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 15000 });
  return rmState();
}

/**
 * Plays floor 4's room (the two hands) with real clicks: the left palm's line (the map: left, right, right, left, right), the five forks
 * of the drag marks (each one a tap on a chalk arrow), the five things lying at the end of the right turns, and both hands closing on
 * each one. Then the drops, and the slow stay. `thorough` adds saved states that must be rejected, wrong turns, one hand alone, dragging,
 * the hint ladder of every stage, an interrupted stay, a reload in the middle. Returns the room's state at the end.
 */
async function playCarajo(p, { check, shot, thorough = false }) {
  const FLOOR = 4, KEY = 'eldom.room.que-carajo.v1', ROUTE = ['i', 'd', 'd', 'i', 'd'], SIDE = { i: 'izquierda', d: 'derecha' }, OTHER = { i: 'd', d: 'i' };
  const rmState = async () => (await state(p)).room;
  const until = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await rmState(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(150); } };
  const act = (name) => p.locator(`#rm-acts [data-act="${name}"]`).first();
  const hot = (label) => p.locator(`.hot:not([hidden])[aria-label^="${label}"]`).first();
  /** Turns (to the left, in steps) until the hotspot is on screen: what a visitor does to look around. */
  const seeHot = (label) => turnTo(p, label);
  const tapHot = async (label) => { await seeHot(label); await clickHot(p, label); };
  const toWide = async () => { while ((await rmState()).view !== 'wide') { await p.keyboard.press('Escape'); await wait(1300); } };
  const reload = async () => {
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
    await ev(p, () => window.__eldom.dev.released()); await ev(p, (f) => window.__eldom.dev.arrive(f), FLOOR); await waitFloor(p, FLOOR); await wait(2600);
  };
  const turn = (side) => tapHot(`Un ramal de las marcas de arrastre, hacia la ${SIDE[side]}`);
  const hintLadder = async (stage, rx, msg) => {
    await p.locator('#rm-hint').click(); await wait(200); let s = await rmState(); const h1 = s.status;
    check(h1.length > 20 && s.more && s.stage === stage, `${msg}: hint 1 "${h1}"`);
    await p.locator('#rm-more').click(); await wait(200); const h2 = (await rmState()).status;
    await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(h2 !== h1 && s.status !== h2 && rx.test(s.status) && !s.more, `${msg}: hint 3 gives the whole answer ("${s.status}") and there is no fourth`);
    if (await p.locator('#rm-close').isVisible()) { await p.locator('#rm-close').click(); await wait(300); }
    return h1;
  };
  let s = await rmState();

  if (thorough) {
    // a saved state that makes no sense is rejected and a valid prefix is kept (each case starts from the room's own fresh state)
    const plant = async (raw) => { await ev(p, ([k, r]) => localStorage.setItem(k, typeof r === 'string' ? r : JSON.stringify(r)), [KEY, raw]); await reload(); return rmState(); };
    s = await plant({ v: 1, stage: 3, seen: true, forks: 9, found: 7, held: 99, done: true });
    check(!s.done && s.stage <= 1 && s.held === 0 && s.found === 0 && s.forks === 0, `corrupted state (99 things held): rejected, nothing after it is kept (${JSON.stringify(s.saved)})`);
    s = await plant({ v: 1, seen: true, forks: 3, found: 5, held: 2, done: true });
    check(!s.done && s.held === 2 && s.found === 2 && s.forks === 2 && s.phase === 'fork', `a thing found that cannot be (5 with 2 held): it and what follows are dropped (held ${s.held}, found ${s.found}, forks ${s.forks})`);
    s = await plant({ v: 1, seen: true, forks: 5, found: 5, held: 4, done: true });
    check(!s.done && s.held === 4 && s.found === 5 && s.phase === 'hold', '"done" without the five things held is refused (one thing is still to be held)');
    s = await plant({ v: 1, seen: true, forks: 4, found: 1, held: 1 });
    check(s.held === 1 && s.found === 1 && s.forks === 1, `a fork taken too far ahead is dropped (forks ${s.forks})`);
    s = await plant({ v: 1, seen: true, forks: 4, found: 3, held: 2 });
    check(!s.done && s.held === 2 && s.found === 3 && s.forks === 3 && s.phase === 'hold', `a fork ahead of a thing that is found but not held cannot be (forks 4, found 3, held 2): forks drop to ${s.forks}`);
    s = await plant({ v: 2, seen: true, forks: 2, found: 2, held: 2 });
    check(s.stage === 0 && s.held === 0 && !s.seen, 'a saved state of another version: a fresh room');
    s = await plant('esto no es json{');
    check(!s.done && s.stage === 0 && s.held === 0, 'an unreadable saved state: a fresh room');
    await ev(p, () => window.__eldom.dev.roomReset()); await wait(600);
    s = await rmState();
  }
  check(s.here && s.view === 'wide' && s.stage === 0 && s.forks === 0 && s.found === 0 && s.held === 0 && s.route === 'IDDID', `the room: standing in it, stage ${s.stage}, nothing found yet`);
  // nothing can be taken or held before it is its turn
  await ev(p, () => window.__eldom.ui.roomTap('rm-cosa-0')); await ev(p, () => window.__eldom.ui.roomTap('rm-ramal-1-i')); await wait(300); s = await rmState();
  check(s.found === 0 && s.forks === 0 && s.view === 'wide', 'a thing cannot be taken before its fork, nor a fork before the one that comes first');

  // 1. the map: the left palm's line
  if (thorough) await hintLadder(0, /izquierda, derecha, derecha, izquierda, derecha/, 'stage 0');
  await tapHot('La palma de la mano izquierda'); s = await until((x) => x.view === 'palma' && x.panel); await wait(900);
  check(s.seen && s.stage === 1 && s.visual.v.seen === 1 && /izquierda, derecha, derecha, izquierda, derecha/.test(s.status), `1. the left palm: the line turns "${s.status}"`);
  await act('seguir').click(); await wait(300); s = await rmState();
  check(/1, izquierda\. 2, derecha\. 3, derecha\. 4, izquierda\. 5, derecha\./.test(s.status), `following the line: "${s.status}"`);
  if (thorough) await shot('room4-02-palm');
  await toWide();
  if (thorough) {
    await p.locator('#rm-hint').click(); await wait(200); s = await rmState();
    check(/Las marcas se bifurcan/.test(s.status) && s.stage === 1 && s.more, `the hint counter starts again when the stage advances: "${s.status}"`);
    await p.locator('#rm-more').click(); await wait(200); await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(/MANO IZQUIERDA y MANO DERECHA/.test(s.status) && !s.more, `stage 1: hint 3 gives the whole answer ("${s.status}")`);
    if (await p.locator('#rm-close').isVisible()) { await p.locator('#rm-close').click(); await wait(300); }
  }

  // 2 and 3. five forks, five things, five times both hands
  for (let k = 0; k < 5; k++) {
    if (thorough && k === 0) { // the wrong turn: the marks go round in circles; the right one lets them go on
      await turn(OTHER[ROUTE[0]]); await wait(500); s = await rmState();
      const cap = await p.locator('#cap-hint').innerText();
      check(s.forks === 0 && s.tries === 1 && s.visual.v.curl[0] === 1 && /círculos/i.test(cap), `the wrong turn at the first fork: "${cap}" (tries ${s.tries}, still ${s.forks} forks)`);
      s = await until((x) => x.visual.v.curl[0] === 0, 5000);
      check(s.visual.v.curl[0] === 0, 'the wrong way shows only while it is followed');
    }
    await turn(ROUTE[k]); await wait(500); s = await rmState();
    check(s.forks === k + 1 && s.found === k && s.visual.v.forks === k + 1, `fork ${k + 1}: ${SIDE[ROUTE[k]]}, the marks go on (${s.forks} forks)`);
    if (thorough && k === 0) { // a fork waits for what lies at the end of the last one
      await ev(p, () => window.__eldom.ui.roomTap('rm-ramal-1-d')); await ev(p, () => window.__eldom.ui.roomTap('rm-ramal-1-i')); await wait(300); s = await rmState();
      check(s.forks === 1, 'the next fork cannot be taken before the thing is found and held');
    }
    await seeHot('Una cosa del camino'); const before = (await rmState()).found;
    await clickHot(p, 'Una cosa del camino'); await wait(400); s = await rmState();
    check(s.found === k + 1 && s.found !== before && s.phase === 'hold', `thing ${k + 1} taken from the water`);
    if (k === 0) { const cap = await p.locator('#cap-hint').innerText(); check(/bolsitas de residuo/i.test(cap) && s.view === 'wide', `taking one says so on screen: "${cap}"`); }
    if (thorough && k === 2) { // a reload in the middle keeps what was found and what is held
      await reload(); s = await rmState();
      check(s.forks === 3 && s.found === 3 && s.held === 2 && s.phase === 'hold' && s.visual.v.held === 2 && !(await hot('Una cosa del camino').isVisible()), `a reload keeps the forks (${s.forks}), the things found (${s.found}) and held (${s.held})`);
    }
    await tapHot('Las dos manos'); s = await until((x) => x.view === 'manos' && x.panel); await wait(900);
    check(s.acts.some((a) => a.act === 'izquierda') && s.acts.some((a) => a.act === 'derecha') && /Pesa/.test(s.status), `both hands are offered: "${s.status}"`);
    if (thorough && k === 0) {
      await act('izquierda').click(); await wait(300); s = await rmState();
      check(s.held === 0 && s.acts.find((a) => a.act === 'izquierda').pressed === 'true' && /una sola mano/.test(s.status), `one hand alone: "${s.status}"`);
      await act('arrastrar').click(); await wait(300); s = await rmState();
      check(s.held === 0 && s.tries === 2 && /arrastrás/.test(s.status), `dragging it: "${s.status}"`);
      await shot('room4-03-one-hand');
    }
    if (!(thorough && k === 0)) await act('izquierda').click();
    await wait(200); await act('derecha').click();
    s = await until((x) => x.held === k + 1 && !x.busy, 10000);
    check(s.held === k + 1 && s.visual.v.held === k + 1 && (k < 4 ? s.stage === 1 && /pesa distinto/i.test(s.status) : s.stage === 2 && s.visual.v.slow === 1), `both hands: thing ${k + 1} held ("${s.status}")`);
    if (thorough && k === 0) await shot('room4-04-first-held');
    await toWide();
  }
  if (thorough) await shot('room4-05-all-held');

  // 4. the drops, and the stay
  if (thorough) await hintLadder(2, /QUEDARTE/, 'stage 2');
  await tapHot('Las tres gotas'); s = await until((x) => x.view === 'gotas' && x.panel); await wait(900);
  check(s.acts.some((a) => a.act === 'quedarte') && /Quedate un rato/.test(s.status) && s.visual.v.slow === 1, `the drops fall slowly: "${s.status}"`);
  if (thorough) {
    await act('quedarte').click(); await wait(900); s = await rmState();
    check(s.acts.find((a) => a.act === 'quedarte').pressed === 'true' && !s.done, 'one tap starts the slow stay (no holding the finger down)');
    await act('quedarte').click(); await wait(500); s = await rmState();
    check(!s.done && s.acts.find((a) => a.act === 'quedarte').pressed === 'false' && /Soltaste/.test(s.status), `a second tap interrupts it: "${s.status}"`);
    await act('quedarte').click(); await wait(900); await p.locator('#rm-back').click(); await wait(1500); s = await rmState();
    check(!s.done && s.view === 'wide', 'any other tap interrupts the stay too (going back to the room)');
    await tapHot('Las tres gotas'); await until((x) => x.view === 'gotas' && x.panel); await wait(900);
  }
  await act('quedarte').click();
  await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 20000 });
  return rmState();
}

/**
 * Plays floor 8's room (the void) with real clicks: the star that keeps its distance (three steps toward it, by taps), the three paper castles
 * that show only when the visitor is near (walked to: one with the joystick, the others placed beside them), unfolded one by one into a
 * road, the glass that is set down while the wave pulls back, and the last word. `thorough` adds saved states that must be rejected, things
 * touched out of turn, the hint ladder of every stage, wrong tries (a breaking wave, PERDONAME), a reload in the middle.
 * Returns the room's state at the end.
 */
async function playVacio(p, { check, shot, thorough = false }) {
  const FLOOR = 8, KEY = 'eldom.room.no-me-perdones.v1';
  const rmState = async () => (await state(p)).room;
  const until = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await rmState(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(120); } };
  const act = (name) => p.locator(`#rm-acts [data-act="${name}"]`).first();
  const hot = (label) => p.locator(`.hot:not([hidden])[aria-label^="${label}"]`).first();
  const seeHot = (label) => turnTo(p, label);
  const tapHot = async (label) => { await seeHot(label); await clickHot(p, label); };
  const toWide = async () => { while ((await rmState()).view !== 'wide') { await p.keyboard.press('Escape'); await wait(1300); } };
  const reload = async () => {
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
    await ev(p, () => window.__eldom.dev.released()); await ev(p, (f) => window.__eldom.dev.arrive(f), FLOOR); await waitFloor(p, FLOOR); await wait(2600);
  };
  const hintLadder = async (stage, rx, msg) => {
    await p.locator('#rm-hint').click(); await wait(200); let s = await rmState(); const h1 = s.status;
    check(h1.length > 20 && s.more && s.stage === stage, `${msg}: hint 1 "${h1}"`);
    await p.locator('#rm-more').click(); await wait(200); const h2 = (await rmState()).status;
    await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(h2 !== h1 && s.status !== h2 && rx.test(s.status) && !s.more, `${msg}: hint 3 gives the whole answer ("${s.status}") and there is no fourth`);
    if (await p.locator('#rm-close').isVisible()) { await p.locator('#rm-close').click(); await wait(300); }
  };
  /** Stands the visitor `d` metres from castle k (on the side where they are now), facing it. */
  const stand = async (k, d) => {
    const st0 = await state(p), c = st0.room.set.castles[k], cam = st0.cam;
    let dx = cam.x - c.x, dz = cam.z - c.z; const L = Math.hypot(dx, dz) || 1; dx /= L; dz /= L;
    const x = c.x + dx * d, z = c.z + dz * d, yaw = Math.atan2(-(c.x - x), -(c.z - z));
    await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [x, z, yaw]); await wait(900);
  };
  const castleHots = () => p.locator('.hot:not([hidden])[aria-label^="Un castillo de papel"]').count();
  let s = await rmState();

  if (thorough) {
    // a saved state that makes no sense is rejected and a valid prefix is kept
    const plant = async (raw) => { await ev(p, ([k, r]) => localStorage.setItem(k, typeof r === 'string' ? r : JSON.stringify(r)), [KEY, raw]); await reload(); return rmState(); };
    s = await plant({ v: 1, stage: 3, steps: 9, open: [0, 1, 2], placed: true, done: true });
    check(!s.done && s.stage === 0 && s.steps === 0 && s.open === '' && !s.placed, `corrupted state (9 steps): rejected, nothing after it is kept (${JSON.stringify(s.saved)})`);
    s = await plant({ v: 1, steps: 2, open: [0, 1], placed: true, done: true });
    check(!s.done && s.steps === 2 && s.open === '' && !s.placed && s.phase === 'star', `castles unfolded before the star was left behind (2 steps): they and what follows are dropped (steps ${s.steps}, open "${s.open}")`);
    s = await plant({ v: 1, steps: 3, open: [0, 0, 1], placed: true, done: true });
    check(!s.done && s.open === '0' && !s.placed && s.phase === 'castles', `a castle unfolded twice: the valid prefix is kept (open "${s.open}")`);
    s = await plant({ v: 1, steps: 3, open: [2, 1, 7], placed: true });
    check(s.open === '2,1' && !s.placed && s.stage === 1, `a castle that does not exist: the valid prefix is kept (open "${s.open}")`);
    s = await plant({ v: 1, steps: 3, open: [0, 1], placed: true });
    check(s.open === '0,1' && !s.placed && s.phase === 'castles', 'the glass set down with a castle still folded is refused');
    s = await plant({ v: 1, steps: 3, open: [0, 1, 2], placed: false, done: true });
    check(!s.done && !s.placed && s.phase === 'glass' && s.stage === 2, '"done" without the glass set down is refused');
    s = await plant({ v: 1, steps: 3, open: [1, 0, 2], placed: true });
    check(!s.done && s.placed && s.open === '1,0,2' && s.phase === 'finale' && s.stage === 3 && s.visual.v.down === 1, 'a state play can reach is kept as it is (the glass down, the last word still to say)');
    s = await plant({ v: 2, steps: 3, open: [0, 1, 2], placed: true });
    check(s.stage === 0 && s.steps === 0 && s.open === '', 'a saved state of another version: a fresh room');
    s = await plant('esto no es json{');
    check(!s.done && s.stage === 0 && s.steps === 0, 'an unreadable saved state: a fresh room');
    await ev(p, () => window.__eldom.dev.roomReset()); await wait(600);
    s = await rmState();
  }
  if (thorough) { // only real walking toward the star counts: a teleport and a walk to the side are nothing, a walk forward is a step
    await ev(p, () => window.__eldom.dev.roamTo(0, 6.4, Math.PI)); await wait(1300); s = await rmState();
    check(s.steps === 0, `a teleport of 3.7 m is not walking (steps ${s.steps})`);
    await ev(p, () => window.__eldom.dev.roamTo(0, 2.7, Math.PI)); await wait(300);
    await ev(p, () => window.__eldom.dev.roamPush(1, 0, 2600)); await wait(1200); s = await rmState(); const side = (await state(p)).cam;
    check(s.steps === 0 && Math.abs(side.x) > 1.5, `walking to the side is not walking toward the star (steps ${s.steps}, ${Math.abs(side.x).toFixed(1)} m sideways)`);
    await ev(p, () => window.__eldom.dev.roamTo(0, 2.7, Math.PI)); await wait(300);
    const pushed = Date.now(); await ev(p, () => window.__eldom.dev.roamPush(0, 1, 2800)); s = await until((x) => x.steps >= 1, 4000); const fwd = (await state(p)).cam;
    check(s.steps >= 1 && fwd.z > 3.9, `walking forward with the joystick advances the star step (steps ${s.steps}, ${(fwd.z - 2.7).toFixed(1)} m walked)`);
    await wait(Math.max(0, 3200 - (Date.now() - pushed))); // (the push must be over: a walker still moving after the reset would count steps again and save them)
    await ev(p, () => window.__eldom.dev.roomReset()); await wait(400); await reload(); s = await rmState();
  }
  check(s.here && s.view === 'wide' && s.stage === 0 && s.steps === 0 && s.open === '' && s.set.near.every((x) => x === 0), `the room: standing in it, stage ${s.stage}, the star ahead, no castle in sight (${JSON.stringify({ here: s.here, view: s.view, steps: s.steps, open: s.open, near: s.set && s.set.near })})`);
  check((await castleHots()) === 0, 'the castles show only when the visitor is near: none can be touched from the arrival spot');
  // nothing can be done before its turn
  await ev(p, () => window.__eldom.ui.roomTap('rm-castillo-0')); await ev(p, () => window.__eldom.ui.roomTap('rm-vaso')); await wait(300); s = await rmState();
  check(s.open === '' && s.steps === 0 && s.view === 'wide', 'a castle cannot be unfolded, nor the glass looked at, before the star is left behind');

  // 1. the star keeps its distance
  if (thorough) await hintLadder(0, /tres veces/, 'stage 0');
  let st0 = await state(p); const d0 = st0.room.set.star + 2.7 - st0.cam.z;
  for (let k = 1; k <= 3; k++) {
    await tapHot('Una estrella'); s = await until((x) => x.steps === k && !x.busy, 8000); await wait(1000);
    const stk = await state(p), dk = stk.room.set.star + 2.7 - stk.cam.z;
    check(s.steps === k && s.visual.v.steps === k && stk.cam.z > st0.cam.z + 0.9 * k && dk > d0 + 0.3 * k, `step ${k} toward the star: the visitor walked ${(stk.cam.z - 2.7).toFixed(1)} m and the star is ${dk.toFixed(1)} m away (it began ${d0.toFixed(1)} m away): it keeps its distance`);
    if (k === 1 && thorough) await shot('room8-02-star');
  }
  s = await rmState();
  check(s.stage === 1 && s.phase === 'castles' && s.visual.v.far === 1 && /No hay meta/i.test(await p.locator('#cap-hint').innerText()), `the third step: "${await p.locator('#cap-hint').innerText()}" (stage ${s.stage})`);
  check(!(await p.locator('.hot:not([hidden])[aria-label^="Una estrella"]').count()), 'the star is no longer a place to go (its hotspot is gone)');

  // 2. the castles
  if (thorough) {
    await p.locator('#rm-hint').click(); await wait(200); s = await rmState();
    check(/castillos de papel/.test(s.status) && s.stage === 1 && s.more, `the hint counter starts again when the stage advances: "${s.status}"`);
    await p.locator('#rm-more').click(); await wait(200); await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(/del fondo, a la izquierda/.test(s.status) && !s.more, `stage 1: hint 3 gives the whole answer ("${s.status}")`);
    if (await p.locator('#rm-close').isVisible()) { await p.locator('#rm-close').click(); await wait(300); }
    await ev(p, () => window.__eldom.ui.roomTap('rm-castillo-1')); await wait(300); s = await rmState();
    check(s.open === '' && /demasiado lejos/i.test(await p.locator('#cap-hint').innerText()), `a castle too far away is not touched: "${await p.locator('#cap-hint').innerText()}"`);
  }
  const ORDER = [0, 1, 2];
  for (let i = 0; i < 3; i++) {
    const k = ORDER[i];
    if (i === 0) { // the first one by really walking: face it from afar and push the joystick forward
      await stand(k, 4.4); s = await rmState();
      check(s.set.near[k] < 0.3 && (await castleHots()) === 0, `castle ${k + 1} is not shown from ${s.castleDist[k]} m (it only appears near: ${s.set.near[k]})`);
      await ev(p, () => window.__eldom.dev.roamPush(0, 1, 1100)); await wait(500);
    } else {
      if (thorough && i === 1) { await stand(k, 6); check((await castleHots()) === 0, 'from 6 m away the second castle cannot be touched'); }
      await stand(k, 3.0);
    }
    s = await rmState();
    await seeHot('Un castillo de papel'); const before = (await rmState()).open;
    check(s.set.near[k] > 0.3 && (await castleHots()) >= 1, `castle ${k + 1}: near (${s.castleDist[k]} m), it shows itself`);
    if (i === 0) { const cap = await p.locator('#cap-hint').innerText(); check(/castillo de papel/i.test(cap), `a castle that shows itself is said on screen: "${cap}"`); }
    if (thorough && i === 0) await shot('room8-03-castle');
    await clickHot(p, 'Un castillo de papel'); s = await until((x) => x.open.split(',').filter(Boolean).length === i + 1, 6000); await wait(400);
    check(s.open.split(',').filter(Boolean).length === i + 1 && s.open !== before && s.visual.v.open[k] === 1 && s.visual.v.slot[k] === i, `castle ${k + 1} unfolded: it lies down as stretch ${i + 1} of the road (open "${s.open}")`);
    s = await until((x) => x.stage === (i === 2 ? 2 : 1), 3000);
    if (i === 0 && thorough) await shot('room8-04-first-sheet');
    if (thorough && i === 1) { // a reload in the middle keeps what was unfolded
      await reload(); s = await rmState();
      check(s.open === '0,1' && s.visual.v.open.join('') === '110' && s.steps === 3 && s.phase === 'castles', `a reload keeps the steps (${s.steps}) and the castles unfolded (open "${s.open}")`);
    }
  }
  s = await rmState();
  check(s.stage === 2 && s.phase === 'glass' && s.visual.v.glass === 1 && /vaso de agua tiembla/i.test(await p.locator('#cap-hint').innerText()), `the third castle: the road reaches the centre and the glass shows (stage ${s.stage}): "${await p.locator('#cap-hint').innerText()}"`);

  // 3. the glass
  await ev(p, () => window.__eldom.dev.roamTo(0, 6.4, Math.PI)); await wait(900);
  if (thorough) await hintLadder(2, /APOYAR EL VASO[\s\S]*LA OLA SE RETIRA/, 'stage 2');
  await tapHot('El vaso de agua'); s = await until((x) => x.view === 'vaso' && x.panel, 8000); await wait(900);
  check(s.acts.some((a) => a.act === 'apoyar') && s.acts.some((a) => a.act === 'esperar') && /tiembla/.test(s.status), `the glass: "${s.status}"`);
  if (thorough) await shot('room8-05-glass');
  if (thorough) { // a wave that breaks: not now (just after a wave starts to break, so the whole 1.6 s window is still ahead)
    s = await until((x) => x.wave === 'rompe' && x.waveS < 0.45, 9000); await wait(150);
    check(/LA OLA ROMPE/.test(await act('apoyar').innerText()), 'the button names the phase: LA OLA ROMPE');
    await act('apoyar').click(); await wait(250); s = await rmState();
    check(!s.placed && s.tries >= 1 && /no calman/.test(s.status) && s.visual.v.down === 0, `setting it down while the wave breaks: "${s.status}"`);
    s = await until((x) => x.wave === 'retira' && x.waveS < 2.1, 9000); await wait(150);
    check(/LA OLA SE RETIRA/.test(await act('apoyar').innerText()) && (await act('apoyar').getAttribute('data-ok')) === '1', 'the button names the phase: LA OLA SE RETIRA');
    await act('apoyar').click();
  } else {
    await act('esperar').click(); // (the other way: let the room wait for the wave to pull back)
  }
  s = await until((x) => x.placed && !x.busy, 8000); await wait(500); s = await rmState();
  check(s.placed && s.stage === 3 && s.phase === 'finale' && s.visual.v.down === 1 && s.visual.v.wave === 0 && s.acts.some((a) => a.act === 'perdoname') && s.acts.some((a) => a.act === 'no-perdones'), `the glass is set down: "${s.status}"`);
  if (thorough) await shot('room8-06-finale');

  // 4. the last word
  if (thorough) {
    await toWide(); await hintLadder(3, /NO ME PERDONES/, 'stage 3');
    await tapHot('El vaso, apoyado'); await until((x) => x.view === 'vaso' && x.panel, 8000); await wait(900);
    const tries = (await rmState()).tries;
    await act('perdoname').click(); s = await until((x) => x.visual.v.grow === 1, 3000);
    check(!s.done && s.tries === tries + 1 && s.visual.v.grow === 1 && s.visual.v.calm === 0 && /crecen/.test(s.status), `PERDONAME: the ripples grow, nothing is solved ("${s.status}")`);
    s = await until((x) => x.visual.v.grow === 0, 6000);
    check(s.visual.v.grow === 0 && !s.done, 'the growing ripples settle on their own');
  }
  await act('no-perdones').click();
  await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 20000 });
  s = await rmState();
  if (thorough) { await wait(2400); await shot('room8-07-calm'); }
  return rmState();
}

/**
 * Plays floor 9's room (the great tree) with real clicks: the four roots (PERRO, GUITARRA, VECINOS and RISA left in them, one each), the
 * ladder to the treehouse and the look out of its round window, the three spirals turned the way the sparkles said, and the step into the
 * glow, which crosses the portal and comes back to the same place facing the figure. `thorough` adds saved states that must be rejected,
 * the decoys (a root pulls back), a thing left twice, the hint ladder of every stage, a wrong spiral, things touched out of turn, and the
 * visitor's place after the crossing. Returns the room's state at the end.
 */
async function playPortales(p, { check, shot, thorough = false }) {
  const FLOOR = 9, KEY = 'eldom.room.portales.v1', WHERE = ['a la izquierda, lejos', 'a la izquierda, con laberintos', 'a la derecha, cerca', 'a la derecha, lejos'];
  const rmState = async () => (await state(p)).room;
  const until = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await rmState(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(120); } };
  const act = (name) => p.locator(`#rm-acts [data-act="${name}"]`).first();
  /** The camera has stopped (a close look gives way to the room over a second or more: a hotspot is looked for only once it is back). */
  const settle = async () => { let last = null; for (let n = 0; n < 40; n++) { const c = (await state(p)).cam, key = [c.x, c.y, c.z, c.yaw, c.pitch, c.fov].map((v) => v.toFixed(3)).join(); if (key === last) return; last = key; await wait(250); } };
  const tapHot = async (label) => { await settle(); await turnTo(p, label); await clickHot(p, label); };
  const toWide = async () => { while ((await rmState()).view !== 'wide') { await p.keyboard.press('Escape'); await wait(1300); } };
  const reload = async () => {
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
    await ev(p, () => window.__eldom.dev.released()); await ev(p, (f) => window.__eldom.dev.arrive(f), FLOOR); await waitFloor(p, FLOOR); await wait(2600);
  };
  const hintLadder = async (stage, rx, msg) => {
    await p.locator('#rm-hint').click(); await wait(200); let s = await rmState(); const h1 = s.status;
    check(h1.length > 20 && s.more && s.stage === stage, `${msg}: hint 1 "${h1}"`);
    await p.locator('#rm-more').click(); await wait(200); const h2 = (await rmState()).status;
    await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(h2 !== h1 && s.status !== h2 && rx.test(s.status) && !s.more, `${msg}: hint 3 gives the whole answer ("${s.status}") and there is no fourth`);
    if (await p.locator('#rm-close').isVisible()) { await p.locator('#rm-close').click(); await wait(300); }
  };
  let s = await rmState();

  if (thorough) {
    // a saved state that makes no sense is rejected and what is valid is kept
    const plant = async (raw) => { await ev(p, ([k, r]) => localStorage.setItem(k, typeof r === 'string' ? r : JSON.stringify(r)), [KEY, raw]); await reload(); return rmState(); };
    s = await plant({ v: 1, stage: 3, roots: ['perro', 'escenario', 'guitarra', 'luces'], seen: true, spin: [-1, 1, -1], done: true });
    check(!s.done && s.roots === 'perro,,guitarra,' && !s.seen && s.spin === '0,0,0' && s.phase === 'roots' && s.stage === 0, `decoys are not things a root can hold: dropped, and nothing after the roots is kept (roots "${s.roots}")`);
    s = await plant({ v: 1, roots: ['perro', 'perro', 'guitarra', 'vecinos'], seen: true });
    check(s.roots === 'perro,,guitarra,vecinos' && !s.seen && s.phase === 'roots', `the same thing in two roots: the second is dropped (roots "${s.roots}")`);
    s = await plant({ v: 1, roots: ['perro', 'guitarra', 'vecinos', 'risa'], seen: false, spin: [-1, 1, -1], done: true });
    check(!s.done && s.spin === '0,0,0' && s.phase === 'window' && s.stage === 1, 'spirals turned and "done" without having looked out of the window: refused');
    s = await plant({ v: 1, roots: ['perro', 'guitarra', 'vecinos', 'risa'], seen: true, spin: [2, 0, 7], done: true });
    check(!s.done && s.spin === '0,0,0' && s.phase === 'spirals' && s.stage === 2, 'a spin that is not left or right: the spirals start still');
    s = await plant({ v: 1, roots: ['perro', 'guitarra', 'vecinos', 'risa'], seen: true, spin: [1, 1, -1], done: true });
    check(!s.done && s.spin === '1,1,-1' && s.phase === 'spirals' && s.visual.v.open === 0, '"done" with a spiral turned the wrong way: refused, the spins that play can reach are kept');
    s = await plant({ v: 1, roots: ['risa', 'vecinos', 'guitarra', 'perro'], seen: true, spin: [-1, 1, -1] });
    check(!s.done && s.phase === 'finale' && s.stage === 3 && s.visual.v.open === 1 && s.roots === 'risa,vecinos,guitarra,perro', 'a state play can reach is kept as it is (the vortex open, the crossing still to come)');
    s = await plant({ v: 2, roots: ['perro', 'guitarra', 'vecinos', 'risa'], seen: true });
    check(s.stage === 0 && s.roots === ',,,', 'a saved state of another version: a fresh room');
    s = await plant('esto no es json{');
    check(!s.done && s.stage === 0 && s.roots === ',,,', 'an unreadable saved state: a fresh room');
    await ev(p, () => window.__eldom.dev.roomReset()); await wait(600);
    s = await rmState();
  }
  check(s.here && s.view === 'wide' && s.stage === 0 && s.phase === 'roots' && s.roots === ',,,' && s.visual.v.at.every((x) => x === -1), `the room: standing in it, stage ${s.stage}, four empty roots`);
  // nothing can be done before its turn
  for (const id of ['rm-escalera', 'rm-espiral-0', 'rm-espiral-1', 'rm-resplandor', 'rm-portal']) await ev(p, (i) => window.__eldom.ui.roomTap(i), id);
  await wait(400); s = await rmState();
  check(s.view === 'wide' && s.stage === 0 && !s.seen && s.spin === '0,0,0' && !s.done, 'the ladder, the spirals and the glow cannot be used before the roots have their things');

  // 1. the four roots
  if (thorough) await hintLadder(0, /PERRO, GUITARRA, VECINOS y RISA/, 'stage 0');
  const LEAVE = ['perro', 'guitarra', 'vecinos', 'risa'], NAME = { perro: 'ladrido de un perro', guitarra: 'eco suave de una guitarra', vecinos: 'vecinos que se saludan', risa: 'risa compartida' };
  for (let k = 0; k < 4; k++) {
    await tapHot(`Una raíz del árbol, ${WHERE[k]}`); s = await until((x) => x.view === `raiz-${k}` && x.panel, 8000); await wait(900);
    check(['perro', 'guitarra', 'vecinos', 'risa', 'escenario', 'luces', 'publico'].every((a) => s.acts.some((b) => b.act === a)) && /¿Qué dejás/.test(s.status), `root ${k + 1}: the seven things are offered ("${s.status}")`);
    if (thorough && k === 0) { // the decoys: the root pulls back
      await shot('room9-02-root');
      for (const [i, d] of ['escenario', 'luces', 'publico'].entries()) {
        await act(d).click(); s = await until((x) => x.visual.v.pull[0] === 1, 3000);
        check(s.tries === i + 1 && s.roots === ',,,' && s.visual.v.pull[0] === 1 && /no necesito escenarios, ni luces, ni público/.test(s.status), `${d.toUpperCase()}: the root pulls back ("${s.status}", tries ${s.tries})`);
      }
      s = await until((x) => x.visual.v.pull[0] === 0, 4000);
      check(s.visual.v.pull[0] === 0 && s.roots === ',,,' && s.view === 'raiz-0', 'the root comes back by itself (one pulse, whatever the number of tries)');
    }
    if (thorough && k === 1) { // a thing that is already in another root
      await act('perro').click(); await wait(300); s = await rmState();
      check(s.roots === 'perro,,,' && /ya lo dejaste en otra raíz/i.test(s.status), `the same thing in a second root: "${s.status}"`);
    }
    await act(LEAVE[k]).click(); s = await until((x) => x.left === k + 1, 4000); await wait(400);
    check(s.left === k + 1 && s.roots.split(',')[k] === LEAVE[k] && s.visual.v.at[k] === k && new RegExp(NAME[LEAVE[k]]).test(s.status) && s.stage === (k < 3 ? 0 : 1), `root ${k + 1}: ${LEAVE[k].toUpperCase()} stays ("${s.status}")`);
    if (k === 3) { const cap = (await rmState()).status; check(/casa del árbol/.test(cap), `the fourth root: "${cap}"`); }
    s = await until((x) => x.view === 'wide', 6000);
    if (thorough && k === 0) await shot('room9-03-first-root');
  }
  await wait(600); s = await rmState();
  check(s.phase === 'window' && s.stage === 1 && s.visual.v.at.join('') === '0123' && !(await p.locator('.hot:not([hidden])[aria-label^="Una raíz del árbol"]').count()), 'the four roots have their things: the roots are no longer places to go');

  // 2. the treehouse
  if (thorough) await hintLadder(1, /ASOMARSE POR LA VENTANA/, 'stage 1');
  await tapHot('Una escalera que sube'); s = await until((x) => x.view === 'casa' && x.panel, 8000); await wait(900);
  check(s.acts.some((a) => a.act === 'asomarse') && /ventana redonda/.test(s.status) && !s.seen, `the ladder: up in the treehouse ("${s.status}")`);
  if (thorough) { await ev(p, () => window.__eldom.ui.roomTap('rm-espiral-0')); await wait(300); s = await rmState(); check(s.view === 'casa' && s.spin === '0,0,0', 'a spiral cannot be turned before looking out of the window'); }
  await act('asomarse').click(); s = await until((x) => x.seen && x.stage === 2, 4000); await wait(1500); s = await rmState();
  check(s.seen && s.phase === 'spirals' && s.visual.v.seen === 1 && /plateada en la del tronco izquierdo[\s\S]*dorada en la del centro[\s\S]*plateada en la del tronco derecho/.test(s.status) && s.set.look > 0.5, `through the window: the answer is on screen too ("${s.status}"; the sparkles are shown: ${s.set.look})`);
  if (thorough) await shot('room9-04-window');
  await act('bajar').click(); s = await until((x) => x.view === 'wide', 5000);
  check(s.view === 'wide' && s.stage === 2, 'back down the ladder');

  // 3. the spirals
  if (thorough) await hintLadder(2, /tronco izquierdo hacia la izquierda, la del centro hacia la derecha/, 'stage 2');
  const SP = ['La espiral del tronco izquierdo', 'La espiral del centro', 'La espiral del tronco derecho'], RIGHT = ['izquierda', 'derecha', 'izquierda'];
  for (let k = 0; k < 3; k++) {
    await tapHot(SP[k]); s = await until((x) => x.view === `espiral-${k}` && x.panel, 8000); await wait(900);
    check(s.acts.some((a) => a.act === 'derecha') && s.acts.some((a) => a.act === 'izquierda') && /está quieta/.test(s.status), `${SP[k]}: still, with both ways offered ("${s.status}")`);
    if (thorough && k === 2) { // the right and the wrong way: all three set but one wrong, the vortex stays shut
      const t0 = (await rmState()).tries; await act('derecha').click(); s = await until((x) => x.spin === '-1,1,1', 3000);
      check(s.spin === '-1,1,1' && s.tries === t0 + 1 && /no se abre/.test(s.status) && s.visual.v.open === 0 && s.phase === 'spirals', `three spirals set, one the wrong way: "${s.status}"`);
      await shot('room9-05-wrong-spin');
    }
    await act(RIGHT[k]).click(); s = await until((x) => x.spin.split(',')[k] === (RIGHT[k] === 'derecha' ? '1' : '-1'), 3000); await wait(300);
    if (k < 2) { check(!s.done && s.phase === 'spirals' && s.visual.v.spin[k] === (RIGHT[k] === 'derecha' ? 1 : -1), `${SP[k]} turns to the ${RIGHT[k]} ("${s.status}")`); await toWide(); }
  }
  s = await until((x) => x.phase === 'finale', 4000);
  check(s.stage === 3 && s.visual.v.open === 1 && s.spin === '-1,1,-1' && /se abre/.test(s.status), `the vortex opens ("${s.status}")`);
  s = await until((x) => x.view === 'wide', 8000); await wait(1200);

  // 4. the glow
  if (thorough) { await hintLadder(3, /resplandor del chico/, 'stage 3'); await shot('room9-06-open'); }
  check(!(await p.locator('.hot:not([hidden])[aria-label^="La espiral"]').count()), 'the spirals are no longer places to go once the vortex is open');
  const before = await state(p), fg0 = before.room.set.figure;
  await tapHot('Un chico parado en un resplandor');
  if (thorough) { s = await until((x) => x.visual.cross > 0.5, 6000); check(s.visual.cross > 0.5 && !s.done, 'stepping into the glow: the world goes white (the camera crosses the portal)'); await shot('room9-07-crossing'); }
  await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 25000 });
  const after = await state(p);
  const cam = after.cam, dxy = Math.hypot(cam.x - before.cam.x, cam.z - before.cam.z), want = Math.atan2(-(fg0.x - cam.x), -(fg0.z - cam.z));
  let dyaw = (cam.yaw - want) % (2 * Math.PI); if (dyaw > Math.PI) dyaw -= 2 * Math.PI; if (dyaw < -Math.PI) dyaw += 2 * Math.PI;
  check(dxy < 0.3 && Math.abs(dyaw) < 0.2, `the camera comes back to the same place (${dxy.toFixed(2)} m from where it stood) facing the figure (${Math.abs(dyaw).toFixed(2)} rad off)`);
  if (thorough) { await wait(2200); await shot('room9-08-back'); }
  return rmState();
}

/**
 * The reach gate of a walking room (floors 5, 6 and 7): from where the visitor stands, a tap on a thing that is live but out of reach says it is
 * too far and changes nothing; the same while the room's distances are unknown (dev-only `roomBlind`), which must read as out of reach too.
 * `read` returns the state that must stay as it is; `dist` returns the thing's measured distance; `whileBlind` runs while the distances are unknown.
 */
async function reachGate(p, check, { id, what, read, dist, reach = 4.8, whileBlind = null }) {
  const rm = async () => (await state(p)).room;
  const blindTo = (on) => p.evaluate((b) => { const u = location.href; if (b) history.replaceState(null, '', location.pathname + location.search + '#dev'); window.__eldom.dev.roomBlind(b); history.replaceState(null, '', u); }, on); // (the dev hook is inert in a release build unless #dev is in the address: say it is, only for this call, without firing a hashchange)
  const tap = async () => {
    await wait(700); await p.waitForFunction(() => { const e = document.querySelector('#cap-hint'); return !e || e.hidden || !e.textContent.trim(); }, null, { timeout: 9000 }).catch(() => {});
    await ev(p, () => { const e = document.querySelector('#cap-hint'); if (e) e.textContent = ''; }); // (so the line read below is the one this tap says)
    const before = await read(); await ev(p, (i) => window.__eldom.ui.roomTap(i), id); await wait(500);
    return { before, after: await read(), line: await p.locator('#cap-hint').innerText().catch(() => '') };
  };
  const d = await dist(); check(d > reach, `${what}: from here it is out of reach (${d} m, reach ${reach} m)`);
  let r = await tap(); check(r.before === r.after && /demasiado lejos/i.test(r.line), `${what}: a tap from afar says it is too far and changes nothing ("${r.line}")`);
  try {
    await blindTo(true); const b = await rm(); check(b.blind === true, `${what}: the room's distances can be made unknown (dev only)`);
    r = await tap(); check(r.before === r.after && /demasiado lejos/i.test(r.line), `${what}: with the distance unknown the tap is refused too ("${r.line}")`);
    if (whileBlind) await whileBlind();
  } finally { await blindTo(false); }
  check((await rm()).blind === false, `${what}: the distances are known again`);
}

/**
 * Plays floor 6's room (the walking monkey and the strand) with real clicks: the six rungs (three on the helix of the picture, three beyond its
 * edge that show only near: NO HEREDAR on the pain, CONSERVAR on what is kept), the three notes that carry the unsaid words (walked to), the song
 * sung at the headphones in the letter's order, and the slow SEGUIR CAMINANDO. `thorough` adds saved states that must be rejected, wrong choices
 * on the rungs, things touched out of turn, the hint ladder of every stage, a wrong song (the notes stay) and the visitor's walk to the far
 * rungs and the notes. Returns the room's state at the end.
 */
async function playExplotar(p, { check, shot, thorough = false }) {
  const FLOOR = 6, KEY = 'eldom.room.explotar.v1';
  const WORDS = ['el puño cerrado', 'la fuerza', 'tus ojos duros', 'tu manera de seguir viva', 'ese silencio', 'un pedazo tuyo en mí'], KEEP = [false, true, false, true, false, true];
  const NOTES = ['te', 'amo', 'abuela'];
  const rmState = async () => (await state(p)).room;
  const until = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await rmState(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(120); } };
  const act = (name) => p.locator(`#rm-acts [data-act="${name}"]`).first();
  /** The camera has stopped (a close look gives way to the room over a second or more: a hotspot is looked for only once it is back). */
  const settle = async () => { let last = null; for (let n = 0; n < 40; n++) { const c = (await state(p)).cam, key = [c.x, c.y, c.z, c.yaw, c.pitch, c.fov].map((v) => v.toFixed(3)).join(); if (key === last) return; last = key; await wait(250); } };
  const tapHot = async (label) => { await settle(); await turnTo(p, label); await clickHot(p, label); };
  const reload = async () => {
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
    await ev(p, () => window.__eldom.dev.released()); await ev(p, (f) => window.__eldom.dev.arrive(f), FLOOR); await waitFloor(p, FLOOR); await wait(2600);
  };
  const hintLadder = async (stage, rx, msg) => {
    await p.locator('#rm-hint').click(); await wait(200); let s = await rmState(); const h1 = s.status;
    check(h1.length > 20 && s.more && s.stage === stage, `${msg}: hint 1 "${h1}"`);
    await p.locator('#rm-more').click(); await wait(200); const h2 = (await rmState()).status;
    await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(h2 !== h1 && s.status !== h2 && rx.test(s.status) && !s.more, `${msg}: hint 3 gives the whole answer ("${s.status}") and there is no fourth`);
    if (await p.locator('#rm-close').isVisible()) { await p.locator('#rm-close').click(); await wait(300); }
  };
  /** Stands the visitor `d` metres in front of a world point (on the side the visitor arrived from), facing it. */
  const standAt = async (wx, wz, d) => { const x = wx, z = wz - d; await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [x, z, Math.atan2(-(wx - x), -(wz - z))]); await wait(900); };
  /** On a phone the line said when something shows itself ("cerca tuyo…") sits over the middle of the screen for a few seconds: a tap waits for it to go. */
  const hintGone = async () => { await wait(700); await p.waitForFunction(() => { const e = document.querySelector('#cap-hint'); return !e || e.hidden || !e.textContent.trim(); }, null, { timeout: 9000 }).catch(() => {}); };
  const home = async () => { await ev(p, () => window.__eldom.dev.roamTo(0, 2.7, Math.PI)); await wait(600); };
  const rungHot = (k) => `Un peldaño de la hebra: «${WORDS[k]}»`;
  const rungHots = () => p.locator('.hot:not([hidden])[aria-label^="Un peldaño de la hebra"]').count();
  const noteHots = () => p.locator('.hot:not([hidden])[aria-label^="Una nota que dice"]').count();
  const ids = (str) => str.split(',').filter(Boolean);
  /** Goes to rung k (the far ones by walking there), looks at it and settles it the right way. */
  const settleRung = async (k, { wrongFirst = false, shotName = '' } = {}) => {
    if (k >= 3) { await settle(); const set = (await rmState()).set; await standAt(set.rungAt[k].x, set.rungAt[k].z, 2.4); await hintGone(); }
    await tapHot(rungHot(k)); let s = await until((x) => x.view === `peldano-${k}` && x.panel, 8000); await wait(900);
    check(s.acts.some((a) => a.act === 'no-heredar') && s.acts.some((a) => a.act === 'conservar') && s.status.includes(WORDS[k]), `rung ${k + 1}: «${WORDS[k]}» with NO HEREDAR and CONSERVAR ("${s.status}")`);
    if (shotName) await shot(shotName);
    if (wrongFirst) { // the wrong choice changes nothing and counts a try
      const t0 = s.tries; await act(KEEP[k] ? 'no-heredar' : 'conservar').click(); s = await until((x) => x.tries === t0 + 1, 3000);
      check(s.tries === t0 + 1 && !ids(s.rungs).includes(String(k)) && s.visual.v.rung[k] === 0, `rung ${k + 1}: ${KEEP[k] ? 'NO HEREDAR on a keeper' : 'CONSERVAR on a pain'} changes nothing and counts a try ("${s.status}")`);
      if (KEEP[k]) { s = await until((x) => x.visual.v.fray === 1 && x.visual.v.shake[k] === 1, 1500); check(s.visual.v.fray === 1 && s.visual.v.shake[k] === 1, 'letting go of a keeper frays the strand again and the rung shakes'); s = await until((x) => x.visual.v.fray === 0, 4000); check(s.visual.v.fray === 0 && s.visual.v.shake[k] === 0, 'the strand settles again by itself'); }
    }
    const n0 = ids((await rmState()).rungs).length;
    await act(KEEP[k] ? 'conservar' : 'no-heredar').click(); s = await until((x) => ids(x.rungs).length === n0 + 1, 4000); await wait(400);
    check(ids(s.rungs).includes(String(k)) && s.visual.v.rung[k] === 1, `rung ${k + 1}: ${KEEP[k] ? 'CONSERVAR keeps it' : 'NO HEREDAR turns it into dashes'} ("${s.status}")`);
    await until((x) => x.view === 'wide', 6000);
  };
  const collect = async (k, shotName = '') => {
    const set = (await rmState()).set, n = set.noteAt[k];
    await settle(); await standAt(n.x, n.z, 2.2);
    await hintGone(); await turnTo(p, `Una nota que dice «${NOTES[k]}»`);
    check((await noteHots()) >= 1, `note «${NOTES[k]}»: near, it shows itself`);
    if (shotName) await shot(shotName);
    const n0 = ids((await rmState()).notes).length;
    await clickHot(p, `Una nota que dice «${NOTES[k]}»`); const s = await until((x) => ids(x.notes).length === n0 + 1, 4000);
    check(ids(s.notes).includes(String(k)) && s.visual.v.note[k] === 1, `note «${NOTES[k]}» is yours ("${await p.locator('#cap-hint').innerText()}")`);
  };
  let s = await rmState();

  if (thorough) {
    // a saved state that makes no sense is rejected and what is valid is kept
    const plant = async (raw) => { await ev(p, ([k, r]) => localStorage.setItem(k, typeof r === 'string' ? r : JSON.stringify(r)), [KEY, raw]); await reload(); return rmState(); };
    s = await plant({ v: 1, stage: 3, rungs: [0, 1, 2, 3, 4, 9], notes: [0, 1, 2], sung: ['te', 'amo', 'abuela'], done: true });
    check(!s.done && s.rungs === '0,1,2,3,4' && s.notes === '' && s.sung === '' && s.phase === 'strand' && s.stage === 0, `a rung that does not exist: the valid prefix is kept, nothing after it (rungs "${s.rungs}")`);
    s = await plant({ v: 1, rungs: [0, 1, 1, 3], notes: [0] });
    check(s.rungs === '0,1' && s.notes === '' && s.phase === 'strand', `a rung settled twice: the valid prefix is kept (rungs "${s.rungs}")`);
    s = await plant({ v: 1, rungs: [0, 1, 2], notes: [0, 1, 2], sung: ['te'], done: true });
    check(!s.done && s.rungs === '0,1,2' && s.notes === '' && s.sung === '', 'notes taken before the strand was settled: refused');
    s = await plant({ v: 1, rungs: [5, 4, 3, 2, 1, 0], notes: [2, 2, 0], sung: ['te'], done: true });
    check(s.rungs === '5,4,3,2,1,0' && s.notes === '2' && s.sung === '' && !s.done && s.phase === 'notes' && s.stage === 1, `a note taken twice: the valid prefix is kept (notes "${s.notes}"); the song needs the three`);
    s = await plant({ v: 1, rungs: [0, 1, 2, 3, 4, 5], notes: [1, 0, 2], sung: ['amo', 'te'], done: true });
    check(!s.done && s.sung === '' && s.phase === 'song' && s.stage === 2, 'a song out of the letter\'s order: refused, nothing sung');
    s = await plant({ v: 1, rungs: [0, 1, 2, 3, 4, 5], notes: [1, 0, 2], sung: ['te', 'abuela'], done: true });
    check(!s.done && s.sung === 'te' && s.phase === 'song', `a song that goes wrong after "te": only the valid prefix is kept (sung "${s.sung}")`);
    s = await plant({ v: 1, rungs: [0, 1, 2, 3, 4, 5], notes: [0, 1, 2], sung: ['te', 'amo', 'abuela'] });
    check(!s.done && s.phase === 'finale' && s.stage === 3 && s.visual.v.song === 1 && s.visual.v.done === 0, 'a state play can reach is kept as it is (the song sung, the last step still to come)');
    s = await plant({ v: 2, rungs: [0, 1, 2, 3, 4, 5] });
    check(s.stage === 0 && s.rungs === '', 'a saved state of another version: a fresh room');
    s = await plant('esto no es json{');
    check(!s.done && s.stage === 0 && s.rungs === '', 'an unreadable saved state: a fresh room');
    await ev(p, () => window.__eldom.dev.roomReset()); await wait(600);
    s = await rmState();
  }
  check(s.here && s.view === 'wide' && s.stage === 0 && s.phase === 'strand' && s.rungs === '' && s.visual.v.rung.every((x) => x === 0), `the room: standing in it, stage ${s.stage}, six open rungs`);
  check((await rungHots()) === 3 && (await noteHots()) === 0, 'from the arrival spot three rungs can be touched (the helix of the picture); the far ones and the notes show only near');
  // nothing can be done before its turn
  for (const id of ['rm-peldano-3', 'rm-nota-0', 'rm-auriculares', 'rm-mono']) await ev(p, (i) => window.__eldom.ui.roomTap(i), id);
  await wait(400); s = await rmState();
  check(s.view === 'wide' && s.stage === 0 && s.rungs === '' && s.notes === '' && s.sung === '' && !s.done, 'a far rung, a note, the headphones and the walker cannot be used before their turn');
  const readEx = async () => { const x = await rmState(); return JSON.stringify([x.view, x.stage, x.rungs, x.notes, x.sung, x.tries, x.hints, x.done]); };
  if (thorough) { // the far rung is live (the strand stage) and out of reach: refused, and refused while its distance is unknown; a rung of the picture stays touchable from anywhere
    await reachGate(p, check, { id: 'rm-peldano-3', what: 'far rung', read: readEx, dist: async () => (await rmState()).set.rungDist[3], whileBlind: async () => {
      await ev(p, () => window.__eldom.ui.roomTap('rm-peldano-0')); const x = await until((y) => y.view === 'peldano-0', 6000);
      check(x.view === 'peldano-0', 'with the distance unknown a rung of the picture is still touchable');
      await ev(p, () => window.__eldom.ui.roomGo('wide')); await until((y) => y.view === 'wide', 6000); await settle();
    } });
  }

  // 1. the strand
  if (thorough) await hintLadder(0, /«el puño cerrado»[\s\S]*«la fuerza»/, 'stage 0');
  for (const k of [0, 1, 2]) await settleRung(k, { wrongFirst: thorough && k < 2, shotName: thorough && k === 0 ? 'room5-02-rung' : '' });
  s = await rmState();
  check(s.rungs === '0,1,2' && s.phase === 'strand' && (await rungHots()) === 0, 'the three rungs of the picture are settled; the others are beyond it');
  if (thorough) { await settle(); await home(); check((await rungHots()) === 0, 'the far rungs cannot be touched from the arrival spot'); await shot('room5-03-strand'); }
  for (const k of [3, 4, 5]) {
    if (thorough && k === 3) { const set = (await rmState()).set; await standAt(set.rungAt[k].x, set.rungAt[k].z, 6.6); const d = (await rmState()).set.rungDist[k]; check((await rungHots()) === 0 && d > 4.2, `rung 4 is not shown from 6.6 m away (${d} m)`); }
    await settleRung(k, { wrongFirst: thorough && k === 3, shotName: thorough && k === 3 ? 'room5-04-far-rung' : '' });
  }
  s = await until((x) => x.stage === 1, 4000);
  check(ids(s.rungs).length === 6 && s.phase === 'notes' && s.visual.v.strand === 1 && s.visual.v.rung.every((x) => x === 1), 'the six rungs are settled: the strand is whole and the notes are next');
  if (thorough) await shot('room5-05-strand-done');

  // 2. the notes
  if (thorough) await hintLadder(1, /«te», «amo» y «abuela»/, 'stage 1');
  if (thorough) { await settle(); await home(); await reachGate(p, check, { id: 'rm-nota-0', what: 'far note', read: readEx, dist: async () => (await rmState()).set.noteDist[0] }); check((await noteHots()) === 0, 'from the arrival spot no note can be touched'); await ev(p, () => window.__eldom.ui.roomTap('rm-auriculares')); await wait(300); check((await rmState()).view === 'wide', 'the headphones cannot be used before the three words are taken'); }
  for (const k of [0, 1, 2]) await collect(k, thorough && k === 0 ? 'room5-06-note' : '');
  s = await until((x) => x.stage === 2, 3000);
  check(s.phase === 'song' && ids(s.notes).length === 3 && /auriculares/i.test(await p.locator('#cap-hint').innerText()), `the three words are yours: "${await p.locator('#cap-hint').innerText()}"`);

  // 3. the song
  await settle(); await home();
  if (thorough) await hintLadder(2, /TE, después AMO, después ABUELA/, 'stage 2');
  await tapHot('Los auriculares'); s = await until((x) => x.view === 'cantar' && x.panel, 8000); await wait(900);
  check(NOTES.every((w) => s.acts.some((a) => a.act === `cantar-${w}`)) && /tres palabras/.test(s.status), `the headphones: the three words to sing ("${s.status}")`);
  if (thorough) { // out of order: the song starts again, the notes stay
    const t0 = s.tries; await act('cantar-te').click(); await until((x) => x.sung === 'te', 3000); await act('cantar-abuela').click(); s = await until((x) => x.tries === t0 + 1, 3000);
    check(s.tries === t0 + 1 && s.sung === '' && s.notes === '0,1,2' && s.phase === 'song' && s.stage === 2 && /orden de la carta/.test(s.status) && !/dispers/i.test(s.status), `«abuela» before «amo»: the song starts again and the three notes stay ("${s.status}")`);
    check(s.heard === 'false,false,false', `«abuela» before «amo»: the walker's memory of announced notes starts again with the sung order (heard "${s.heard}")`);
    await shot('room5-07-wrong-word');
    s = await until((x) => x.view === 'wide', 6000); await wait(500);
    await settle(); await home(); // (nothing to collect again: the notes stayed)
    await tapHot('Los auriculares'); s = await until((x) => x.view === 'cantar' && x.panel, 8000); await wait(900);
  }
  for (const [i, w] of NOTES.entries()) { await act(`cantar-${w}`).click(); s = await until((x) => ids(x.sung).length === i + 1, 3000); }
  check(s.sung === 'te,amo,abuela' && s.stage === 3 && s.phase === 'finale' && s.visual.v.song === 1, `«te», «amo», «abuela»: the song sounds in the letter's order ("${s.status}")`);
  if (thorough) await shot('room5-08-song');
  s = await until((x) => x.view === 'wide', 8000); await wait(1200);

  // 4. the walk
  if (thorough) await hintLadder(3, /SEGUIR CAMINANDO/, 'stage 3');
  await tapHot('El mono que camina'); s = await until((x) => x.view === 'camino' && x.panel, 8000); await wait(900);
  check(s.acts.some((a) => a.act === 'caminar') && /seguir caminando/i.test(s.status), `the walker: a slow hold ("${s.status}")`);
  if (thorough) { // a hold that is interrupted does nothing
    await act('caminar').click(); await wait(1200); check(/SEGUIR CAMINANDO · \d/.test(await act('caminar').innerText()), 'the hold shows its count');
    await act('volver').click(); await wait(1500); s = await rmState(); check(!s.done && s.visual.v.done === 0, 'leaving interrupts the hold: nothing happens');
    await tapHot('El mono que camina'); await until((x) => x.view === 'camino' && x.panel, 8000); await wait(900);
  }
  await act('caminar').click();
  if (thorough) { s = await until((x) => x.visual.v.done === 1, 9000); await wait(1500); await shot('room5-09-step'); check(s.visual.v.step === 1 && !s.done, 'the hold runs out: his step lands, the strand ahead dissolves and the drop falls (the chapter is a moment away)'); }
  await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 25000 });
  if (thorough) { await wait(2200); await shot('room5-10-solved'); }
  return rmState();
}

/**
 * Plays floor 5's room (the smug duck, five bubbles and a house) with real clicks: the five bubbles (reached by walking: they show only near, some behind him
 * or at his sides; the chapter's reply empties one and drops its brick, the Pato's logic counts a try), the five bricks laid with CEDER and PEDIR as his
 * eyelids ask (half closed, open; the plate says it too), the ring (the Pato says "pollerudo"; only the chapter's words lay the roof) and the heart that
 * drifts into the house to light its fire. `thorough` adds saved states that must be rejected, things touched out of turn, the hint ladder of every stage,
 * the wrong replies, a wrong CEDER / PEDIR and the visitor's walk to every bubble. Returns the room's state at the end.
 */
async function playPato(p, { check, shot, thorough = false }) {
  const FLOOR = 5, KEY = 'eldom.room.pato.v1';
  const MOODS = ['ceder', 'pedir', 'ceder', 'ceder', 'pedir'];
  const VOICES = [
    { name: 'el globo de arriba, a la izquierda de su cabeza', line: 'Estás ciego. No ves lo que hay detrás.', yes: 'Amar no es negocio.', no: 'Tenés razón: todo es un negocio.' },
    { name: 'el globo de la derecha', line: 'Todos quieren algo.', yes: 'Amar es perder un poco de uno mismo para encontrarse en otro.', no: 'Entonces hay que sacar ventaja primero.' },
    { name: 'el globito de la izquierda', line: 'No te conviene.', yes: 'Es elegir, una y otra vez.', no: 'Si no conviene, no se elige.' },
    { name: 'el globo grande de abajo, a la izquierda', line: 'Tenés que ganar esa discusión.', yes: 'No me interesa ganar todas las discusiones, ni tener razón.', no: 'Tengo razón y la voy a ganar.' },
    { name: 'el globo de abajo, a la derecha', line: 'Los números no cierran.', yes: 'Elegir cuidar, aunque no cierren los números, es mi forma de amar.', no: 'Si no cierran los números, no vale la pena.' },
  ];
  const ORDER = [2, 4, 1, 3, 0]; // (the bubbles are answered in any order: the bricks come out in the order they were answered)
  const rmState = async () => (await state(p)).room;
  const until = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await rmState(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(120); } };
  const act = (name) => p.locator(`#rm-acts [data-act="${name}"]`).first();
  /** The camera has stopped (a close look gives way to the room over a second or more: a hotspot is looked for only once it is back). */
  const settle = async () => { let last = null; for (let n = 0; n < 40; n++) { const c = (await state(p)).cam, key = [c.x, c.y, c.z, c.yaw, c.pitch, c.fov].map((v) => v.toFixed(3)).join(); if (key === last) return; last = key; await wait(250); } };
  const tapHot = async (label) => { await settle(); await turnTo(p, label); await clickHot(p, label); };
  const reload = async () => {
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
    await ev(p, () => window.__eldom.dev.released()); await ev(p, (f) => window.__eldom.dev.arrive(f), FLOOR); await waitFloor(p, FLOOR); await wait(2600);
  };
  const hintLadder = async (stage, rx, msg) => {
    await p.locator('#rm-hint').click(); await wait(200); let s = await rmState(); const h1 = s.status;
    check(h1.length > 20 && s.more && s.stage === stage, `${msg}: hint 1 "${h1}"`);
    await p.locator('#rm-more').click(); await wait(200); const h2 = (await rmState()).status;
    await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(h2 !== h1 && s.status !== h2 && rx.test(s.status) && !s.more, `${msg}: hint 3 gives the whole answer ("${s.status}") and there is no fourth`);
    if (await p.locator('#rm-close').isVisible()) { await p.locator('#rm-close').click(); await wait(300); }
  };
  /** Stands the visitor `d` metres in front of a world point (on the side the visitor arrived from), facing it. */
  const standAt = async (wx, wz, d) => { const x = wx, z = wz - d; await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [x, z, Math.atan2(-(wx - x), -(wz - z))]); await wait(900); };
  /** On a phone the line said when something shows itself ("cerca tuyo…") sits over the middle of the screen for a few seconds: a tap waits for it to go. */
  const hintGone = async () => { await wait(700); await p.waitForFunction(() => { const e = document.querySelector('#cap-hint'); return !e || e.hidden || !e.textContent.trim(); }, null, { timeout: 9000 }).catch(() => {}); };
  const home = async () => { await ev(p, () => window.__eldom.dev.roamTo(0, 2.7, Math.PI)); await wait(600); };
  const bubHot = (k) => `Un globo de diálogo del Pato, ${VOICES[k].name}`;
  const bubHots = () => p.locator('.hot:not([hidden])[aria-label^="Un globo de diálogo del Pato"]').count();
  const ids = (str) => str.split(',').filter(Boolean);
  /** Walks to bubble k, looks at it and answers it (wrongFirst: with the Pato's logic first). */
  const answer = async (k, { wrongFirst = false, shotName = '' } = {}) => {
    const set = (await rmState()).set, b = set.bubbleAt[k];
    await settle(); await standAt(b.x, b.z, k === 0 ? 3.4 : 2.4); await hintGone();
    await tapHot(bubHot(k)); let s = await until((x) => x.view === `globo-${k}` && x.panel, 8000); await wait(900);
    check(s.acts.some((a) => a.act === 'capitulo') && s.acts.some((a) => a.act === 'pato') && s.status.includes(VOICES[k].line), `bubble ${k + 1}: the Pato says «${VOICES[k].line}» with the chapter's reply and his own ("${s.status}")`);
    check(s.acts.find((a) => a.act === 'capitulo').text.toLowerCase() === VOICES[k].yes.toLowerCase() && s.acts.find((a) => a.act === 'pato').text.toLowerCase() === VOICES[k].no.toLowerCase(), `bubble ${k + 1}: the buttons are the chapter's words and the Pato's`);
    if (shotName) await shot(shotName);
    if (wrongFirst) { // the Pato's logic counts a try and the bubble stays
      const t0 = s.tries; await act('pato').click(); s = await until((x) => x.tries === t0 + 1, 3000);
      check(s.tries === t0 + 1 && !ids(s.said).includes(String(k)) && s.visual.v.bub[k] === 0 && /Eso lo diría el Pato/.test(s.status), `bubble ${k + 1}: the Pato's logic counts a try and the bubble stays full ("${s.status}")`);
      s = await until((x) => x.visual.v.shake[k] === 1, 1500); check(s.visual.v.shake[k] === 1, 'the bubble shakes'); s = await until((x) => x.visual.v.shake[k] === 0, 4000); check(s.visual.v.shake[k] === 0, 'and settles again by itself');
    }
    const n0 = ids((await rmState()).said).length;
    await act('capitulo').click(); s = await until((x) => ids(x.said).length === n0 + 1, 4000); await wait(400);
    check(ids(s.said)[n0] === String(k) && s.visual.v.bub[k] === 1 && s.visual.v.drop[n0] === 1 && s.visual.v.said[n0] === k, `bubble ${k + 1}: the chapter's reply empties it and its brick drops ("${s.status}")`);
    await until((x) => x.view === 'wide', 6000);
  };
  let s = await rmState();

  if (thorough) {
    // a saved state that makes no sense is rejected and what is valid is kept
    const plant = async (raw) => { await ev(p, ([k, r]) => localStorage.setItem(k, typeof r === 'string' ? r : JSON.stringify(r)), [KEY, raw]); await reload(); return rmState(); };
    s = await plant({ v: 1, stage: 3, said: [0, 1, 2, 3, 9], laid: 5, roof: true, done: true });
    check(!s.done && s.said === '0,1,2,3' && s.laid === 0 && !s.roof && s.phase === 'voices' && s.stage === 0, `a bubble that does not exist: the valid prefix is kept, nothing after it (said "${s.said}")`);
    s = await plant({ v: 1, said: [0, 1, 1, 3], laid: 2 });
    check(s.said === '0,1' && s.laid === 0 && s.phase === 'voices', `a bubble answered twice: the valid prefix is kept (said "${s.said}")`);
    s = await plant({ v: 1, said: [0, 1, 2], laid: 2, roof: true, done: true });
    check(!s.done && s.laid === 0 && !s.roof && s.said === '0,1,2', 'bricks laid before the five dropped: refused');
    s = await plant({ v: 1, said: [4, 3, 2, 1, 0], laid: 7, roof: true });
    check(s.said === '4,3,2,1,0' && s.laid === 0 && !s.roof && s.phase === 'bricks' && s.stage === 1, 'a count of bricks that does not exist: refused, and a roof needs the five');
    s = await plant({ v: 1, said: [0, 1, 2, 3, 4], laid: 3, roof: true, done: true });
    check(!s.done && !s.roof && s.laid === 3 && s.phase === 'bricks' && s.stage === 1, 'a roof over three bricks: refused, the bricks are kept');
    s = await plant({ v: 1, said: [0, 1, 2, 3, 4], laid: 5, roof: false, done: true });
    check(!s.done && !s.roof && s.laid === 5 && s.phase === 'ring' && s.stage === 2, '"done" without the roof: refused');
    s = await plant({ v: 1, said: [0, 1, 2, 3, 4], laid: 5, roof: true });
    check(!s.done && s.roof && s.phase === 'finale' && s.stage === 3 && s.visual.v.roof === 1 && s.visual.v.fin === 0, 'a state play can reach is kept as it is (the roof on, the heart still in the smoke)');
    s = await plant({ v: 2, said: [0, 1, 2, 3, 4] });
    check(s.stage === 0 && s.said === '', 'a saved state of another version: a fresh room');
    s = await plant('esto no es json{');
    check(!s.done && s.stage === 0 && s.said === '', 'an unreadable saved state: a fresh room');
    await ev(p, () => window.__eldom.dev.roomReset()); await wait(600);
    s = await rmState();
  }
  check(s.here && s.view === 'wide' && s.stage === 0 && s.phase === 'voices' && s.said === '' && s.visual.v.bub.every((x) => x === 0), `the room: standing in it, stage ${s.stage}, five full bubbles`);
  check((await bubHots()) === 0 && s.set.bubbleDist.every((d) => d > 4.2), `from the arrival spot no bubble can be touched: they show only near (${s.set.bubbleDist.join(', ')} m)`);
  // nothing can be done before its turn
  for (const id of ['rm-casa', 'rm-anillo', 'rm-corazon']) await ev(p, (i) => window.__eldom.ui.roomTap(i), id);
  await ev(p, () => window.__eldom.ui.roomTap('rm-globo-0')); await wait(500); s = await rmState();
  check(s.view === 'wide' && s.stage === 0 && s.said === '' && s.laid === 0 && !s.roof && !s.done && /demasiado lejos/i.test(await p.locator('#cap-hint').innerText()), 'the house, the ring, the heart and a bubble from afar cannot be used before their turn');
  if (thorough) { // the voices stage is live and the bubble is out of reach: refused, and refused while its distance is unknown
    const read = async () => { const x = await rmState(); return JSON.stringify([x.view, x.stage, x.said, x.laid, x.roof, x.tries, x.hints, x.done]); };
    await reachGate(p, check, { id: 'rm-globo-0', what: 'far bubble', read, dist: async () => (await rmState()).set.bubbleDist[0] });
  }

  // 1. the voices
  if (thorough) await hintLadder(0, /«Amar no es negocio»[\s\S]*«Es elegir, una y otra vez»/, 'stage 0');
  for (const [i, k] of ORDER.entries()) await answer(k, { wrongFirst: thorough && (i === 0 || i === 3), shotName: thorough && i === 0 ? 'room6-02-bubble' : '' });
  s = await until((x) => x.stage === 1, 4000);
  check(ids(s.said).length === 5 && s.said === ORDER.join(',') && s.phase === 'bricks' && s.visual.v.bub.every((x) => x === 1) && s.visual.v.drop.every((x) => x === 1), `the five bubbles are empty and their five bricks lie at his feet, in the order they were answered (${s.said})`);
  if (thorough) { await settle(); await home(); await wait(1800); await shot('room6-03-bricks'); }

  // 2. the bricks: his eyelids are the mood
  if (thorough) { await settle(); await home(); await hintLadder(1, /CEDER, PEDIR, CEDER, CEDER, PEDIR/, 'stage 1'); await ev(p, () => window.__eldom.ui.roomTap('rm-anillo')); await ev(p, () => window.__eldom.ui.roomTap('rm-corazon')); await wait(300); check((await rmState()).view === 'wide', 'the ring and the heart cannot be used before the bricks are laid'); }
  await settle(); await home();
  await tapHot('La casa de a dos'); s = await until((x) => x.view === 'casa' && x.panel, 8000); await wait(900);
  check(s.acts.some((a) => a.act === 'ceder') && s.acts.some((a) => a.act === 'pedir') && /Ladrillo 1 de 5/.test(s.status) && /párpados a medio cerrar/.test(s.status) && s.mood === 'ceder' && s.visual.v.open === 0, `the house: his eyelids are half closed and the plate says it ("${s.status}")`);
  for (let j = 0; j < 5; j++) {
    const want = MOODS[j], other = want === 'ceder' ? 'pedir' : 'ceder';
    s = await rmState();
    check(s.mood === want && s.laid === j, `brick ${j + 1}: his mood is ${want} ("${s.status}")`);
    s = await until((x) => x.visual.v.open === (want === 'pedir' ? 1 : 0), 6000);
    check(s.visual.v.open === (want === 'pedir' ? 1 : 0), `brick ${j + 1}: his eyelids are ${want === 'pedir' ? 'open' : 'half closed'}`);
    if (thorough && (j === 0 || j === 1)) { // the other word leaves the brick unset
      const t0 = s.tries; await act(other).click(); s = await until((x) => x.tries === t0 + 1, 3000);
      check(s.tries === t0 + 1 && s.laid === j && s.visual.v.lay[j] === 0 && /no asienta/.test(s.status), `brick ${j + 1}: ${other.toUpperCase()} when he asks for ${want.toUpperCase()} leaves it unset ("${s.status}")`);
      if (j === 1) await shot('room6-04-open');
    }
    await act(want).click(); s = await until((x) => x.laid === j + 1, 4000); await wait(400);
    check(s.laid === j + 1 && s.visual.v.lay[j] === 1, `brick ${j + 1}: ${want.toUpperCase()} lays it ("${s.status}")`);
  }
  s = await until((x) => x.stage === 2 && x.view === 'wide', 8000);
  check(s.phase === 'ring' && s.laid === 5 && s.visual.v.lay.every((x) => x === 1), 'the five bricks are laid (three ceded, two asked): the roof is next');
  if (thorough) { await settle(); await home(); await shot('room6-05-walls'); }

  // 3. the ring
  if (thorough) { await hintLadder(2, /«entonces sí, soy un pollerudo»/, 'stage 2'); await ev(p, () => window.__eldom.ui.roomTap('rm-corazon')); await wait(300); check((await rmState()).view === 'wide', 'the heart cannot be used before the roof'); }
  await settle(); await home();
  await tapHot('El anillo de brillo'); s = await until((x) => x.view === 'anillo' && x.panel, 8000); await wait(900);
  check(s.acts.some((a) => a.act === 'aceptar') && s.acts.some((a) => a.act === 'negar') && /pollerudo/.test(s.status), `the ring: the Pato says «pollerudo» ("${s.status}")`);
  s = await until((x) => x.visual.v.pol === 1, 3000); check(s.visual.v.pol === 1, 'and the word shows over him');
  if (thorough) {
    await shot('room6-06-ring');
    const t0 = s.tries; await act('negar').click(); s = await until((x) => x.tries === t0 + 1, 3000);
    check(s.tries === t0 + 1 && !s.roof && s.visual.v.roof === 0 && /defender/.test(s.status), `denying it counts a try and the roof stays off ("${s.status}")`);
  }
  await act('aceptar').click(); s = await until((x) => x.roof, 4000); await wait(500);
  check(s.roof && s.visual.v.roof === 1 && /entonces sí, soy un pollerudo/.test(s.status), `accepting it with the chapter's words lays the roof ("${s.status}")`);
  s = await until((x) => x.stage === 3 && x.view === 'wide', 8000);

  // 4. the heart
  await settle(); await home();
  if (thorough) { await hintLadder(3, /Tocá el corazón del humo/, 'stage 3'); await shot('room6-07-roof'); }
  await tapHot('El corazón que se enrosca');
  if (thorough) { s = await until((x) => x.visual.v.fin === 1 && x.visual.v.open === 1, 4000); check(s.visual.v.fin === 1 && s.visual.v.open === 1 && !s.done, 'the heart drifts into the house and lights its fire; his eyes open (the chapter is a moment away)'); await wait(1800); await shot('room6-08-fire'); }
  await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 25000 });
  if (thorough) { await wait(2200); await shot('room6-09-solved'); }
  return rmState();
}

/**
 * Plays floor 7's room (the monkey with his head on fire, three spinners and the things of the quiet life) with real clicks: the ten thoughts that rise in the flames
 * (DEJAR QUE ARDA for what belongs to the fire, BAJARLO A MI LADO for the quiet life, which lands at three spots), the three spinners (reached by walking: at each one
 * the thing below it stills it, the wheel keeps spinning) and the slow hold MIRAR LAS BRASAS (the flames burn down, the gold falls, the hand leaves the temple).
 * `thorough` adds saved states that must be rejected, things touched out of turn, the hint ladder of every stage, wrong choices on both kinds of thought, a wheel
 * given the attention and an interrupted hold. Returns the room's state at the end.
 */
async function playCasiPerdido(p, { check, shot, thorough = false }) {
  const FLOOR = 7, KEY = 'eldom.room.casi-perdido.v1';
  const TH = [
    { text: 'Producir', kind: 'fuego' }, { text: 'Unos mates', kind: 'lado' }, { text: 'La culpa de no estar produciendo', kind: 'fuego' }, { text: 'Pasear con Rita', kind: 'lado' }, { text: 'El rendimiento', kind: 'fuego' },
    { text: 'Hacer música con amigos', kind: 'lado' }, { text: 'Correr detrás del objetivo', kind: 'fuego' }, { text: 'Abrazar a mi novia', kind: 'lado' }, { text: 'Estar distraído', kind: 'fuego' }, { text: 'Volver a la naturaleza de las cosas', kind: 'lado' },
  ];
  const SPOTS = [
    { name: 'arriba a la izquierda, detrás del mono', thing: 'el mate' }, { name: 'abajo a la izquierda, a su costado', thing: 'la correa de Rita' }, { name: 'a la derecha, detrás del mono', thing: 'la guitarra' },
  ];
  const ORDER = [2, 0, 1]; // (the spinners are decided in any order: the farthest first)
  const rmState = async () => (await state(p)).room;
  const until = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await rmState(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(120); } };
  const act = (name) => p.locator(`#rm-acts [data-act="${name}"]`).first();
  /** The camera has stopped (a close look gives way to the room over a second or more: a hotspot is looked for only once it is back). */
  const settle = async () => { let last = null; for (let n = 0; n < 40; n++) { const c = (await state(p)).cam, key = [c.x, c.y, c.z, c.yaw, c.pitch, c.fov].map((v) => v.toFixed(3)).join(); if (key === last) return; last = key; await wait(250); } };
  const tapHot = async (label) => { await settle(); await turnTo(p, label); await clickHot(p, label); };
  const reload = async () => {
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
    await ev(p, () => window.__eldom.dev.released()); await ev(p, (f) => window.__eldom.dev.arrive(f), FLOOR); await waitFloor(p, FLOOR); await wait(2600);
  };
  const hintLadder = async (stage, rx, msg) => {
    await p.locator('#rm-hint').click(); await wait(200); let s = await rmState(); const h1 = s.status;
    check(h1.length > 20 && s.more && s.stage === stage, `${msg}: hint 1 "${h1}"`);
    await p.locator('#rm-more').click(); await wait(200); const h2 = (await rmState()).status;
    await p.locator('#rm-more').click(); await wait(200); s = await rmState();
    check(h2 !== h1 && s.status !== h2 && rx.test(s.status) && !s.more, `${msg}: hint 3 gives the whole answer ("${s.status}") and there is no fourth`);
    if (await p.locator('#rm-close').isVisible()) { await p.locator('#rm-close').click(); await wait(300); }
  };
  /** Stands the visitor `d` metres in front of a world point (on the side the visitor arrived from), facing it. */
  const standAt = async (wx, wz, d) => { const x = wx, z = wz - d; await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [x, z, Math.atan2(-(wx - x), -(wz - z))]); await wait(900); };
  /** On a phone the line said when something shows itself ("cerca tuyo…") sits over the middle of the screen for a few seconds: a tap waits for it to go. */
  const hintGone = async () => { await wait(700); await p.waitForFunction(() => { const e = document.querySelector('#cap-hint'); return !e || e.hidden || !e.textContent.trim(); }, null, { timeout: 9000 }).catch(() => {}); };
  const home = async () => { await ev(p, () => window.__eldom.dev.roamTo(0, 2.7, Math.PI)); await wait(600); };
  const spinHot = (k) => `Una rueda de carga que gira ${SPOTS[k].name}`;
  const spinHots = () => p.locator('.hot:not([hidden])[aria-label^="Una rueda de carga"]').count();
  const ids = (str) => str.split(',').filter(Boolean);
  let s = await rmState();

  if (thorough) {
    // a saved state that makes no sense is rejected and what is valid is kept
    const plant = async (raw) => { await ev(p, ([k, r]) => localStorage.setItem(k, typeof r === 'string' ? r : JSON.stringify(r)), [KEY, raw]); await reload(); return rmState(); };
    s = await plant({ v: 1, stage: 3, said: [0, 1, 2, 3, 4, 5, 6, 7, 8, 12], spun: [0, 1, 2], done: true });
    check(!s.done && s.said === '0,1,2,3,4,5,6,7,8' && s.spun === '' && s.phase === 'thoughts' && s.stage === 0, `a thought that does not exist: the valid prefix is kept, nothing after it (said "${s.said}")`);
    s = await plant({ v: 1, said: [0, 1, 1, 3], spun: [0] });
    check(s.said === '0,1' && s.spun === '' && s.phase === 'thoughts', `a thought decided twice: the valid prefix is kept (said "${s.said}")`);
    s = await plant({ v: 1, said: [0, 1, 2], spun: [0, 1, 2], done: true });
    check(!s.done && s.spun === '' && s.said === '0,1,2', 'spinners decided before the ten thoughts: refused');
    s = await plant({ v: 1, said: [9, 8, 7, 6, 5, 4, 3, 2, 1, 0], spun: [2, 2, 0], done: true });
    check(!s.done && s.said === '9,8,7,6,5,4,3,2,1,0' && s.spun === '2' && s.phase === 'spinners' && s.stage === 1, `a spinner decided twice: the valid prefix is kept (spun "${s.spun}"), the thoughts in the order they were decided`);
    s = await plant({ v: 1, said: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], spun: [0, 5, 1], done: true });
    check(!s.done && s.spun === '0' && s.phase === 'spinners', `a spinner that does not exist: the valid prefix is kept (spun "${s.spun}")`);
    s = await plant({ v: 1, said: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], spun: [0, 1], done: true });
    check(!s.done && s.spun === '0,1' && s.phase === 'spinners' && s.stage === 1, '"done" with one spinner still turning: refused');
    s = await plant({ v: 1, said: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], spun: [1, 0, 2] });
    check(!s.done && s.phase === 'finale' && s.stage === 2 && s.visual.v.fin === 0 && s.visual.v.spun.every((x) => x === 1), 'a state play can reach is kept as it is (the three spinners still, the flames still burning)');
    s = await plant({ v: 2, said: [0, 1, 2] });
    check(s.stage === 0 && s.said === '', 'a saved state of another version: a fresh room');
    s = await plant('esto no es json{');
    check(!s.done && s.stage === 0 && s.said === '', 'an unreadable saved state: a fresh room');
    // the spinners stage is live and a spinner is out of reach: refused, and refused while its distance is unknown
    s = await plant({ v: 1, said: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });
    check(s.phase === 'spinners' && s.spun === '' && s.stage === 1 && s.set.spotDist.every((d) => d > 4.8), `the ten thoughts decided: the spinners are live and all out of reach from the arrival spot (${s.set.spotDist.join(', ')} m)`);
    await reachGate(p, check, { id: 'rm-giro-0', what: 'far spinner', read: async () => { const x = await rmState(); return JSON.stringify([x.view, x.stage, x.said, x.spun, x.tries, x.hints, x.done]); }, dist: async () => (await rmState()).set.spotDist[0] });
    await ev(p, () => window.__eldom.dev.roomReset()); await wait(600);
    s = await rmState();
  }
  check(s.here && s.view === 'wide' && s.stage === 0 && s.phase === 'thoughts' && s.said === '' && s.cur === 0 && s.visual.v.said.every((x) => x === 0), `the room: standing in it, stage ${s.stage}, ten thoughts to decide, the first one rising ("Producir")`);
  check((await p.locator('.hot:not([hidden])[aria-label^="Un pensamiento sube por las llamas: «Producir»"]').count()) === 1 && (await spinHots()) === 0 && s.set.spotDist.every((d) => d > 4.2), `from the arrival spot the thought can be touched and no spinner can: they show only near (${s.set.spotDist.join(', ')} m)`);
  // nothing can be done before its turn
  for (const id of ['rm-giro-0', 'rm-giro-1', 'rm-giro-2', 'rm-llamas']) await ev(p, (i) => window.__eldom.ui.roomTap(i), id);
  await wait(500); s = await rmState();
  check(s.view === 'wide' && s.stage === 0 && s.said === '' && s.spun === '' && !s.done, 'the spinners and the flames cannot be used before the ten thoughts are decided');

  // 1. the thoughts
  if (thorough) await hintLadder(0, /«Producir»[\s\S]*«Unos mates»/, 'stage 0');
  await tapHot('Un pensamiento sube por las llamas'); s = await until((x) => x.view === 'pensamiento' && x.panel, 8000); await wait(900);
  check(s.acts.some((a) => a.act === 'arder' && /DEJAR QUE ARDA/.test(a.text)) && s.acts.some((a) => a.act === 'bajar' && /BAJARLO A MI LADO/.test(a.text)) && /«Producir»/.test(s.status) && /Quedan 10/.test(s.status), `a thought: DEJAR QUE ARDA and BAJARLO A MI LADO ("${s.status}")`);
  if (thorough) {
    await shot('room7-02-thought');
    // a wrong choice sends it back up and counts a try: a thought of the fire put by his side, then one of the quiet life put in the fire
    let t0 = s.tries; await act('bajar').click(); s = await until((x) => x.tries === t0 + 1, 3000);
    check(s.tries === t0 + 1 && s.said === '' && s.cur === 1 && /se quema/.test(s.status) && /Unos mates/.test(s.status), `«Producir» put by his side counts a try and goes back up; the next thought rises ("${s.status}")`);
    s = await until((x) => x.set.shown === 1, 3000); check(s.set.shown === 1, 'the thought that was sent back flies up as the next one appears');
    t0 = s.tries; await act('arder').click(); s = await until((x) => x.tries === t0 + 1, 3000);
    check(s.tries === t0 + 1 && s.said === '' && s.cur === 2 && /no se quema/.test(s.status) && /es lo que querés vivir/.test(s.status), `«Unos mates» put in the fire counts a try and goes back up ("${s.status}")`);
  }
  for (let n = 0; n < 10; n++) {
    s = await rmState(); const c = s.cur, t = TH[c];
    check(t && ids(s.said).length === n && !ids(s.said).includes(String(c)), `thought ${n + 1}: «${t && t.text}» rises (${s.status.slice(0, 60)})`);
    await act(t.kind === 'fuego' ? 'arder' : 'bajar').click(); s = await until((x) => ids(x.said).length === n + 1, 4000);
    check(ids(s.said).includes(String(c)) && s.visual.v.said[c] === 1, `thought ${n + 1}: «${t.text}» ${t.kind === 'fuego' ? 'is let burn' : 'comes down by his side'} ("${s.status.slice(0, 90)}")`);
    if (thorough && n === 1) { await wait(2200); await shot('room7-03-landing'); }
  }
  s = await until((x) => x.stage === 1 && x.view === 'wide', 9000);
  check(ids(s.said).length === 10 && s.phase === 'spinners' && s.visual.v.said.every((x) => x === 1), 'the ten thoughts are decided: the spinners are next');
  s = await until((x) => x.set.glyph.every((g) => g > 0.9) && x.set.flying === 0, 8000);
  check(s.set.glyph.every((g) => g > 0.9), `the quiet life lands at the three spots (the mate, Rita's leash, the guitar): ${s.set.glyph.join(', ')}`);
  if (thorough) { await settle(); await home(); await wait(1500); await shot('room7-04-things'); }

  // 2. the spinners: each is reached by walking and decided
  if (thorough) { await settle(); await home(); await hintLadder(1, /EL MATE, LA CORREA DE RITA y LA GUITARRA/, 'stage 1'); await ev(p, () => window.__eldom.ui.roomTap('rm-llamas')); await wait(300); check((await rmState()).view === 'wide', 'the flames cannot be used before the spinners are decided'); }
  await settle(); await home();
  check((await spinHots()) === 0, 'from the arrival spot no spinner can be touched');
  for (const [i, k] of ORDER.entries()) {
    const set = (await rmState()).set, sp = set.spinAt[k];
    await settle(); await standAt(sp.x, sp.z, 2.6); await hintGone();
    await tapHot(spinHot(k)); s = await until((x) => x.view === `giro-${k}` && x.panel, 8000); await wait(900);
    check(s.acts.some((a) => a.act === 'rueda') && s.acts.some((a) => a.act === 'cosa' && a.text.toLowerCase() === SPOTS[k].thing.toLowerCase()) && s.status.includes(SPOTS[k].thing), `spinner ${i + 1}: the wheel or ${SPOTS[k].thing} ("${s.status}")`);
    if (thorough && i === 0) await shot('room7-05-spinner');
    if (thorough && i < 2) { // the wheel gets the attention: it keeps spinning and counts a try
      const t0 = s.tries; await act('rueda').click(); s = await until((x) => x.tries === t0 + 1, 3000);
      check(s.tries === t0 + 1 && !ids(s.spun).includes(String(k)) && s.set.still[k] < 0.3 && /sigue girando/.test(s.status), `spinner ${i + 1}: the wheel keeps spinning and counts a try ("${s.status}")`);
    }
    const n0 = ids((await rmState()).spun).length;
    await act('cosa').click(); s = await until((x) => ids(x.spun).length === n0 + 1, 4000);
    check(ids(s.spun).includes(String(k)) && s.visual.v.spun[k] === 1 && /se detiene/.test(s.status), `spinner ${i + 1}: ${SPOTS[k].thing} stops the wheel, a still star ("${s.status}")`);
    s = await until((x) => x.set.still[k] > 0.9, 5000); check(s.set.still[k] > 0.9, `spinner ${i + 1}: it is a still star now (${s.set.still.join(', ')})`);
    await until((x) => x.view === 'wide', 6000);
  }
  s = await until((x) => x.stage === 2 && x.view === 'wide', 8000);
  check(s.phase === 'finale' && ids(s.spun).length === 3 && s.visual.v.spun.every((x) => x === 1), 'the three spinners are still: the flames are next');
  if (thorough) { await settle(); await home(); await wait(1500); await shot('room7-06-stars'); }

  // 3. the embers: a slow hold
  await settle(); await home();
  if (thorough) await hintLadder(2, /MIRAR LAS BRASAS/, 'stage 2');
  await tapHot('Las llamas de su cabeza'); s = await until((x) => x.view === 'brasas' && x.panel, 8000); await wait(900);
  check(s.acts.some((a) => a.act === 'brasas') && /apagan las brasas/.test(s.status), `the flames: a slow hold ("${s.status}")`);
  if (thorough) { // a hold that is interrupted does nothing; a second tap on the same button interrupts it too
    await act('brasas').click(); await wait(1200); s = await rmState();
    check(/MIRAR LAS BRASAS · \d/.test(await act('brasas').innerText()) && s.visual.v.watch === 1, 'the hold shows its count and the flames begin to go down');
    await act('brasas').click(); await wait(600); s = await rmState();
    check(!/·/.test(await act('brasas').innerText()) && s.visual.v.watch === 0 && s.visual.v.fin === 0 && !s.done, 'a second tap on the same button interrupts it');
    await act('brasas').click(); await wait(1200); await act('volver').click(); await wait(1500); s = await rmState();
    check(!s.done && s.visual.v.fin === 0 && s.visual.v.watch === 0 && s.set.burn < 0.2, 'leaving interrupts the hold: nothing happens and the flames come back');
    await tapHot('Las llamas de su cabeza'); await until((x) => x.view === 'brasas' && x.panel, 8000); await wait(900);
  }
  await act('brasas').click();
  if (thorough) {
    await wait(3200); await shot('room7-07-watching');
    s = await until((x) => x.visual.v.fin === 1, 9000); check(s.visual.v.fin === 1 && !s.done, 'the hold runs out: the flames burn down (the chapter is a moment away)');
    s = await until((x) => x.set.burn > 0.55 && x.set.hand > 0.4, 8000); check(s.set.burn > 0.55 && s.set.hand > 0.4, `the flames are embers, the gold falls and the hand leaves the temple (burn ${s.set.burn}, hand ${s.set.hand})`);
    await shot('room7-08-embers');
  }
  await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 25000 });
  if (thorough) { await wait(2200); await shot('room7-09-solved'); }
  return rmState();
}

/**
 * What is particular to each room's walkthrough (the `room` and `trials` scenarios read it; a floor with a room in ROOMS needs an entry):
 *   floor, chapter, minSegments (a sanity floor for the chalk lines), play(p, {check, shot, thorough}) → the room's state at the end,
 *   built(set) (what the set reports about itself), hots (labels on screen on arrival), afterSolve(state), solvedRoom(state) (after a
 *   reload), solvedHot (the label of the hotspot that says it is solved), replayHot + replayView (what opens the plate with LEER EL
 *   CAPÍTULO / JUGARLO DE NUEVO), freshRoom(state) (after a reset), midWalk(p) + midOK(state) + midMsg (a step that must survive a reload).
 */
/**
 * The way out of a close look (room inspect, level close view) and of a hint: ← ALEJARSE and CERRAR are whole on screen, at least 44 px
 * tall and not covered by a plate, on whatever screen this is (a phone lying down included); a tap outside the hint closes it, the next
 * tap on empty space steps back, and a tap on an object of the close look keeps doing what it did. Also: what the floor's buttons and
 * plates draw over the artwork is backed by something dark enough to read over a white drawing. Run by phoneview, landscape and dismiss.
 */
const reachOf = (p, sel) => ev(p, (q) => {
  const e = document.querySelector(q);
  if (!e || e.hidden || !e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
  const r = e.getBoundingClientRect();
  const inView = r.left >= -0.5 && r.top >= -0.5 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
  const pts = [[0.5, 0.5], [0.1, 0.15], [0.9, 0.15], [0.1, 0.85], [0.9, 0.85]].map(([u, v]) => [Math.min(innerWidth - 1, Math.max(0, r.left + r.width * u)), Math.min(innerHeight - 1, Math.max(0, r.top + r.height * v))]);
  const free = pts.every(([x, y]) => { const t = document.elementFromPoint(x, y); return t === e || e.contains(t); });
  return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height * 10) / 10, inView, free };
}, sel);
/** A label's own colour and the background drawn behind it, as [r, g, b, alpha] lists. */
const backingOf = (p, sel, fgSel) => ev(p, ([q, g]) => {
  const e = document.querySelector(q);
  if (!e || e.hidden || !e.checkVisibility()) return null;
  const col = (c) => { const v = (c.match(/[\d.]+/g) || []).map(Number); if (v.length === 3) v.push(1); return v; };
  const cs = getComputedStyle(e), fg = g ? getComputedStyle(document.querySelector(g)) : cs;
  return { bg: col(cs.backgroundColor), fg: col(fg.color) };
}, [sel, fgSel || null]);
/** Contrast of a label over a pure WHITE drawing behind its backing: the worst case. */
const contrastOverWhite = (b) => {
  if (!b || b.bg.length < 4) return 0;
  const [r, g, bl, a] = b.bg, [fr, fg, fb, fa = 1] = b.fg;
  const back = [r, g, bl].map((c) => c * a + 255 * (1 - a));
  const front = [fr, fg, fb].map((c, i) => c * fa + back[i] * (1 - fa));
  const lum = (c) => { const v = c.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
  const l1 = lum(front), l2 = lum(back);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
/** A point of the bare 3D view (what a tap on empty space would hit): nothing but the stage under it, clear of every control. */
const bareSpot = (p) => ev(p, () => {
  const W = innerWidth, H = innerHeight;
  const boxes = [...document.querySelectorAll('.portal, #rm-panel, #lv-tip, #floor-actions button, #sound, #dev, .hot, #book-open')].filter((e) => !e.hidden && e.checkVisibility()).map((e) => e.getBoundingClientRect());
  const clear = (x, y) => boxes.every((r) => x < r.left - 14 || x > r.right + 14 || y < r.top - 14 || y > r.bottom + 14);
  for (let v = 0.5; v < 1; v += 0.07) for (let u = 0.97; u > 0.03; u -= 0.06) for (const dv of v === 0.5 ? [0] : [0, -2 * (v - 0.5)]) {
    const x = Math.round(W * u), y = Math.round(H * (v + dv)), t = document.elementFromPoint(x, y);
    if (t && t.closest('#stage') && clear(x, y)) return [x, y];
  }
  return null;
});
const untilNotBusy = async (p) => {
  for (let i = 0; i < 40; i++) { const b = await ev(p, () => { const s = window.__eldom.state(); return (s.level && s.level.busy) || (s.room && s.room.busy); }); if (!b) break; await wait(250); }
  await wait(300);
};
/** Every label on screen from the list reads over a white drawing: a dark backing (opacity at least .7) and a contrast of 4.5:1 or better. */
async function legible(p, what, pairs, tag) {
  const rows = [];
  for (const [q, g] of pairs) { const b = await backingOf(p, q, g); if (b) rows.push(q + ' ' + contrastOverWhite(b).toFixed(1) + ':1 on alpha ' + b.bg[3]); else continue; if (!(b.bg[3] >= 0.7 && contrastOverWhite(b) >= 4.5)) rows.push('LOW ' + q); }
  return { ok: rows.length > 0 && !rows.some((r) => r.startsWith('LOW')), msg: what + ': labels read over a white drawing (' + rows.join(', ') + ')' + tag };
}
async function dialogDismiss(p, shot, log, check) {
  const vp = p.viewportSize(), coarse = await ev(p, () => matchMedia('(pointer: coarse)').matches);
  const tag = ` [${vp.width}×${vp.height}]`;
  const tapAt = async ([x, y]) => { if (coarse) await p.touchscreen.tap(x, y); else await p.mouse.click(x, y); await wait(500); };
  const way = (r, what) => check(!!r && r.inView && r.free && r.h >= 43.5, what + ': whole on screen, uncovered and at least 44 px tall (' + JSON.stringify(r) + ')' + tag);
  const lvs = () => ev(p, () => window.__eldom.state().level);
  const rms = () => ev(p, () => window.__eldom.state().room);
  await ev(p, () => window.__eldom.dev.released());
  // ---- the level (basement 1): close view, a hint on top ----
  await ev(p, () => window.__eldom.dev.levelReset()); await ev(p, () => window.__eldom.dev.levelFloor()); await waitFloor(p, -1); await wait(2600);
  await ev(p, () => window.__eldom.ui.levelGo('wall')); await wait(1700);
  await shot('dismiss-1-level-close');
  way(await reachOf(p, '#lv-back'), 'level close view: ← ALEJARSE');
  { const l = await legible(p, 'level close view', [['#lv-back'], ['#lv-hint'], ['#sound']], tag); check(l.ok, l.msg); }
  await ev(p, () => window.__eldom.ui.levelHint()); await wait(500);
  await shot('dismiss-2-level-hint');
  way(await reachOf(p, '#lv-tip-close'), 'level hint: CERRAR');
  way(await reachOf(p, '#lv-tip-more'), 'level hint: OTRA PISTA');
  { const l = await legible(p, 'level hint plate', [['#lv-tip', '#lv-tip p']], tag); check(l.ok, l.msg); }
  way(await reachOf(p, '#lv-back'), 'level close view with the hint open: ← ALEJARSE still reachable');
  let spot = await bareSpot(p);
  check(!!spot, 'level: there is bare 3D view to tap' + tag);
  if (spot) {
    await tapAt(spot);
    let s = await lvs();
    check(s.tip === '' && s.view === 'wall', 'level: a tap outside the hint closes it and stays in the close view (view ' + s.view + ', tip "' + s.tip + '")' + tag);
    const hp = await hotPoint(p, 'Mover el cuadro');
    if (hp) { await tapAt(hp); await untilNotBusy(p); s = await lvs(); check(s.stage === 1 && s.view === 'wall', 'level: tapping the object keeps working and does not leave the close view (stage ' + s.stage + ', view ' + s.view + ')' + tag); }
    else check(false, 'level: the painting hotspot is tappable' + tag);
    // a drag is a look-around, not a tap
    const [dx, dy] = (await bareSpot(p)) || [vp.width * 0.6, vp.height * 0.5];
    await p.mouse.move(dx, dy); await p.mouse.down(); await p.mouse.move(dx + 60, dy + 20, { steps: 6 }); await p.mouse.up(); await wait(500);
    check((await lvs()).view === 'wall', 'level: dragging to look around does not step back' + tag);
    await tapAt(await bareSpot(p)); await wait(1200);
    s = await lvs();
    check(s.view === 'wide', 'level: a tap on empty space steps back like ← ALEJARSE (view ' + s.view + ')' + tag);
  }
  // ---- the room of floor 1: a hint over the wide view, then the close look ----
  await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.roomReset(); });
  await ev(p, (f) => window.__eldom.dev.arrive(f), 1); await waitFloor(p, 1); await wait(2600);
  await ev(p, () => window.__eldom.ui.roomHint()); await wait(500);
  await shot('dismiss-3-room-hint');
  way(await reachOf(p, '#rm-close'), 'room hint over the wide view: CERRAR');
  way(await reachOf(p, '#rm-back') || await reachOf(p, '#cap-back'), 'room hint over the wide view: the way back (VOLVER AL ASCENSOR) stays uncovered');
  { const l = await legible(p, 'room hint', [['#cap-back'], ['#cap-invite'], ['#tr-open'], ['#rm-hint'], ['#rm-panel', '#rm-status']], tag); check(l.ok, l.msg); }
  const spotW = await bareSpot(p);
  if (spotW) { await tapAt(spotW); check(!(await reachOf(p, '#rm-panel')) && (await rms()).view === 'wide', 'room: a tap outside the hint closes it' + tag); }
  await ev(p, () => window.__eldom.ui.roomGo('screen')); await wait(1900);
  await shot('dismiss-4-room-close');
  way(await reachOf(p, '#rm-back'), 'room close look: ← ALEJARSE');
  { const l = await legible(p, 'room close look', [['#rm-back'], ['#rm-hint']], tag); check(l.ok, l.msg); }
  const panel = await reachOf(p, '#rm-panel');
  check(!!panel && panel.inView, 'room close look: the plate is whole on screen (' + JSON.stringify(panel) + ')' + tag);
  const act = await ev(p, () => { const b = document.querySelector('#rm-acts button:not(:disabled)'); if (!b) return null; const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  if (act) { await tapAt(act); await wait(900); check((await rms()).view === 'screen', 'room: tapping a control of the close look does not leave it' + tag); }
  const spotR = await bareSpot(p);
  check(!!spotR, 'room: there is bare 3D view to tap' + tag);
  if (spotR) { await tapAt(spotR); await wait(1300); const v = (await rms()).view; check(v === 'wide', 'room: a tap on empty space steps back like ← ALEJARSE (view ' + v + ')' + tag); }
}

/**
 * The quick wins of the first-time visitor (feature ux-quick-wins). Run by dismiss, on whatever screen this is.
 *  Q1 PISTA glows after two wrong tries or a stretch of idle time without progress, and opening it stops the glow (a room and the basement level).
 *  Q2 a wrong word at the headphones of Explotar keeps the three notes.   Q3 the line on how to move and look: first arrival only, never with the ring or another line.
 *  Q4 after a freed chapter the book closes on "Capítulo n/9 · Seguí por el piso X, «Title»".   Q5 the small controls are at least 44 px on a touch screen.
 * (Every other scenario starts with the Q3 line already seen: see run().)
 */
async function quickWins(p, shot, log, check) {
  const vp = p.viewportSize(), coarse = await ev(p, () => matchMedia('(pointer: coarse)').matches);
  const tag = ` [${vp.width}×${vp.height}]`;
  const rms = () => ev(p, () => window.__eldom.state().room);
  const lvs = () => ev(p, () => window.__eldom.state().level);
  const hintText = () => ev(p, () => { const e = document.querySelector('#cap-hint'); return e.hidden ? '' : e.textContent; });
  const until = async (fn, ms = 12000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await wait(150); } };
  const COUNT = (n) => `Capítulo ${n}/9 · `;
  /** A track of the record by id: floors move when the band reorders the record, ids do not. */
  const track = (id) => ev(p, (i) => window.__eldom.config().tracks.find((t) => t.id === i), id);
  const nextLine = (n, t) => `${COUNT(n)}Seguí por el piso ${t.floor}, «${t.title}».`;
  await ev(p, () => window.__eldom.dev.released());

  // ---- Q1: PISTA glows (a room) ----
  await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.roomReset(); window.__eldom.dev.nudgeIdle(0); });
  await ev(p, (f) => window.__eldom.dev.arrive(f), 1); await waitFloor(p, 1); await wait(2600);
  let s = await rms();
  check(s.here && !s.nudge && s.tries === 0, 'Q1 room: a fresh floor does not glow' + tag);
  await ev(p, () => window.__eldom.ui.roomGo('screen')); await wait(1900);
  await p.locator('#rm-acts [data-act="probar"]').click(); await wait(500);
  s = await rms(); check(s.tries === 1 && !s.nudge, 'Q1 room: one wrong try does not glow yet (tries ' + s.tries + ')' + tag);
  await p.locator('#rm-acts [data-act="probar"]').click(); await wait(700);
  s = await rms(); check(s.tries === 2 && s.nudge, 'Q1 room: PISTA glows after two wrong tries (tries ' + s.tries + ')' + tag);
  await shot('quick-1-pista-glow');
  const pri = await ev(p, () => { const a = getComputedStyle(document.querySelector('#rm-hint')), b = getComputedStyle(document.querySelector('#cap-invite')); const al = (c) => { const v = c.match(/[\d.]+/g).map(Number); return v.length > 3 ? v[3] : 1; }; return { pista: al(a.color), invite: al(b.color), pistaSize: parseFloat(a.fontSize), inviteSize: parseFloat(b.fontSize) }; });
  check(pri.pista > pri.invite && pri.pistaSize >= pri.inviteSize, `Q1: PISTA reads as the primary action, brighter than INVITAR (alpha ${pri.pista} vs ${pri.invite}, ${pri.pistaSize}px vs ${pri.inviteSize}px)` + tag);
  { const r = await reachOf(p, '#rm-hint'); check(!!r && r.inView && r.free && r.h >= 43.5, 'Q1: the glowing PISTA is whole on screen, uncovered and at least 44 px tall (' + JSON.stringify(r) + ')' + tag); }
  await ev(p, () => window.__eldom.ui.roomHint()); await wait(300);
  s = await rms(); check(!s.nudge, 'Q1 room: opening PISTA stops the glow' + tag);
  await wait(800); s = await rms(); check(!s.nudge, 'Q1 room: and it stays quiet while the stage does not change' + tag);

  // ---- Q1: idle time without progress, only while the floor shows with nothing open over it ----
  await ev(p, () => { window.__eldom.dev.roomReset(); window.__eldom.dev.nudgeIdle(2200); window.__eldom.dev.bookFind(); });
  await wait(900); s = await rms(); check(!s.nudge, 'Q1 idle: not before its time' + tag);
  await ev(p, () => window.__eldom.ui.openBook(0)); await wait(3200);
  check(!(await rms()).nudge, 'Q1 idle: time with the book open does not count' + tag);
  await ev(p, () => window.__eldom.ui.closeBook()); await wait(500);
  check(!(await rms()).nudge, 'Q1 idle: back from the book it counts from where it was, not all at once' + tag);
  s = await until(async () => { const x = await rms(); return x.nudge ? x : null; }, 4500);
  check(!!s && s.nudge && s.tries === 0, 'Q1 idle: PISTA glows after the idle stretch without a single wrong try' + tag);
  await ev(p, () => { window.__eldom.dev.nudgeIdle(0); window.__eldom.dev.roomReset(); }); await wait(300);
  check(!(await rms()).nudge, 'Q1: starting the room again clears the glow' + tag);

  // ---- Q1: the same on the level of the first basement ----
  await ev(p, () => window.__eldom.dev.levelReset()); await ev(p, () => window.__eldom.dev.levelFloor()); await waitFloor(p, -1); await wait(2600);
  check(!(await lvs()).nudge, 'Q1 level: a fresh level does not glow' + tag);
  await ev(p, () => window.__eldom.ui.levelGo('wall')); await wait(1700);
  await ev(p, () => window.__eldom.ui.levelTap('lv-painting')); await untilNotBusy(p);
  await ev(p, () => window.__eldom.ui.levelTap('lv-hatch')); await untilNotBusy(p); await wait(1500);
  for (let i = 0; i < 2; i++) { await ev(p, () => window.__eldom.ui.levelTap('lv-latch')); await wait(800); }
  s = await lvs(); check(s.stage === 2 && s.tries >= 2 && s.nudge, `Q1 level: PISTA glows after two wrong tries at the box (stage ${s.stage}, tries ${s.tries})` + tag);
  await shot('quick-2-level-glow');
  await ev(p, () => window.__eldom.ui.levelHint()); await wait(300);
  check(!(await lvs()).nudge, 'Q1 level: opening PISTA stops the glow' + tag);

  // ---- Q2: Explotar keeps the three notes on a wrong word ----
  const EXPLOTAR = (await track('explotar')).floor;
  await ev(p, () => { window.__eldom.dev.progressReset(); localStorage.setItem('eldom.room.explotar.v1', JSON.stringify({ v: 1, rungs: [0, 1, 2, 3, 4, 5], notes: [0, 1, 2], sung: [], done: false, tries: 0, hints: 0 })); });
  await ev(p, (f) => window.__eldom.dev.arrive(f), EXPLOTAR); await waitFloor(p, EXPLOTAR); await wait(2600);
  s = await rms(); check(s.phase === 'song' && s.notes === '0,1,2', `Q2: Explotar starts at the song with its three notes (phase ${s.phase}, notes "${s.notes}")` + tag);
  await ev(p, () => window.__eldom.ui.roomTap('rm-auriculares')); await wait(2000);
  await p.locator('#rm-acts [data-act="cantar-te"]').click(); await wait(400);
  await p.locator('#rm-acts [data-act="cantar-abuela"]').click(); await wait(600);
  s = await rms();
  check(s.tries === 1 && s.sung === '' && s.notes === '0,1,2' && s.phase === 'song' && s.stage === 2 && s.visual.v.note.join('') === '111', `Q2: a wrong word starts the song again and the three notes stay (sung "${s.sung}", notes "${s.notes}", tries ${s.tries})` + tag);
  check(/orden de la carta/.test(s.status) && !/dispers/i.test(s.status), `Q2: the line no longer says the notes scatter ("${s.status}")` + tag);
  await shot('quick-3-notes-stay');

  // ---- Q3: the line on how to move and look, on the first arrival only ----
  // (Reset and arrival in ONE evaluate: the page keeps drawing frames between two calls, and a visitor standing free on the previous floor would be told how to move there,
  //  using up the one-time line before the arrival this check is about.)
  await ev(p, () => { const d = window.__eldom.dev; d.progressReset(); d.roomless(true); d.nudgeIdle(0); d.moveTipReset(); d.arrive(3); }); await waitFloor(p, 3);
  const want = coarse ? /pulgar[\s\S]*mirar/ : /W, A, S, D[\s\S]*mouse/;
  const seen = await until(async () => { const t = await hintText(); return want.test(t) ? t : ''; }, 26000);
  check(!!seen, `Q3: the first arrival says how to move and look ("${seen}")` + tag);
  if (seen) {
    const geo = await ev(p, () => {
      const r = (q) => { const e = document.querySelector(q); if (!e || e.hidden || !e.checkVisibility()) return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
      const hit = (a, b) => !!a && !!b && a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
      const line = r('#cap-hint');
      return { ring: !!r('#joy-ghost'), overRow: hit(line, r('#floor-actions')), overPlayer: hit(line, r('.portal')), overRing: hit(line, r('#joy')), inView: !!line && line.l >= -0.5 && line.r <= innerWidth + 0.5 && line.b <= innerHeight + 0.5, h: line ? line.b - line.t : 0 };
    });
    check(!geo.ring && !geo.overRow && !geo.overPlayer && !geo.overRing && geo.inView, 'Q3: it never shares the screen with the walking ring, the floor\'s buttons or the player (' + JSON.stringify(geo) + ')' + tag);
    check(geo.h >= 43.5, `Q3: and it is a target of at least 44 px to tap away (${Math.round(geo.h)} px)` + tag);
    await shot('quick-4-move-line');
    await wait(3500); check(want.test(await hintText()), 'Q3: it stays while the visitor does not move' + tag);
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 1500)); // walks a little: it goes a few seconds later
    const gone = await until(async () => (await hintText()) === '', 7000);
    check(!!gone, 'Q3: a few seconds after the visitor walks, it goes' + tag);
  }
  await ev(p, () => { window.__eldom.dev.moveTipReset(); window.__eldom.dev.arrive(4); }); await waitFloor(p, 4); // (one evaluate, for the same reason)
  const again = await until(async () => { const t = await hintText(); return want.test(t) ? t : ''; }, 26000);
  if (again) {
    if (coarse) { const y = await ev(p, () => { const r = document.querySelector('#cap-hint').getBoundingClientRect(); return r.top + r.height / 2; }); await p.touchscreen.tap(vp.width / 2, y); }
    else await p.locator('#cap-hint').click();
    await wait(400);
  }
  check(!!again && (await hintText()) === '', 'Q3: tapping the line takes it away' + tag);
  await ev(p, (f) => window.__eldom.dev.arrive(f), 5); await waitFloor(p, 5);
  let back = false;
  for (let i = 0; i < 18 && !back; i++) { await wait(500); back = want.test(await hintText()); }
  check(!back && (await ev(p, () => localStorage.getItem('eldom.moved.v1'))) === '1', 'Q3: a later arrival does not say it again (it is kept as seen)' + tag);
  await ev(p, () => window.__eldom.dev.roomless(false));

  // ---- Q4: after a freed chapter, the book closes on the next step ----
  // the first four floors are free and Explotar is solved: Pato, the lowest floor still closed, is next (below the one just solved)
  await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.bookAll(4); });
  await ev(p, (f) => window.__eldom.dev.arrive(f), EXPLOTAR); await waitFloor(p, EXPLOTAR); await wait(2600);
  await ev(p, () => window.__eldom.dev.trialSolve());
  const opened = await until(async () => (await state(p)).overlay === 'book', 20000);
  check(!!opened, 'Q4: the freed chapter opens the book' + tag);
  await ev(p, () => window.__eldom.ui.closeBook()); await wait(500);
  const line = await hintText();
  check(line === nextLine(5, await track('pato')), `Q4: the book closes on the next floor still closed ("${line}")` + tag);
  await shot('quick-5-next-step');
  // the first six floors are free and Casi Perdido (chapter 8) is solved: seven chapters are free, and the next floor is No me perdones (chapter 7): floors are not chapters
  const CASI = (await track('casi-perdido')).floor;
  await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.bookAll(6); });
  await ev(p, (f) => window.__eldom.dev.arrive(f), CASI); await waitFloor(p, CASI); await wait(2600);
  await ev(p, () => window.__eldom.dev.trialSolve());
  await until(async () => (await state(p)).overlay === 'book', 20000);
  await ev(p, () => window.__eldom.ui.closeBook()); await wait(500);
  const line2 = await hintText();
  check(line2 === nextLine(7, await track('no-me-perdones')), `Q4: the next floor comes from the floors, not from the chapter numbers ("${line2}")` + tag);
  await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.bookAll(8); });
  const PORTALES = (await track('portales')).floor;
  await ev(p, (f) => window.__eldom.dev.arrive(f), PORTALES); await waitFloor(p, PORTALES); await wait(2600);
  await ev(p, () => window.__eldom.dev.trialSolve());
  await until(async () => (await state(p)).overlay === 'book', 20000);
  await ev(p, () => window.__eldom.ui.closeBook()); await wait(600);
  check((await state(p)).overlay === 'reveal', 'Q4: the ninth chapter keeps its own moment (the reveal), with no extra line over it' + tag);
  await p.locator('#reveal-stay').click(); await wait(500);
  const last = await hintText();
  check(last === COUNT(9) + 'Ya están todos los capítulos en tu libro.', `Q4: with all nine free, a closing line instead ("${last}")` + tag);
  await ev(p, () => window.__eldom.dev.progressReset());

  // ---- Q5: the small controls are at least 44 px on a touch screen ----
  if (!coarse) log('Q5: not a touch screen, the 44 px targets are checked on mobile or landscape');
  else {
    const size = (q) => ev(p, (sel) => { const e = document.querySelector(sel); if (!e || e.hidden || !e.checkVisibility()) return null; const r = e.getBoundingClientRect(); return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 }; }, q);
    const big = (r, what, both) => check(!!r && r.h >= 43.5 && (!both || r.w >= 43.5), `Q5: ${what} is at least 44 px${both ? ' wide and' : ''} tall (${JSON.stringify(r)})` + tag);
    await ev(p, (f) => window.__eldom.dev.arrive(f), 1); await waitFloor(p, 1); await wait(2600);
    big(await size('#sound'), 'SONIDO', true);
    const mini = await size('.portal-mini');
    if (mini) big(mini, 'the player\'s AMPLIAR/MINIMIZAR'); else log('Q5: no mini toggle on this player (skipped)');
    await ev(p, () => window.__eldom.ui.roomHint()); await wait(400);
    big(await size('#rm-close'), 'CERRAR on a room hint'); big(await size('#rm-more'), 'OTRA PISTA on a room hint');
    await ev(p, () => window.__eldom.dev.bookFind()); await ev(p, () => window.__eldom.ui.openBook(0)); await wait(1200);
    big(await size('#bk-close'), 'CERRAR in the book');
    await ev(p, () => window.__eldom.ui.closeBook()); await wait(400);
  }
}

/**
 * Review follow-ups of ux-quick-wins (Q7–Q9). Run by dismiss, on whatever screen this is.
 *  Q7 a plate keeps its bottom above the docked player and its CERRAR / OTRA PISTA bar on screen, with the book icon showing (the plate starts lower then);
 *     the longest hint tier of every floor, and the biggest close-look panels (the ring of eight rays, the clock).
 *  Q9 a pointerdown whose pointerup was lost does not disable the tap that closes a hint; a book that never opened does not leave its next-step line for a later close.
 */
async function plateAndRobustness(p, shot, log, check) {
  let vp = p.viewportSize(), tag = ` [${vp.width}×${vp.height}]`;
  const size0 = vp;
  const rms = () => ev(p, () => window.__eldom.state().room);
  const hintText = () => ev(p, () => { const e = document.querySelector('#cap-hint'); return e.hidden ? '' : e.textContent; });
  const rect = (sel) => ev(p, (q) => { const e = document.querySelector(q); if (!e || e.hidden || !e.checkVisibility()) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height }; }, sel);
  await ev(p, () => window.__eldom.dev.released());

  // ---- Q7: plates against the book icon and the player ----
  const plate = async (what) => {
    const pl = await rect('#rm-panel'), port = await rect('.portal'), book = await rect('#book-open');
    check(!!pl && pl.top >= 0 && pl.bottom <= vp.height + 0.5, `Q7 ${what}: the plate is whole on screen (${pl && Math.round(pl.top)}–${pl && Math.round(pl.bottom)} of ${vp.height})` + tag);
    if (pl && port && vp.width < 640) check(pl.bottom <= port.top + 0.5, `Q7 ${what}: the plate ends above the docked player (${Math.round(pl.bottom)} ≤ ${Math.round(port.top)})` + tag);
    if (pl && book && vp.width < 640) check(pl.top >= book.bottom - 0.5, `Q7 ${what}: and starts below the book icon (${Math.round(pl.top)} ≥ ${Math.round(book.bottom)})` + tag);
    return pl;
  };
  const way = (r, what) => check(!!r && r.inView && r.free && r.h >= 43.5, `Q7 ${what}: whole on screen, uncovered and at least 44 px tall (${JSON.stringify(r)})` + tag);
  await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.bookFind(); });
  let longest = 0, longestFloor = 1;
  for (let f = 1; f <= 9; f++) {
    await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.roomReset(); });
    await ev(p, (n) => window.__eldom.dev.arrive(n), f); await waitFloor(p, f); await wait(2400);
    if (f === 1) check(!!(await reachOf(p, '#book-open')), 'Q7: the book icon is showing on the floor' + tag);
    await ev(p, () => window.__eldom.ui.roomHint()); await wait(250);
    way(await reachOf(p, '#rm-more'), `floor ${f}, first hint: OTRA PISTA`);
    way(await reachOf(p, '#rm-close'), `floor ${f}, first hint: CERRAR`);
    await ev(p, () => { window.__eldom.ui.roomHint(); window.__eldom.ui.roomHint(); }); await wait(300);
    const s = await rms();
    await plate(`floor ${f}, last hint tier (${s.status.length} characters)`);
    way(await reachOf(p, '#rm-close'), `floor ${f}, last hint tier: CERRAR`);
    if (s.status.length > longest) { longest = s.status.length; longestFloor = f; await shot('quick-6-long-plate'); }
  }
  log(`longest hint tier seen: ${longest} characters`);

  // the close looks with the most to hold: the ring of eight rays (and a wrong-code line), and the clock
  await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.roomReset(); });
  await ev(p, (n) => window.__eldom.dev.arrive(n), 1); await waitFloor(p, 1); await wait(2400);
  await ev(p, () => window.__eldom.ui.roomGo('screen')); await wait(1900);
  await p.locator('#rm-acts [data-act="probar"]').click(); await wait(400);
  await ev(p, () => window.__eldom.ui.roomHint()); await wait(300);
  await plate('the ring of eight rays with a hint');
  way(await reachOf(p, '#rm-more'), 'the ring with a hint: OTRA PISTA');
  await shot('quick-7-ring-plate');
  await ev(p, () => { localStorage.setItem('eldom.room.en-una.v1', JSON.stringify({ v: 1, stage: 1, spokes: [1, 0, 1, 1, 0, 0, 1, 0], clock: [0, 3, 4, 7], cupTurned: false, done: false, tries: 0, hints: 0 })); window.__eldom.dev.arrive(1); });
  await waitFloor(p, 1); await wait(2400);
  await ev(p, () => window.__eldom.ui.roomGo('screen')); await wait(1900);
  await ev(p, () => window.__eldom.ui.roomHint()); await wait(300);
  await plate('the clock with a hint');
  way(await reachOf(p, '#rm-more'), 'the clock with a hint: OTRA PISTA');
  await ev(p, () => { window.__eldom.dev.roomReset(); });

  // a short phone held upright (360 × 640): the plates have less room than the content, so they scroll inside and keep their bar
  if (size0.width < 640) {
    await p.setViewportSize({ width: 360, height: 640 }); vp = { width: 360, height: 640 }; tag = ' [360×640]'; await wait(900);
    const scrolls = (what) => ev(p, () => { const b = document.querySelector('#rm-body'); return !!b && b.scrollHeight > b.clientHeight + 1; }).then((v) => log('Q7 ' + what + ': the content ' + (v ? 'scrolls inside the plate' : 'fits')));
    await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.roomReset(); });
    await ev(p, (n) => window.__eldom.dev.arrive(n), longestFloor); await waitFloor(p, longestFloor); await wait(2400);
    await ev(p, () => { window.__eldom.ui.roomHint(); window.__eldom.ui.roomHint(); window.__eldom.ui.roomHint(); }); await wait(400);
    await plate('short phone, longest hint (floor ' + longestFloor + ')'); way(await reachOf(p, '#rm-close'), 'short phone, longest hint: CERRAR'); await scrolls('short phone, longest hint');
    await shot('quick-8-short-phone-plate');
    await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.roomReset(); });
    await ev(p, (n) => window.__eldom.dev.arrive(n), 1); await waitFloor(p, 1); await wait(2400);
    await ev(p, () => window.__eldom.ui.roomGo('screen')); await wait(1900);
    await p.locator('#rm-acts [data-act="probar"]').click(); await wait(400);
    await ev(p, () => window.__eldom.ui.roomHint()); await wait(300);
    await plate('short phone, the ring with a hint'); way(await reachOf(p, '#rm-more'), 'short phone, the ring with a hint: OTRA PISTA'); await scrolls('short phone, the ring');
    await p.setViewportSize({ width: size0.width, height: size0.height }); vp = size0; tag = ` [${vp.width}×${vp.height}]`; await wait(900);
    await ev(p, () => { window.__eldom.dev.roomReset(); });
  }

  // ---- Q9: a lost pointerup must not disable the tap that closes a hint ----
  await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.roomReset(); });
  await ev(p, (n) => window.__eldom.dev.arrive(n), 1); await waitFloor(p, 1); await wait(2400);
  await ev(p, () => window.__eldom.ui.roomHint()); await wait(300);
  check((await rms()).panel, 'Q9: a hint is open over the wide view' + tag);
  await ev(p, () => { document.querySelector('#stage').dispatchEvent(new PointerEvent('pointerdown', { pointerId: 77, pointerType: 'touch', clientX: Math.round(innerWidth * 0.9), clientY: Math.round(innerHeight * 0.5), bubbles: true })); }); // (its pointerup never comes)
  await wait(800);
  const spot = await bareSpot(p);
  check(!!spot, 'Q9: there is bare 3D view to tap' + tag);
  if (spot) {
    const coarse = await ev(p, () => matchMedia('(pointer: coarse)').matches);
    if (coarse) await p.touchscreen.tap(spot[0], spot[1]); else await p.mouse.click(spot[0], spot[1]);
    await wait(600);
    check(!(await rms()).panel, 'Q9: after a stale touch entry, a tap outside the hint still closes it' + tag);
  }

  // ---- Q9: a book that did not open leaves no next-step line for a later close ----
  await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.roomReset(); window.__eldom.dev.bookFind(); });
  await ev(p, (n) => window.__eldom.dev.arrive(n), 1); await waitFloor(p, 1); await wait(2400);
  await ev(p, () => window.__eldom.ui.invite(1)); await wait(400); // (another dialog holds the screen when the chapter arrives)
  await ev(p, () => window.__eldom.dev.trialSolve());
  await wait(4500);
  check((await state(p)).overlay === 'invite', 'Q9: the chapter arrived while another dialog was open, so the book did not open' + tag);
  await ev(p, () => window.__eldom.ui.closeInvite()); await wait(400);
  await ev(p, () => window.__eldom.ui.openBook(0)); await wait(800);
  await ev(p, () => window.__eldom.ui.closeBook()); await wait(500);
  const stray = await hintText();
  check(!/Capítulo \d\/9/.test(stray), `Q9: closing the book later says nothing about the next step ("${stray}")` + tag);
  await ev(p, () => window.__eldom.dev.progressReset());
}

const ROOM_WALKS = {
  'en-una': {
    floor: 1, chapter: 'cap-1', minSegments: 6000, play: playEnUna,
    built: (set) => set.codeDots === 83 && set.contours > 10000 && set.gold > 40 && set.silver > 30,
    tierBuilt: (set) => set.codeDots === 83 && set.contours > 5000,
    hots: [/^La pantalla de la máquina/, /^Una taza de café/],
    afterSolve: (s) => s.visual.shut > 0.98,
    solvedRoom: (s) => s.visual.shut > 0.98 && s.visual.mono > 0.98,
    solvedHot: /el mono te mira/,
    replayHot: 'La pantalla de la máquina', replayView: 'screen',
    freshRoom: (s) => s.visual.shut === 0 && s.visual.mode === 'code',
    async midWalk(p) {
      await ev(p, () => window.__eldom.ui.roomTap('rm-screen')); await wait(1500);
      await p.locator('#rm-acts [data-act="spoke-0"]').click(); await p.locator('#rm-acts [data-act="spoke-2"]').click();
    },
    midOK: (s) => s.spokes === '10100000' && s.visual.spokes === '10100000', midMsg: 'a reload keeps the spokes that were set',
  },
  'que-te-esta-pasando': {
    floor: 2, chapter: 'cap-2', minSegments: 8000, play: playSistema,
    built: (set) => set.wire === 'sustancias,amor,plata,exito' && set.contours > 8000 && set.gold > 40 && set.silver > 30 && set.pills === 4,
    tierBuilt: (set) => !!set.wire,
    hots: [/^El hueco/, /^Un laberinto/, /^Un edificio/, /^Un cohete/, /^Una nube/, /^Cápsulas/],
    afterSolve: (s) => s.visual.v.quiet > 0.98 && s.visual.v.solved === 1,
    solvedRoom: (s) => s.visual.v.quiet > 0.98 && s.visual.v.solved === 1 && s.visual.v.cut.every((x) => x === 1),
    solvedHot: /se habita/,
    replayHot: 'El hueco', replayView: 'hole',
    freshRoom: (s) => s.visual.v.quiet === 0 && s.visual.v.solved === 0 && s.visual.v.cut.every((x) => x === 0),
    async midWalk(p) {
      await ev(p, () => window.__eldom.ui.roomTap('rm-sustancias')); await wait(1500);
      await p.locator('#rm-acts [data-act="cortar-sustancias"]').click(); await wait(2200);
    },
    midOK: (s) => s.cuts === 'sustancias' && s.visual.v.cut[3] === 1 && s.visual.v.quiet === 0, midMsg: 'a reload keeps what was cut (the chimney stays out, the rest runs)',
  },
  'el-lado-oscuro-del-mono': {
    floor: 3, chapter: 'cap-3', minSegments: 8000, play: playGrito,
    built: (set) => set.contours > 8000 && set.teeth === 19 && set.breakable === 8 && set.shards === 8 && set.gold > 40 && set.silver > 30,
    tierBuilt: (set) => set.shards === 8,
    hots: [/^Salpicaduras/, /^El pelo/, /^Una firma/, /^La boca/],
    afterSolve: (s) => s.visual.v.calm === 1 && s.visual.v.word === 1 && s.fixed === s.need,
    solvedRoom: (s) => s.visual.v.calm === 1 && s.visual.v.word === 1 && s.visual.v.fix.filter((x) => x === 1).length === s.need && s.visual.v.shard.every((x) => x === 0),
    solvedHot: /remendados/,
    replayHot: 'La boca', replayView: 'dientes',
    freshRoom: (s) => s.visual.v.calm === 0 && s.visual.v.tag === 1 && s.visual.v.fix.every((x) => x === 0) && s.noticed === '',
    async midWalk(p) {
      await ev(p, () => window.__eldom.ui.roomTap('rm-salpicadura')); await wait(1500);
      await p.locator('#rm-acts [data-act="sentir-calor"]').click(); await wait(500);
    },
    midOK: (s) => s.noticed === 'calor' && s.visual.v.sign[0] === 1 && s.visual.v.tag === 1, midMsg: 'a reload keeps the sign that was noticed (the heat) and nothing else',
  },
  'que-carajo': {
    floor: 4, chapter: 'cap-4', minSegments: 6000, play: playCarajo,
    built: (set) => set.contours > 3000 && set.route === 'IDDID' && set.things === 5 && set.drops === 3,
    tierBuilt: (set) => set.route === 'IDDID' && set.things === 5,
    hots: [/^La palma de la mano izquierda/, /^Las dos manos/, /^Las tres gotas/, /^Un ramal de las marcas de arrastre, hacia la izquierda/, /^Un ramal de las marcas de arrastre, hacia la derecha/],
    afterSolve: (s) => s.visual.v.calm === 1 && s.held === 5,
    solvedRoom: (s) => s.visual.v.calm === 1 && s.visual.v.held === 5 && s.visual.v.forks === 5 && s.visual.v.seen === 1 && s.held === 5,
    solvedHot: /casi quietas/,
    replayHot: 'Las tres gotas', replayView: 'gotas',
    freshRoom: (s) => s.visual.v.calm === 0 && s.visual.v.held === 0 && s.visual.v.forks === 0 && s.held === 0,
    async midWalk(p) {
      await ev(p, () => window.__eldom.ui.roomTap('rm-ramal-0-i')); await wait(800); // the first fork, the right turn (left)
    },
    midOK: (s) => s.forks === 1 && s.found === 0 && s.visual.v.forks === 1 && s.held === 0, midMsg: 'a reload keeps the first turn that was taken (and nothing else)',
  },
  'no-me-perdones': {
    floor: 8, chapter: 'cap-7', minSegments: 3000, play: playVacio,
    built: (set) => set.contours > 3000 && set.castles.length === 3,
    tierBuilt: (set) => set.castles.length === 3 && set.contours > 2500,
    hots: [/^Una estrella chiquita/],
    afterSolve: (s) => s.visual.v.calm === 1 && s.placed,
    solvedRoom: (s) => s.visual.v.calm === 1 && s.visual.v.down === 1 && s.visual.v.open.every((x) => x === 1) && s.visual.v.far === 1 && s.placed,
    solvedHot: /quieto/,
    replayHot: 'El vaso', replayView: 'vaso',
    freshRoom: (s) => s.visual.v.calm === 0 && s.visual.v.open.every((x) => x === 0) && s.visual.v.glass === 0 && s.steps === 0,
    async midWalk(p) {
      await ev(p, () => window.__eldom.ui.roomTap('rm-estrella')); await wait(1900); // (one step toward the star, walked)
    },
    midOK: (s) => s.steps === 1 && s.visual.v.steps === 1 && s.open === '' && s.stage === 0, midMsg: 'a reload keeps the first step toward the star (and nothing else)',
  },
  'portales': {
    floor: 9, chapter: 'cap-9', minSegments: 5000, play: playPortales,
    built: (set) => set.contours > 25000 && set.roots === 4 && set.spirals === 3 && set.ribbons > 300,
    tierBuilt: (set) => set.roots === 4 && set.spirals === 3,
    hots: [/^Una raíz del árbol/],
    afterSolve: (s) => s.visual.v.done === 1 && s.visual.v.open === 1,
    solvedRoom: (s) => s.visual.v.done === 1 && s.visual.v.open === 1 && s.visual.v.at.join('') === '0123' && s.visual.v.spin.join(',') === '-1,1,-1',
    solvedHot: /vuelta a vos/,
    replayHot: 'El portal', replayView: 'portal',
    freshRoom: (s) => s.visual.v.done === 0 && s.visual.v.open === 0 && s.visual.v.seen === 0 && s.visual.v.at.every((x) => x === -1) && s.roots === ',,,',
    async midWalk(p) {
      await ev(p, () => window.__eldom.ui.roomTap('rm-raiz-0')); await wait(1500);
      await p.locator('#rm-acts [data-act="perro"]').click(); await wait(400);
    },
    midOK: (s) => s.roots === 'perro,,,' && s.visual.v.at.join(',') === '0,-1,-1,-1' && s.stage === 0, midMsg: 'a reload keeps the thing left in the first root (and nothing else)',
  },
  'explotar': {
    floor: 6, chapter: 'cap-6', minSegments: 8000, play: playExplotar,
    built: (set) => set.contours > 14000 && set.rungs === 6 && set.notes === 3 && set.hummers >= 4,
    tierBuilt: (set) => set.rungs === 6 && set.notes === 3,
    hots: [/^Un peldaño de la hebra/],
    afterSolve: (s) => s.visual.v.done === 1 && s.visual.v.step === 1,
    solvedRoom: (s) => s.visual.v.done === 1 && s.visual.v.rung.every((x) => x === 1) && s.visual.v.note.every((x) => x === 1) && s.visual.v.song === 1,
    solvedHot: /de no heredar la misma tristeza/,
    replayHot: 'El mono siguió caminando', replayView: 'camino',
    freshRoom: (s) => s.visual.v.done === 0 && s.visual.v.rung.every((x) => x === 0) && s.visual.v.note.every((x) => x === 0) && s.rungs === '',
    async midWalk(p) {
      await ev(p, () => window.__eldom.ui.roomTap('rm-peldano-0')); await wait(1500);
      await p.locator('#rm-acts [data-act="no-heredar"]').click(); await wait(400);
    },
    midOK: (s) => s.rungs === '0' && s.visual.v.rung[0] === 1 && s.stage === 0, midMsg: 'a reload keeps the rung that was let go (and nothing else)',
  },
  'pato': {
    floor: 5, chapter: 'cap-5', minSegments: 10000, play: playPato,
    built: (set) => set.contours > 10000 && set.bubbles === 5 && set.bricks === 5 && set.places === 5,
    tierBuilt: (set) => set.bubbles === 5 && set.bricks === 5,
    hots: [], // (the bubbles show only near, and the house, the ring and the heart wait for their turn: nothing can be touched from the arrival spot)
    afterSolve: (s) => s.visual.v.fin === 1 && s.visual.v.roof === 1 && s.visual.v.open === 1,
    solvedRoom: (s) => s.visual.v.fin === 1 && s.visual.v.roof === 1 && s.visual.v.lay.every((x) => x === 1) && s.visual.v.bub.every((x) => x === 1),
    solvedHot: /nuestro fuego/,
    replayHot: 'La casa', replayView: 'casa',
    freshRoom: (s) => s.visual.v.fin === 0 && s.visual.v.roof === 0 && s.visual.v.bub.every((x) => x === 0) && s.said === '',
    async midWalk(p) {
      const b = (await state(p)).room.set.bubbleAt[4];
      await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [b.x, b.z - 2.4, Math.atan2(0, -2.4)]); await wait(1500);
      const label = 'Un globo de diálogo del Pato, el globo de abajo, a la derecha';
      await turnTo(p, label); await clickHot(p, label); await wait(1500);
      await p.locator('#rm-acts [data-act="capitulo"]').click(); await wait(500);
    },
    midOK: (s) => s.said === '4' && s.visual.v.bub[4] === 1 && s.stage === 0, midMsg: 'a reload keeps the bubble that was answered (and nothing else)',
  },
  'casi-perdido': {
    floor: 7, chapter: 'cap-8', minSegments: 8000, play: playCasiPerdido,
    built: (set) => set.contours > 20000 && set.thoughts === 10 && set.spots === 3 && set.spinners === 3 && set.gold > 40 && set.silver > 30,
    tierBuilt: (set) => set.thoughts === 10 && set.spinners === 3,
    hots: [/^Un pensamiento sube por las llamas/],
    afterSolve: (s) => s.visual.v.fin === 1,
    solvedRoom: (s) => s.visual.v.fin === 1 && s.visual.v.spun.every((x) => x === 1) && s.visual.v.said.every((x) => x === 1),
    solvedHot: /no está mal/,
    replayHot: 'Las brasas', replayView: 'brasas',
    freshRoom: (s) => s.visual.v.fin === 0 && s.visual.v.said.every((x) => x === 0) && s.visual.v.spun.every((x) => x === 0) && s.said === '',
    async midWalk(p) {
      await ev(p, () => window.__eldom.ui.roomTap('rm-pensamiento')); await wait(1500);
      await p.locator('#rm-acts [data-act="arder"]').click(); await wait(500);
    },
    midOK: (s) => s.said === '0' && s.visual.v.said[0] === 1 && s.stage === 0 && s.cur === 1, midMsg: 'a reload keeps the thought that was let burn (and nothing else)',
  },
};

const SCENARIOS = {
  // The early entrance (/amigxs) as the mail's link opens it: a fresh session (nothing stored), the dedication and its two
  // buttons (the elevator first) and «ALGO SE ROMPIÓ»; "Escuchar el disco" → the first song plays from that one tap (nothing inside the player is touched), with the
  // nine songs listed in the band's order; a song from the list plays from its own start; "Entrar al Elevador" → the cabin,
  // at the site's own address, and the building stays open on that device after a reload. Meanwhile the public page
  // still counts down for everyone else, without the report button. From the cabin a report is sent, and an error the
  // page does not handle is reported by itself: both land in the "Reportes" sheet of the mock (the real Code.gs).
  // Run with --viewport mobile (or both), and with --url for the deployed site.
  async amigxs(p, shot, log) {
    const check = (ok, what) => { log((ok ? 'ok    ' : 'FAIL  ') + what); if (!ok) throw new Error(what); };
    const cfg = await ev(p, () => window.__eldom.config());
    const record = cfg.tracks.filter((t) => t.album === 'elodm').sort((a, b) => a.floor - b.floor);
    const before = Date.parse(cfg.release) > Date.now();
    const pub = await state(p);
    if (before) check(pub.phase === 'prelaunch' && !pub.friends.admitted, 'the public page still counts down for a visitor without the link');
    check(!pub.report.on && !(await p.locator('#report-open').isVisible()), 'no «ALGO SE ROMPIÓ» for a visitor without the link');
    const size = p.viewportSize();
    const vp = Object.keys(VIEWPORTS).find((k) => VIEWPORTS[k].viewport.width === size.width && VIEWPORTS[k].viewport.height === size.height) || 'desktop'; // the run's own device
    const touch = !!VIEWPORTS[vp].hasTouch;
    const root = p.url().split('#')[0].split('?')[0];
    const link = new URL(FRIENDS_PATH, root).href;
    const ctx = await p.context().browser().newContext(VIEWPORTS[vp]); // a new session: no storage, no earlier visit
    if (/^https?:\/\/(127\.0\.0\.1|localhost)/.test(root) || flag('dist')) await ctx.addInitScript(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.effectiveDirective} ${e.blockedURI}`)); });
    await ctx.route(/^https:\/\/tracker\.metricool\.com\//, (route) => TrackerMock.fulfill(route)); // never a visit from a test
    LeadsMock.reset();
    if (!flag('real-leads')) await ctx.route(/^https:\/\/script\.google(usercontent)?\.com\//, (route) => LeadsMock.fulfill(route)); // reports reach the mock sheet only
    const reports = () => { const sh = LeadsMock.sim.book.getSheetByName('Reportes'); return sh ? sh.cells.slice(1) : []; };
    const q = await ctx.newPage();
    const errors = [];
    q.on('pageerror', (e) => errors.push(e.message));
    const qshot = async (label) => { const file = path.join(SHOTS, `${vp}-amigxs-${label}.png`); await q.screenshot({ path: file }); log(`shot ${path.relative(ROOT, file)}`); };
    const press = (sel) => (touch ? q.locator(sel).first().tap({ timeout: 8000 }) : q.locator(sel).first().click({ timeout: 8000 }));
    const qs = () => q.evaluate(() => window.__eldom.state());
    const until = async (pred, ms) => { const t0 = Date.now(); let s = await qs(); while (!pred(s) && Date.now() - t0 < ms) { await wait(300); s = await qs(); } return s; };
    try {
      const res = await q.goto(link);
      check(!!res && res.status() === 200, `${link} answers 200 (${res && res.status()})`);
      await q.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 });
      await q.evaluate(() => window.__eldom.ready);
      await q.waitForFunction(() => document.getElementById('boot').hidden, null, { timeout: 20000 });
      const a = await qs();
      check(a.friends.here && a.friends.admitted && a.overlay === 'amigxs' && a.friends.view === 'dedication', `the link opens the dedication (overlay ${a.overlay}, view ${a.friends.view})`);
      check(a.remainingMs <= 0, 'this device finds the building open (no countdown)');
      const title = (await q.locator('#fr-title').textContent()).trim(), lines = await q.locator('#fr-dedication p').count();
      check(!!title && lines > 0 && (await q.locator('#fr-title').isVisible()), `dedication shown: «${title}» (${lines} lines)`);
      check((await q.locator('#fr-enter.fr-main').isVisible()) && (await q.locator('#fr-enter').textContent()).trim() === 'ENTRAR AL ELEVADOR', 'main button «ENTRAR AL ELEVADOR» visible');
      check((await q.locator('#fr-listen:not(.fr-main)').isVisible()) && (await q.locator('#fr-listen').textContent()).trim() === 'ESCUCHAR EL DISCO', 'second button «ESCUCHAR EL DISCO» visible');
      check((await q.locator('#fr-dedication').textContent()).includes('ALGO SE ROMPIÓ') && (await q.locator('#report-open').isVisible()), 'the dedication asks for reports and «ALGO SE ROMPIÓ» is on screen');
      check((await q.locator(PLAYER_FRAMES).count()) === 0, 'no player before the tap');
      await qshot('dedication');

      await press('#fr-listen');
      await q.waitForSelector('iframe[src*="youtube.com/embed"]', { timeout: 15000 });
      const src = await q.locator('iframe[src*="youtube.com/embed"]').getAttribute('src');
      check(src.includes('/embed/' + record[0].youtubeVideoId) && src.includes(`start=${record[0].youtubeStartSeconds}&`) && src.includes('autoplay=1'), `the player opens at the first song (${src.split('?')[0].split('/').pop()}, start=${record[0].youtubeStartSeconds}, autoplay)`);
      const b = await qs();
      check(JSON.stringify(b.friends.list) === JSON.stringify(record.map((t) => t.id)), `the nine songs, in order: ${record.map((t) => t.title).join(' · ')}`);
      const shown = (await q.locator('#fr-list .fr-t').allTextContents()).map((s) => s.trim());
      check(JSON.stringify(shown) === JSON.stringify(record.map((t) => t.title)), 'the list shows their titles in that order');
      check(!(await q.locator('#report-open').isVisible()), 'the report button steps aside while the list is on screen');
      // it must start by itself: nothing inside the player is clicked (an ad that starts counts as started, then it is skipped when allowed)
      const tTap = Date.now();
      const yt = q.frameLocator('iframe[src*="youtube.com/embed"]');
      const adShowing = async () => (await yt.locator('.html5-video-player.ad-showing, .ytp-ad-player-overlay, .ytp-ad-text').count().catch(() => 0)) > 0;
      let s1 = await until((s) => s.portal && s.portal.playing, 20000), sawAd = false;
      if (!(s1.portal && s1.portal.playing)) sawAd = await adShowing();
      check(!!(s1.portal && s1.portal.playing) || sawAd, `the first song starts from the tap alone, in ${((Date.now() - tTap) / 1000).toFixed(1)} s${sawAd ? ' (an ad first)' : ''}`);
      const inFirst = (s) => s.portal && s.portal.playing && s.portal.diag.currentTime > 0.5 && s.portal.diag.currentTime < record[1].youtubeStartSeconds;
      const tAd = Date.now();
      for (s1 = await qs(); !inFirst(s1) && Date.now() - tAd < 150000; s1 = await until(inFirst, 3000)) {
        if (await adShowing()) { sawAd = true; await yt.locator('.ytp-ad-skip-button, .ytp-skip-ad-button, .ytp-ad-skip-button-modern, button[id^="skip-button"]').first().click({ timeout: 1000 }).catch(() => {}); }
      }
      check(inFirst(s1) && s1.friends.current === record[0].id, `«${record[0].title}» is playing at ${(s1.portal.diag.currentTime || 0).toFixed(1)} s and is marked in the list`);
      await qshot('playing');

      const third = record[2];
      await press(`#fr-list button[data-track="${third.id}"]`);
      await wait(800);
      const src3 = await q.locator('iframe[src*="youtube.com/embed"]').getAttribute('src');
      const s3 = await until((s) => s.portal && s.portal.playing && s.portal.diag.currentTime >= third.youtubeStartSeconds - 1, 25000);
      check(src3.includes(`start=${third.youtubeStartSeconds}&`) && s3.friends.current === third.id, `a song from the list plays from its start: «${third.title}» (${third.youtubeStartSeconds} s)${s3.portal && s3.portal.playing ? ` at ${s3.portal.diag.currentTime.toFixed(1)} s` : ' (not playing yet: an ad?)'}`);

      await press('#fr-enter');
      const c = await until((s) => s.phase === 'cabin', 25000);
      check(c.phase === 'cabin' && !c.overlay && !c.portal, `«ENTRAR AL ELEVADOR» walks into the cabin (phase ${c.phase}, player ${c.portal ? 'open' : 'closed'})`);
      check(c.path === new URL(root).pathname, `the address becomes the site's own (${c.path})`);
      await wait(1200);
      await qshot('cabin');
      // «ALGO SE ROMPIÓ» from the cabin: a line, a contact, and where the visitor was goes along
      check(await q.locator('#report-open').isVisible(), '«ALGO SE ROMPIÓ» is on screen in the cabin');
      await press('#report-open');
      await q.locator('#report-msg').fill('Prueba: el botón del piso 3 no respondió');
      await q.locator('#report-contact').fill('@prueba.amigxs');
      await qshot('report');
      await press('#report-send');
      await q.waitForFunction(() => /Gracias/.test(document.getElementById('report-status').textContent), null, { timeout: 20000 });
      const man = reports().find((row) => row[1] === 'Persona');
      check(!!man && man[2] === 'Prueba: el botón del piso 3 no respondió' && man[3] === '@prueba.amigxs' && /cabin/.test(man[4]) && man[5].includes('×') && !!man[10],
        `the report reached the sheet: «${man && man[2]}» · ${man && man[4]} · ${man && man[6]}`);
      await q.waitForFunction(() => document.getElementById('report').hidden, null, { timeout: 8000 });
      // an error nobody handles is reported by itself (and only once)
      await q.evaluate(() => { for (let i = 0; i < 2; i++) setTimeout(() => { throw new Error('amigxs: automatic report test'); }, 0); });
      const t0 = Date.now();
      while (!reports().some((row) => row[1] === 'Automático') && Date.now() - t0 < 15000) await wait(300);
      await wait(1500);
      const auto = reports().filter((row) => row[1] === 'Automático');
      check(auto.length === 1 && auto[0][2].includes('amigxs: automatic report test'), `an unhandled error was reported by itself, once (${auto.length}): ${auto[0] ? auto[0][2].slice(0, 90) : '—'}`);
      errors.splice(0, errors.length, ...errors.filter((m) => !m.includes('amigxs: automatic report test'))); // (thrown on purpose)
      await q.reload();
      await q.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 });
      await q.evaluate(() => window.__eldom.ready);
      const r = await until((s) => s.phase === 'open', 15000);
      check(r.phase === 'open' && r.remainingMs <= 0, `after a reload at the site's address the building stays open on this device (phase ${r.phase})`);
      const v = (await q.evaluate(() => window.__csp || [])).filter(previewToolbar);
      check(!v.length, 'no CSP violations' + (v.length ? ': ' + [...new Set(v)].join(' | ') : ''));
      check(!errors.length, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
    } catch (e) {
      await qshot('failure').catch(() => {});
      throw e;
    } finally {
      await ctx.close();
    }
  },
  async smoke(p, shot, log) {
    await shot('prelaunch');
    const vp = p.viewportSize();
    await p.mouse.move(vp.width * 0.8, vp.height * 0.35);
    await wait(1500);
    await shot('prelaunch-look');
    if (!SPOTIFY_ON) {
      const bad = await youtubeOnlyIssues(p);
      log((bad.length ? 'FAIL  ' : 'ok    ') + 'YouTube only, no Spotify text and no platform question in a normal visit' + (bad.length ? ': ' + bad.join(' | ') : ''));
      if (bad.length) throw new Error('youtube-only: ' + bad.join(' | '));
    }
  },
  async form(p, shot, log) {
    await ev(p, () => window.__eldom.dev.clearLead());
    await ev(p, () => window.__eldom.ui.openForm());
    await wait(2400);
    await shot('form-open');
    await clickSubmit(p);
    await wait(500);
    await shot('form-errors-empty');
    await p.locator('#lead-consent').check({ force: true });
    await clickSubmit(p);
    await wait(400);
    await shot('form-errors-nocontact');
    await p.fill('#lead-whatsapp', '099 123');
    await p.fill('#lead-instagram', 'mal..usuario');
    await clickSubmit(p);
    await wait(400);
    await shot('form-errors-invalid');
    await p.fill('#lead-whatsapp', '');
    await p.fill('#lead-instagram', '');
    await p.fill('#lead-name', 'Prueba');
    await p.fill('#lead-email', 'prueba@example.com');
    await clickSubmit(p);
    await wait(900);
    await shot('form-success');
    await wait(5500);
    await shot('form-after');
    log('stored leads: ' + (await ev(p, () => localStorage.getItem('eldom.leads.v1'))));
    await ev(p, () => window.__eldom.ui.openForm());
    await wait(2000);
    await p.fill('#lead-email', 'PRUEBA@example.com ');
    await p.locator('#lead-consent').check({ force: true });
    await clickSubmit(p);
    await wait(900);
    await shot('form-duplicate');
    log('stored leads after duplicate: ' + (await ev(p, () => JSON.parse(localStorage.getItem('eldom.leads.v1') || '[]').length)));
  },
  async listen(p, shot, log) {
    await ev(p, () => window.__eldom.ui.openListen());
    await wait(1200);
    if (SPOTIFY_ON) {
      await shot('listen-question');
      await ev(p, () => window.__eldom.ui.chooseListen('youtube'));
    } else { // "Mientras esperás" opens the YouTube player straight away: no question
      const bad = await youtubeOnlyIssues(p);
      const pr = (await state(p)).portal;
      const okk = !bad.length && !!pr && pr.provider === 'youtube';
      log((okk ? 'ok    ' : 'FAIL  ') + 'listen opens YouTube directly, no question (' + (bad.join(' | ') || 'clean') + '; provider ' + (pr && pr.provider) + ')');
      if (!okk) throw new Error('listen is not YouTube-only: ' + bad.join(' | ') + ' provider=' + (pr && pr.provider));
    }
    await wait(5000);
    await shot('listen-youtube');
    log('state: ' + JSON.stringify((await state(p)).portal) + ' iframes=' + (await iframeCount(p)));
    await ev(p, () => window.__eldom.ui.closeListen());
    await wait(900);
    if (SPOTIFY_ON) {
    await ev(p, () => window.__eldom.ui.openListen());
    await wait(900);
    await ev(p, () => window.__eldom.ui.chooseListen('spotify'));
    await wait(5000);
    await shot('listen-spotify');
    log('state: ' + JSON.stringify((await state(p)).portal) + ' iframes=' + (await iframeCount(p)));
    await ev(p, () => window.__eldom.ui.closeListen());
    } else skipSpotify(log, 'the Spotify listen player');
    await wait(1000);
    await shot('listen-closed');
    log('iframes after close=' + (await iframeCount(p)));
  },
  async launch(p, shot) {
    await ev(p, () => window.__eldom.dev.lastTen());
    await wait(2500);
    await shot('last-ten');
    await wait(8300);
    await shot('launch-t0.8');
    await wait(1600);
    await shot('launch-t2.4');
    await wait(1500);
    await shot('launch-t3.9');
    await wait(2600);
    await shot('launch-t6.5');
    await wait(2400);
    await shot('launch-t8.9');
    await waitPhase(p, 'open', 20000);
    await wait(1200);
    await shot('open');
  },
  async enter(p, shot) {
    await ev(p, () => window.__eldom.dev.released());
    await waitPhase(p, 'open', 20000);
    await wait(1500);
    await shot('released');
    await ev(p, () => window.__eldom.ui.enter());
    await wait(1800);
    await shot('entering-a');
    await wait(1800);
    await shot('entering-b');
    await waitPhase(p, 'cabin', 20000);
    await wait(900);
    await shot('cabin-arrived');
  },
  async cabin(p, shot, log) {
    await ev(p, () => window.__eldom.dev.interior());
    await waitPhase(p, 'cabin');
    await wait(1500);
    await shot('cabin-idle');
    if (!SPOTIFY_ON) { // one platform on offer: nothing to choose, nothing to refuse, floors work from the first press
      const fails = [];
      const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
      const bad = await youtubeOnlyIssues(p);
      check(!bad.length, 'cabin: YouTube only, no Spotify text and no platform question' + (bad.length ? ': ' + bad.join(' | ') : ''));
      check((await p.locator('.hot[aria-label^="Viajar por"]').count()) === 0, 'cabin: no platform buttons to press');
      check(!(await p.locator('#cab-view').isVisible()), 'cabin: no selector/floors switch on a phone lying down');
      check(((await state(p)).panel || {}).logos === 0, 'cabin: no platform marks on the panel');
      await ev(p, () => window.__eldom.dev.press(3));
      await wait(900);
      await shot('cabin-press');
      const s = await state(p);
      check(s.platform === 'youtube' && s.phase !== 'cabin', 'cabin: pressing a floor goes straight on (platform ' + s.platform + ', phase ' + s.phase + ', no refusal)');
      skipSpotify(log, 'cabin-spotify');
      log('state: ' + JSON.stringify(s));
      if (fails.length) throw new Error(fails.length + ' cabin check(s) failed: ' + fails.join(' | '));
      return;
    }
    await ev(p, () => window.__eldom.dev.press(3));
    await wait(900);
    await shot('cabin-refuse');
    await ev(p, () => window.__eldom.dev.platform('youtube'));
    await wait(2000);
    await shot('cabin-youtube');
    await ev(p, () => window.__eldom.dev.platform('spotify'));
    await wait(2000);
    await shot('cabin-spotify');
    log('state: ' + JSON.stringify(await state(p)));
  },
  async press(p, shot, log) {
    await ev(p, () => window.__eldom.dev.interior());
    await waitPhase(p, 'cabin');
    await ev(p, () => window.__eldom.dev.platform('youtube'));
    await wait(2200);
    await ev(p, () => window.__eldom.dev.press(1));
    await wait(250);
    await shot('press-anticipation');
    await wait(350);
    await shot('press-reach');
    await wait(200);
    await shot('press-contact');
    await wait(1400);
    await shot('doors-closing');
    await wait(1300);
    await shot('travel-start');
    await wait(1400);
    await shot('travel-mid');
    await waitFloor(p, 1);
    await wait(3500);
    await shot('floor-1-arrived');
    log('state: ' + JSON.stringify(await state(p)) + ' iframes=' + (await iframeCount(p)));
  },
  async hand(p, shot) {
    await ev(p, () => window.__eldom.dev.interior());
    await waitPhase(p, 'cabin');
    await ev(p, () => window.__eldom.dev.platform('youtube'));
    await wait(2500);
    await ev(p, () => window.__eldom.dev.timeScale(0.08));
    await ev(p, () => window.__eldom.dev.press(6));
    for (const [ms, label] of [[1200, 'hand-anticipation'], [3500, 'hand-reach-mid'], [4200, 'hand-reach-end'], [1500, 'hand-press'], [3500, 'hand-retract']]) { await wait(ms); await shot(label); }
    await ev(p, () => window.__eldom.dev.timeScale(1));
  },
  async one(p, shot, log) {
    const n = Number(opt('floor', '2'));
    await ev(p, (f) => window.__eldom.dev.arrive(f), n);
    await waitFloor(p, n);
    await wait(4000);
    await shot('floor-' + n);
  },
  async invite(p, shot, log) {
    // 1) before the release: a world link is remembered, nothing opens
    await p.evaluate(() => { location.hash = '#que-te-esta-pasando'; });
    await wait(900);
    let s = await state(p);
    log('prelaunch with link: phase=' + s.phase + ' pending=' + s.pendingInvite + ' hash=' + s.hash);
    await shot('invite-prelaunch-note');
    // 2) release happens: the doors open and the invitation waits as a caption
    await ev(p, () => window.__eldom.dev.released());
    await waitPhase(p, 'open', 20000);
    await wait(800);
    await shot('invite-open-caption');
    await p.click('#cap-invited-go');
    await wait(1200);
    s = await state(p);
    log('gate: overlay=' + s.overlay + ' phase=' + s.phase + ' visitedBefore=' + JSON.stringify(s.visited));
    await shot('invite-gate');
    await p.click('#g-youtube');
    await waitFloor(p, 2);
    await wait(3500);
    s = await state(p);
    log('arrived: floor=' + s.floor + ' platform=' + s.platform + ' hash=' + s.hash + ' pending=' + s.pendingInvite + ' portal=' + JSON.stringify(s.portal));
    log('player src: ' + (await ev(p, (sel) => (document.querySelector(sel) || {}).src || 'none', PLAYER_FRAMES)));
    // 3) invite from inside the world
    await p.click('#cap-invite');
    await wait(700);
    s = await state(p);
    log('world invite: ' + JSON.stringify(s.invite));
    log('whatsapp href: ' + (await ev(p, () => document.querySelector('#invite-wa').href)));
    await shot('invite-world-plate');
    const box = await p.locator('#invite').boundingBox();
    const ib = await p.locator('.portal').first().boundingBox();
    log('plate overlaps player: ' + !(box.x + box.width <= ib.x || ib.x + ib.width <= box.x || box.y + box.height <= ib.y || ib.y + ib.height <= box.y));
    await p.click('#invite-copy');
    await wait(500);
    log('copy status: ' + (await state(p)).invite.status + ' | clipboard: ' + (await ev(p, () => navigator.clipboard.readText().catch((e) => 'read refused: ' + e.name))));
    await p.click('#invite-close');
    // 4) back to the elevator: the address stops pointing to the world; an invitation to one world (by API)
    await ev(p, () => window.__eldom.ui.returnToElevator());
    await waitPhase(p, 'cabin', 25000);
    await wait(900);
    log('back in cabin: hash=' + JSON.stringify((await state(p)).hash));
    await ev(p, () => window.__eldom.ui.invite(5));
    await wait(600);
    log('panel invite: ' + JSON.stringify((await state(p)).invite));
    await shot('invite-panel-plate');
    await ev(p, () => window.__eldom.ui.closeInvite());
    await shot('invite-panel-rows');
    // 5) general invitation
    await ev(p, () => window.__eldom.ui.invite(0));
    await wait(500);
    log('general invite: ' + JSON.stringify((await state(p)).invite));
    await shot('invite-general');
    await ev(p, () => window.__eldom.ui.closeInvite());
    // 6) after the release a world link goes straight to the gate
    await p.evaluate(() => { location.hash = '#coca-y-fernet'; });
    await wait(1200);
    s = await state(p);
    log('link after release: overlay=' + s.overlay + ' pending=' + s.pendingInvite);
    await ev(p, () => window.__eldom.ui.gateDismiss());
    await wait(600);
    s = await state(p);
    log('dismissed: phase=' + s.phase + ' pending=' + s.pendingInvite + ' hash=' + JSON.stringify(s.hash) + ' visited=' + JSON.stringify(s.visited));
  },
  // The book: picked up at the steps, the author's texts word for word in the book's own order, closed chapters that
  // say where they wait (never a word of their text, never "pendiente"), the colophon, and a reload.
  async book(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const bk = async () => (await state(p)).book;
    const cfg = await ev(p, () => window.__eldom.config());
    const paras = (id) => cfg.bookText[id].paras.filter((x) => x !== '').map((x) => (typeof x === 'string' ? x : x.t));
    const rendered = () => ev(p, () => [...document.querySelectorAll('#bk-page p:not(.bk-song):not(.bk-pause):not(.bk-closed)')].map((e) => e.textContent));
    await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.clearBook(); });
    await wait(600);
    await shot('book-on-steps');
    await ev(p, () => window.__eldom.ui.pickBook());
    await p.waitForFunction(() => window.__eldom.state().overlay === 'book', null, { timeout: 15000 });
    await wait(700);
    await shot('book-open-cover');
    let b = await bk();
    const order = ['cover', ...cfg.book.opening, ...cfg.book.pages.map((x) => x.id), cfg.book.closing, cfg.book.back, 'colophon'];
    check(JSON.stringify(b.leafIds) === JSON.stringify(order), `reading order: ${b.leafIds.join(' · ')}`);
    check(cfg.book.pages.every((x, i) => x.id === 'cap-' + (i + 1)), 'chapters in the book\'s own order (1 to 9), whatever the floors');
    // the opening pages, exact
    for (const id of cfg.book.opening) {
      await ev(p, (i) => window.__eldom.ui.bookTurn(i - window.__eldom.state().book.at), order.indexOf(id)); await wait(150);
      const got = await rendered();
      check(JSON.stringify(got) === JSON.stringify(paras(id)), `${id}: ${got.length} paragraphs, word for word`);
    }
    await shot('book-dedication');
    // a closed chapter says where it waits, and nothing else
    await ev(p, (i) => window.__eldom.ui.bookTurn(i - window.__eldom.state().book.at), order.indexOf('cap-5')); await wait(200);
    b = await bk();
    check(/Te espera en el piso 5, «Pato»/.test(b.text) && !/pendiente/i.test(b.text) && !b.text.includes(paras('cap-5')[0].slice(0, 30)), `closed chapter 5: "${b.text.replace(/\s+/g, ' ')}"`);
    await shot('book-closed-chapter');
    await ev(p, () => window.__eldom.ui.closeBook()); await wait(1600);
    // survives a reload (the copy is this visit's)
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
    check((await bk()).found, 'after reload: the book is still carried');
    // all nine found: every chapter, the closing lines and the back cover, exact; no "pendiente" anywhere
    await ev(p, () => window.__eldom.dev.bookAll());
    await ev(p, () => window.__eldom.ui.openBook(0)); await wait(300);
    for (const id of [...cfg.book.pages.map((x) => x.id), cfg.book.closing, cfg.book.back]) {
      await ev(p, (i) => window.__eldom.ui.bookTurn(i - window.__eldom.state().book.at), order.indexOf(id)); await wait(120);
      const got = await rendered(), t = (await bk()).text;
      check(JSON.stringify(got) === JSON.stringify(paras(id)) && !/pendiente/i.test(t), `${id}: ${got.length} paragraphs, word for word`);
      if (id === 'cap-3') await shot('book-chapter-3');
    }
    const songLine = await ev(p, (i) => { window.__eldom.ui.bookTurn(i - window.__eldom.state().book.at); return (document.querySelector('#bk-page .bk-song') || {}).textContent || ''; }, order.indexOf('cap-6'));
    check(/Explotar.*Piso 6/.test(songLine), `chapter 6 points at its song, floor 6: "${songLine}"`);
    check((await bk()).count === '9 / 9', `counter ${(await bk()).count}`);
    // purchase: ebook always, paper only when complete
    await ev(p, () => window.__eldom.dev.bookBuy('https://example.com/ebook', 'https://example.com/papel'));
    await ev(p, () => window.__eldom.ui.bookTurn(99)); await wait(300);
    const buy = await ev(p, () => [...document.querySelectorAll('#bk-page a')].map((a) => a.textContent));
    check(buy.length === 2, `colophon (complete): ${JSON.stringify(buy)}`);
    await shot('book-colophon');
    await ev(p, () => window.__eldom.ui.closeBook());
    await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.clearBook(); });
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' book check(s) failed: ' + fails.join(' | '));
  },
  // The nine challenges of the record, played with real clicks from the clues on screen, in the elevator's order:
  // each one gives its own chapter once, the book opens on it; with eight the basements stay shut; the ninth opens
  // them (shown once), the panel goes down to Pequeño Primate, a basement plays its song, and back up a solved floor
  // offers its chapter again — playing it again gives nothing twice.
  async trials(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const cfg = await ev(p, () => window.__eldom.config());
    const tr = async () => (await state(p)).trial;
    const only = (opt('floors', '') || '').split(',').filter(Boolean).map(Number);
    await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.clearBook(); });
    await ev(p, () => window.__eldom.dev.released());
    await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin'); await ev(p, () => window.__eldom.dev.platform('youtube')); await wait(1200);
    const record = cfg.tracks.filter((t) => t.album === 'elodm');
    check(record.map((t) => `${t.floor}:${t.id}:${t.chapter}:${t.element}`).join(' ') === '1:en-una:cap-1:realidad-simulada 2:que-te-esta-pasando:cap-2:sistema 3:el-lado-oscuro-del-mono:cap-3:grito 4:que-carajo:cap-4:manos 5:pato:cap-5:pato 6:explotar:cap-6:dolor-heredado 7:casi-perdido:cap-8:fuego 8:no-me-perdones:cap-7:vacio 9:portales:cap-9:arbol', 'floors, songs, chapters and elements: the band\'s table');
    check(cfg.catalog.length === 0, `catalog links by id: ${cfg.catalog.join(' · ') || 'all resolved'}`);
    let solved = 0;
    for (const t of record) {
      if (only.length && !only.includes(t.floor)) { await ev(p, (id) => window.__eldom.dev.bookAll(id), t.floor); solved = t.floor; continue; }
      // ride there with the panel (real tap on the row)
      if ((await state(p)).phase !== 'cabin') { await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 30000); await wait(500); }
      await p.locator(`.hot[aria-label^="Piso ${t.floor}:"]`).first().click({ timeout: 10000 });
      await waitFloor(p, t.floor, 45000); await wait(2600);
      const s0 = await state(p);
      if (t.youtubeVideoId) { // the record's own video, at the song's chapter — never another record's player
        const srcs = await ev(p, (sel) => [...document.querySelectorAll(sel)].map((f) => f.src || ''), PLAYER_FRAMES);
        check(srcs.length > 0 && srcs.every((src) => src.includes('/embed/' + t.youtubeVideoId) && src.includes('start=' + t.youtubeStartSeconds + '&')), `${t.floor} «${t.title}»: its own record plays (${t.youtubeVideoId} at ${t.youtubeStartSeconds}s)`);
      } else check(s0.portal && s0.portal.pending && !(await iframeCount(p)), `${t.floor} «${t.title}»: no player of another record — the audio waits for the release`);
      let d = await tr();
      check(d.here && d.element === t.element, `${t.floor}: its element (${d.element}) stands in the world`);
      if (cfg.rooms.includes(t.id)) { // a room: the cover, walkable; solved with its hotspots and the plate's buttons, then the book
        const W = ROOM_WALKS[t.id], n = t.floor;
        if (!W) throw new Error(`floor ${n} has a room (ROOMS['${t.id}']) but check.cjs has no walkthrough for it (ROOM_WALKS)`);
        const rd = await ev(p, () => window.__eldom.state().room);
        check(rd.here && rd.set && rd.set.segments > W.minSegments, `${n}: the cover is drawn in the world (a walkable room, ${rd.set && rd.set.segments} chalk lines)`);
        check(rd.clue && cfg.bookText[t.chapter].paras.some((x) => rd.clue.split('\n').some((line) => (typeof x === 'string' ? x : x.t).includes(line.slice(0, 40)))), `${n}: its clue is a fragment of chapter ${t.chapter.slice(4)}`);
        await p.locator('#rm-hint').click(); await wait(250);
        const hs = (await state(p)).room;
        check(hs.status.length > 10 && !(await state(p)).progress.solved.includes(t.id), `${n}: a hint ("${hs.status}")`);
        await shot(`${n}-room`);
        await p.locator('#rm-close').click(); await wait(200);
        const end = await W.play(p, { check, shot });
        check(end.done && end.stage === 3, `${n}: solved from what is on screen — "${end.status}"`);
        await wait(900); await shot(`${n}-room-solved`);
      } else {
      // the element itself is the way in (a tap on it in the world); the button under the floor's name too
      await p.locator('#tr-open').first().click(); await p.waitForFunction(() => window.__eldom.state().overlay === 'trial', null, { timeout: 8000 }); await wait(500);
      await shot(`${t.floor}-${t.id}`);
      d = await tr();
      check(d.clue && cfg.bookText[t.chapter].paras.some((x) => d.clue.split('\n').some((line) => (typeof x === 'string' ? x : x.t).includes(line.replace(/^… ?/, '').slice(0, 40)))), `${t.floor}: its clue is a fragment of chapter ${t.chapter.slice(4)}`);
      // the hints exist and do not solve anything by themselves
      await p.locator('#tr-hint').click(); await wait(200);
      check((await tr()).status.length > 10 && !(await state(p)).progress.solved.includes(t.id), `${t.floor}: a hint ("${(await tr()).status}")`);
      for (const step of d.walkthrough) {
        if (typeof step === 'string') await p.locator(`#tr-stage [data-act="${step}"]`).first().click({ timeout: 8000 });
        else if (step.type) { await p.locator(`#tr-stage [data-act="${step.act}-input"]`).fill(step.type); await p.locator(`#tr-stage [data-act="${step.act}"]`).click(); }
        else if (step.hold) { await p.locator(`#tr-stage [data-act="${step.hold}"]`).click(); await p.waitForFunction(() => window.__eldom.state().trial.finishing, null, { timeout: 15000 }); }
        else if (step.when) { await p.waitForFunction((a) => { const e = document.querySelector(`#tr-stage [data-act="${a}"]`); return e && e.dataset.ok === '1'; }, step.act, { timeout: 10000 }); await p.locator(`#tr-stage [data-act="${step.act}"]`).click(); }
        await wait(140);
      }
      await p.waitForFunction(() => window.__eldom.state().trial.finishing, null, { timeout: 8000 }).catch(() => {});
      d = await tr();
      check(d.finishing, `${t.floor}: solved from what is on screen (${d.walkthrough.length} steps) — "${d.status}"`);
      await wait(900); await shot(`${t.floor}-${t.id}-solved`);
      }
      await p.waitForFunction(() => window.__eldom.state().overlay === 'book', null, { timeout: 12000 });
      await wait(500);
      const b = (await state(p)).book;
      solved++;
      check(b.leafIds[b.at] === t.chapter && b.text.includes(cfg.bookText[t.chapter].heading.trim()) && b.count === `${solved} / 9`, `${t.floor}: the book opens on «${cfg.bookText[t.chapter].heading.trim()}» (${b.count})`);
      if (t.floor === 1) await shot('1-book');
      await p.locator('#bk-close').click(); await wait(900);
      const pr = (await state(p)).progress;
      check(pr.count === solved && pr.solved.includes(t.id), `${t.floor}: progress ${pr.count}/9`);
      if (solved === 8) {
        check(!pr.open && (await state(p)).overlay !== 'reveal', 'eight chapters: the basements stay shut');
        await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 30000); await wait(500);
        check(!(await p.locator('.hot[aria-label="Mostrar los subsuelos"]').isVisible()), 'eight chapters: the panel has no basements switch');
        await shot('8-panel-still-shut');
      }
    }
    if (only.length) { log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'} (floors ${only.join(',')} only)`); if (fails.length) throw new Error(fails.join(' | ')); return; }
    // the ninth opens the basements — once
    await p.waitForFunction(() => window.__eldom.state().overlay === 'reveal', null, { timeout: 10000 });
    await wait(600); await shot('9-reveal');
    check((await state(p)).progress.open, 'nine chapters: the basements are open');
    await p.locator('#reveal-go').click();
    await waitPhase(p, 'cabin', 40000); await wait(1200);
    check((await state(p)).panelDown && (await state(p)).progress.revealed, 'down: the elevator shows the basements');
    await shot('9-panel-basements');
    await p.locator('.hot[aria-label^="Subsuelo 1:"]').first().click({ timeout: 10000 });
    await waitFloor(p, -1, 45000); await wait(3000);
    const src = await ev(p, (sel) => (document.querySelector(sel) || {}).src || '', PLAYER_FRAMES);
    check(src.includes('/embed/doxiX5RHT7Q'), `−1 «Tan Buena»: Pequeño Primate's own player (${src.slice(0, 60)})`);
    await shot('basement-1');
    await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 30000); await wait(500);
    await p.locator('.hot[aria-label="Mostrar los pisos"]').click(); await p.waitForFunction(() => !window.__eldom.state().panelDown && window.__eldom.state().phase === 'cabin', null, { timeout: 10000 }); await wait(400);
    // back up: a solved floor gives its chapter to reread; playing it again gives nothing twice
    await ev(p, () => window.__eldom.dev.roomless(true)); // (this step reads the 2D plate, the fallback of a floor that has a room: build floor 5 as a plain world, dev only)
    await p.locator('.hot[aria-label^="Piso 5:"]').first().click({ timeout: 10000 }); await waitFloor(p, 5, 45000); await wait(2200);
    check(/^✓/.test(await p.locator('#tr-open').innerText()), `floor 5 remembers it was solved ("${await p.locator('#tr-open').innerText()}")`);
    await p.locator('#tr-open').click(); await wait(400);
    await p.locator('#tr-again').click(); await wait(300);
    for (const step of (await tr()).walkthrough) { await p.locator(`#tr-stage [data-act="${step}"]`).first().click(); await wait(120); }
    await p.waitForFunction(() => window.__eldom.state().trial.finishing, null, { timeout: 8000 }); await wait(2200);
    const again = await state(p);
    check(again.overlay === 'trial' && again.progress.count === 9 && /ya estaba/.test(again.trial.status), `playing it again: "${again.trial.status}" (still ${again.progress.count}/9)`);
    await p.locator('#tr-read').click(); await p.waitForFunction(() => window.__eldom.state().overlay === 'book', null, { timeout: 8000 });
    check((await state(p)).book.leafIds[(await state(p)).book.at] === 'cap-5', 'LEER EL CAPÍTULO opens chapter 5 (Pato)');
    await p.locator('#bk-close').click(); await wait(500);
    await ev(p, () => window.__eldom.dev.roomless(false));
    // all of it survives a reload; the reveal is not shown twice
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
    const after = await state(p);
    check(after.progress.count === 9 && after.progress.open && after.progress.revealed && after.book.found, `after reload: ${after.progress.count}/9, basements open, book carried`);
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' trial check(s) failed: ' + fails.join(' | '));
  },
  // The basements' lock: old progress (the prototype level, visited floors, an old book) unlocks nothing; unreadable
  // progress is set aside, not lost; eight chapters keep them shut, links included; nine open them, links included.
  async basements(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const reload = async (hash) => { await p.evaluate((hh) => { history.replaceState(null, '', location.pathname + (hh || '')); }, hash || ''); await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1400); };
    // 1. a visitor of the old site: level finished, floors 1 and 2 visited, two old pages in the book
    await ev(p, () => {
      window.__eldom.dev.progressReset();
      localStorage.setItem('eldom.level.v1', JSON.stringify({ v: 1, stage: 4, dials: [0, 1, 2], done: true, tries: 1, hints: 0 }));
      sessionStorage.removeItem('eldom.visited.v2');
      sessionStorage.setItem('eldom.visited', '[1,2]');
      sessionStorage.setItem('eldom.book', JSON.stringify({ found: true, print: null, pages: ['pagina-1', 'pagina-2'], at: 0 }));
    });
    await reload();
    let s = await state(p);
    check(s.progress.count === 0 && !s.progress.open && s.book.pages.length === 0, `old progress solves nothing (${s.progress.count} chapters, book ${JSON.stringify(s.book.pages)})`);
    check(JSON.stringify(s.visited) === '[-2,-1]', `old visited floors are Pequeño Primate's, now in the basements (${JSON.stringify(s.visited)})`);
    check(s.level.done && s.level.floor === -1, 'the old level stays finished, in Tan Buena (−1)');
    // 2. unreadable progress: set aside under .bad, the visit starts clean
    await ev(p, () => localStorage.setItem('eldom.progress.v2', '{esto no es json'));
    await reload();
    s = await state(p);
    check(s.progress.count === 0 && (await ev(p, () => localStorage.getItem('eldom.progress.v2.bad'))) === '{esto no es json', 'unreadable progress kept aside (eldom.progress.v2.bad), the visit starts clean');
    // 3. eight chapters: shut — the panel, the keys, a press, and a link
    await ev(p, () => window.__eldom.dev.bookAll(8));
    await reload();
    s = await state(p);
    check(s.progress.count === 8 && !s.progress.open, 'eight chapters survive a reload; basements shut');
    await ev(p, () => window.__eldom.dev.released());
    await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin'); await ev(p, () => window.__eldom.dev.platform('youtube')); await wait(1300);
    check(!(await p.locator('.hot[aria-label="Mostrar los subsuelos"]').isVisible()), 'no basements switch on the panel');
    await p.keyboard.press('-'); await ev(p, () => window.__eldom.dev.press(-1)); await wait(1500);
    s = await state(p);
    check(s.phase === 'cabin' && s.floor === 0 && !s.panelDown, 'a basement button cannot be pressed');
    await shot('shut-panel');
    await ev(p, () => { location.hash = '#tan-buena'; }); await wait(1400);
    s = await state(p);
    check(s.overlay === 'gate' && (await p.locator('#gate-locked').isVisible()) && !(await p.locator('#gate-tokens').isVisible()), `a link to a basement: the lock holds ("${await p.locator('#gate-locked').innerText()}")`);
    await shot('shut-link');
    await p.locator('#g-close').click(); await wait(1200);
    s = await state(p);
    check(s.phase === 'open' && !s.overlay && s.hash === '', 'and the way back: in front of the elevator, the link cleared');
    // 4. nine: open — the same link goes in
    await ev(p, () => window.__eldom.dev.bookAll());
    await reload('#tan-buena'); // before the release the link is remembered; the doors open; the invitation waits
    await ev(p, () => window.__eldom.dev.released()); await waitPhase(p, 'open', 20000); await wait(600);
    await p.locator('#cap-invited-go').click(); await wait(900);
    s = await state(p);
    check(s.progress.open && s.overlay === 'gate' && !(await p.locator('#gate-locked').isVisible()), 'nine chapters: the link opens the gate as any world');
    await p.locator('#g-youtube').click();
    await waitFloor(p, -1, 45000); await wait(2500);
    check((await state(p)).floor === -1 && (await iframeCount(p)) === 1, 'and rides down to −1, with its player');
    await shot('open-link');
    // 5. nothing is given twice
    const before = (await state(p)).progress.count;
    await ev(p, () => window.__eldom.dev.bookAll());
    check((await state(p)).progress.count === before, 'solving again adds nothing');
    await ev(p, () => { window.__eldom.dev.progressReset(); localStorage.removeItem('eldom.progress.v2.bad'); localStorage.removeItem('eldom.level.v1'); });
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' basement check(s) failed: ' + fails.join(' | '));
  },
  async pb(p, shot, log) {
    await ev(p, () => window.__eldom.dev.clearBook());
    await ev(p, () => window.__eldom.dev.released());
    await waitPhase(p, 'open', 20000);
    await ev(p, () => window.__eldom.dev.arrive(3));
    await waitFloor(p, 3);
    await wait(1500);
    await ev(p, () => window.__eldom.ui.returnToElevator());
    await waitPhase(p, 'cabin', 25000);
    await wait(900);
    await shot('pb-panel');
    await ev(p, () => window.__eldom.ui.pressLobby());
    await wait(900);
    await shot('pb-press');
    await wait(4500);
    await shot('pb-travel');
    await waitPhase(p, 'open', 40000);
    await wait(1200);
    let s = await state(p);
    log('back at the entrance: phase=' + s.phase + ' floor=' + s.floor + ' doors=' + s.doors.toFixed(2) + ' visited=' + JSON.stringify(s.visited) + ' platform=' + s.platform);
    await shot('pb-entrance');
    log('book hotspot available: ' + (await ev(p, () => { const el = [...document.querySelectorAll('.hot')].find((e) => e.getAttribute('aria-label') === 'Un libro apoyado en los escalones'); return !!el && !el.hidden; })));
    await ev(p, () => window.__eldom.ui.enter());
    await waitPhase(p, 'cabin', 25000);
    await wait(600);
    await ev(p, () => window.__eldom.ui.pressLobby());
    await waitPhase(p, 'open', 30000);
    s = await state(p);
    log('PB at the entrance just walks out: phase=' + s.phase + ' floor=' + s.floor);
  },  // The gallery with the band's photos: every photo loads from where the build publishes it, and each piece and the
  // closing plate read what the band wrote (GALLERY in 00-base.html).
  async galleryphotos(p, shot, log) {
    if (!(await galleryOn(p))) return log('skipped: the gallery floor is disabled (GALLERY.enabled; see galleryoff)');
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const cfg = await ev(p, () => window.__eldom.config().gallery);
    const loaded = await ev(p, (srcs) => Promise.all(srcs.map((s) => new Promise((res) => { const i = new Image(); i.onload = () => res(i.naturalWidth > 0); i.onerror = () => res(false); i.src = s; }))), cfg.pieces.map((x) => x.src));
    check(cfg.pieces.length > 0 && loaded.every(Boolean), `every photo loads (${cfg.pieces.map((x, i) => x.src + (loaded[i] ? '' : ' MISSING')).join(', ')})`);
    await ev(p, () => window.__eldom.ui.openGallery()); await waitPhase(p, 'gallery', 20000); await wait(2500);
    for (let i = 0; i <= cfg.pieces.length; i++) {
      await ev(p, (k) => window.__eldom.ui.galleryFocus(k), i); await wait(2200);
      const text = (await p.locator('.gal-text').innerText()).replace(/\s+/g, ' ').trim();
      const want = i < cfg.pieces.length ? [cfg.pieces[i].title, cfg.pieces[i].caption, cfg.pieces[i].thanks] : cfg.thanks;
      check(want.filter(Boolean).every((w) => text.includes(w.replace(/\s+/g, ' ').trim())), `${i < cfg.pieces.length ? 'piece ' + (i + 1) : 'thanks plate'}: "${text.slice(0, 110)}"`);
      await shot(`${String(i + 1).padStart(2, '0')}-${i < cfg.pieces.length ? cfg.pieces[i].id : 'thanks'}`);
    }
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' galleryphotos check(s) failed: ' + fails.join(' | '));
  },

  async gallery(p, shot, log) {
    if (!(await galleryOn(p))) return log('skipped: the gallery floor is disabled (GALLERY.enabled; see galleryoff)');
    const st = async () => { const s = await state(p); return 'phase=' + s.phase + ' floor=' + s.floor + ' gallery=' + JSON.stringify(s.gallery) + ' hash=' + s.hash; };
    // before the release, from the entrance
    await shot('gallery-plate');
    await ev(p, () => window.__eldom.ui.openGallery());
    await waitPhase(p, 'gallery', 15000);
    await wait(1800);
    log('entered before the release: ' + (await st()));
    await shot('gallery-room');
    await ev(p, () => window.__eldom.ui.galleryFocus(0));
    await wait(1900);
    await shot('gallery-piece-empty');
    log('empty piece: ' + JSON.stringify(await ev(p, () => document.querySelector('.gal-text').innerText)));
    await ev(p, () => window.__eldom.dev.gallerySample());
    await wait(1500);
    await shot('gallery-piece-sample');
    log('sample piece: ' + JSON.stringify(await ev(p, () => document.querySelector('.gal-text').innerText)));
    await ev(p, () => window.__eldom.ui.galleryStep(1));
    await wait(1700);
    await shot('gallery-piece-next');
    await ev(p, () => window.__eldom.ui.galleryFocus(8));
    await wait(1900);
    await shot('gallery-thanks');
    log('thanks plate: ' + JSON.stringify(await ev(p, () => document.querySelector('.gal-text').innerText)));
    await ev(p, () => window.__eldom.ui.galleryBack());
    await wait(1400);
    await ev(p, () => window.__eldom.ui.leaveGallery());
    await waitPhase(p, 'prelaunch', 15000);
    await wait(1200);
    log('left to the entrance: ' + (await st()));
    // after the release, by elevator
    await ev(p, () => window.__eldom.dev.released());
    await waitPhase(p, 'open', 20000);
    await ev(p, () => window.__eldom.dev.interior());
    await waitPhase(p, 'cabin');
    await wait(900);
    await shot('gallery-panel');
    await ev(p, () => window.__eldom.ui.pressGallery());
    await waitPhase(p, 'gallery', 40000);
    await wait(1500);
    log('by elevator: ' + (await st()));
    await shot('gallery-by-elevator');
    await ev(p, () => window.__eldom.ui.galleryFocus(5));
    await wait(1600);
    await ev(p, () => window.__eldom.ui.leaveGallery());
    await waitPhase(p, 'cabin', 30000);
    await wait(800);
    log('back in the cabin: ' + (await st()));
  },
  // The gallery floor while GALLERY.enabled is false: no route leads to it (plaque, panel row, #galeria at boot and on
  // hashchange, the dev jump) and the cabin panel closes at the last song without a gap. Skipped once the floor is open again.
  async galleryoff(p, shot, log) {
    if (await galleryOn(p)) return log('skipped: the gallery floor is enabled (see gallery, galleryphotos)');
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const hotLabels = () => ev(p, () => [...document.querySelectorAll('.hot')].map((b) => b.getAttribute('aria-label')));
    const noGallery = async (where) => {
      const labels = await hotLabels();
      check(!labels.some((l) => /galer|^Piso 10/i.test(l)), where + ': no hotspot for the plaque, the panel row or the pieces (' + labels.length + ' hotspots)');
    };
    await noGallery('at the entrance');
    // the routes that used to open it do nothing
    await ev(p, () => window.__eldom.ui.openGallery());
    await ev(p, () => window.__eldom.dev.gallery());
    await wait(1500);
    let s = await state(p);
    check(s.phase === 'prelaunch' && s.gallery.at < 0, 'openGallery and the dev jump stay at the entrance (phase=' + s.phase + ')');
    await ev(p, () => { location.hash = '#galeria'; });
    await wait(1500);
    s = await state(p);
    check(s.phase === 'prelaunch', '#galeria on hashchange does not open it (phase=' + s.phase + ')');
    // #galeria at boot, before and after the release
    await p.goto(p.url().split('#')[0] + '#galeria');
    await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 });
    await ev(p, () => window.__eldom.ready); await wait(1800);
    s = await state(p);
    check(s.phase === 'prelaunch', '#galeria at boot (before the release) leaves the entrance as usual (phase=' + s.phase + ')');
    await ev(p, () => window.__eldom.dev.released());
    await waitPhase(p, 'open', 20000); await wait(1200);
    await noGallery('at the open entrance');
    await shot('01-open');
    // the cabin panel: PB and the nine songs, closing at the last one
    await ev(p, () => window.__eldom.dev.interior());
    await waitPhase(p, 'cabin'); await wait(1500);
    s = await state(p);
    const tracksN = await ev(p, () => window.__eldom.config().tracks.filter((t) => t.floor > 0).length);
    check(JSON.stringify(s.panelFloors) === JSON.stringify([0, ...Array.from({ length: tracksN }, (_, i) => i + 1)]) && s.panelTop === tracksN,
      'the panel lists PB and floors 1…' + tracksN + ' only (' + JSON.stringify(s.panelFloors) + ', top ' + s.panelTop + ')');
    await noGallery('in the cabin');
    await shot('02-cabin-panel');
    await ev(p, () => window.__eldom.ui.pressGallery());
    await wait(1500);
    check((await state(p)).phase === 'cabin', 'pressGallery from the cabin does nothing');
    log(fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed');
    if (fails.length) throw new Error(fails.length + ' galleryoff check(s) failed: ' + fails.join(' | '));
  },
  // A visitor's whole trip in one pass, with real taps on the real controls wherever one exists.
  async tour(p, shot, log) {
    const tap = async (sel) => { await p.locator(sel).first().click({ timeout: 8000 }); };
    const hot = (label) => `.hot[aria-label^="${label}"]`;
    await ev(p, () => window.__eldom.dev.clearBook());
    await shot('01-prelaunch');
    await tap('#cap-primary'); await wait(2300); await shot('02-form');
    await tap('#lead-close'); await wait(1700);
    await tap('#cap-secondary'); await wait(900); if (SPOTIFY_ON) { await shot('03-question'); await tap('#q-youtube'); } await wait(4500); await shot('04-listen'); // (YouTube only: the same click opens the player)
    await tap('.portal-close'); await wait(1600);
    await tap('#cap-invite-all'); await wait(700); await shot('05-invite-all');
    await tap('#invite-close'); await wait(400);
    await ev(p, () => window.__eldom.dev.released());
    await waitPhase(p, 'open', 20000); await wait(1200); await shot('06-open');
    await tap('#cap-enter'); await waitPhase(p, 'cabin', 25000); await wait(900); await shot('07-cabin');
    const showCab = async (want) => { const cv = p.locator('#cab-view'); if (await cv.isVisible() && new RegExp(want).test(await cv.innerText())) { await cv.click(); await wait(1100); } };
    await showCab('PISOS');
    await tap(hot('Piso 4')); await wait(1100); await shot('08-refused');
    await showCab('PLATAFORMA');
    await tap(hot('Viajar por YouTube')); await wait(700); await shot('09-selector-press');
    await waitPhase(p, 'cabin', 10000); await wait(500);
    await tap(hot('Piso 4')); await wait(750); await shot('10-floor-press');
    await wait(2600); await shot('11-doors-closing');
    await wait(1900); await shot('12-travel');
    await waitFloor(p, 4); await wait(3200); await shot('13-world');
    await tap('#cap-invite'); await wait(700); await shot('14-world-invite');
    await tap('#invite-close'); await wait(300);
    await tap('#cap-back'); await wait(1500); await shot('15-returning');
    await waitPhase(p, 'cabin', 25000); await wait(900); await shot('16-cabin-visited');
    if (await galleryOn(p)) {
      await tap(hot('Piso 10')); await waitPhase(p, 'gallery', 40000); await wait(1500); await shot('17-gallery');
      await wait(1800);
      if ((await state(p)).gallery.at >= 0) { await shot('17b-gallery-first-piece'); await tap('#gal-next'); } else await tap(hot('Obra 2'));
      await wait(1900); await shot('18-piece');
      await tap('#gal-back'); await wait(1300);
      if ((await state(p)).phase === 'gallery') await tap('#gal-back');
      await waitPhase(p, 'cabin', 30000); await wait(800);
    }
    await tap(hot('PB')); await waitPhase(p, 'open', 45000); await wait(1200); await shot('19-entrance-again');
    await tap(hot('Un libro')); await wait(2300); await shot('20-book-crouch');
    await p.waitForFunction(() => window.__eldom.state().overlay === 'book', null, { timeout: 15000 }); await wait(600); await shot('21-book');
    await tap('#bk-next'); await wait(300); await shot('22-book-blank');
    await tap('#bk-close'); await wait(1800); await shot('23-carrying');
    log('end state: ' + JSON.stringify(await state(p)).slice(0, 300));
  },
  // Every official player the visitor can open, against the real services: the right video at the right second, the
  // right Spotify track, a real click starts it, leaving removes it. Fails the run on any mismatch.
  async integrations(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const cfg = await ev(p, () => window.__eldom.config());
    const portal = async () => (await state(p)).portal;
    const until = async (pred, ms) => { const t0 = Date.now(); let s; for (;;) { s = await portal(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(250); } };
    const frameSrc = () => ev(p, (sel) => { const f = document.querySelector(sel); return f ? f.src : ''; }, PLAYER_FRAMES);
    const playYouTube = async () => { const b = await p.locator('iframe[src*="youtube.com/embed"]').boundingBox(); await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2); };
    const playSpotify = async () => p.frameLocator('iframe[src*="open.spotify.com/embed"]').locator('button[data-testid="play-pause-button"]').first().click({ timeout: 10000 });
    // a world may already be playing on its own (its song autoplays): press play only if it is still
    const startIfStill = async (prov) => { const s = await until((x) => x.playing, 6000); if (!(s && s.playing)) await (prov === 'youtube' ? playYouTube() : playSpotify()); };
    const only = (opt('floors', '') || '').split(',').filter(Boolean).map(Number);
    const floors = cfg.tracks.filter((t) => t.youtubeVideoId && (!only.length || only.includes(t.floor))); // the record's floors wait for their audio

    // 1. before the release: "Mientras esperás" (demo album) on both platforms
    if (!SPOTIFY_ON) skipSpotify(log, 'the Spotify rows of integrations');
    for (const prov of PROVIDERS) {
      await ev(p, () => window.__eldom.ui.openListen()); await wait(700);
      if (SPOTIFY_ON) await ev(p, (pv) => window.__eldom.ui.chooseListen(pv), prov); // (YouTube only: openListen already opened it)
      await p.waitForSelector(PLAYER_FRAMES, { timeout: 15000 });
      const src = await frameSrc();
      check(prov === 'youtube' ? src.includes('/embed/' + cfg.demo.youtubeVideoId) : src.includes('/embed/album/' + cfg.demo.spotifyAlbumId), `listen ${prov}: embed ${src.split('?')[0]}`);
      const s0 = await until((s) => (prov === 'youtube' ? s.diag.videoId : s.diag.ready), 15000);
      check(prov === 'youtube' ? s0.diag.videoId === cfg.demo.youtubeVideoId : !!s0.diag.ready, `listen ${prov}: the player answered ${JSON.stringify(s0.diag)}`);
      try { await (prov === 'youtube' ? playYouTube() : playSpotify()); } catch (e) { log('click failed: ' + e.message.split('\n')[0]); }
      const s1 = await until((s) => s.playing, 15000);
      check(!!s1.playing, `listen ${prov}: plays after a real click ${JSON.stringify(s1.diag)}`);
      if (prov === 'spotify' && s1.diag.duration && s1.diag.duration < 35000) { const s2 = await until((s) => s.preview, 3000); check(s2.preview, 'listen spotify: preview detected → "Continuar en Spotify" offered'); }
      await shot(`listen-${prov}-playing`);
      await ev(p, () => window.__eldom.ui.closeListen()); await wait(900);
      check((await iframeCount(p)) === 0, `listen ${prov}: no player left after closing`);
    }

    // 2. after the release: every floor on both platforms
    await ev(p, () => window.__eldom.dev.released());
    for (const prov of PROVIDERS_ARG()) {
      await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin');
      await ev(p, (pv) => window.__eldom.dev.platform(pv), prov); await wait(1600);
      for (const t of floors) {
        await ev(p, (n) => window.__eldom.dev.arrive(n), t.floor);
        await waitFloor(p, t.floor);
        await p.waitForSelector(PLAYER_FRAMES, { timeout: 15000 });
        await wait(600);
        check((await iframeCount(p)) === 1, `piso ${t.floor} ${prov}: exactly one player on screen`);
        const src = await frameSrc();
        if (prov === 'youtube') {
          check(src.includes('/embed/' + t.youtubeVideoId) && src.includes('start=' + t.youtubeStartSeconds + '&'), `piso ${t.floor} youtube: embed ${t.youtubeVideoId} start=${t.youtubeStartSeconds}`);
          const s0 = await until((s) => s.diag.videoId, 15000);
          check(s0.diag.videoId === t.youtubeVideoId, `piso ${t.floor} youtube: player loaded ${s0.diag.videoId}`);
          await startIfStill('youtube');
          const tPlay = Date.now();
          let s1 = await until((s) => s.playing && s.diag.currentTime > t.youtubeStartSeconds, 12000);
          let adSeconds = 0, adTimedOut = false, sawAd = false, adStill = false;
          if (!(s1.playing && s1.diag.currentTime > t.youtubeStartSeconds)) { // an ad may play first: wait for it to end (bounded), skipping it whenever YouTube offers
            const yt = p.frameLocator('iframe[src*="youtube.com/embed"]');
            const skip = yt.locator('.ytp-ad-skip-button, .ytp-skip-ad-button, .ytp-ad-skip-button-modern, button[id^="skip-button"]');
            const adShowing = async () => (await yt.locator('.html5-video-player.ad-showing, .ytp-ad-player-overlay, .ytp-ad-text').count().catch(() => 0)) > 0;
            const tAd = Date.now();
            let tQuiet = tAd; // last moment an ad was on screen (or the wait began, or the last play click)
            for (;;) {
              s1 = await until((s) => s.playing && s.diag.currentTime > t.youtubeStartSeconds, 3000);
              if (s1.playing && s1.diag.currentTime > t.youtubeStartSeconds) break;
              if (await adShowing()) { sawAd = true; tQuiet = Date.now(); await skip.first().click({ timeout: 1000 }).catch(() => {}); }
              else if (Date.now() - tQuiet > 15000) { tQuiet = Date.now(); await playYouTube().catch(() => {}); } // no ad for 15 s and still not playing (none came, or one ended): a click starts it
              if (Date.now() - tAd > 150000) { adTimedOut = true; adStill = await adShowing(); break; }
            }
            adSeconds = Math.round((Date.now() - tAd) / 1000);
            log(adTimedOut ? `piso ${t.floor} youtube: still not playing after ${adSeconds} s (${adStill ? 'an ad is still showing' : sawAd ? 'an ad played and ended' : 'no ad showing'})` : `piso ${t.floor} youtube: the song started ${((Date.now() - tPlay) / 1000).toFixed(0)} s after the load (${sawAd ? 'an ad played first, ' + adSeconds + ' s waited' : 'no ad'})`);
          }
          const ct = s1.diag.currentTime || 0;
          // only an ad still on screen at the timeout excuses the check; an ad that ended and a song that never started is a failure
          if (adTimedOut && adStill) log(`piso ${t.floor} youtube: ENVIRONMENTAL, an ad outlasted the 150 s wait; the song start is not verified here (not counted as a pass)`);
          else check(!!s1.playing && ct >= t.youtubeStartSeconds - 1 && ct < t.youtubeStartSeconds + 20, `piso ${t.floor} youtube: playing at ${ct.toFixed ? ct.toFixed(1) : ct}s (song starts at ${t.youtubeStartSeconds}s)`);
        } else {
          const id = t.spotifyTrackUri ? t.spotifyTrackUri.split(':').pop() : null;
          check(id ? src.includes('/embed/track/' + id) : src.includes('/embed/album/' + t.spotifyAlbumId), `piso ${t.floor} spotify: embed ${id ? 'track ' + id : 'album'}`);
          const s0 = await until((s) => s.diag.ready, 15000);
          check(!!s0.diag.ready, `piso ${t.floor} spotify: player ready`);
          try { await startIfStill('spotify'); } catch (e) { log('click failed: ' + e.message.split('\n')[0]); }
          const s1 = await until((s) => s.playing && s.diag.uri, 15000);
          check(!!s1.playing && (!t.spotifyTrackUri || s1.diag.uri === t.spotifyTrackUri), `piso ${t.floor} spotify: playing ${s1.diag.uri} (${Math.round((s1.diag.duration || 0) / 1000)}s${s1.preview ? ', muestra' : ''})`);
          if (s1.diag.duration && s1.diag.duration < 35000) check(s1.preview, `piso ${t.floor} spotify: preview detected → "Continuar en Spotify" offered`);
        }
        if (t.floor === floors[0].floor) await shot(`${prov}-floor-${t.floor}-playing`);
      }
      await ev(p, () => window.__eldom.ui.returnToElevator());
      await waitPhase(p, 'cabin', 25000);
      check((await iframeCount(p)) === 0, `${prov}: no player left after "volver al ascensor"`);
    }
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' integration check(s) failed: ' + fails.join(' | '));
  },
  // What the visitor sees when a player cannot work. Each case must end with an official link on screen.
  async failures(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const cfg = await ev(p, () => window.__eldom.config());
    const t = cfg.tracks.find((x) => x.youtubeVideoId);
    const portal = async () => (await state(p)).portal;
    const until = async (pred, ms) => { const t0 = Date.now(); let s; for (;;) { s = await portal(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(250); } };
    const visible = (sel) => ev(p, (q) => { const e = document.querySelector(q); if (!e) return ''; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? e.textContent.trim() : ''; }, sel);
    const officialLink = (host) => ev(p, (hh) => [...document.querySelectorAll('.portal a[href]')].filter((a) => a.href.includes(hh) && a.getBoundingClientRect().width > 0).map((a) => a.textContent.trim()), host);
    await ev(p, () => window.__eldom.dev.released());
    // a stand-in for youtube.com/embed that speaks the widget protocol and reports one error code
    const ytStub = (code) => `<!doctype html><body style="background:#000"><script>
      addEventListener('message', (e) => { let d; try { d = JSON.parse(e.data); } catch { return; }
        if (d.event === 'listening') { parent.postMessage(JSON.stringify({ event: 'initialDelivery', info: { playerState: -1 } }), '*');
          setTimeout(() => parent.postMessage(JSON.stringify({ event: 'onError', info: ${code} }), '*'), 300); } });
    </script></body>`;
    const floorWith = async (prov) => {
      await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin');
      await ev(p, (pv) => window.__eldom.dev.platform(pv), prov); await wait(1500);
      await ev(p, (n) => window.__eldom.dev.arrive(n), t.floor); await waitFloor(p, t.floor);
    };
    const leave = async () => { await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 25000); await p.unrouteAll({ behavior: 'ignoreErrors' }); };

    // 1. the real YouTube with a video that does not exist (wrong id, removed or private)
    await p.route('https://www.youtube.com/embed/**', (r) => r.continue({ url: r.request().url().replace('/embed/' + t.youtubeVideoId, '/embed/doxiX5RHT7R') }));
    await floorWith('youtube');
    let s = await until((x) => x.diag.error != null || x.mode === 'link', 20000);
    check(s.mode === 'link', `youtube missing video: the player reported error ${s.diag.error} → official link box (mode=${s.mode})`);
    check((await officialLink('youtube.com/watch')).length > 0, 'youtube missing video: a visible link to YouTube');
    await shot('yt-missing-video');
    await leave();

    // 2..4. error codes the real player sends: embedding disabled (101, 150) and no referrer (153)
    for (const code of [150, 101, 153]) {
      await p.route('https://www.youtube.com/embed/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: ytStub(code) }));
      await floorWith('youtube');
      s = await until((x) => x.mode === 'link', 12000);
      check(s.mode === 'link' && s.diag.error === code, `youtube error ${code}: official link box (mode=${s.mode}, error=${s.diag.error})`);
      check((await visible('.portal-note')).length > 0, `youtube error ${code}: explanation shown ("${await visible('.portal-note')}")`);
      if (code === 150) await shot('yt-error-150');
      await leave();
    }

    // 5. YouTube unreachable (network down, blocked by a firewall or a content filter)
    await p.route('https://www.youtube.com/**', (r) => r.abort('connectionrefused'));
    await floorWith('youtube');
    await wait(8500);
    s = await portal();
    check((await visible('.portal-note')).length > 0 && (await officialLink('youtube.com')).length === 1, `youtube unreachable at 8 s: note "${await visible('.portal-note')}" + one link (mode=${s.mode})`);
    await shot('yt-unreachable');
    s = await until((x) => x.mode === 'link', 15000);
    check(s.mode === 'link' && (await officialLink('youtube.com/watch')).length > 0, `youtube unreachable at 20 s: official link box (mode=${s.mode})`);
    await shot('yt-unreachable-link');
    await leave();

    if (!SPOTIFY_ON) skipSpotify(log, 'failure modes 6 and 7 (Spotify missing track, Spotify unreachable)');
    else {
    // 6. Spotify: a track that does not exist (or is not out yet in this market)
    await p.route('https://open.spotify.com/embed/**', (r) => r.continue({ url: r.request().url().replace(/\/embed\/track\/[A-Za-z0-9]{22}/, '/embed/track/0000000000000000000000') }));
    await floorWith('spotify');
    await wait(9000);
    s = await portal();
    log('spotify missing track: player said ' + JSON.stringify(s.diag) + ' note="' + (await visible('.portal-note')) + '"');
    check((await officialLink('open.spotify.com')).length > 0, 'spotify missing track: a visible link to Spotify (track or album)');
    await shot('sp-missing-track');
    await leave();

    // 7. Spotify unreachable
    await p.route('https://open.spotify.com/**', (r) => r.abort('connectionrefused'));
    await floorWith('spotify');
    await wait(8500);
    check((await visible('.portal-note')).length > 0 && (await officialLink('open.spotify.com')).length > 0, `spotify unreachable at 8 s: note "${await visible('.portal-note')}" + links`);
    await shot('sp-unreachable');
    s = await until((x) => x.mode === 'link', 15000);
    check(s.mode === 'link', `spotify unreachable at 20 s: official link box (mode=${s.mode})`);
    await shot('sp-unreachable-link');
    await leave();
    }

    // 8. a silent player the visitor is already using stays (only the note appears)
    await p.route('https://www.youtube.com/embed/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><body style="background:#000"><button style="width:100%;height:100vh">x</button></body>' }));
    await floorWith('youtube');
    await wait(1500);
    { const b = await p.locator('.portal iframe').boundingBox(); await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2); }
    await wait(20000);
    s = await portal();
    check(s.mode === 'embed', `silent player in use: kept on screen after 20 s (mode=${s.mode})`);
    await leave();

    // 9. after any failure, a working floor still works (no state left behind)
    await floorWith('youtube');
    s = await until((x) => x.diag.videoId, 15000);
    check(s.mode === 'embed' && s.diag.videoId === t.youtubeVideoId, `recovery: next visit loads the real player again (${s.mode}, ${s.diag.videoId})`);
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' failure-mode check(s) failed: ' + fails.join(' | '));
  },
  // Every close look of every floor (and of the puzzle level) keeps the camera in the world: it never ends farther back than the
  // spot where the visitor arrived, so it never backs through the elevator's doorway into the cabin. A narrow phone is the worst
  // case (the patch looked at must fit the strip between the plate and the docked player). `--floors 3,7` limits the floors.
  async closelook(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const only = (opt('floors', '') || '').split(',').filter(Boolean).map(Number);
    // the hotspots that open a close look, per room (their ids in each ROOMS[id].hots)
    const LOOKS = {
      'en-una': ['rm-screen', 'rm-visor', 'rm-cup'],
      'que-te-esta-pasando': ['rm-hole', 'rm-circuit', 'rm-plata', 'rm-exito', 'rm-amor', 'rm-sustancias'],
      'el-lado-oscuro-del-mono': ['rm-salpicadura', 'rm-pelo', 'rm-firma', 'rm-dientes'],
      'que-carajo': ['rm-palma', 'rm-manos', 'rm-gotas'],
      explotar: ['rm-auriculares', 'rm-mono'],
      pato: ['rm-casa', 'rm-anillo', 'rm-corazon'],
      'casi-perdido': ['rm-pensamiento', 'rm-llamas'],
      'no-me-perdones': ['rm-estrella', 'rm-vaso'],
      portales: ['rm-escalera', 'rm-resplandor', 'rm-portal'],
    };
    /** The camera once its move has ended (two reads 300 ms apart agree). */
    const settled = async (part) => {
      let prev = null;
      for (let t0 = Date.now(); Date.now() - t0 < 8000; await wait(300)) {
        const s = await state(p), c = s.cam, key = `${c.x.toFixed(3)},${c.z.toFixed(3)},${c.fov.toFixed(2)}`;
        if (prev === key && !s[part].busy) return s;
        prev = key;
      }
      return state(p);
    };
    const toWide = async (part, back) => { for (let k = 0; k < 3 && (await state(p))[part].view !== 'wide'; k++) { await ev(p, back); await wait(1400); } };
    let looked = 0;
    for (let n = 1; n <= 9; n++) {
      if (only.length && !only.includes(n)) continue;
      await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.roomReset(); window.__eldom.dev.released(); });
      await ev(p, (f) => window.__eldom.dev.arrive(f), n); await waitFloor(p, n); await wait(2600);
      const arrived = await settled('room'), id = arrived.room.id, standZ = arrived.cam.z, seen = new Set();
      log(`--- floor ${n}: ${id} (arrival z ${standZ.toFixed(2)})`);
      // some looks open only later in the room: a second pass with the room solved
      for (const pass of ['start', 'solved']) {
        if (pass === 'solved') { await ev(p, () => window.__eldom.dev.roomSolve()); await wait(1500); }
        for (const hot of LOOKS[id] || []) {
          if (seen.has(hot)) continue;
          await toWide('room', () => window.__eldom.ui.roomBack());
          await ev(p, (h) => window.__eldom.ui.roomTap(h), hot); await wait(400);
          const s = await settled('room');
          if (s.room.view === 'wide') continue; // not open yet at this stage
          seen.add(hot); looked++;
          check(s.cam.z >= standZ - 0.02, `floor ${n} ${hot} → ${s.room.view}: camera z ${s.cam.z.toFixed(2)} (fov ${s.cam.fov.toFixed(0)}) must not be behind the arrival spot ${standZ.toFixed(2)}`);
          if (n === 3 && hot === 'rm-dientes') await shot('dientes');
        }
      }
      await toWide('room', () => window.__eldom.ui.roomBack());
      if (!seen.size) log(`floor ${n}: no close look opened in either pass`);
    }
    if (!only.length) {
      await ev(p, () => window.__eldom.dev.levelFloor()); await wait(3500);
      const arrived = await settled('level'), standZ = arrived.cam.z;
      log(`--- the puzzle level (arrival z ${standZ.toFixed(2)})`);
      for (const hot of ['lv-wall', 'lv-box', 'lv-stones']) {
        await toWide('level', () => window.__eldom.ui.levelGo('wide'));
        await ev(p, (h) => window.__eldom.ui.levelTap(h), hot); await wait(400);
        const s = await settled('level');
        if (s.level.view === 'wide') { log(`level ${hot}: not open at this stage`); continue; }
        looked++;
        check(s.cam.z >= standZ - 0.02, `level ${hot} → ${s.level.view}: camera z ${s.cam.z.toFixed(2)} (fov ${s.cam.fov.toFixed(0)}) must not be behind the arrival spot ${standZ.toFixed(2)}`);
      }
    }
    check(looked >= (only.length ? 1 : 15), `close looks measured: ${looked}`);
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' close-look check(s) failed: ' + fails.join(' | '));
  },
  // The puzzle level end to end, with real taps: arrive by elevator (Pequeño Primate's "Tan Buena", basement −1, once
  // the basements are open), painting, hatch, a wrong try, the hint, the clue in the water, the deduced combination, the
  // object breaks into light (no chapter: the book is earned on the record's floors), "Nivel completado", reload, reset,
  // and the card's way back to the elevator.
  async level(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const tap = async (sel) => { await p.locator(sel).first().click({ timeout: 8000 }); };
    const hot = (label) => `.hot[aria-label^="${label}"]`;
    const lv = async () => (await state(p)).level;
    const untilLv = async (pred, ms = 15000) => { const t0 = Date.now(); let s; for (;;) { s = await lv(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(200); } };
    const cfg = await ev(p, () => window.__eldom.config().level);
    await ev(p, () => { window.__eldom.dev.clearBook(); window.__eldom.dev.levelReset(); window.__eldom.dev.bookAll(); });
    const pagesBefore = (await state(p)).book.pages.length;
    await ev(p, () => window.__eldom.dev.released());
    await waitPhase(p, 'open', 20000); await wait(800);

    // arrive from the elevator
    await tap('#cap-enter'); await waitPhase(p, 'cabin', 25000); await wait(700);
    await tap(hot('Viajar por YouTube')); await wait(700); await waitPhase(p, 'cabin', 10000); await wait(400);
    await tap('.hot[aria-label="Mostrar los subsuelos"]'); await p.waitForFunction(() => window.__eldom.state().panelDown && window.__eldom.state().phase === 'cabin', null, { timeout: 10000 }); await wait(500);
    await tap(hot('Subsuelo 1')); await waitFloor(p, -1); await wait(3200);
    await shot('01-arrive');
    let s = await lv();
    check(s.here && s.stage === 0 && !s.done, `arrived on basement −1 by elevator: level at the start (stage ${s.stage})`);
    check(((await state(p)).portal || {}).provider === 'youtube', 'the song\'s official player is on screen');

    // 1. the painting moves
    await tap(hot('Una pared con un cuadro')); await wait(1500); await shot('02-wall');
    await tap(hot('Mover el cuadro'));
    s = await untilLv((x) => x.stage === 1 && !x.busy); await wait(300); await shot('03-painting-moved');
    check(s.stage === 1, 'the painting slid aside: a hatch behind it');
    // 2. the hatch opens, the box appears
    await tap(hot('Abrir la tapa'));
    s = await untilLv((x) => x.stage === 2 && x.view === 'box' && !x.busy); await wait(1400); await shot('04-box');
    check(s.stage === 2 && s.view === 'box', `the hatch opened: a box with three dials (${s.dials.join(', ')})`);
    // 3. a wrong try (the dials as found)
    await tap(hot('Probar la combinación')); await wait(500);
    s = await lv();
    check(s.stage === 2 && s.tries === 1 && /No cede/.test(s.tip), `wrong combination: the box stays shut ("${s.tip}")`);
    await shot('05-wrong');
    await wait(2300);
    // optional hint, two levels
    await tap('#lv-hint'); await wait(400); s = await lv();
    check(s.tip.length > 10, `hint 1: "${s.tip}"`);
    await tap('#lv-tip-more'); await wait(400); s = await lv();
    check(/agua/.test(s.tip), `hint 2: "${s.tip}"`);
    await shot('06-hint');
    await tap('#lv-tip-close'); await wait(300);
    // 4. the clue: step back, look at the stones; the marks are only in the water
    await tap('#lv-back'); await wait(1500);
    await tap(hot('Tres piedras')); await wait(1800); await shot('07-clue');
    s = await lv();
    check(s.set && s.set.layer2 && s.set.marks.filter(Boolean).length === 3, `clue: marks under the stones in the water only: ${s.set && s.set.marks.join(' ')} (stones ${cfg.stones.join(', ')})`);
    const order = []; s.set.marks.forEach((m, i) => { if (m) order[m - 1] = cfg.stones[i]; });
    log('deduced from the reflection: ' + order.join(' → '));
    // 5. set the dials to the deduced order and open
    await tap('#lv-back'); await wait(1500);
    await tap(hot('Una pared con un cuadro')); await wait(1400);
    await tap(hot('Mirar la caja')); await wait(1400);
    for (let i = 0; i < 3; i++) for (let k = 0; k < cfg.symbols.length; k++) { s = await lv(); if (s.dials[i] === order[i]) break; await tap(hot(`Rueda ${i + 1}`)); await wait(380); }
    s = await lv();
    check(order.every((id, i) => s.dials[i] === id), `dials set by taps to ${s.dials.join(', ')}`);
    await tap(hot('Probar la combinación'));
    s = await untilLv((x) => x.stage === 3 && !x.busy, 9000); await wait(500); await shot('08-open');
    check(s.stage === 3, 'the box opened: something inside');
    // 6. take it: it breaks into light; the level ends without touching the book
    await tap(hot('Tomar lo que hay en la caja')); await wait(1300); await shot('09-transform');
    await p.waitForFunction(() => window.__eldom.state().overlay === 'level', null, { timeout: 15000 }); await wait(600);
    let st = await state(p);
    check(st.book.pages.length === pagesBefore, `the level gives no chapter (book ${st.book.pages.length} chapters, as before)`);
    s = await lv();
    check(s.card && (await p.locator('#lv-card').innerText()).includes('NIVEL COMPLETADO'), '"NIVEL COMPLETADO" after closing the book');
    await shot('11-done');
    // the page cannot be obtained twice
    await ev(p, () => { window.__eldom.ui.levelTake(); window.__eldom.ui.levelTap('lv-object'); }); await wait(900);
    st = await state(p);
    check(st.book.pages.length === pagesBefore && st.level.done && st.level.stage === 4, 'taking again does nothing');
    // keep exploring
    await tap('#lv-keep'); await wait(1500);
    s = await lv();
    check(!s.card && s.view === 'wide' && (await state(p)).phase === 'floor' && (await p.locator(hot('Tomar')).count()) >= 0 && !(await p.locator(hot('Tomar')).isVisible().catch(() => false)), '"Seguir explorando": back on the floor, nothing left to take');
    check(await p.locator('#lv-reset').isVisible(), '"Reiniciar nivel" offered once done');
    // reload: completion and page persist
    await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.state && window.__eldom.state().phase !== 'boot', null, { timeout: 60000 }); await wait(1500);
    st = await state(p);
    check(st.level.done && st.level.stage === 4, `after reload: level done (saved ${JSON.stringify(st.level.saved)})`);
    await ev(p, () => window.__eldom.dev.levelFloor()); await waitFloor(p, -1); await wait(2600);
    await shot('12-after-reload');
    s = await lv();
    check(s.here && s.done && !(await p.locator(hot('Tomar')).isVisible().catch(() => false)), 'the finished level shows open and empty');
    // reset (two taps: the first one asks)
    await tap('#lv-reset'); await wait(250);
    check((await p.locator('#lv-reset').innerText()).includes('REINICIAR?'), `reset asks first ("${await p.locator('#lv-reset').innerText()}")`);
    await tap('#lv-reset'); await wait(900);
    st = await state(p);
    check(st.level.stage === 0 && !st.level.done && st.book.pages.length === pagesBefore, 'reset: level from the start, the book untouched');
    await shot('13-reset');
    // the card's other way out: back to the elevator (quick solve through the same controls)
    for (const id of ['lv-wall', 'lv-painting', 'lv-hatch']) { await ev(p, (x) => window.__eldom.ui.levelTap(x), id); await untilLv((x) => !x.busy, 6000); await wait(1300); }
    await ev(p, () => window.__eldom.dev.levelSolve());
    await ev(p, () => window.__eldom.ui.levelTap('lv-latch')); await untilLv((x) => x.stage === 3 && !x.busy, 9000);
    await ev(p, () => window.__eldom.ui.levelTap('lv-object'));
    await p.waitForFunction(() => window.__eldom.state().overlay === 'level', null, { timeout: 15000 }); await wait(400);
    await tap('#lv-elev'); await waitPhase(p, 'cabin', 30000); await wait(600);
    st = await state(p);
    check(st.phase === 'cabin' && st.level.done, '"Volver al ascensor" from the card: back in the cabin, level done');
    check(JSON.stringify(st.visited) === '[-1]', `no other floor touched (visited ${JSON.stringify(st.visited)})`);
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' level check(s) failed: ' + fails.join(' | '));
  },
  // The rooms (every floor that has one; ROOM_WALKS names what is particular to each): the cover drawn in the world and the
  // challenge in it, with real clicks; solving gives the page and the chapter once; the room survives a reload; replaying gives
  // nothing twice; reset works. `--floors 2` runs one room only.
  async room(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const rmState = async () => (await state(p)).room;
    const cfg = await ev(p, () => window.__eldom.config());
    const only = (opt('floors', '') || '').split(',').filter(Boolean).map(Number);
    const reload = async (n) => {
      await p.reload(); await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 }); await p.evaluate(() => window.__eldom.ready); await wait(1500);
      await ev(p, () => window.__eldom.dev.released()); await ev(p, (f) => window.__eldom.dev.arrive(f), n); await waitFloor(p, n); await wait(2600);
    };
    for (const id of cfg.rooms) {
      const W = ROOM_WALKS[id], n = W ? W.floor : 0;
      if (!W) throw new Error(`ROOMS['${id}'] has no walkthrough in check.cjs (ROOM_WALKS)`);
      if (only.length && !only.includes(n)) continue;
      log(`--- floor ${n}: ${id}`);
      const pre = n === 1 ? 'room' : `room${n}`, ch = W.chapter, heading = cfg.bookText[ch].heading.trim();
      await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.clearBook(); window.__eldom.dev.roomReset(); });
      await ev(p, () => window.__eldom.dev.released());
      await ev(p, (f) => window.__eldom.dev.arrive(f), n); await waitFloor(p, n); await wait(2600);
      // the line said on arrival: it never covers the floor's row of buttons or the corner player, and it is whole inside the screen
      const cap = await ev(p, () => {
        const e = document.querySelector('#cap-hint');
        if (!e || e.hidden) return null;
        const box = (x) => { const r = x.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
        const hit = (a, b) => a.l < b.r - 0.5 && a.r > b.l + 0.5 && a.t < b.b - 0.5 && a.b > b.t + 0.5;
        const c = box(e), over = [];
        for (const x of document.querySelectorAll('#floor-actions button, .portal, #sound, #dev')) { if (x.hidden || !x.getClientRects().length) continue; if (hit(c, box(x))) over.push((x.id || x.className) + ' ' + JSON.stringify(box(x))); }
        return { over, box: c, text: e.textContent, inView: c.l >= 0 && c.r <= innerWidth && c.t >= 0 && c.b <= innerHeight, clipped: e.scrollHeight > e.clientHeight + 1 };
      });
      check(!!cap && cap.over.length === 0 && cap.inView && !cap.clipped, `${n}: the arrival line clears the buttons and the player and is whole (${cap ? JSON.stringify({ over: cap.over, box: cap.box, inView: cap.inView, clipped: cap.clipped }) : 'not shown'})`);
      // a cover is plain black paper: the world's engraved water rows, floor light, glints, horizon and reflection stay off in the arrival view (Room.waterStyle)
      const wat = (await state(p)).tier.water;
      check(wat.style.every((v) => v === 0) && wat.mirror === 0, `${n}: the cover is plain black paper: none of the world's water rows, floor light, glints, horizon or reflection (${JSON.stringify(wat)})`);
      let s = await rmState();
      check(s.here && s.id === id && s.set && s.set.segments > W.minSegments && W.built(s.set), `${n}: the cover is built in the world: ${s.set && s.set.segments} chalk lines (${JSON.stringify(s.set)})`);
      check(((await state(p)).portal || {}).dock === 'compact' || p.viewportSize().width < 640, `${n}: the official player waits in the corner (the room is the floor)`);
      check(s.clue && cfg.bookText[ch].paras.some((x) => s.clue.split('\n').some((line) => (typeof x === 'string' ? x : x.t).includes(line.slice(0, 40)))), `${n}: the clue is the book's own words`);
      const labels = await ev(p, () => [...document.querySelectorAll('.hot')].filter((b) => !b.hidden).map((b) => b.getAttribute('aria-label')));
      check(W.hots.every((re) => labels.some((l) => re.test(l))), `${n}: the hotspots on screen: ${labels.join(' | ')}`);
      await shot(`${pre}-01-arrive`);
      // the whole puzzle
      const end = await W.play(p, { check, shot, thorough: true });
      check(end.done && end.stage === 3 && W.afterSolve(end), `${n}: the last step solves the floor: "${end.status}"`);
      await p.waitForFunction(() => window.__eldom.state().overlay === 'book', null, { timeout: 12000 }); await wait(500);
      let st = await state(p);
      const b = st.book;
      check(b.leafIds[b.at] === ch && b.text.includes(heading) && b.count === '1 / 9', `${n}: the book opens on «${heading}» (${b.count})`);
      await shot(`${pre}-08-book`);
      await p.locator('#bk-close').click(); await wait(900);
      st = await state(p);
      check(st.progress.count === 1 && st.progress.solved.includes(id), `${n}: progress 1/9: only this floor`);
      check(st.room.saved && st.room.saved.done && st.room.saved.stage === 3, `${n}: the room's own state is saved (${JSON.stringify(st.room.saved)})`);
      // a reload keeps it solved
      await reload(n);
      s = await rmState();
      check(s.done && W.solvedRoom(s) && (await state(p)).progress.count === 1, `${n}: after a reload the room is solved and stays quiet`);
      check(await ev(p, (src) => [...document.querySelectorAll('.hot')].some((x) => !x.hidden && new RegExp(src).test(x.getAttribute('aria-label'))), W.solvedHot.source), `${n}: its hotspot says so`);
      await shot(`${pre}-09-solved-room`);
      // replay: the solved room gives nothing twice
      await p.locator(`.hot[aria-label^="${W.replayHot}"]`).first().click(); await wait(1600);
      s = await rmState();
      check(s.view === W.replayView && s.acts.some((a) => a.act === 'leer') && s.acts.some((a) => a.act === 'otra-vez') && /ya está en tu libro/.test(s.status), `${n}: a solved room offers the chapter and a new game ("${s.status}")`);
      await p.locator('#rm-acts [data-act="otra-vez"]').click(); await wait(250);
      check(/REINICIAR/.test(await p.locator('#rm-acts [data-act="otra-vez"]').innerText()), `${n}: reset asks first (two taps)`);
      await p.locator('#rm-acts [data-act="otra-vez"]').click(); await wait(1800);
      s = await rmState();
      check(!s.done && s.stage === 0 && W.freshRoom(s) && (await state(p)).progress.count === 1, `${n}: reset: the room starts again, the book keeps its chapter`);
      const pagesBefore = (await state(p)).book.pages.length;
      const again = await W.play(p, { check, shot });
      await wait(3600);
      st = await state(p);
      check(again.done && st.overlay !== 'book' && st.progress.count === 1 && st.book.pages.length === pagesBefore && /ya estaba/.test((await rmState()).status), `${n}: playing it again gives nothing twice: "${(await rmState()).status}" (still ${st.progress.count}/9, book ${st.book.pages.length} chapters)`);
      await ev(p, () => window.__eldom.dev.roomReset()); await wait(600);
      s = await rmState();
      check(!s.done && s.stage === 0 && s.saved.stage === 0, `${n}: dev.roomReset starts the room again`);
      // the state survives a reload midway
      await W.midWalk(p);
      await reload(n);
      s = await rmState();
      check(W.midOK(s), `${n}: ${W.midMsg}`);
      // a room solved from fresh with the dev hook (the last step's state, then the solve) is saved in a form that survives a reload
      await ev(p, () => { window.__eldom.dev.progressReset(); window.__eldom.dev.clearBook(); window.__eldom.dev.roomReset(); }); await reload(n); // (a progress reset leaves the floor's challenge: arrive again)
      await ev(p, () => window.__eldom.dev.roomSolve());
      await p.waitForFunction(() => window.__eldom.state().room.done, null, { timeout: 12000 }); await wait(2500);
      if ((await state(p)).overlay === 'book') { await p.locator('#bk-close').click(); await wait(900); }
      check((await rmState()).saved && (await rmState()).saved.done, `${n}: solved from fresh with the dev hook: the saved state says done (${JSON.stringify((await rmState()).saved)})`);
      await reload(n);
      s = await rmState();
      check(s.done && s.stage === 3 && W.solvedRoom(s), `${n}: solved from fresh with the dev hook, a reload keeps the room solved`);
    }
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' room check(s) failed: ' + fails.join(' | '));
  },
  // DEV "Probar reproductores": the same check a phone can run by hand.
  async selftest(p, shot, log) {
    const rows = await p.evaluate(() => window.__eldom.dev.playerTest());
    await shot('selftest');
    for (const r of rows) log(`${r.ok ? 'ok   ' : 'FAIL '} ${r.provider} piso ${r.floor} · ${r.seconds} s ${r.why}`);
    if (!SPOTIFY_ON) {
      skipSpotify(log, 'the Spotify rows of the self-test');
      if (rows.some((r) => r.provider !== 'youtube')) throw new Error('the self-test ran a hidden platform: ' + JSON.stringify([...new Set(rows.map((r) => r.provider))]));
      const shown = await ev(p, () => { const o = document.querySelector('.testout'); return o ? o.textContent : ''; });
      if (/spotify|SP piso/i.test(shown)) throw new Error('the self-test panel shows Spotify rows: ' + shown.slice(0, 120));
      log('ok    the self-test has only YouTube rows (' + rows.length + ') and its panel shows no Spotify');
    }
    const bad = rows.filter((r) => !r.ok);
    if (bad.length) throw new Error(`${bad.length} player(s) did not answer`);
    const st = await state(p);
    if (st.phase !== 'cabin' || st.visited.length) throw new Error('the self-test left state behind: ' + JSON.stringify({ phase: st.phase, visited: st.visited }));
    log('all ' + rows.length + ' players answered; back in the cabin, nothing marked as visited');
  },
  // The cabin panel (the platform marks on the selector, no envelopes on the floor rows) and the minimized player on
  // the worlds: smallest official size, the same frame (never reloaded), the song goes on, remembered for the visit;
  // YouTube never under 200 × 200.
  async mini(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const st = () => state(p);
    const vw = p.viewportSize();
    const portal = async () => (await state(p)).portal;
    const until = async (pred, ms) => { const t0 = Date.now(); let s; for (;;) { s = await portal(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(250); } };
    const box = () => p.locator('.portal iframe, .portal .portal-linkbox').first().boundingBox();
    const sz = (b) => (b ? `${Math.round(b.width)}×${Math.round(b.height)}` : 'none');
    const playYouTube = async () => { const b = await p.locator('iframe[src*="youtube.com/embed"]').boundingBox(); await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2); };
    const playSpotify = async () => p.frameLocator('iframe[src*="open.spotify.com/embed"]').locator('button[data-testid="play-pause-button"]').first().click({ timeout: 10000 });
    const clock = (s) => (s.provider === 'youtube' ? s.diag.currentTime || 0 : (s.diag.position || 0) / 1000);

    const phoneUp = (await ev(p, () => matchMedia('(pointer: coarse)').matches)) && vw.width < 640 && vw.height > vw.width; // a phone held upright: worlds open the player minimized
    await ev(p, () => window.__eldom.dev.released());
    await ev(p, () => sessionStorage.removeItem('eldom.mini'));
    // the panel
    await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin'); await wait(1500);
    const env = await p.locator('.hot[aria-label^="Invitar a alguien al mundo"]').count();
    check(env === 0, `no invitation envelopes on the floor rows (${env} hotspots)`);
    const logos = await ev(p, () => window.__eldom.state().panel);
    check(logos && logos.logos === (SPOTIFY_ON ? 2 : 0), SPOTIFY_ON ? `the selector carries both platform marks (${JSON.stringify(logos)})` : `YouTube only: the panel has no selector marks (${JSON.stringify(logos)})`);
    if (!SPOTIFY_ON) { const bad = await youtubeOnlyIssues(p); check(!bad.length, 'the cabin shows no Spotify text and no platform question' + (bad.length ? ': ' + bad.join(' | ') : '')); }
    await shot('01-cabin');

    for (const prov of PROVIDERS_ARG()) {
      await ev(p, (pv) => window.__eldom.dev.platform(pv), prov); await wait(900);
      await ev(p, () => sessionStorage.removeItem('eldom.mini'));
      await ev(p, () => window.__eldom.dev.arrive(-2)); await waitFloor(p, -2); await wait(2600);
      let s = await st();
      let b0 = await box();
      if (phoneUp) { // nothing chosen yet: minimized, at the smallest official size; AMPLIAR then gives the full size the rest of the checks start from
        check(s.portal && s.portal.mini && !!b0 && (prov === 'youtube' ? b0.width >= 199.5 && b0.height >= 199.5 && b0.height <= 201 : b0.height >= 79 && b0.height <= 81), `${prov}: opens minimized on a phone held upright, never under the smallest official size (${sz(b0)})`);
        await p.locator('.portal-mini').click(); await wait(800);
        s = await st(); b0 = await box();
      }
      check(s.portal && !s.portal.mini && !!b0, `${prov}: full size (${sz(b0)}, ${s.portal && s.portal.mode})`);
      if (prov === 'youtube') check(b0 && b0.width >= 199.5 && b0.height >= 199.5, `${prov}: full size is never under YouTube's 200 px minimum (${sz(b0)})`);
      const embed = s.portal.mode === 'embed';
      let playing = false;
      if (embed) {
        await until((x) => (prov === 'youtube' ? x.diag.videoId : x.diag.ready), 15000);
        const auto = await until((x) => x.playing, 6000); // a world's song may start on its own
        if (!(auto && auto.playing)) try { await (prov === 'youtube' ? playYouTube() : playSpotify()); } catch (e) { log('click failed: ' + e.message.split('\n')[0]); }
        const s1 = await until((x) => x.playing && clock(x) > (prov === 'youtube' ? 189 : 0.5), 20000);
        playing = !!s1.playing;
        log(`${prov}: ${playing ? 'playing at ' + clock(s1).toFixed(1) + ' s' : 'playback did not start in the test browser (an ad or a login wall): the size checks still run'}`);
      }
      await ev(p, () => { const f = document.querySelector('.portal iframe'); if (f) f.dataset.stamp = 'same-frame'; });
      await p.locator('.portal-mini').click(); await wait(700);
      s = await st();
      const b1 = await box();
      const stamp = await ev(p, () => { const f = document.querySelector('.portal iframe'); return f ? f.dataset.stamp || 'a new frame' : 'link box'; });
      check(s.portal.mini, `${prov}: MINIMIZAR minimizes it`);
      if (embed) check(stamp === 'same-frame', `${prov}: the same frame, never reloaded (${stamp})`);
      if (prov === 'youtube') check(b1 && b1.width >= 199.5 && b1.height >= 199.5 && b1.height <= 201 && b1.width <= b0.width + 1, `${prov}: the smallest player YouTube allows (${sz(b1)})`);
      else check(b1 && b1.height >= 79 && b1.height <= 81, `${prov}: Spotify's compact bar (${sz(b1)})`);
      check(b1 && b1.x >= 0 && b1.x + b1.width <= vw.width && b1.x + b1.width >= vw.width - 40 && b1.y + b1.height <= vw.height && b1.y >= vw.height * 0.3, `${prov}: lower right corner, fully on screen (x ${b1 && Math.round(b1.x)}, y ${b1 && Math.round(b1.y)})`);
      const btn = p.locator('.portal-mini');
      check(await btn.isVisible() && /AMPLIAR/.test(await btn.innerText()), `${prov}: "AMPLIAR" stays at hand`);
      if (playing) {
        const c0 = clock(await portal()); await wait(3500);
        const s2 = await portal();
        check(s2.playing && clock(s2) > c0 + 2, `${prov}: the song goes on while minimized (${c0.toFixed(1)} → ${clock(s2).toFixed(1)} s)`);
      }
      await shot(`02-${prov}-mini`);
      // walking around with it minimized, then the next world: it remembers
      await ev(p, () => window.__eldom.dev.arrive(-3)); await waitFloor(p, -3); await wait(2600);
      s = await st();
      const b2 = await box();
      check(s.portal.mini && b2 && b2.height <= 201, `${prov}: the next world starts minimized, remembered for the visit (${sz(b2)})`);
      await p.locator('.portal-mini').click(); await wait(700);
      s = await st();
      const b3 = await box();
      check(!s.portal.mini && b3 && b3.width * b3.height > b2.width * b2.height * 1.3, `${prov}: AMPLIAR brings it back (${sz(b3)})`);
      await shot(`03-${prov}-back`);
      await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 25000); await wait(600);
    }
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' mini check(s) failed: ' + fails.join(' | '));
  },
  // "Mientras esperás" minimized: the song goes on while the visitor uses the entrance (its buttons, the sign-up
  // plate), AMPLIAR brings the listening view back, CERRAR ends it from the minimized state; leaving the page:
  // Spotify goes on, YouTube pauses (no background player).
  async waiting(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const vw = p.viewportSize();
    const portal = async () => (await state(p)).portal;
    const until = async (pred, ms) => { const t0 = Date.now(); let s; for (;;) { s = await portal(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(250); } };
    const block = () => p.locator('.portal').boundingBox();
    const at = (b) => (b ? `${Math.round(b.width)}×${Math.round(b.height)} at ${Math.round(b.x)},${Math.round(b.y)}` : 'none');
    const overlap = (a, b) => !!(a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height);
    const onScreen = (b) => !!(b && b.x >= 0 && b.y >= 0 && b.x + b.width <= vw.width && b.y + b.height <= vw.height);
    const playYouTube = async () => { const b = await p.locator('iframe[src*="youtube.com/embed"]').boundingBox(); await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2); };
    const playSpotify = async () => p.frameLocator('iframe[src*="open.spotify.com/embed"]').locator('button[data-testid="play-pause-button"]').first().click({ timeout: 10000 });
    const clock = (s) => (s.provider === 'youtube' ? s.diag.currentTime || 0 : (s.diag.position || 0) / 1000);
    const pageHidden = (hidden) => ev(p, (hd) => {
      if (hd) { Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }); }
      else { delete document.hidden; delete document.visibilityState; }
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);

    for (const prov of PROVIDERS_ARG()) {
      await ev(p, () => window.__eldom.ui.openListen()); await wait(700);
      await ev(p, (pv) => window.__eldom.ui.chooseListen(pv), prov);
      await p.waitForSelector('.portal iframe, .portal .portal-linkbox', { timeout: 15000 }); await wait(1800);
      let s = await state(p);
      check(s.overlay === 'listen' && s.portal && !s.portal.mini, `${prov}: "Mientras esperás" opens full size (overlay ${s.overlay})`);
      const embed = s.portal.mode === 'embed';
      let playing = false;
      if (embed) {
        await until((x) => (prov === 'youtube' ? x.diag.videoId : x.diag.ready), 15000);
        try { await (prov === 'youtube' ? playYouTube() : playSpotify()); } catch (e) { log('click failed: ' + e.message.split('\n')[0]); }
        const s1 = await until((x) => x.playing && clock(x) > 0.5, 20000);
        playing = !!s1.playing;
        log(`${prov}: ${playing ? 'playing at ' + clock(s1).toFixed(1) + ' s' : 'playback did not start in the test browser: the layout checks still run'}`);
      }
      await ev(p, () => { const f = document.querySelector('.portal iframe'); if (f) f.dataset.stamp = 'same-frame'; });
      await p.locator('.portal-mini').click(); await wait(1700);
      s = await state(p);
      const b1 = await block();
      check(s.portal && s.portal.mini && !s.overlay, `${prov}: MINIMIZAR frees the entrance (overlay ${s.overlay})`);
      if (embed) check((await ev(p, () => { const f = document.querySelector('.portal iframe'); return f ? f.dataset.stamp || 'a new frame' : 'none'; })) === 'same-frame', `${prov}: the same frame, never reloaded`);
      const caps = [];
      for (const sel of ['#cap-primary', '#cap-secondary']) if (await p.locator(sel).isVisible()) caps.push(await p.locator(sel).boundingBox());
      check(caps.length === 2 && caps.every((c) => !overlap(b1, c)) && onScreen(b1), `${prov}: the player (${at(b1)}) sits clear of the entrance buttons, fully on screen`);
      if (playing) {
        const c0 = clock(await portal()); await wait(3000);
        const s2 = await portal();
        check(s2.playing && clock(s2) > c0 + 2, `${prov}: the song goes on while minimized (${c0.toFixed(1)} → ${clock(s2).toFixed(1)} s)`);
      }
      await shot(`01-${prov}-mini`);
      // signing up while it plays
      await p.locator('#cap-primary').click(); await wait(1800);
      s = await state(p);
      const b2 = await block(), plate = await p.locator('#plate').boundingBox();
      check(s.overlay === 'form' && s.portal && s.portal.mini, `${prov}: the sign-up plate opens with the player still on`);
      check(!overlap(b2, plate) && onScreen(b2), `${prov}: the player (${at(b2)}) keeps clear of the plate (${at(plate)})`);
      if (playing) {
        const c0 = clock(await portal()); await wait(2500);
        const s2 = await portal();
        check(s2.playing && clock(s2) > c0 + 1.5, `${prov}: still sounding while signing up (${c0.toFixed(1)} → ${clock(s2).toFixed(1)} s)`);
      }
      await shot(`02-${prov}-form`);
      await ev(p, () => window.__eldom.ui.closeForm()); await wait(1000);
      // leaving the page
      if (playing) {
        await pageHidden(true); await wait(3500);
        const s3 = await portal();
        if (prov === 'youtube') check(!s3.playing, 'youtube: leaving the page pauses it (YouTube allows no background player)');
        else check(s3.playing && clock(s3) > 0, `spotify: leaving the page, the song goes on (${clock(s3).toFixed(1)} s)`);
        await pageHidden(false); await wait(600);
      }
      // AMPLIAR brings the listening view back; CERRAR ends it from the minimized state
      await p.locator('.portal-mini').click(); await wait(1700);
      s = await state(p);
      check(s.portal && !s.portal.mini && s.overlay === 'listen', `${prov}: AMPLIAR brings the listening view back (overlay ${s.overlay})`);
      await p.locator('.portal-mini').click(); await wait(1200);
      await p.locator('.portal .portal-close').click(); await wait(1000);
      s = await state(p);
      const left = await ev(p, (sel) => [...document.querySelectorAll(sel)].map((f) => f.src.split('?')[0]), PLAYER_FRAMES);
      check(!s.portal && !s.overlay && left.length === 0, `${prov}: CERRAR while minimized ends it (portal ${s.portal ? s.portal.provider : 'none'}, overlay ${s.overlay}, frames ${JSON.stringify(left)})`);
      check(await p.locator('#cap-primary').isVisible(), `${prov}: and the entrance stays as it was`);
    }
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' waiting check(s) failed: ' + fails.join(' | '));
  },
  // Sign-ups → the band's sheet (the real Apps Script on a mock server, another port like Google's): one row as typed,
  // sent as text/plain (no preflight), the same person from another device stays one row, the honeypot sends nothing,
  // a busy sheet is retried, an unreachable one shows the error and keeps what the visitor typed.
  async leads(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const here = new URL(p.url());
    if (!/^(127\.0\.0\.1|localhost)$/.test(here.hostname) || flag('dist')) { log('skipped: needs the local page server (the mock sheet), not --url or --dist'); return; }
    const mock = await LeadsMock.start();
    const open = async (mode) => { here.search = '?leads=' + mode; await p.goto(here.toString()); await waitPhase(p, 'prelaunch'); await wait(1500); };
    const closed = () => p.waitForFunction(() => !window.__eldom.state().overlay, null, { timeout: 15000 });
    const signUp = async (v, bot) => {
      await ev(p, () => window.__eldom.ui.openForm()); await wait(1500);
      for (const k of ['name', 'whatsapp', 'email', 'instagram']) await p.fill('#lead-' + k, v[k] || '');
      await p.locator('#lead-consent').check({ force: true });
      if (bot) await ev(p, () => { document.querySelector('#lead-website').value = 'http://spam.example'; });
      await clickSubmit(p);
    };
    const confirmed = async () => { await p.waitForSelector('#plate-confirm:not([hidden])', { timeout: 25000 }); return p.locator('#plate-confirm .conf-main').innerText(); };
    const localLeads = () => ev(p, () => JSON.parse(localStorage.getItem('eldom.leads.v1') || '[]').length);
    const SAME = { name: 'Prueba', whatsapp: '+598 99 123 456', email: 'Prueba@Example.com', instagram: '@usuario.prueba' };

    // 0. someone who signed up in the device-only days: it stays in their browser...
    await open('none');
    await ev(p, () => window.__eldom.dev.clearLead());
    await signUp(SAME);
    await confirmed(); await closed();
    check((await localLeads()) === 1 && (await state(p)).registered && mock.requests.length === 0, 'device-only days: the sign-up stays in this browser and the page shows it reserved');
    // ...and with the sheet on, that earlier sign-up neither hides the form nor stops the send
    await open('mock');
    check(!(await state(p)).registered && (await p.locator('#cap-primary').isVisible()) && !(await p.locator('#cap-reserved').isVisible()),
      'with the sheet on, the page offers the form again ("AVISAME…", not "TU PISO QUEDÓ RESERVADO")');
    check(mock.requests.length === 0 && (await localLeads()) === 1, 'nothing kept in the browser is sent or deleted on its own');
    check(/planilla/.test(await p.locator('#privacy-where').innerText()), 'the privacy note says the sign-ups go to the band\'s sheet');
    // 1. one sign-up, one row, as typed — the same person as in the browser-only days
    await signUp(SAME);
    const c1 = await confirmed();
    let rows = mock.rows();
    const r = rows[0] || [];
    check(rows.length === 1 && r[1] === 'Prueba' && r[2] === '+59899123456' && r[3] === 'prueba@example.com' && r[4] === 'usuario.prueba' && r[5] === 'Sí',
      `one row in the sheet, as typed (${JSON.stringify(r.slice(0, 6))})`);
    check(/^prelaunch:127\.0\.0\.1/.test(r[8] || '') && r[6] && /Acepto recibir/.test(r[7] || ''), `with its origin and the consent the visitor accepted (${r[8]}, ${r[6]})`);
    check(mock.requests.length === 1 && /^text\/plain/.test(mock.requests[0].type) && mock.preflights === 0, `sent once as ${mock.requests[0] && mock.requests[0].type}, no CORS preflight (${mock.preflights})`);
    check(!/ya estabas/i.test(c1), `the visitor sees the confirmation only after the sheet's answer ("${c1}")`);
    check((await localLeads()) === 1, 'the old browser-only sign-up is left as it was (not migrated, not deleted)');
    await shot('01-confirmed');
    await closed();
    // 2. the same person again (same browser, different WhatsApp): it is sent, and the sheet answers it is the same one
    await signUp({ email: 'PRUEBA@example.com', whatsapp: '+598 98 765 432' });
    const c2 = await confirmed();
    check(mock.requests.length === 2 && mock.rows().length === 1 && /ya estabas/i.test(c2), `sent again and the sheet keeps one row ("${c2}")`);
    await closed();
    // 3. a bot filling the hidden field: told yes, nothing is sent
    const sent = mock.requests.length;
    await signUp({ email: 'bot@example.com' }, true);
    await confirmed();
    check(mock.requests.length === sent && mock.rows().length === 1, 'the honeypot sends nothing');
    await closed();
    // 4. a busy sheet (more than 30 at once): retried until it answers
    mock.busy = 2;
    const before = mock.requests.length;
    await signUp({ email: 'segunda@example.com' });
    await confirmed();
    check(mock.rows().length === 2 && mock.requests.length - before === 3, `a busy sheet is retried (${mock.requests.length - before} tries) and the row lands`);
    await closed();
    // 5. the sheet unreachable: the visitor is told and keeps what they typed; later it works
    mock.down = true;
    await signUp({ name: 'Tercera', email: 'tercera@example.com' });
    await p.waitForFunction(() => !document.querySelector('#err-group').hidden, null, { timeout: 30000 });
    const errText = await p.locator('#err-group').innerText();
    check(/No pudimos registrarte/.test(errText) && (await p.inputValue('#lead-email')) === 'tercera@example.com' && (await p.inputValue('#lead-name')) === 'Tercera',
      `an unreachable sheet shows "${errText}" and keeps the form filled`);
    await shot('02-unreachable');
    mock.down = false;
    await clickSubmit(p);
    await confirmed();
    check(mock.rows().length === 3, 'once the sheet is back, the same form goes through');
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' leads check(s) failed: ' + fails.join(' | '));
  },
  // The live site end to end against the band's REAL sheet: one sign-up through the real form, confirmed only by
  // Google's answer, then the same person again (the sheet must recognise it). Writes one row: only with --url and
  // --real-leads, and with --lead-name / --lead-email that say it is a test.
  async leadslive(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    if (!opt('url', '') || !flag('real-leads')) { log('skipped: needs --url and --real-leads (it writes one row to the real sheet)'); return; }
    const name = opt('lead-name', ''), email = opt('lead-email', '');
    if (!name || !email) throw new Error('leadslive needs --lead-name and --lead-email');
    const answers = [];
    p.on('response', async (r) => {
      if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(r.url())) return;
      try { answers.push(await r.json()); } catch { /* the redirect itself has no body */ }
    });
    const send = async () => {
      await ev(p, () => window.__eldom.ui.openForm()); await wait(1600);
      await p.fill('#lead-name', name); await p.fill('#lead-email', email);
      for (const k of ['whatsapp', 'instagram']) await p.fill('#lead-' + k, '');
      await p.locator('#lead-consent').check({ force: true });
      await clickSubmit(p);
      await p.waitForSelector('#plate-confirm:not([hidden]), #err-group:not([hidden])', { timeout: 60000 });
      const ok = await p.locator('#plate-confirm').isVisible();
      return { ok, text: await p.locator(ok ? '#plate-confirm .conf-main' : '#err-group').innerText() };
    };
    check(/planilla/.test(await p.locator('#privacy-where').innerText()), 'the live privacy note says the sign-ups go to the band\'s sheet');
    const first = await send();
    const a1 = answers.find((a) => a && a.ok);
    log('the sheet answered: ' + JSON.stringify(answers));
    check(first.ok && !/ya estabas/i.test(first.text) && a1 && a1.id && !a1.duplicate, `the live form shows the confirmation after Google's answer ("${first.text}", row id ${a1 && a1.id})`);
    await shot('01-confirmed');
    await p.waitForFunction(() => !window.__eldom.state().overlay, null, { timeout: 15000 });
    const n = answers.length;
    const second = await send();
    const a2 = answers.slice(n).find((a) => a && a.ok);
    check(second.ok && /ya estabas/i.test(second.text) && a2 && a2.duplicate, `the same person again: the real sheet already has the row ("${second.text}")`);
    await shot('02-again');
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' leadslive check(s) failed: ' + fails.join(' | '));
  },
  // A world plays its song on arrival — real taps only (the floor button); nothing touches the player — but not when
  // the site is set to SONIDO: NO. And the "10 GALERÍA" plaque beside the elevator takes a world's visitor to the
  // gallery (back into the elevator, 10, the ride) and the gallery hands them back to the elevator.
  async autoplay(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const portal = async () => (await state(p)).portal;
    const until = async (pred, ms) => { const t0 = Date.now(); let s; for (;;) { s = await portal(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(250); } };
    const tapFloor = async (n, prov) => {
      await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin');
      if (prov) await ev(p, (pv) => window.__eldom.dev.platform(pv), prov); // after entering: the cabin starts from the stored choice
      await wait(1400);
      if (n < 0 && !(await state(p)).panelDown) { await p.locator('.hot[aria-label="Mostrar los subsuelos"]').click({ timeout: 10000 }); await p.waitForFunction(() => window.__eldom.state().panelDown && window.__eldom.state().phase === 'cabin', null, { timeout: 10000 }); await wait(500); }
      await p.locator(`.hot[aria-label^="${n < 0 ? 'Subsuelo ' + -n : 'Piso ' + n}:"]`).first().click({ timeout: 10000 });
      await waitFloor(p, n, 45000);
    };
    await ev(p, () => window.__eldom.dev.released());
    await ev(p, () => window.__eldom.dev.bookAll()); // Pequeño Primate's songs (with official players) are in the basements
    for (const prov of PROVIDERS_ARG()) {
      await tapFloor(-2, prov);
      const s = await until((x) => x.playing, 25000);
      check(!!(s && s.playing && s.provider === prov), `${prov}: the song plays on arrival without touching the player (${s && s.mode}, ${JSON.stringify(s && s.diag).slice(0, 120)})`);
      const clock = (x) => (x.provider === 'youtube' ? x.diag.currentTime || 0 : (x.diag.position || 0) / 1000);
      if (s && s.playing) { const c0 = clock(s); await wait(3000); const s2 = await portal(); check(s2.playing && clock(s2) > c0 + 1.5, `${prov}: and keeps playing (${c0.toFixed(1)} → ${clock(s2).toFixed(1)} s)`); }
      await shot(`01-${prov}-arrived`);
      await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 25000);
    }
    // SONIDO: NO — the visitor chose silence: the world waits for a tap on the player
    if (!(await ev(p, () => document.querySelector('#sound').getAttribute('aria-pressed') === 'false'))) await p.locator('#sound').click();
    await tapFloor(-3);
    await wait(8000);
    const quiet = await portal();
    check(quiet && !quiet.playing, `SONIDO: NO keeps the song still until the visitor plays it (playing ${quiet && quiet.playing})`);
    await p.locator('#sound').click(); // back to SONIDO: SÍ
    // the gallery plaque, seen from a world (only while the floor is open; with it hidden, see galleryoff)
    if (await galleryOn(p)) {
      // walk up to the elevator, in front of the plaque (left of the doors): on wide screens the player moves to its corner
      await ev(p, () => window.__eldom.dev.roamTo(-1.2, 4.4, 0)); await ev(p, () => window.__eldom.dev.roamPush(0, 0.6, 1100)); await wait(1200); // ~1 m at walking pace
      const plaque = p.locator('.hot[aria-label^="Piso 10: visitar la galería"]');
      const pb = await plaque.boundingBox(), port = await p.locator('.portal').boundingBox();
      // where a visitor would tap: the part of the plaque the player does not cover (on a phone held upright the player
      // takes the bottom of the screen)
      const clear = pb && (!port || pb.y + pb.height <= port.y || pb.y >= port.y + port.height || pb.x + pb.width <= port.x || pb.x >= port.x + port.width)
        ? { x: pb.width / 2, y: pb.height / 2 } : pb && port && port.y > pb.y + 8 ? { x: pb.width / 2, y: Math.max(4, (port.y - pb.y) / 2) } : null;
      check(!!(await plaque.isVisible()) && !!clear, `from a world, the "10 GALERÍA" plaque beside the elevator can be tapped (plaque ${pb && Math.round(pb.y)}–${pb && Math.round(pb.y + pb.height)}, player from ${port && Math.round(port.y)})`);
      await shot('02-plaque');
      await plaque.click({ position: clear || undefined });
      await waitPhase(p, 'gallery', 60000); await wait(1500);
      check((await state(p)).phase === 'gallery' && /ASCENSOR/.test(await p.locator('#gal-back').innerText()), `it rides up to the gallery ("${await p.locator('#gal-back').innerText()}")`);
      await shot('03-gallery');
      await p.locator('#gal-back').click();
      await waitPhase(p, 'cabin', 30000);
      check((await state(p)).phase === 'cabin', 'and the gallery hands the visitor back to the elevator');
    }
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' autoplay check(s) failed: ' + fails.join(' | '));
  },
  // Free movement: keys, mouse look, run, collisions, the elevator by walking; on touch screens the joystick
  // (real touch events through CDP), two thumbs at once, and the hint ring.
  async roam(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const st = () => state(p);
    const touch = !!(await ev(p, () => matchMedia('(pointer: coarse)').matches));
    const hold = async (keysDown, ms) => { for (const k of keysDown) await p.keyboard.down(k); await wait(ms); for (const k of [...keysDown].reverse()) await p.keyboard.up(k); await wait(250); };
    const cdp = touch ? await p.context().newCDPSession(p) : null;
    const T = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y, id]) => ({ x, y, id, radiusX: 8, radiusY: 8, force: 1 })) });
    const vw = p.viewportSize();

    await ev(p, () => window.__eldom.dev.released());
    await ev(p, () => window.__eldom.dev.roomless(true)); // (dev only: a floor built without its room, so the first view faces straight ahead and nothing blocks the walk; floors with a room are checked below)
    await ev(p, () => window.__eldom.dev.arrive(5)); await waitFloor(p, 5); await wait(2500);
    let s = await st();
    check(s.roam.scene === 'floor', `free walking on a world (scene ${s.roam.scene})`);
    if (touch) check(s.roam.ghost, 'touch screen: the joystick hint ring is shown');
    await shot('01-arrive');
    const c0 = s.cam;

    if (!touch) {
      // walk forward with W
      await hold(['w'], 1500);
      s = await st();
      const fwd = s.cam.z - c0.z;
      check(fwd > 1.5 && Math.abs(s.cam.x - c0.x) < 0.3, `W walks forward ${fwd.toFixed(2)} m (facing the world)`);
      check(s.portal && s.portal.dock === 'compact', `the player docks in the corner once the visitor moves (${s.portal && s.portal.dock})`);
      await shot('02-walked');
      // run with Shift: farther in the same time
      const z1 = s.cam.z; await hold(['Shift', 'w'], 1000); s = await st();
      check(s.cam.z - z1 > 2.2, `Shift runs (${(s.cam.z - z1).toFixed(2)} m in 1 s)`);
      // mouse drag looks around (no angle limit)
      const y0 = s.cam.yaw;
      await p.mouse.move(vw.width * 0.3, vw.height * 0.5); await p.mouse.down();
      for (let i = 1; i <= 12; i++) await p.mouse.move(vw.width * 0.3 + i * 60, vw.height * 0.5 - i * 6);
      await p.mouse.up(); await wait(300);
      s = await st();
      check(y0 - s.cam.yaw > 2.0, `mouse drag turns the view ${((y0 - s.cam.yaw) * 57.3).toFixed(0)}° to the right (beyond the old ±24°)`);
      check(s.cam.pitch > 0.1, `and looks up (${(s.cam.pitch * 57.3).toFixed(0)}°)`);
      await shot('03-looked');
      // E / Q turn
      const y1 = s.cam.yaw; await hold(['e'], 600); s = await st();
      check(y1 - s.cam.yaw > 0.6, `E turns right (${((y1 - s.cam.yaw) * 57.3).toFixed(0)}°)`);
      // walk back into the elevator: face it and walk
      await ev(p, () => window.__eldom.dev.roamTo(0, 3.2, 0));
      await hold(['w'], 1600);
      await waitPhase(p, 'cabin', 25000);
      check((await st()).phase === 'cabin', 'walking into the open elevator takes the visitor back to the cabin');
    } else {
      // the left thumb walks: press in the lower-left, push up, hold
      const lying = vw.width > vw.height;
      const jx = vw.width * (lying ? 0.14 : 0.2), jy = lying ? vw.height * 0.74 : Math.min(vw.height * 0.55, (s.portal ? (await p.locator('.portal').boundingBox()).y : vw.height) - 90);
      await T('touchStart', [[jx, jy, 1]]);
      for (let i = 1; i <= 6; i++) { await T('touchMove', [[jx, jy - i * 9, 1]]); await wait(30); }
      await wait(250);
      check((await st()).roam.joy, 'the joystick appears under the thumb');
      await shot('02-joystick');
      for (let i = 0; i < 18; i++) { await T('touchMove', [[jx + (i % 2), jy - 54, 1]]); await wait(80); }
      await T('touchEnd', []); await wait(300);
      s = await st();
      check(s.cam.z - c0.z > 1.2 && !s.roam.joy, `the joystick walks forward ${(s.cam.z - c0.z).toFixed(2)} m and disappears on release`);
      // two thumbs: walk (left) and look (right) at the same time
      const y0 = s.cam.yaw, z0 = s.cam.z, lx = vw.width * (lying ? 0.6 : 0.8), ly = lying ? vw.height * 0.22 : jy - 40;
      await T('touchStart', [[jx, jy, 1]]);
      await T('touchStart', [[jx, jy, 1], [lx, ly, 2]]);
      for (let i = 1; i <= 16; i++) { await T('touchMove', [[jx, jy - 50, 1], [lx - i * 7, ly, 2]]); await wait(70); }
      await T('touchEnd', [[lx - 112, ly, 2]]); await T('touchEnd', []); await wait(300);
      s = await st();
      check(Math.abs(s.cam.yaw - y0) > 0.35 && Math.hypot(s.cam.z - z0, s.cam.x - c0.x) > 0.6, `two thumbs: walking and turning together (turned ${((s.cam.yaw - y0) * 57.3).toFixed(0)}°)`);
      await shot('03-two-thumbs');
      // a tap on a hotspot still works (it is not taken by the joystick)
      await ev(p, () => window.__eldom.dev.arrive(-1)); await waitFloor(p, -1); await wait(2500);
      await p.locator('.hot[aria-label^="Una pared"]').first().click({ timeout: 8000 }); await wait(1500);
      check((await st()).level.view === 'wall', 'a tap on the wall still opens the close look');
      await p.locator('#lv-back').click(); await wait(1500);
    }

    await ev(p, () => window.__eldom.dev.roomless(false)); // (the rest of the walk visits floors with their rooms)
    // collisions: walk straight into the level wall and the stones (Tan Buena, −1); the visitor stops outside
    await ev(p, () => window.__eldom.dev.arrive(-1)); await waitFloor(p, -1); await wait(2200);
    const solids = await ev(p, () => window.__eldom.state().roam.solids);
    const wall = solids.find((x) => x.kind === 'box');
    await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [wall.x - Math.sin(wall.ry) * -2.4, wall.z + Math.cos(wall.ry) * 2.4, wall.ry]);
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 2600));
    s = await st();
    const inside = await ev(p, ([x, z, w]) => { const c = Math.cos(w.ry), sn = Math.sin(w.ry), lx = (x - w.x) * c - (z - w.z) * sn, lz = (x - w.x) * sn + (z - w.z) * c; return Math.abs(lx) < w.hw && Math.abs(lz) < w.hd; }, [s.cam.x, s.cam.z, wall]);
    check(!inside && Math.hypot(s.cam.x - wall.x, s.cam.z - wall.z) > 1.2, `from the front, the floating stones stop the visitor (${Math.hypot(s.cam.x - wall.x, s.cam.z - wall.z).toFixed(2)} m from the wall)`);
    await shot('04-at-the-stones');
    // from behind, straight into the wall
    await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [wall.x - Math.sin(wall.ry) * 2.2, wall.z - Math.cos(wall.ry) * 2.2, wall.ry + Math.PI]);
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 2600));
    s = await st();
    const inside2 = await ev(p, ([x, z, w]) => { const c = Math.cos(w.ry), sn = Math.sin(w.ry), lx = (x - w.x) * c - (z - w.z) * sn, lz = (x - w.x) * sn + (z - w.z) * c; return Math.abs(lx) < w.hw && Math.abs(lz) < w.hd; }, [s.cam.x, s.cam.z, wall]);
    check(!inside2 && Math.hypot(s.cam.x - wall.x, s.cam.z - wall.z) < 0.7, `from behind, the wall stops the visitor (${Math.hypot(s.cam.x - wall.x, s.cam.z - wall.z).toFixed(2)} m from its centre)`);
    await shot('05-behind-the-wall');
    // floor 1 is a room (the cover, drawn in the world): its desk stops the visitor like the wall of the level
    await ev(p, () => window.__eldom.dev.arrive(1)); await waitFloor(p, 1); await wait(2200);
    const rs = await ev(p, () => window.__eldom.state().roam.solids), desk = rs.find((x) => x.kind === 'box');
    check(!!desk && rs.some((x) => x.kind === 'circle'), `floor 1: the room has a desk and two sleepers that are solid (${rs.map((x) => x.kind).join(', ')})`);
    await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [desk.x + Math.sin(desk.ry) * 3.2, desk.z + Math.cos(desk.ry) * 3.2, desk.ry]);
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 3600));
    s = await st();
    const inDesk = await ev(p, ([x, z, w]) => { const c = Math.cos(w.ry), sn = Math.sin(w.ry), lx = (x - w.x) * c - (z - w.z) * sn, lz = (x - w.x) * sn + (z - w.z) * c; return Math.abs(lx) < w.hw && Math.abs(lz) < w.hd; }, [s.cam.x, s.cam.z, desk]);
    check(!inDesk && Math.hypot(s.cam.x - desk.x, s.cam.z - desk.z) > 0.6, `floor 1: walking straight at the desk stops the visitor outside it (${Math.hypot(s.cam.x - desk.x, s.cam.z - desk.z).toFixed(2)} m from its centre)`);
    await shot('06-at-the-desk');
    // floor 2 is a room too (the city board leaning toward the visitor): its footprint is solid
    await ev(p, () => window.__eldom.dev.arrive(2)); await waitFloor(p, 2); await wait(2200);
    const rs2 = await ev(p, () => window.__eldom.state().roam.solids), board = rs2.find((x) => x.kind === 'box');
    check(!!board, `floor 2: the room's board is solid (${rs2.map((x) => x.kind).join(', ')})`);
    await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [board.x + Math.sin(board.ry) * 4.2, board.z + Math.cos(board.ry) * 4.2, board.ry]);
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 4200));
    s = await st();
    const inBoard = await ev(p, ([x, z, w]) => { const c = Math.cos(w.ry), sn = Math.sin(w.ry), lx = (x - w.x) * c - (z - w.z) * sn, lz = (x - w.x) * sn + (z - w.z) * c; return Math.abs(lx) < w.hw && Math.abs(lz) < w.hd; }, [s.cam.x, s.cam.z, board]);
    check(!inBoard && Math.hypot(s.cam.x - board.x, s.cam.z - board.z) > 1.8, `floor 2: walking straight at the board stops the visitor outside it (${Math.hypot(s.cam.x - board.x, s.cam.z - board.z).toFixed(2)} m from its centre)`);
    // floor 3 is a room too (the screaming mouth, a board leaning toward the visitor): its footprint is solid
    await ev(p, () => window.__eldom.dev.arrive(3)); await waitFloor(p, 3); await wait(2200);
    const rs3 = await ev(p, () => window.__eldom.state().roam.solids), board3 = rs3.find((x) => x.kind === 'box');
    check(!!board3, `floor 3: the room's board is solid (${rs3.map((x) => x.kind).join(', ')})`);
    await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [board3.x + Math.sin(board3.ry) * 4.2, board3.z + Math.cos(board3.ry) * 4.2, board3.ry]);
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 4200));
    s = await st();
    const inBoard3 = await ev(p, ([x, z, w]) => { const c = Math.cos(w.ry), sn = Math.sin(w.ry), lx = (x - w.x) * c - (z - w.z) * sn, lz = (x - w.x) * sn + (z - w.z) * c; return Math.abs(lx) < w.hw && Math.abs(lz) < w.hd; }, [s.cam.x, s.cam.z, board3]);
    check(!inBoard3 && Math.hypot(s.cam.x - board3.x, s.cam.z - board3.z) > 1.5, `floor 3: walking straight at the board stops the visitor outside it (${Math.hypot(s.cam.x - board3.x, s.cam.z - board3.z).toFixed(2)} m from its centre)`);
    // floor 4 is a room too (two hands on a board leaning toward the visitor): its footprint is solid
    await ev(p, () => window.__eldom.dev.arrive(4)); await waitFloor(p, 4); await wait(2200);
    const rs4 = await ev(p, () => window.__eldom.state().roam.solids), board4 = rs4.find((x) => x.kind === 'box');
    check(!!board4, `floor 4: the room's board is solid (${rs4.map((x) => x.kind).join(', ')})`);
    await ev(p, ([x, z, y]) => window.__eldom.dev.roamTo(x, z, y), [board4.x + Math.sin(board4.ry) * 4.6, board4.z + Math.cos(board4.ry) * 4.6, board4.ry]);
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 4600));
    s = await st();
    const inBoard4 = await ev(p, ([x, z, w]) => { const c = Math.cos(w.ry), sn = Math.sin(w.ry), lx = (x - w.x) * c - (z - w.z) * sn, lz = (x - w.x) * sn + (z - w.z) * c; return Math.abs(lx) < w.hw && Math.abs(lz) < w.hd; }, [s.cam.x, s.cam.z, board4]);
    check(!inBoard4 && Math.hypot(s.cam.x - board4.x, s.cam.z - board4.z) > 1.8, `floor 4: walking straight at the board stops the visitor outside it (${Math.hypot(s.cam.x - board4.x, s.cam.z - board4.z).toFixed(2)} m from its centre)`);
    // floor 8 is a room too (a void of water: no board; the visitor walks over the ripples and only the glass at the centre is solid)
    const KEY8 = 'eldom.room.no-me-perdones.v1', planted8 = JSON.stringify({ v: 1, stage: 1, steps: 3, open: [], placed: false, done: false, tries: 0, hints: 0 }); // (the star is already left behind: walking here must not move the saved progress)
    await ev(p, ([k, v]) => localStorage.setItem(k, v), [KEY8, planted8]);
    await ev(p, () => window.__eldom.dev.arrive(8)); await waitFloor(p, 8); await wait(2200);
    const rs8 = await ev(p, () => window.__eldom.state().roam.solids), glass8 = rs8.find((x) => x.kind === 'circle');
    check(!!glass8 && !rs8.some((x) => x.kind === 'box'), `floor 8: only the glass at the centre is solid (${rs8.map((x) => x.kind).join(', ')})`);
    await ev(p, () => window.__eldom.dev.roamTo(0, 5.2, Math.PI)); await ev(p, () => window.__eldom.dev.roamPush(0, 1, 1500));
    s = await st();
    check(s.cam.z > 6.2 && Math.abs(s.cam.x) < 0.3, `floor 8: the ripples are walked over freely (from z 5.2 to ${s.cam.z.toFixed(2)})`);
    await ev(p, ([x, z]) => window.__eldom.dev.roamTo(x, z - 4.5, Math.PI), [glass8.x, glass8.z]);
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 4800));
    s = await st();
    check(await ev(p, (k) => localStorage.getItem(k), KEY8) === planted8, 'floor 8: the roam walk leaves the saved progress of the room as it was (nothing counted as a step toward the star)');
    check(Math.hypot(s.cam.x - glass8.x, s.cam.z - glass8.z) > 0.9 && s.cam.z < glass8.z, `floor 8: walking straight at the glass stops the visitor outside it (${Math.hypot(s.cam.x - glass8.x, s.cam.z - glass8.z).toFixed(2)} m from it)`);
    // the edge of the world: a long walk away stops at the rim
    await ev(p, () => window.__eldom.dev.roamTo(0, 6, Math.PI));
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 9000));
    s = await st();
    check(Math.hypot(s.cam.x, s.cam.z - 8) <= 13.05, `the world has an edge (${Math.hypot(s.cam.x, s.cam.z - 8).toFixed(2)} m from its centre)`);

    // the entrance: walk up to the open doors and in
    await ev(p, () => window.__eldom.dev.exterior()); await waitPhase(p, 'open', 15000); await wait(1200);
    check((await st()).roam.scene === 'lobby', 'the entrance is walkable too');
    await ev(p, () => window.__eldom.dev.roamPush(0, 1, 9000));
    await waitPhase(p, 'cabin', 30000);
    check((await st()).phase === 'cabin', 'walking up to the open elevator enters it');
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' roam check(s) failed: ' + fails.join(' | '));
  },
  // The rendering tier: "lite" for a phone-class device (coarse pointer, data saver, 4 GB or less, 4 cores or fewer), the full
  // one for the rest. Each case opens a page with the device signals faked before the page starts. Frame times here come from
  // a software renderer (SwiftShader) and say nothing about a phone: only the counts and settings are checked.
  async tier(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const coarse = await ev(p, () => matchMedia('(pointer: coarse)').matches);
    log('real signals: ' + JSON.stringify(await ev(p, () => ({ cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory, saveData: navigator.connection ? navigator.connection.saveData : undefined, coarse: matchMedia('(pointer: coarse)').matches }))));
    const open = async (signals) => {
      const q = await p.context().newPage();
      q.on('pageerror', (e) => fails.push('pageerror: ' + e.message.split('\n')[0]));
      await q.addInitScript((sg) => {
        const def = (o, k, v) => Object.defineProperty(o, k, { configurable: true, get: () => v });
        def(navigator, 'hardwareConcurrency', sg.cores); def(navigator, 'deviceMemory', sg.memory); def(navigator, 'connection', sg.saveData === undefined ? undefined : { saveData: sg.saveData });
      }, signals);
      await q.goto(p.url().split('#')[0]);
      await q.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 });
      await q.evaluate(() => window.__eldom.ready);
      await wait(1500);
      return q;
    };
    const cases = [
      ['plenty of everything', { cores: 8, memory: 8, saveData: false }, false],
      ['no signal at all (APIs absent)', { cores: undefined, memory: undefined, saveData: undefined }, false],
      ['4 cores', { cores: 4, memory: 8, saveData: false }, true],
      ['5 cores, 8 GB', { cores: 5, memory: 8, saveData: false }, false],
      ['4 GB of memory', { cores: 8, memory: 4, saveData: false }, true],
      ['2 GB of memory', { cores: 8, memory: 2, saveData: false }, true],
      ['data saver on', { cores: 8, memory: 8, saveData: true }, true],
    ];
    const measure = async (q) => { // renders per second and the distance a 1.5 s push walks, at a world
      await q.evaluate(() => window.__eldom.dev.released());
      await q.evaluate(() => { window.__eldom.dev.roomless(true); window.__eldom.dev.arrive(5); });
      await q.waitForFunction(() => window.__eldom.state().phase === 'floor' && window.__eldom.state().floor === 5, null, { timeout: 40000 });
      await wait(2500);
      await q.evaluate(() => window.__eldom.dev.roamTo(0, 6, 0)); await wait(500);
      const r0 = (await q.evaluate(() => window.__eldom.state())).tier.renders, z0 = (await q.evaluate(() => window.__eldom.state())).cam.z, t0 = Date.now();
      await q.evaluate(() => window.__eldom.dev.roamPush(0, 1, 1500));
      await wait(1500);
      const s1 = await q.evaluate(() => window.__eldom.state());
      await q.evaluate(() => window.__eldom.dev.roomless(false));
      return { fps: (s1.tier.renders - r0) / ((Date.now() - t0) / 1000), walked: Math.abs(s1.cam.z - z0) };
    };
    let fullRun = null, liteRun = null;
    const roomSets = {};
    for (const [name, sg, wantLite] of cases) {
      if (coarse && !wantLite) continue; // a touch screen is lite whatever else it reports (its own case below)
      const q = await open(sg);
      const t = (await q.evaluate(() => window.__eldom.state())).tier;
      check(t && (t.tier === 'lite') === wantLite, `${name}: ${wantLite ? 'lite' : 'full'} tier (${t && t.tier})`);
      check(wantLite ? t.samples === 0 && t.particles === 0.4 && t.mirror === '1/4' && t.dpr <= 1 : t.samples === 4 && t.particles === 1 && t.mirror === '1/2', `${name}: ${wantLite ? 'no MSAA, 40% particles, mirror at 1/4, dpr ≤ 1' : 'MSAA 4, all particles, mirror at 1/2'} (${JSON.stringify({ s: t.samples, p: t.particles, m: t.mirror, dpr: t.dpr })})`);
      if (name === 'plenty of everything' || name === '4 cores') { // the rooms (every floor with one): the lite tier draws fewer lines, glitter and particles
        for (const W of Object.values(ROOM_WALKS)) {
          const n = W.floor;
          await q.evaluate((f) => { window.__eldom.dev.released(); window.__eldom.dev.arrive(f); }, n);
          await q.waitForFunction((f) => window.__eldom.state().phase === 'floor' && window.__eldom.state().floor === f, n, { timeout: 40000 }); await wait(1800);
          const rset = (await q.evaluate(() => window.__eldom.state())).room.set;
          check(rset && rset.lite === wantLite && W.tierBuilt(rset), `${name}: floor ${n}'s room is built for the ${wantLite ? 'lite' : 'full'} tier (${rset && rset.segments} segments)`);
          roomSets[name + n] = rset;
          await shot((n === 1 ? 'room-' : `room${n}-`) + (wantLite ? 'lite' : 'full'));
        }
      }
      if (name === 'plenty of everything') fullRun = await measure(q);
      if (name === '4 cores') liteRun = await measure(q);
      if (name === '4 cores' || name === 'plenty of everything') { // the adaptive ladder, fed synthetic frame times
        const ad = (ms, sec) => q.evaluate(([a, b]) => window.__eldom.dev.adaptTest(a, b), [ms, sec]);
        let a = await ad(60, 2.1);
        check(a.dpr === 0.75 && a.mirror === '1/4', `${name}: slow frames lower the resolution first (dpr ${a.dpr}, mirror ${a.mirror})`);
        a = await ad(60, 2.1);
        check(wantLite ? a.mirror === 'off' : a.mirror === '1/4' && a.dpr === 0.75, `${name}: and then ${wantLite ? 'the lite tier drops the mirror pass altogether' : 'the full tier changes nothing more'} (mirror ${a.mirror})`);
        if (wantLite) {
          await q.evaluate(() => { window.__eldom.dev.arrive(-1); });
          await q.waitForFunction(() => window.__eldom.state().phase === 'floor' && window.__eldom.state().floor === -1, null, { timeout: 40000 }); await wait(1500);
          const lv = (await q.evaluate(() => window.__eldom.state())).tier;
          check(lv.mirror === '1/4', `the level's world keeps its mirror (the clue lives in the reflection): ${lv.mirror}`);
          await q.evaluate(() => window.__eldom.ui.returnToElevator()); await q.waitForFunction(() => window.__eldom.state().phase === 'cabin', null, { timeout: 40000 });
        }
        a = await ad(wantLite ? 33.4 : 8, 6.1);
        check(a.mirror !== 'off', `${name}: frames that recover bring the mirror back first (mirror ${a.mirror}, dpr ${a.dpr})`);
        a = await ad(wantLite ? 33.4 : 8, 12.1);
        check(a.dpr === 1 && a.mirror === (wantLite ? '1/4' : '1/2'), `${name}: then the resolution (dpr ${a.dpr}, mirror ${a.mirror})`);
      }
      await q.close();
    }
    for (const { floor: n } of Object.values(ROOM_WALKS)) if (roomSets['plenty of everything' + n] && roomSets['4 cores' + n]) check(roomSets['4 cores' + n].segments < roomSets['plenty of everything' + n].segments, `floor ${n}'s room draws fewer lines on the lite tier (${roomSets['4 cores' + n].segments} < ${roomSets['plenty of everything' + n].segments})`);
    if (coarse) { // the phone profile itself: lite although every other signal is generous
      const q = await open({ cores: 8, memory: 8, saveData: false });
      const t = (await q.evaluate(() => window.__eldom.state())).tier;
      check(t.tier === 'lite' && t.samples === 0 && t.mirror === '1/4', `touch screen with plenty of everything: still lite (${t.tier})`);
      liteRun = await measure(q);
      await q.close();
    }
    if (liteRun) {
      check(liteRun.fps <= 33, `lite draws at most 30 frames a second (${liteRun.fps.toFixed(1)} /s, emulated)`);
      check(liteRun.walked > 1.2, `and motion stays time-based: a 1.5 s push walks ${liteRun.walked.toFixed(2)} m`);
      if (fullRun) { log(`full tier here: ${fullRun.fps.toFixed(1)} frames/s, ${fullRun.walked.toFixed(2)} m (emulated, software renderer)`); check(Math.abs(liteRun.walked - fullRun.walked) / fullRun.walked < 0.25, `the same push walks about the same distance on both tiers (${liteRun.walked.toFixed(2)} vs ${fullRun.walked.toFixed(2)} m)`); }
    }
    // the 2D fallback has no tier
    await ev(p, () => window.__eldom.dev.force2D()); await wait(2000);
    const s2 = await state(p);
    check(s2.renderer === '2d' && s2.tier === null, '2D fallback: no tier, nothing changes');
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' tier check(s) failed: ' + fails.join(' | '));
  },
  // What a phone shows at once (run with --viewport small|mobile): the entrance, the cabin, a basement world with its player
  // and the book, each with the list of controls on screen and any two that overlap, plus the rules of a world on a phone
  // held upright: no dialog in the way, the player minimized, one hint at a time, the actions row short and tappable.
  // Screenshots land in shots/ (phoneview-*.json lists what was on screen). `--baseline` only reports, asserts nothing.
  async phoneview(p, shot, log) {
    const fails = [];
    const base = flag('baseline');
    const check = (cond, msg) => { if (!base && !cond) fails.push(msg); log((cond ? 'ok    ' : base ? 'info  ' : 'FAIL  ') + msg); };
    const vp = p.viewportSize();
    const portrait = vp.width < vp.height;
    const coarse = await ev(p, () => matchMedia('(pointer: coarse)').matches);
    const scan = async (name) => {
      const { items, over } = await ev(p, () => {
        const rows = [];
        const sel = 'button, a[href], #joy-ghost, #joy, #cap-hint, #lv-hint, #rot-invite, .portal iframe, .portal-linkbox, #title, #cap-primary';
        const own = (e) => { // the box of what is written (padding is not what the visitor sees collide); frames and rings are their own box
          if (e.matches('iframe, #joy-ghost, .portal-linkbox') || !e.textContent.trim()) return e.getBoundingClientRect();
          const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect();
        };
        for (const e of document.querySelectorAll(sel)) {
          if (e.closest('#hotspots') || e.closest('#dev') || !e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
          const b = e.getBoundingClientRect(), r = own(e);
          if (b.width < 1 || b.height < 1 || b.right <= 0 || b.bottom <= 0 || b.left >= innerWidth || b.top >= innerHeight) continue;
          const pe = e.style.pointerEvents; e.style.pointerEvents = 'auto'; // (the title lets taps through: ask who is on top anyway)
          const top = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, b.left + b.width / 2)), Math.min(innerHeight - 1, Math.max(0, b.top + b.height / 2)));
          e.style.pointerEvents = pe;
          if (top && !(e === top || e.contains(top) || top.contains(e))) continue; // covered by something else (an overlay): not on screen
          rows.push({ id: e.id || e.className || e.tagName.toLowerCase(), text: (e.getAttribute('aria-label') || e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), bh: Math.round(b.height), bw: Math.round(b.width), el: e });
        }
        const hit = (a, b) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 2 && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 2;
        const over = [];
        for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
          const a = rows[i], b = rows[j];
          if (a.el.contains(b.el) || b.el.contains(a.el) || !hit(a, b)) continue;
          over.push(`${a.id}[${a.text}] × ${b.id}[${b.text}]`);
        }
        return { items: rows.map(({ el, ...r }) => r), over };
      });
      fs.writeFileSync(path.join(SHOTS, `phoneview-${vp.width}x${vp.height}-${name}.json`), JSON.stringify({ items, overlaps: over }, null, 1));
      log(`${name}: ${items.length} elements on screen${over.length ? ', OVERLAPPING: ' + over.join(' | ') : ', no overlaps'}`);
      check(!over.length, `${name}: nothing overlaps`);
      return items;
    };
    await ev(p, () => window.__eldom.dev.released());
    await waitPhase(p, 'open', 20000); await wait(1800);
    await shot('01-entrance'); await scan('entrance');
    await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin'); await wait(1800);
    await shot('02-cabin'); await scan('cabin');
    await ev(p, () => window.__eldom.dev.bookAll());
    await ev(p, () => sessionStorage.removeItem('eldom.mini'));
    for (const [prov, n] of [['youtube', -2], ['spotify', -3]].filter(([pv]) => PROVIDERS.includes(pv))) {
      await ev(p, (pv) => window.__eldom.dev.platform(pv), prov); await wait(900);
      await ev(p, (f) => window.__eldom.dev.arrive(f), n); await waitFloor(p, n);
      if (prov === 'youtube' && coarse && portrait) { // the one-time hints, sampled while the world settles: never two at once, the ring goes by itself
        const seen = { ghost: 0, hint: 0, both: 0, ghostAt: 0, hintText: '' };
        for (let i = 0; i < 40; i++) {
          const v = await ev(p, () => { const vis = (s) => { const e = document.querySelector(s); return !!e && !e.hidden && e.checkVisibility({ opacityProperty: true, visibilityProperty: true }); }; return { g: vis('#joy-ghost'), h: vis('#cap-hint'), t: document.querySelector('#cap-hint').textContent }; });
          if (v.g) { seen.ghost++; seen.ghostAt = i; }
          if (v.h && !seen.hint) await shot('03b-world-youtube-hint');
          if (v.h) { seen.hint++; seen.hintText = v.t; }
          if (v.g && v.h) seen.both++;
          if (i === 6) { await shot('03-world-youtube-early'); await scan('world-early'); }
          await wait(300);
        }
        check(seen.both === 0, `one-time hints: never two on screen at once (ring ${seen.ghost} samples, line ${seen.hint})`);
        check(seen.ghost > 0 && seen.ghostAt < 26, `the walking ring fades on its own (last seen at sample ${seen.ghostAt} of 40, ~${Math.round(seen.ghostAt * 0.3)} s)`);
        check(seen.hint > 0 && /Acostá el teléfono/.test(seen.hintText), `and then one brief line about lying the phone down ("${seen.hintText}")`);
      } else await wait(5200);
      const s = await state(p);
      const items = await scan(`world-${prov}`);
      await shot(`03-world-${prov}`);
      check(await ev(p, () => !document.querySelector('#rot-invite')), `${prov}: no "Acostá el teléfono" dialog`);
      if (portrait && coarse) {
        check(s.portal && s.portal.mini, `${prov}: the player opens minimized on a phone held upright (${JSON.stringify({ mini: s.portal && s.portal.mini })})`);
        const fr = items.find((x) => /iframe/.test(x.id));
        check(!!fr && (prov === 'youtube' ? fr.w >= 199 && fr.h >= 199 && fr.h <= 201 : fr.h >= 79 && fr.h <= 81), `${prov}: at its smallest official size, never under (${fr && fr.w}×${fr && fr.h})`);
        const acts = items.filter((x) => /cap-back|cap-invite/.test(x.id));
        check(acts.length === 2 && acts.every((x) => x.bh >= 44), `${prov}: the way back and the invitation are at least 44 px tall (${acts.map((x) => x.id + ' ' + x.bh).join(', ')})`);
        check(await ev(p, () => document.querySelector('#cap-invite').getAttribute('aria-label') === 'Invitar a alguien a este mundo' && document.querySelector('#cap-invite').getBoundingClientRect().width >= 44), `${prov}: the invitation keeps its name and a 44 px target`);
        const row = await ev(p, () => { const r = document.querySelector('#floor-actions').getBoundingClientRect(), s = document.querySelector('#sound').getBoundingClientRect(); return { right: r.right, sound: s.left }; });
        check(row.right <= row.sound + 0.5, `${prov}: the actions row stops before the sound toggle (${Math.round(row.right)} ≤ ${Math.round(row.sound)})`);
      }
      await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 30000); await wait(600);
    }
    // the visitor's own choice holds: expanded stays expanded in the next world
    if (portrait && coarse) {
      await ev(p, (f) => window.__eldom.dev.arrive(f), -2); await waitFloor(p, -2); await wait(2400);
      await p.locator('.portal-mini').click(); await wait(800);
      check(!(await state(p)).portal.mini, 'AMPLIAR expands it');
      await ev(p, (f) => window.__eldom.dev.arrive(f), -3); await waitFloor(p, -3); await wait(2400);
      check(!(await state(p)).portal.mini, 'and the visitor\'s choice holds in the next world');
      await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 30000); await wait(600);
      await ev(p, () => sessionStorage.removeItem('eldom.mini'));
    }
    // the way out of a close look and of a hint, on this screen (landscape runs the same on a phone lying down)
    await dialogDismiss(p, shot, log, check);
    await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 30000); await wait(600);
    await ev(p, () => window.__eldom.dev.exterior()); await waitPhase(p, 'open', 20000); await wait(1500);
    await ev(p, () => window.__eldom.ui.openBook(0)); await wait(1800);
    await shot('04-book'); await scan('book');
    // the longest page of the book: its text must read in full on this screen
    const n = (await state(p)).book.leaves.length;
    await ev(p, () => window.__eldom.ui.bookTurn(-99)); await wait(200);
    let best = 0, bestLen = 0;
    for (let i = 0; i < n; i++) {
      const len = await ev(p, () => document.querySelector('#bk-page').innerText.length);
      if (len > bestLen) { best = i; bestLen = len; }
      await ev(p, () => window.__eldom.ui.bookTurn(1)); await wait(120);
    }
    await ev(p, (k) => { window.__eldom.ui.bookTurn(-99); window.__eldom.ui.bookTurn(k); }, best); await wait(900);
    await shot('04b-book-text');
    const pg = await ev(p, () => { const e = document.querySelector('#bk-page'), r = e.getBoundingClientRect(), c = document.querySelector('#bk-close').getBoundingClientRect(), f = parseFloat(getComputedStyle([...e.querySelectorAll('p')].sort((x, y) => y.textContent.length - x.textContent.length)[0] || e).fontSize); return { text: e.innerText.length, font: f, scroll: e.scrollHeight - e.clientHeight, top: r.top, bottom: r.bottom, left: r.left, right: r.right, closeBottom: c.bottom, vh: innerHeight, vw: innerWidth }; });
    check(pg.left >= 0 && pg.right <= pg.vw && pg.bottom <= pg.vh + 1 && pg.top >= pg.closeBottom - 1 && pg.font >= 14 && pg.text > 200, `the longest page reads on this screen: ${pg.font}px text, clear of CERRAR, scrollable ${Math.round(pg.scroll)} px (${Math.round(pg.top)}–${Math.round(pg.bottom)} of ${pg.vh}, CERRAR ends ${Math.round(pg.closeBottom)}, ${pg.text} chars)`);
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' phoneview check(s) failed: ' + fails.join(' | '));
  },
  // A phone lying down (run with --viewport landscape): cabin selector → floors, the slim corner player, walking with
  // the joystick; and upright (--viewport mobile): no dialog in the way, one brief line about lying it down.
  // The way out of a close look and of a hint (see dialogDismiss): run with --viewport desktop|mobile|landscape.
  async dismiss(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    await dialogDismiss(p, shot, log, check);
    await quickWins(p, shot, log, check);
    await plateAndRobustness(p, shot, log, check);
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' dismiss check(s) failed: ' + fails.join(' | '));
  },
  async landscape(p, shot, log) {
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const st = () => state(p);
    const vw = p.viewportSize();
    const hot = (label) => `.hot[aria-label^="${label}"]`;
    if (!(await ev(p, () => matchMedia('(pointer: coarse)').matches))) { log('not a touch screen: nothing to check here (run with --viewport landscape or mobile)'); return; }
    await ev(p, () => window.__eldom.dev.released());
    const lineUp = () => ev(p, () => { const e = document.querySelector('#cap-hint'); return !e.hidden && /Acostá el teléfono/.test(e.textContent); });
    if (vw.width < vw.height) { // upright: no dialog, one brief line once the walking ring has gone
      await ev(p, () => { window.__eldom.dev.roomless(true); window.__eldom.dev.arrive(5); }); await waitFloor(p, 5); await wait(2400);
      check((await p.locator('#rot-invite').count()) === 0 && (await ev(p, () => ![...document.querySelectorAll('[role=dialog]')].some((e) => e.checkVisibility()))), 'upright phone in a world: no dialog in the way');
      check(!(await lineUp()) && (await state(p)).roam.ghost, 'the walking ring comes first, with no line yet');
      await shot('01-world-upright');
      await p.waitForFunction(() => { const e = document.querySelector('#cap-hint'); return !e.hidden && /Acostá el teléfono/.test(e.textContent); }, null, { timeout: 12000 }).catch(() => {});
      check((await lineUp()) && !(await state(p)).roam.ghost, 'then one brief line about lying the phone down, never with the ring');
      await shot('02-line');
      await p.waitForFunction(() => document.querySelector('#cap-hint').hidden, null, { timeout: 8000 }).catch(() => {});
      check(!(await lineUp()), 'the line goes by itself');
      await ev(p, () => { window.__eldom.dev.roomless(false); window.__eldom.dev.arrive(3); }); await waitFloor(p, 3); await wait(8500);
      check(!(await lineUp()), 'and it does not come back in the next world');
    } else {
      await ev(p, () => { sessionStorage.removeItem('eldom.platform'); });
      await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin'); await wait(1200);
      await dialogDismiss(p, shot, log, check); // (a phone lying down: the way back and CERRAR stay on screen under plates; taps outside close)
      await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 30000); await wait(900);
      const cv = p.locator('#cab-view');
      if (!SPOTIFY_ON) { // no selector: the cabin lying down shows the floor buttons from the start
        check(!(await cv.isVisible()) && (await p.locator(hot('Viajar por')).count()) === 0, 'cabin lying down: no selector and no switch (YouTube only)');
        const rb = await p.locator(hot('Piso 2')).boundingBox();
        check(rb && rb.height >= 26, 'cabin lying down: the floor buttons are in view from the start (rows ' + (rb && Math.round(rb.height)) + ' px tall)');
        log(fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed');
        if (fails.length) throw new Error(fails.length + ' landscape check(s) failed: ' + fails.join(' | '));
        return;
      }
      check(await cv.isVisible() && /PISOS/.test(await cv.innerText()), `cabin lying down: the selector in view, "${await cv.innerText()}" to see the floors`);
      await shot('01-cabin-selector');
      const selBox = await p.locator(hot('Viajar por YouTube')).boundingBox();
      check(selBox && selBox.height >= 60, `selector buttons are big (${selBox && Math.round(selBox.height)} px)`);
      await p.locator(hot('Viajar por YouTube')).click(); await wait(2600); await waitPhase(p, 'cabin', 10000); await wait(500);
      const rowBox = await p.locator(hot('Piso 2')).boundingBox();
      check(rowBox && rowBox.height >= 26, `after choosing, the view moves to the floor buttons (rows ${rowBox && Math.round(rowBox.height)} px tall)`);
      check(/PLATAFORMA/.test(await cv.innerText()), `the switch now offers "${await cv.innerText()}"`);
      await shot('02-cabin-floors');
      await ev(p, () => window.__eldom.dev.bookAll()); await wait(600); // the official players live in the basements
      await p.locator('.hot[aria-label="Mostrar los subsuelos"]').click(); await p.waitForFunction(() => window.__eldom.state().panelDown && window.__eldom.state().phase === 'cabin', null, { timeout: 10000 }); await wait(600);
      await p.locator(hot('Subsuelo 2')).click(); await waitFloor(p, -2, 45000); await wait(2600);
      const s = await st();
      const fr = await p.locator('.portal iframe').boundingBox();
      check(s.portal.dock === 'compact' && fr && fr.height >= 199 && fr.width >= 199, `in the world the player sits in the corner, slim (${fr && Math.round(fr.width)}×${fr && Math.round(fr.height)}, YouTube minimum 200)`);
      check(fr && fr.x + fr.width <= vw.width && fr.y + fr.height <= vw.height, 'and fully on screen');
      check(!(await lineUp()) && (await p.locator('#rot-invite').count()) === 0, 'no line about lying it down when the phone already lies down');
      await shot('03-world');
      // walk with the left thumb
      const cdp = await p.context().newCDPSession(p);
      const T = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y, id]) => ({ x, y, id, radiusX: 8, radiusY: 8, force: 1 })) });
      const z0 = s.cam.z, jx = vw.width * 0.14, jy = vw.height * 0.72;
      await T('touchStart', [[jx, jy, 1]]);
      for (let i = 0; i < 20; i++) { await T('touchMove', [[jx, jy - 40 - (i % 2), 1]]); await wait(70); }
      await shot('04-walking');
      await T('touchEnd', []); await wait(300);
      const s2 = await st();
      check(s2.cam.z - z0 > 1.0, `the joystick walks (${(s2.cam.z - z0).toFixed(2)} m)`);
    }
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' landscape check(s) failed: ' + fails.join(' | '));
  },
  async floors(p, shot, log) {
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, -1, -2, -3, -4, -5, -6, -7, -8, -9]) {
      await ev(p, (f) => window.__eldom.dev.arrive(f), n);
      await waitFloor(p, n);
      await wait(3800);
      await shot(`floor-${n}`);
      log(`floor ${n}: iframes=${await iframeCount(p)}`);
    }
  },
  async return(p, shot, log) {
    await ev(p, () => window.__eldom.dev.arrive(1));
    await waitFloor(p, 1);
    await wait(2500);
    await ev(p, () => window.__eldom.ui.returnToElevator());
    await wait(1400);
    await shot('returning');
    await waitPhase(p, 'cabin', 25000);
    await wait(1200);
    await shot('returned');
    log('state: ' + JSON.stringify(await state(p)) + ' iframes=' + (await iframeCount(p)));
  },
  async ytplay(p, shot, log) {
    await ev(p, () => window.__eldom.dev.interior());
    await waitPhase(p, 'cabin');
    await ev(p, () => window.__eldom.dev.platform('youtube'));
    await wait(1500);
    await ev(p, () => window.__eldom.dev.arrive(-2));
    await waitFloor(p, -2);
    await p.waitForSelector('iframe[src*="youtube.com/embed"]', { timeout: 15000 });
    await wait(5000);
    const box = await p.locator('iframe[src*="youtube.com/embed"]').boundingBox();
    log('youtube iframe box: ' + JSON.stringify(box));
    if (!(await state(p)).portal.playing) await p.mouse.click(box.x + box.width / 2, box.y + box.height / 2); // it may already play on its own
    await wait(7000);
    log('portal after manual play: ' + JSON.stringify((await state(p)).portal));
    await shot('yt-playing');
    await ev(p, () => window.__eldom.ui.returnToElevator());
    await waitPhase(p, 'cabin', 25000);
    log('iframes after return=' + (await iframeCount(p)));
  },
  async spotify(p, shot, log) {
    if (!SPOTIFY_ON) { skipSpotify(log, 'spotify'); return; }
    await ev(p, () => window.__eldom.dev.interior());
    await waitPhase(p, 'cabin');
    await ev(p, () => window.__eldom.dev.platform('spotify'));
    await wait(1500);
    await ev(p, () => window.__eldom.dev.arrive(-1));
    await waitFloor(p, -1);
    await p.waitForSelector('iframe[src*="open.spotify.com/embed"]', { timeout: 15000 });
    await wait(6000);
    await shot('spotify-embed');
    if (!(await state(p)).portal.playing) try { // it may already play on its own
      await p
        .frameLocator('iframe[src*="open.spotify.com/embed"]')
        .locator('button[data-testid="play-pause-button"]')
        .first()
        .click({ timeout: 8000 });
      await wait(6000);
    } catch (e) {
      log('spotify play click failed: ' + e.message.split('\n')[0]);
    }
    log('portal after manual play: ' + JSON.stringify((await state(p)).portal));
    await shot('spotify-playing');
    await ev(p, () => window.__eldom.ui.returnToElevator());
    await waitPhase(p, 'cabin', 25000);
    log('iframes after return=' + (await iframeCount(p)));
  },
  // The Spotify sign-in flow, on a stand-in for the embed that speaks Spotify's message protocol (a sample on the first load,
  // the whole song on the next), so it can count loads: the line about the sample from the first moment, the right action per
  // device (a computer: Spotify's login; a phone: the song in the app), exact official URLs, one reload per use of the link
  // when the visitor comes back, none without the click, minimized and "Mientras esperás" included, no line in link mode or
  // where the audio is still pending.
  async signin(p, shot, log) {
    if (!SPOTIFY_ON) { skipSpotify(log, 'signin'); return; }
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const vw = p.viewportSize();
    const coarse = await ev(p, () => matchMedia('(pointer: coarse)').matches);
    const cfg = await ev(p, () => window.__eldom.config());
    const t = cfg.tracks.find((x) => x.floor < 0 && (x.spotifyTrackUri || x.spotifyAlbumId));
    const canon = t.spotifyTrackUri ? 'https://open.spotify.com/track/' + t.spotifyTrackUri.split(':').pop() : 'https://open.spotify.com/album/' + t.spotifyAlbumId;
    const login = (u) => 'https://accounts.spotify.com/login?continue=' + encodeURIComponent(u);
    const SIGN = 'INICIAR SESIÓN EN SPOTIFY', OPEN = 'ABRIR EN SPOTIFY', CONT = 'CONTINUAR EN SPOTIFY';
    const portal = async () => (await state(p)).portal;
    const until = async (pred, ms) => { const t0 = Date.now(); let s; for (;;) { s = await portal(); if (s && pred(s)) return s; if (Date.now() - t0 > ms) return s; await wait(150); } };
    const links = () => ev(p, () => [...document.querySelectorAll('.portal-links a, .portal-links button')].filter((a) => a.getBoundingClientRect().width > 0)
      .map((a) => ({ text: a.textContent.trim(), href: a.href, cls: a.className, target: a.target, rel: a.rel, h: a.getBoundingClientRect().height })));
    const line = () => ev(p, () => { const e = document.querySelector('.portal-session'); return e && e.getBoundingClientRect().width > 0 ? e.textContent.trim() : ''; });
    const note = () => ev(p, () => { const e = document.querySelector('.portal-note'); return e ? e.textContent.trim() : ''; });
    // the embed: a sample (30 s) the first time, the whole song after a reload
    let hits = 0;
    await p.route('https://open.spotify.com/embed/**', (r) => {
      hits++;
      const dur = hits === 1 ? 30000 : 215000;
      r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><body style="background:#111"><script>parent.postMessage({type:"ready"},"*");setTimeout(()=>parent.postMessage({type:"playback_update",payload:{isPaused:false,isBuffering:false,duration:' + dur + ',position:1000,playingURI:"spotify:track:stub"}},"*"),2500);</script></body>' });
    });
    await p.context().route(/^https:\/\/accounts\.spotify\.com\//, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>login</title>' }));
    // the visitor goes to the other tab (the page hides, the window blurs) or only to another window (the window blurs): and back
    const away = (focusOnly) => ev(p, (fo) => { if (!fo) { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); } window.dispatchEvent(new Event('blur')); }, !!focusOnly);
    const back = (focusOnly) => ev(p, (fo) => { if (!fo) { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); } window.dispatchEvent(new Event('focus')); }, !!focusOnly);
    const clickSign = async () => {
      const [pop] = await Promise.all([p.waitForEvent('popup'), p.locator('.portal-links a', { hasText: SIGN }).click()]);
      await pop.waitForLoadState().catch(() => {});
      const u = pop.url(); await pop.close(); return u;
    };

    // 0. "Mientras esperás" (before the release): the album player has the same line and the album URL
    await ev(p, () => window.__eldom.ui.openListen()); await wait(700);
    await ev(p, () => window.__eldom.ui.chooseListen('spotify'));
    await p.waitForSelector('.portal-session', { timeout: 15000 });
    const album = 'https://open.spotify.com/album/' + cfg.demo.spotifyAlbumId;
    let ls = await links();
    check(/^Sin sesión de Spotify/.test(await line()) && ls.some((l) => l.text.startsWith(coarse ? OPEN : SIGN) && l.href === (coarse ? album : login(album))), `"Mientras esperás": the line and the album's own ${coarse ? 'open' : 'login'} URL`);
    await shot('04-listen');
    await ev(p, () => window.__eldom.ui.closeListen()); await wait(900);
    hits = 0;

    await ev(p, () => window.__eldom.dev.released());
    await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin');
    await ev(p, () => window.__eldom.dev.platform('spotify')); await wait(1200);
    await ev(p, (n) => window.__eldom.dev.arrive(n), t.floor); await waitFloor(p, t.floor);
    await p.waitForSelector('.portal-session', { timeout: 15000 });
    await ev(p, () => { window.__same = true; const f = document.querySelector('.portal iframe'); if (f) f.dataset.stamp = 'same-frame'; });

    // 1. the line, from the first moment, and the action for this device
    const l0 = await line();
    check(/^Sin sesión de Spotify, suena una muestra\.$/.test(l0) && !/tel[eé]fono|celular|m[oó]vil/i.test(l0), `the line is there from the start and never blames a device ("${l0}")`);
    ls = await links();
    const sign = ls.find((l) => l.text.startsWith(SIGN)), open = ls.find((l) => l.text.startsWith(OPEN));
    check(!!open && open.href === canon && open.target === '_blank' && /noopener/.test(open.rel), `${OPEN} is the official song URL (${open && open.href})`);
    if (coarse) {
      check(!sign, 'phone: no sign-in link');
      if (vw.width < 640 && vw.height > vw.width) check((await portal()).mini && (await line()).length > 0, 'phone held upright: it opens minimized and the line is still there');
      check(!!open && /sess/.test(open.cls), 'phone: ABRIR EN SPOTIFY is the primary action');
    } else {
      check(!!sign && sign.href === login(canon) && sign.target === '_blank' && /noopener/.test(sign.rel), `computer: sign-in goes to Spotify's own login and comes back to the song (${sign && sign.href})`);
    }
    await wait(900); await shot('01-line');

    // 2. no click, no reload
    await away(); await wait(300); await back(); await wait(900);
    await away(true); await wait(300); await back(true); await wait(900);
    let s0 = await portal();
    check(hits === 1 && s0.reloads === 0, `leaving and coming back without using the link reloads nothing (loads ${hits}, reloads ${s0.reloads})`);

    // 3. the sample is detected: its message, the action strong
    s0 = await until((x) => x.preview, 8000);
    check(s0.preview && /Estás escuchando una muestra/.test(await note()), 'the sample is detected and its own note shows');
    check((await line()) === '', 'the line gives way to that note');
    ls = await links();
    if (coarse) check(ls.some((l) => l.text.startsWith(CONT) && /strong/.test(l.cls) && l.href === canon), 'phone: the same action turns strong ("CONTINUAR EN SPOTIFY")');
    else check(ls.some((l) => l.text.startsWith(SIGN) && /strong/.test(l.cls)) && ls.some((l) => l.text.startsWith(CONT) && /strong/.test(l.cls)), 'computer: sign-in and "CONTINUAR EN SPOTIFY" are strong');
    await shot('02-sample');

    if (!coarse) {
      // 4. the link is used: Spotify's tab opens, and coming back reloads this player once, never the page
      const popUrl = await clickSign();
      check(popUrl === login(canon), `the new tab opens Spotify's login (${popUrl.slice(0, 80)})`);
      await wait(600);
      check(hits === 1, 'nothing reloads while the visitor is away');
      await away(); await wait(400); await back(); await wait(1500);
      s0 = await portal();
      check(hits === 2 && s0.reloads === 1, `coming back reloads the player once (loads ${hits}, reloads ${s0.reloads})`);
      check(await ev(p, () => window.__same === true && document.querySelector('.portal iframe').dataset.stamp === 'same-frame'), 'the page and the frame element stay (no page reload)');
      s0 = await until((x) => x.diag.duration > 100000 && x.playing, 6000);
      check(!s0.preview && !(await note()) && (await line()).length > 0, `the sample state resets: no note, the line is back (preview ${s0.preview})`);
      await away(); await wait(300); await back(); await wait(300); await away(true); await wait(300); await back(true); await wait(1000);
      check(hits === 2 && (await portal()).reloads === 1, `and it never repeats by itself (loads ${hits})`);

      // 5. minimized: the line, the action and AMPLIAR stay, the minimized state survives a reload
      await p.locator('.portal-mini').click(); await wait(700);
      ls = await links();
      check(ls.some((l) => l.text.startsWith(SIGN)) && ls.some((l) => /AMPLIAR/.test(l.text)), 'minimized: the sign-in link and AMPLIAR are still there');
      const frameBox = await p.locator('.portal iframe').boundingBox(), rowBox = await p.locator('.portal-links').boundingBox();
      check(frameBox.height >= 79 && frameBox.height <= 81 && rowBox.y + rowBox.height <= frameBox.y + 1, `minimized: Spotify's 80 px bar is uncovered, the controls sit above it (bar ${Math.round(frameBox.width)}×${Math.round(frameBox.height)}, controls end ${Math.round(rowBox.y + rowBox.height)}, bar starts ${Math.round(frameBox.y)})`);
      await clickSign(); await away(true); await wait(300); await back(true); await wait(1500); // focus only, as when the other tab is a window
      s0 = await portal();
      check(hits === 3 && s0.reloads === 2 && s0.mini, `a second use reloads once more and the player stays minimized (loads ${hits}, mini ${s0.mini})`);
      check(await ev(p, () => document.querySelector('.portal iframe').dataset.stamp === 'same-frame'), 'minimized: still the same frame');
      await shot('03-mini');
      await p.locator('.portal-mini').click(); await wait(500);

      // 6. a player that is gone ignores the visitor coming back
      await clickSign();
      await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 25000);
      await away(); await wait(300); await back(); await wait(900);
      check(hits === 3 && (await iframeCount(p)) === 0, `a destroyed player is never reloaded (loads ${hits})`);
    } else {
      // 4. phone: minimized (a phone held upright opens it so), the action is the one thing to tap and stays inside the screen, clear of the bar
      if (!(await portal()).mini) { await p.locator('.portal-mini').click(); await wait(700); }
      ls = await links();
      const act = ls.find((l) => l.text.startsWith(CONT) || l.text.startsWith(OPEN));
      const frameBox = await p.locator('.portal iframe').boundingBox(), rowBox = await p.locator('.portal-links').boundingBox(), pb = await p.locator('.portal').boundingBox();
      check(!!act && act.h >= 43.5 && ls.some((l) => /AMPLIAR/.test(l.text) && l.h >= 43.5), `minimized: the action and AMPLIAR are at least 44 px tall (${act && Math.round(act.h)} px)`);
      check(frameBox.height >= 79 && frameBox.height <= 81 && rowBox.y + rowBox.height <= frameBox.y + 1, `minimized: Spotify's bar is uncovered (controls end ${Math.round(rowBox.y + rowBox.height)}, bar starts ${Math.round(frameBox.y)}, ${Math.round(frameBox.height)} px tall)`);
      check(pb.x >= 0 && pb.x + pb.width <= vw.width && pb.y >= 0 && pb.y + pb.height <= vw.height, `minimized: the whole player is on screen (${Math.round(pb.x)},${Math.round(pb.y)} ${Math.round(pb.width)}×${Math.round(pb.height)} in ${vw.width}×${vw.height})`);
      await shot('03-mini');
      await p.locator('.portal-mini').click(); await wait(500);
      await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 25000);
    }

    // 8. no line where it would be redundant: the link-box fallback, or audio that is not out yet
    await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin');
    await ev(p, (n) => window.__eldom.dev.arrive(n), t.floor); await waitFloor(p, t.floor);
    await p.waitForSelector('.portal-session', { timeout: 15000 });
    await ev(p, () => {
      document.dispatchEvent(new SecurityPolicyViolationEvent('securitypolicyviolation', { effectiveDirective: 'frame-src', blockedURI: 'https://open.spotify.com/embed' }));
      if (window.__csp) window.__csp.pop(); // staged here: the published-site CSP watch only counts real violations
    });
    s0 = await until((x) => x.mode === 'link', 5000);
    check(s0.mode === 'link' && (await line()) === '' && !(await links()).some((l) => l.text.startsWith(SIGN)), 'link mode: no line, no sign-in link (its own official link is the action)');
    await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 25000);
    const pend = cfg.tracks.find((x) => x.floor > 0 && !x.spotifyTrackUri && !x.spotifyAlbumId) || cfg.tracks.find((x) => x.floor > 0);
    await ev(p, (n) => window.__eldom.dev.arrive(n), pend.floor); await waitFloor(p, pend.floor); await wait(1500);
    s0 = await portal();
    check(s0.pending && (await line()) === '' && !(await links()).some((l) => l.text.startsWith(SIGN)), `audio pending (floor ${pend.floor}): no line, no sign-in link`);
    await shot('05-pending');
    await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 25000);
    await p.unroute('https://open.spotify.com/embed/**');
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' signin check(s) failed: ' + fails.join(' | '));
  },
  // The Spotify notice at selection (once per visit, never a modal) and the way out of a sample: "MEJOR POR YOUTUBE", sign-in,
  // "YA TENGO SESIÓN", Escape, keyboard focus, shown once; then a sample (stand-in embed) offers "SEGUIR EN YOUTUBE", which
  // reopens the same song on YouTube at the second the visitor had reached.
  async spnotice(p, shot, log) {
    if (!SPOTIFY_ON) { skipSpotify(log, 'spnotice'); return; }
    const fails = [];
    const check = (cond, msg) => { if (!cond) fails.push(msg); log((cond ? 'ok    ' : 'FAIL  ') + msg); };
    const cfg = await ev(p, () => window.__eldom.config());
    const t = cfg.tracks.find((x) => x.floor < 0 && x.youtubeVideoId && (x.spotifyTrackUri || x.spotifyAlbumId));
    const album = 'https://open.spotify.com/album/' + cfg.demo.spotifyAlbumId;
    const login = (u) => 'https://accounts.spotify.com/login?continue=' + encodeURIComponent(u);
    const open = () => ev(p, () => { const e = document.querySelector('#spn'); return !!e && !e.hidden && e.getBoundingClientRect().width > 0; });
    const until = async (pred, ms = 8000) => { const t0 = Date.now(); for (;;) { if (await pred()) return true; if (Date.now() - t0 > ms) return false; await wait(120); } };
    const forget = () => ev(p, () => sessionStorage.removeItem('eldom.spnotice'));
    const platform = () => ev(p, () => ({ world: window.__eldom.state().platform, stored: sessionStorage.getItem('eldom.platform') }));
    const choose = async (pf) => { await ev(p, (x) => window.__eldom.dev.platform(x), pf); await waitPhase(p, 'cabin'); await wait(300); };
    await p.route('https://open.spotify.com/embed/**', (r) => r.fulfill({ status: 200, contentType: 'text/html',
      body: '<!doctype html><body style="background:#111"><script>parent.postMessage({type:"ready"},"*");setTimeout(()=>parent.postMessage({type:"playback_update",payload:{isPaused:false,isBuffering:false,duration:30000,position:7400,playingURI:"spotify:track:stub"}},"*"),1500);</script></body>' }));
    await p.context().route(/^https:\/\/accounts\.spotify\.com\//, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>login</title>' }));

    await ev(p, () => window.__eldom.dev.released());
    await ev(p, () => window.__eldom.dev.interior()); await waitPhase(p, 'cabin');
    check(!(await open()), 'nothing shows before Spotify is chosen');
    await choose('youtube');
    check(!(await open()), 'choosing YouTube shows no notice');

    // 1. the first time, by keyboard (focus goes in and comes back on Escape)
    await p.locator('button.hot[aria-label^="Viajar por Spotify"]').focus();
    await p.keyboard.press('Enter');
    check(await until(open), 'choosing Spotify shows the notice');
    const a = await ev(p, () => {
      const e = document.querySelector('#spn'), r = e.getBoundingClientRect(), t = document.getElementById(e.getAttribute('aria-labelledby')), b = document.getElementById(e.getAttribute('aria-describedby'));
      const btn = [...e.querySelectorAll('a,button')].map((x) => ({ text: x.textContent.trim(), h: x.getBoundingClientRect().height, w: x.getBoundingClientRect().width }));
      return { role: e.getAttribute('role'), title: t && t.textContent, body: b && b.textContent, btn, x: r.x, y: r.y, r: r.right, b: r.bottom, vw: innerWidth, vh: innerHeight, flag: sessionStorage.getItem('eldom.spnotice'),
        focus: document.activeElement && document.activeElement.id, a: e.querySelector('#spn-signin').getAttribute('href'), target: e.querySelector('#spn-signin').target, rel: e.querySelector('#spn-signin').rel };
    });
    check(a.role === 'region' && !!a.title && /30 segundos/.test(a.body) && !/tel[eé]fono|celular|m[oó]vil/i.test(a.body), `a labelled region that says it is a 30 s sample without a session ("${a.body}")`);
    check(a.btn.map((b) => b.text).join('|') === 'INICIAR SESIÓN EN SPOTIFY ↗|YA TENGO SESIÓN|MEJOR POR YOUTUBE' && a.btn.every((b) => b.h > 20 && b.w > 20), 'three buttons: sign in, ya tengo sesión, mejor por YouTube');
    check(a.x >= 0 && a.y >= 0 && a.r <= a.vw && a.b <= a.vh, `it fits on screen (${Math.round(a.x)},${Math.round(a.y)} to ${Math.round(a.r)},${Math.round(a.b)} in ${a.vw}×${a.vh})`);
    check(a.a === login(album) && a.target === '_blank' && /noopener/.test(a.rel), `sign-in is Spotify's own login in a new tab (${a.a.slice(0, 60)}…)`);
    check(a.flag === '1' && a.focus === 'spn-signin', `remembered for the visit; the keyboard lands on the first button (focus ${a.focus})`);
    check((await state(p)).phase === 'cabin', 'the ride is not blocked: still in the cabin, no overlay');
    await wait(700); await shot('01-notice');
    await p.keyboard.press('Escape');
    check(!(await open()) && (await ev(p, () => (document.activeElement.getAttribute('aria-label') || '').startsWith('Viajar por Spotify'))), 'Escape closes it and the focus returns to the button that opened it');
    check((await platform()).world === 'spotify', 'and Spotify stays chosen');

    // 2. once per visit
    await choose('youtube'); await choose('spotify');
    check(!(await open()), 'choosing Spotify again in the same visit shows nothing');

    // 3. sign in: a new tab with Spotify's login, the notice leaves
    await forget(); await choose('spotify');
    check(await until(open), 'a new visit shows it again (flag cleared)');
    const [pop] = await Promise.all([p.waitForEvent('popup'), p.locator('#spn-signin').click()]);
    await pop.waitForLoadState().catch(() => {});
    const pu = pop.url(); await pop.close();
    check(pu === login(album) && !(await open()), `INICIAR SESIÓN opens Spotify's login in a new tab and the notice leaves (${pu.slice(0, 50)}…)`);

    // 4. ya tengo sesión
    await forget(); await choose('spotify'); await until(open);
    await p.locator('#spn-have').click();
    check(!(await open()) && (await platform()).world === 'spotify', 'YA TENGO SESIÓN closes it and keeps Spotify');

    // 5. mejor por YouTube
    await forget(); await choose('spotify'); await until(open);
    await p.locator('#spn-yt').click();
    check(!(await open()), 'MEJOR POR YOUTUBE closes it');
    await waitPhase(p, 'cabin'); await wait(500);
    const pf = await platform();
    check(pf.world === 'youtube' && pf.stored === 'youtube', `and the platform is YouTube (world ${pf.world}, stored ${pf.stored})`);
    await choose('spotify');
    check(!(await open()), 'the flag held: Spotify again shows nothing');

    // 6. the notice leaves with the cabin (a floor press), without waiting for an answer
    await forget(); await choose('spotify'); await until(open);
    await ev(p, (n) => window.__eldom.dev.arrive(n), t.floor); await waitFloor(p, t.floor);
    check(!(await open()), 'arriving on a floor leaves no notice behind');

    // 7. a sample on this floor: the way on is YouTube, at the second reached
    await p.waitForSelector('.portal iframe', { timeout: 15000 });
    check(await until(async () => (await state(p)).portal.preview, 10000), 'the (stand-in) Spotify embed reports a 30 s sample');
    const yt = p.locator('.portal-links button.portal-yt');
    check((await yt.count()) === 1 && (await yt.textContent()) === 'SEGUIR EN YOUTUBE', 'a sample offers SEGUIR EN YOUTUBE');
    check((await ev(p, () => [...document.querySelectorAll('.portal-links a')].some((a) => /CONTINUAR EN SPOTIFY/.test(a.textContent)))), 'and CONTINUAR EN SPOTIFY stays');
    await shot('02-sample');
    await yt.click();
    await p.waitForSelector('.portal iframe[src*="youtube.com/embed"]', { timeout: 15000 });
    const src = await ev(p, () => document.querySelector('.portal iframe').src);
    const want = (t.youtubeStartSeconds || 0) + 7;
    check(src.includes(`/embed/${t.youtubeVideoId}`) && new URL(src).searchParams.get('start') === String(want), `YouTube opens the same song at the same second (start=${new URL(src).searchParams.get('start')}, expected ${want})`);
    const s1 = await state(p);
    check(s1.platform === 'youtube' && s1.portal.provider === 'youtube' && s1.floor === t.floor, 'the platform is YouTube and the visitor stays on the floor');
    check((await ev(p, () => sessionStorage.getItem('eldom.platform'))) === 'youtube', 'the choice is remembered for the visit');
    await shot('03-youtube');
    await ev(p, () => window.__eldom.ui.returnToElevator()); await waitPhase(p, 'cabin', 25000);
    await p.unroute('https://open.spotify.com/embed/**');
    log(`${fails.length ? 'FAILED CHECKS: ' + fails.length : 'all checks passed'}`);
    if (fails.length) throw new Error(fails.length + ' spnotice check(s) failed: ' + fails.join(' | '));
  },
  async csp(p, shot, log) {
    await ev(p, () => window.__eldom.ui.openListen());
    await wait(900);
    await ev(p, () => window.__eldom.ui.chooseListen('youtube'));
    await wait(3500);
    log('listen portal: ' + JSON.stringify((await state(p)).portal) + ' blocked=' + (await state(p)).embedsBlocked);
    await shot('csp-listen');
    await ev(p, () => window.__eldom.ui.closeListen());
    await ev(p, () => window.__eldom.dev.arrive(-1));
    await waitFloor(p, -1);
    await wait(3500);
    log('floor portal: ' + JSON.stringify((await state(p)).portal));
    await shot('csp-floor');
  },
  // Metricool: only the public build (--release) loads it, after the load event, and its pixel carries the site's hash.
  // Run on dist/ (`--dist`, so the strict CSP applies) built with and without --release; the stub answers both requests.
  async tracker(p, shot, log) {
    const fails = [], check = (ok, what) => { log(`${ok ? 'ok' : 'FAIL'} ${what}`); if (!ok) fails.push(what); };
    const expected = flag('dist') || opt('url', null)
      ? /tracker\.metricool\.com\/resources\/be\.js/.test(await p.content())
      : false;
    log(expected ? 'public build: Metricool expected' : 'preview / Artifact build: no Metricool expected');
    await p.waitForFunction(() => window.__loadAt != null, null, { timeout: 30000 });
    if (expected) {
      await p.waitForFunction(() => window.__trackerPixel, null, { timeout: 15000 }).catch(() => {});
      const t = await ev(p, () => ({ load: window.__loadAt, script: window.__trackerAt, pixel: window.__trackerPixel || null }));
      check(t.script != null, 'be.js was loaded');
      check(t.script != null && t.script >= t.load, `be.js started after the load event (load ${Math.round(t.load)} ms, be.js ${Math.round(t.script)} ms)`);
      check(!!t.pixel && new URL(t.pixel).searchParams.get('hash') === METRICOOL_HASH, `the visit pixel carries the site hash (${METRICOOL_HASH})`);
      check(TrackerMock.hits.some((u) => /\/resources\/be\.js$/.test(u)) && TrackerMock.hits.some((u) => /\/c3po\.jpg\?/.test(u)), 'both requests reached the network (not blocked by the CSP)');
    } else {
      await wait(6000);
      check(!(await ev(p, () => window.__trackerAt != null || [...document.scripts].some((s) => /metricool/.test(s.src)))), 'no Metricool script on the page');
    }
    await shot('tracker');
    if (fails.length) throw new Error(fails.length + ' tracker check(s) failed: ' + fails.join(' | '));
  },
  async fallback2d(p, shot) {
    await ev(p, () => window.__eldom.dev.force2D());
    await wait(2500);
    await shot('2d-prelaunch');
    await ev(p, () => window.__eldom.dev.interior());
    await waitPhase(p, 'cabin');
    await wait(1500);
    await shot('2d-cabin');
    await ev(p, () => window.__eldom.dev.arrive(1));
    await waitFloor(p, 1);
    await wait(3000);
    await shot('2d-floor-1');
    if (!(await p.locator('#tr-open').isVisible()) || (await state(p)).room.id) throw new Error('2D fallback: floor 1 lost its plate (no room without the 3D world)');
  },
};

const PHONE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36';
const VIEWPORTS = {
  small: { viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: PHONE_UA },
  landscape: { viewport: { width: 780, height: 360 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: PHONE_UA },
  tablet: { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 1.5, isMobile: true, hasTouch: true, userAgent: PHONE_UA },
  laptop: { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 },
  desktop: { viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 },
  mobile: {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36',
  },
};

async function run() {
  if (flag('syntax')) return syntaxCheck();
  const csp = flag('csp');
  if (flag('serve')) {
    const port = Number(opt('port', 5178)), host = opt('host', '127.0.0.1');
    await startServer(port, csp, flag('dist'), host);
    console.log(`Serving ${flag('dist') ? 'dist/ (own-domain build, its _headers)' : 'artifact'} on http://${host === '0.0.0.0' ? '<this computer\'s IP>' : host}:${port}/ ${csp ? '(Artifact CSP: embeds blocked)' : '(embeds enabled)'} — Ctrl+C to stop`);
    return;
  }
  const names = opt('scenario', 'smoke').split(',');
  const list = names.includes('all') ? Object.keys(SCENARIOS).filter((n) => n !== 'csp' || csp) : names;
  const vpArg = opt('viewport', 'desktop');
  const vps = vpArg === 'both' ? ['desktop', 'mobile'] : [vpArg];
  fs.mkdirSync(SHOTS, { recursive: true });
  const extUrl = opt('url', null), dist = flag('dist');
  const server = extUrl ? null : await startServer(0, csp, dist);
  const url = extUrl ? extUrl.replace(/\/?$/, '/') : `http://127.0.0.1:${server.address().port}/`;
  if (extUrl || dist) console.log(`testing ${url} (${extUrl ? 'deployed site' : 'dist/ with its _headers'})`);
  const { chromium } = require(PLAYWRIGHT);
  const engine = opt('browser', 'msedge');
  const browser = await chromium.launch({
    ...(engine === 'chromium' ? {} : { channel: engine }),
    headless: !flag('headed'),
    args: ['--autoplay-policy=user-gesture-required', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  let failed = false;
  for (const vp of vps) {
    for (const name of list) {
      const fn = SCENARIOS[name];
      if (!fn) {
        console.log(`unknown scenario ${name}`);
        continue;
      }
      const ctx = await browser.newContext(VIEWPORTS[vp]);
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
      // The band's real sheet never gets test sign-ups: Google's addresses are answered by the mock sheet, unless
      // --real-leads (the one end-to-end check of the live site, scenario `leadslive`).
      // The one-time line on how to move and look (Roam.moveTip) starts as seen, so it never lands in a scenario about something else; `dismiss` brings it back on purpose.
      await ctx.addInitScript(() => { try { localStorage.setItem('eldom.moved.v1', '1'); } catch { /* ignore */ } });
      if (!flag('real-leads')) await ctx.route(/^https:\/\/script\.google(usercontent)?\.com\//, (route) => LeadsMock.fulfill(route));
      // Metricool never counts a test as a visit (not even with --url): its script and pixel are answered here.
      TrackerMock.hits.length = 0;
      await ctx.route(/^https:\/\/tracker\.metricool\.com\//, (route) => TrackerMock.fulfill(route));
      await ctx.addInitScript(() => { addEventListener('load', () => { window.__loadAt = performance.now(); }, { once: true }); });
      if (extUrl || dist) await ctx.addInitScript(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.effectiveDirective} ${e.blockedURI}`)); });
      const p = await ctx.newPage();
      const errors = [];
      p.on('console', (m) => {
        if (m.type() === 'error') errors.push('console: ' + m.text());
      });
      p.on('pageerror', (e) => errors.push('pageerror: ' + (e.stack || e.message)));
      const log = (s) => console.log(`  [${vp}/${name}] ${s}`);
      const shot = async (label) => {
        const file = path.join(SHOTS, `${vp}-${name}-${label}.png`);
        await p.screenshot({ path: file });
        log(`shot ${path.relative(ROOT, file)}`);
      };
      const t0 = Date.now();
      try {
        await p.goto(url + (name === 'fallback2d' ? '#2d' : ''));
        await p.waitForFunction(() => window.__eldom && window.__eldom.ready, null, { timeout: 30000 });
        await p.evaluate(() => window.__eldom.ready);
        if (flag('fast')) await ev(p, () => window.__eldom.dev.timeScale(3));
        await wait(1800);
        const s = await state(p);
        log(`booted renderer=${s.renderer} phase=${s.phase}`);
        await fn(p, shot, log);
        log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      } catch (e) {
        failed = true;
        log('FAILED: ' + e.message.split('\n')[0]);
        try {
          await shot('failure');
        } catch {}
      }
      if (extUrl || dist) {
        const v = (await p.evaluate(() => window.__csp || []).catch(() => [])).filter(previewToolbar);
        if (v.length) { failed = true; log('CSP VIOLATIONS: ' + [...new Set(v)].join(' | ')); }
      }
      const pageErrors = errors.filter((e) => e.startsWith('pageerror'));
      if (pageErrors.length) failed = true;
      for (const e of [...new Set(errors)].slice(0, 12)) log(e.slice(0, 400));
      await ctx.close();
    }
  }
  await browser.close();
  if (server) server.close();
  if (LeadsMock.server) LeadsMock.server.close();
  process.exit(failed ? 1 : 0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
