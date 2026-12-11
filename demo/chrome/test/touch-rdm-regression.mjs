// RDM touch-simulation regression for the chrome demo, run in real Chromium.
//
//   node touch-rdm-regression.mjs --dist <demo/chrome/dist> [--sw]
//
// Env: PLAYWRIGHT_MODULE (default "playwright"), CHROME_PATH (optional executablePath).
// Static files via route.fulfill (COOP/COEP); other origins and /wisp are aborted.
//
// Opens native RDM at 720x1280 with touch simulation on, loads a long page, then does a
// real host mouse drag (CDP Input, isTrusted) and a real click. Expects touch + pointer
// events in content and scrollY > 0 after the drag. No wheel, no DOM-dispatched events.
// Diagnostics: TouchSimulator handleEvent/sendTouchEvent call counts, and direct
// contentWindow.synthesizeTouchEvent via widget (isAsyncEnabled) vs PresShell (toWindow).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i < 0 ? d : args[i + 1]; };
const DIST = path.resolve(opt('dist', ''));
const SW = args.includes('--sw');
if (!opt('dist')) { console.error('--dist required'); process.exit(2); }
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');

// --host-w/--host-h: host viewport; must contain the whole scaled <browser> (e.g. 1600 for --zoom 1).
const W = Number(opt('host-w', 1000)), H = Number(opt('host-h', 1000)), ORIGIN = 'http://localhost:4173';
const MIME = { html: 'text/html', js: 'text/javascript', css: 'text/css', webp: 'image/webp', json: 'application/json', wasm: 'application/wasm' };
const results = [];
const check = (name, ok, info = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${info}`); };

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  headless: process.env.HEADED !== '1',
  args: ['--enable-features=WebAssemblyJSPI', '--enable-experimental-webassembly-jspi', ...(SW ? ['--disable-gpu'] : [])],
});
const ctx = await browser.newContext({ viewport: { width: W, height: H } });
await ctx.route('**/*', async route => {
  const u = new URL(route.request().url());
  if (u.origin !== ORIGIN || u.pathname.startsWith('/wisp')) return route.abort();
  const f = path.join(DIST, decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname));
  if (!f.startsWith(DIST) || !fs.existsSync(f)) return route.fulfill({ status: 404, body: '' });
  await route.fulfill({ status: 200, body: fs.readFileSync(f), headers: {
    'content-type': MIME[f.split('.').pop()] ?? 'application/octet-stream',
    'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp',
    'cross-origin-resource-policy': 'same-origin' } });
});
const page = await ctx.newPage();
page.on('pageerror', e => console.log('[pageerror]', e.message));
page.on('console', m => { if (/TOUCHDIAG|xul_init/.test(m.text())) console.log('[console]', m.text()); });
const ev = js => page.evaluate(j => window.geckoEvalChrome(j), js);

// evalChrome does not await promises: run an async chrome-side body, poll its JSON result.
async function run(body, timeoutMs = 30000) {
  await ev(`(() => { window.__r = 'pending'; (async () => { ${body} })().then(v => { window.__r = JSON.stringify(v ?? null); }, e => { window.__r = JSON.stringify({ error: String(e) + ' ' + (e && e.stack || '') }); }); return 'started'; })()`);
  for (let t = 0; t < timeoutMs; t += 250) {
    await page.waitForTimeout(250);
    const r = String(await ev('String(window.__r)'));
    if (r !== 'pending') return JSON.parse(r);
  }
  throw new Error('chrome job timeout');
}

const PAGE = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><body style="margin:0;height:6000px;background:linear-gradient(#fff,#88f)"><p>long page</p><script>
window.__c = {};
for (const t of ['touchstart','touchmove','touchend','touchcancel','pointerdown','pointermove','pointerup','mousedown','mousemove','mouseup','click'])
  addEventListener(t, e => { const k = t + (e.pointerType ? ':' + e.pointerType : ''); __c[k] = (__c[k] || 0) + 1; }, { capture: true, passive: true });
window.__pts = [];
for (const t of ['touchstart','touchmove','touchend','touchcancel'])
  addEventListener(t, e => { const p = e.changedTouches[0]; __pts.push([t, p.clientX, p.clientY]); }, { capture: true, passive: true });
</script></body>`;

try {
  // --env K=V (repeatable) forwards engine env through the demo's ?env.K=V knob, e.g. --sw --env GECKO_APZ=1.
  const qs = args.flatMap((a, i) => a === '--env' ? ['env.' + args[i + 1]] : []).join('&');
  await page.goto(ORIGIN + '/' + (qs ? '?' + qs : ''));
  await page.evaluate(sw => localStorage.setItem('chrome-demo-opts', JSON.stringify({ gpu: !sw, jit: true })), SW);
  await page.reload();
  await page.waitForFunction(() => !document.getElementById('start-btn').disabled, null, { timeout: 180000 });
  await page.click('#start-btn');
  await page.waitForFunction(() => document.getElementById('screen').classList.contains('ready') && window.geckoEvalChrome, null, { timeout: 300000 });
  await page.waitForTimeout(3000);

  // Native RDM 720x1280 + touch simulation, and a probe on TouchSimulator.
  const setup = await run(`
    const req = p => ChromeUtils.importESModule("resource://devtools/shared/loader/Loader.sys.mjs").require(p);
    const TS = req("devtools/server/actors/emulation/touch-simulator").TouchSimulator.prototype;
    const diag = window.__tdiag = { handle: 0, send: 0, sendErr: '', bail: 0 };
    if (!TS.__probed) { TS.__probed = true;
      const h = TS.handleEvent, s = TS.sendTouchEvent;
      TS.handleEvent = function (e) { diag.handle++; if (e.button || e.inputSource != e.MOZ_SOURCE_MOUSE || e.isSynthesized) diag.bail++; return h.call(this, e); };
      TS.sendTouchEvent = function (...a) { diag.send++; try { return s.apply(this, a); } catch (e) { diag.sendErr = String(e); throw e; } };
    }
    const mgr = req("devtools/client/responsive/manager");
    const tab = gBrowser.selectedTab;
    await mgr.openIfNeeded(window, tab, { trigger: "test" });
    const ui = mgr.getResponsiveUIForTab(tab);
    for (let i = 0; i < 100 && !ui.rdmFrame; i++) await new Promise(r => setTimeout(r, 100));
    await ui.setViewportSize({ width: ${Number(opt('vw', 720))}, height: ${Number(opt('vh', 1280))} });
    await ui.updateTouchSimulation(true, false);
    ${opt('dppx') ? `await ui.updateDPPX(${Number(opt('dppx'))});` : ''}
    // Cowork-equivalent scaling: the RDM stack's --rdm-zoom transform on the <browser>.
    ${opt('zoom') ? `ui.browserStackEl.style.setProperty("--rdm-zoom", "${Number(opt('zoom'))}");` : ''}
    const b = tab.linkedBrowser;
    b.loadURI(Services.io.newURI("data:text/html;charset=utf-8," + encodeURIComponent(${JSON.stringify(PAGE)})), { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
    for (let i = 0; i < 100; i++) { await new Promise(r => setTimeout(r, 100)); if (b.contentWindow?.wrappedJSObject?.__c) break; }
    await new Promise(r => setTimeout(r, 1500));
    const cw = b.contentWindow, r = b.getBoundingClientRect();
    return { remote: b.isRemoteBrowser, override: b.browsingContext.touchEventsOverride, maxTouch: cw.navigator.maxTouchPoints,
      coarse: cw.matchMedia("(pointer: coarse)").matches, ontouch: "ontouchstart" in cw, inner: [cw.innerWidth, cw.innerHeight],
      rect: [r.left, r.top, r.width, r.height], apz: Services.prefs.getBoolPref("layers.async-pan-zoom.enabled", false),
      w3c: Services.prefs.getIntPref("dom.w3c_touch_events.enabled", -1),
      chromeApz: window.windowUtils.asyncPanZoomEnabled, contentApz: cw.windowUtils.asyncPanZoomEnabled };`, 60000);
  console.log('setup', JSON.stringify(setup));
  check('RDM touch override enabled', setup.override === 'enabled' && setup.coarse && setup.ontouch, JSON.stringify(setup));

  const counts = () => run(`const b = gBrowser.selectedBrowser, w = b.contentWindow; const c = Object.assign({}, w.wrappedJSObject.__c);
    for (const k in w.wrappedJSObject.__c) delete w.wrappedJSObject.__c[k];
    const pts = JSON.parse(JSON.stringify(w.wrappedJSObject.__pts)); w.wrappedJSObject.__pts.length = 0; return { c, pts, scrollY: w.scrollY, diag: Object.assign({}, window.__tdiag) };`);
  await counts();

  // Real drag (host CDP mouse, isTrusted): upward 200px inside the content viewport.
  // Positions relative to the browser's on-screen rect (it shrinks under --zoom).
  const [l, t, w, h] = setup.rect, x = l + w / 2, y0 = t + h * 0.7;
  await page.mouse.move(x, y0); await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(x, y0 - 20 * i); await page.waitForTimeout(30); }
  await page.mouse.up(); await page.waitForTimeout(1500);
  const drag = await counts();
  console.log('drag', JSON.stringify(drag));
  check('drag: TouchSimulator received trusted mouse (not bailed)', drag.diag.handle > 0 && drag.diag.bail === 0, JSON.stringify(drag.diag));
  check('drag: touchstart/touchmove/touchend in content', drag.c.touchstart > 0 && drag.c.touchmove > 0 && drag.c.touchend > 0, JSON.stringify(drag.c));
  check('drag: pointer events are touch', (drag.c['pointerdown:touch'] || 0) > 0, JSON.stringify(drag.c));
  check('drag: page scrolled (scrollY > 0)', drag.scrollY > 0, drag.scrollY);

  // Let the drag's fling settle: a tap during an APZ fling only stops it (no click).
  const settle = async () => {
    for (let i = 0, prev = -1, cur; i < 40; i++, prev = cur) {
      cur = await run(`return gBrowser.selectedBrowser.contentWindow.scrollY;`);
      if (cur === prev) break;
      await page.waitForTimeout(250);
    }
  };
  await settle();
  await counts();
  await page.mouse.click(x, t + h * 0.3); await page.waitForTimeout(1200);
  const click = await counts();
  console.log('click', JSON.stringify(click));
  check('click: content gets touchstart/touchend + click', click.c.touchstart > 0 && click.c.touchend > 0 && (click.c['click:touch'] || 0) > 0, JSON.stringify(click.c));

  // Drag out and release elsewhere (real host CDP mouse): into the RDM chrome around the
  // <browser>, and past the host canvas edge. The touch must end exactly once on release,
  // moving back with buttons=0 must not touchmove, and the next tap must still click.
  // Chrome release points around the <browser> (host px == chrome CSS px at DPR 1).
  const chromePts = await run(`const b = gBrowser.selectedBrowser, r = b.getBoundingClientRect(), out = {};
    const mid = e => { const q = e?.getBoundingClientRect(); return q && q.width && q.height ? [q.left + q.width / 2, q.top + q.height / 2] : null; };
    const ui = ChromeUtils.importESModule("resource://devtools/shared/loader/Loader.sys.mjs").require("devtools/client/responsive/manager").getResponsiveUIForTab(gBrowser.selectedTab);
    for (const [k, p] of [['RDM frame', [r.left - 12, r.top + r.height / 2]], ['RDM toolbar', ui.rdmFrame && [r.left + r.width / 2, ui.rdmFrame.getBoundingClientRect().top + 12]],
        ['tab strip', mid(gBrowser.tabContainer)], ['urlbar', mid(document.getElementById('urlbar'))]]) {
      if (!p || !(p[0] > 0 && p[1] > 0 && p[0] < innerWidth && p[1] < innerHeight)) continue;
      const el = document.elementFromPoint(p[0], p[1]);
      if (el && el !== b && !b.contains(el)) out[k] = { p, el: el.localName + '#' + el.id + '.' + el.className };
    }
    return out;`);
  console.log('chrome release points', JSON.stringify(chromePts));
  const outs = [...Object.entries(chromePts).map(([k, v]) => [k, v.p]),
    ['outside host canvas (right)', [W + 40, t + h * 0.5]], ['outside host canvas (top)', [x, -40]],
    ['outside host canvas (left)', [-40, t + h * 0.5]], ['outside host canvas (bottom)', [x, H + 40]]];
  for (const [name, out] of outs) {
    if (!out) { check(`drag-out ${name}: release point found`, false); continue; }
    await settle(); await counts();
    const sx0 = x, sy0 = t + h * 0.5;
    await page.mouse.move(sx0, sy0); await page.mouse.down();
    for (let i = 1; i <= 8; i++) { await page.mouse.move(sx0 + (out[0] - sx0) * i / 8, sy0 + (out[1] - sy0) * i / 8); await page.waitForTimeout(30); }
    await page.mouse.up(); await page.waitForTimeout(800);
    const rel = await counts();
    const ends = (rel.c.touchend || 0) + (rel.c.touchcancel || 0);
    check(`drag-out ${name}: one touchstart, touchend/cancel exactly once on release`, rel.c.touchstart === 1 && ends === 1, JSON.stringify(rel.c));
    // The end must land where the gesture last was in content, not at the outside release point.
    const endPt = rel.pts.findLast(p => p[0] === 'touchend' || p[0] === 'touchcancel'), lastPt = rel.pts.findLast(p => p[0] === 'touchstart' || p[0] === 'touchmove');
    check(`drag-out ${name}: touchend at last in-content touch point (no jump)`, endPt && lastPt && Math.hypot(endPt[1] - lastPt[1], endPt[2] - lastPt[2]) <= 2, JSON.stringify({ endPt, lastPt }));
    for (let i = 1; i <= 8; i++) { await page.mouse.move(out[0] + (sx0 - out[0]) * i / 8, out[1] + (sy0 - out[1]) * i / 8); await page.waitForTimeout(30); }
    await page.mouse.move(sx0 + 30, sy0 - 60); await page.waitForTimeout(800);
    const back = await counts();
    check(`drag-out ${name}: moving back with buttons=0 sends no touch events`, !back.c.touchmove && !back.c.touchend && !back.c.touchcancel && !back.c.touchstart, JSON.stringify(back.c));
    await settle(); await counts();
    await page.mouse.click(x, t + h * 0.3); await page.waitForTimeout(1200);
    const tap = await counts();
    check(`drag-out ${name}: next tap still clicks`, tap.c.touchstart === 1 && tap.c.touchend === 1 && (tap.c['click:touch'] || 0) > 0, JSON.stringify(tap.c));
  }

  // Held drag across ordinary elements must keep tracking (no early end).
  await settle(); await counts();
  await page.mouse.move(x, t + h * 0.8); await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(x + (i % 2 ? 40 : -40), t + h * 0.8 - 30 * i); await page.waitForTimeout(30); }
  await page.mouse.up(); await page.waitForTimeout(800);
  const held = await counts();
  check('held drag: touchmoves continue until real release, one touchend', held.c.touchstart === 1 && held.c.touchmove >= 5 && held.c.touchend === 1 && !held.c.touchcancel, JSON.stringify(held.c));

  // Real host wheel over content (CDP, isTrusted) still scrolls with touch simulation on.
  const before = (await counts()).scrollY;
  await page.mouse.move(x, t + h * 0.5);
  for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, 100); await page.waitForTimeout(100); }
  await page.waitForTimeout(1500);
  const wheel = await counts();
  console.log('wheel', JSON.stringify({ before, ...wheel }));
  check('wheel: page scrolled', wheel.scrollY > before, `${before} -> ${wheel.scrollY}`);

  // Hit accuracy: same host points (4 corners + center) with touch ON vs OFF. With
  // --zoom the browser is scaled like Cowork/RDM (--rdm-zoom), so the content point
  // must be (host - rect.origin) / visualScale for both touch and mouse.
  await run(`const mgr = ChromeUtils.importESModule("resource://devtools/shared/loader/Loader.sys.mjs").require("devtools/client/responsive/manager");
    window.__ui = mgr.getResponsiveUIForTab(gBrowser.selectedTab);
    const w = gBrowser.selectedBrowser.contentWindow;
    w.wrappedJSObject.__hit = [];
    for (const t of ['touchstart', 'mousedown']) w.addEventListener(t, e => { const p = e.touches ? e.touches[0] : e; w.wrappedJSObject.__hit.push([t, p.clientX, p.clientY]); }, true);
    w.scrollTo(0, 0); return 1;`);
  const geo = await run(`const r = gBrowser.selectedBrowser.getBoundingClientRect(), w = gBrowser.selectedBrowser.contentWindow;
    return { rect: [r.left, r.top, r.width, r.height], inner: [w.innerWidth, w.innerHeight] };`);
  const [gl, gt, gw, gh] = geo.rect, sx = gw / geo.inner[0], sy = gh / geo.inner[1];
  const pts = [[0.05, 0.05], [0.95, 0.05], [0.05, 0.95], [0.95, 0.95], [0.5, 0.5]].map(([a, c]) => [gl + gw * a, gt + gh * c]);
  console.log('hit geometry', JSON.stringify({ ...geo, scale: [sx, sy] }));
  for (const touch of [true, false]) {
    await run(`await window.__ui.updateTouchSimulation(${touch}, false); gBrowser.selectedBrowser.contentWindow.wrappedJSObject.__hit.length = 0; return 1;`);
    await page.waitForTimeout(500);
    for (const [hx, hy] of pts) { await page.mouse.click(hx, hy); await page.waitForTimeout(300); }
    await page.waitForTimeout(500);
    const got = await run(`return Array.from(gBrowser.selectedBrowser.contentWindow.wrappedJSObject.__hit, a => Array.from(a));`);
    const want = touch ? 'touchstart' : 'mousedown', list = got.filter(h => h[0] === want);
    // Error in host px: widget input is quantized to whole device px, i.e. 1/scale CSS px in content.
    const err = pts.map(([hx, hy], i) => { const h = list[i]; if (!h) return Infinity; return Math.max(Math.abs(h[1] * sx + gl - hx), Math.abs(h[2] * sy + gt - hy)); });
    check(`hit ${touch ? 'touch ON' : 'touch OFF (mouse)'}: 5 points within 2 host px`, list.length === 5 && err.every(e => e <= 2), JSON.stringify({ got: list, errHostPx: err.map(e => Number.isFinite(e) ? +e.toFixed(2) : null) }));
  }
  await run(`await window.__ui.updateTouchSimulation(true, false); return 1;`);

  // Diagnostic: synthesizeTouchEvent directly, widget route vs PresShell route.
  const direct = await run(`const w = gBrowser.selectedBrowser.contentWindow, out = {};
    const tp = [{ identifier: 5, offsetX: 100, offsetY: 300, radiiX: 0, radiiY: 0 }];
    for (const [k, o] of [['async', { isAsyncEnabled: true }], ['toWindow', { toWindow: true, isAsyncEnabled: true }]]) {
      try { w.synthesizeTouchEvent('touchstart', tp, 0, o); w.synthesizeTouchEvent('touchend', tp, 0, o); } catch (e) { out[k + 'Err'] = String(e); }
      await new Promise(r => setTimeout(r, 500));
      out[k] = Object.assign({}, w.wrappedJSObject.__c); for (const c in w.wrappedJSObject.__c) delete w.wrappedJSObject.__c[c];
    }
    return out;`);
  console.log('direct synthesizeTouchEvent', JSON.stringify(direct));

  // Guards in sendTouchEvent: no layout box / zero size / non-finite input must not
  // throw or send NaN; out-of-bounds points are clamped into the content box, and
  // must never reach a chrome target outside the <browser>.
  const guard = await run(`
    const req = p => ChromeUtils.importESModule("resource://devtools/shared/loader/Loader.sys.mjs").require(p);
    const send = req("devtools/server/actors/emulation/touch-simulator").TouchSimulator.prototype.sendTouchEvent;
    const b = gBrowser.selectedBrowser, w = b.contentWindow, self = { simulatorTarget: b }, out = {};
    const fake = quads => ({ document: { getBoxQuads: () => quads }, synthesizeTouchEvent() { out.fakeSent = true; } });
    const zq = { p1: { x: 5, y: 5 }, p2: { x: 5, y: 5 }, p3: { x: 5, y: 5 }, p4: { x: 5, y: 5 } };
    for (const [k, win, cx, cy] of [['noBox', fake([]), 10, 10], ['noQuadsApi', { document: {} }, 10, 10], ['zeroSize', fake([zq]), 10, 10],
        ['nanX', w, NaN, 10], ['infY', w, 10, Infinity]]) {
      try { out[k] = send.call(self, win, cx, cy, 'touchstart'); } catch (e) { out[k] = 'threw ' + e; }
    }
    const hits = [], chromeHits = [], T = ['touchstart', 'touchmove', 'touchend'];
    const onC = e => hits.push([e.type, e.changedTouches[0].clientX, e.changedTouches[0].clientY]);
    const onChrome = e => { if (e.target.ownerDocument !== w.document && e.target !== b) chromeHits.push(e.type + ':' + e.target.localName); };
    for (const t of T) { w.addEventListener(t, onC, true); window.addEventListener(t, onChrome, true); }
    const OOB = [[-500, -500], [1e5, 1e5], [-500, 1e5], [1e5, -500]];
    // Out-of-bounds touchstart: dropped, nothing anywhere.
    out.oobStart = OOB.map(([cx, cy]) => send.call(self, w, cx, cy, 'touchstart'));
    await new Promise(r => setTimeout(r, 300));
    out.afterOobStart = hits.length + chromeHits.length;
    // Start inside, then move/end far outside: stays in content, clamped to its edge.
    send.call(self, w, w.innerWidth / 2, w.innerHeight / 2, 'touchstart');
    for (const [cx, cy] of OOB) send.call(self, w, cx, cy, 'touchmove');
    send.call(self, w, 1e5, 1e5, 'touchend');
    await new Promise(r => setTimeout(r, 500));
    for (const t of T) { w.removeEventListener(t, onC, true); window.removeEventListener(t, onChrome, true); }
    return { ...out, hits, chromeHits, inner: [w.innerWidth, w.innerHeight] };`);
  console.log('guard', JSON.stringify(guard));
  check('guard: no box / zero size / non-finite -> false, no throw, nothing sent',
    ['noBox', 'noQuadsApi', 'zeroSize', 'nanX', 'infY'].every(k => guard[k] === false) && !guard.fakeSent, JSON.stringify(guard));
  check('guard: out-of-bounds touchstart dropped, reaches no target',
    guard.oobStart.every(r => r === false) && guard.afterOobStart === 0, JSON.stringify({ oobStart: guard.oobStart, after: guard.afterOobStart }));
  const inBox = ([, hx, hy]) => hx >= 0 && hy >= 0 && hx <= guard.inner[0] && hy <= guard.inner[1];
  const n = t => guard.hits.filter(h => h[0] === t).length;
  check('guard: in-bounds start + out-of-bounds move/end stay in content (clamped), none on chrome',
    n('touchstart') === 1 && n('touchmove') >= 1 && n('touchend') === 1 && guard.hits.every(inBox) && guard.chromeHits.length === 0,
    JSON.stringify({ hits: guard.hits, chromeHits: guard.chromeHits }));
} catch (e) { console.log('[fatal]', e.message); check('no fatal error', false, e.message); }
const failed = results.filter(r => !r.ok).length;
console.log(`SUMMARY touch-rdm${SW ? '-sw' : '-gpu'}: ${results.length - failed}/${results.length} passed`);
await browser.close();
process.exit(failed ? 1 : 0);
