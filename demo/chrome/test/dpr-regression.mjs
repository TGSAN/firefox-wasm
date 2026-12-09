// DPR / input-mapping regression test for the chrome demo, run in real Chrome.
//
//   node dpr-regression.mjs --dist <demo/chrome/dist> [--dpr 1.5] [--sw] [--out <dir>]
//
// Env: PLAYWRIGHT_MODULE  path (or package name) of playwright, default "playwright".
//      CHROME_CHANNEL     default "chrome";  CHROME_PATH  optional executablePath.
// Static files are served via Playwright route.fulfill (COOP/COEP set); every other
// origin and /wisp are aborted, so nothing touches the network.
//
// What it checks, at first launch, after restart, and after runtime resize/DPR changes:
//  - canvas backing size == round(inner * dpr), engine devicePixelRatio / inner size
//  - four distinct solid-colour fixed buttons in the content page corners: screenshot
//    sampled at each button centre must equal its colour
//  - real clicks: content document records target.id and clientX/Y; expected is the page
//    point minus gBrowser.selectedBrowser rect left/top (no screenX)
//  - right click: contextmenu reaches content at the same point; context menu opens
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i < 0 ? d : args[i + 1]; };
const DIST = path.resolve(opt('dist', ''));
const DPR = Number(opt('dpr', '1'));
const SW = args.includes('--sw');
const OUT = path.resolve(opt('out', 'dpr-out'));
const TAG = `${opt('tag', 'run')}-dpr${DPR}${SW ? '-sw' : ''}`;
if (!opt('dist')) { console.error('--dist required'); process.exit(2); }
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
fs.mkdirSync(OUT, { recursive: true });

const W = 1200, H = 800, ORIGIN = 'http://localhost:4173';
const MIME = { html: 'text/html', js: 'text/javascript', css: 'text/css', webp: 'image/webp', json: 'application/json', wasm: 'application/wasm' };
const results = [];
const check = (name, ok, info = '') => { results.push({ name, ok, info: String(info) }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${info}`); };

const browser = await chromium.launch({
  channel: process.env.CHROME_PATH ? undefined : (process.env.CHROME_CHANNEL || 'chrome'),
  executablePath: process.env.CHROME_PATH || undefined,
  headless: false,
  args: ['--enable-features=WebAssemblyJSPI', '--enable-experimental-webassembly-jspi', ...(SW ? ['--disable-gpu'] : [])],
});
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: DPR });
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
const cdp = await ctx.newCDPSession(page);
const ev = js => page.evaluate(j => window.geckoEvalChrome(j), js);

async function launch(label) {
  // Pin the host viewport/DPR via CDP before navigation (OS display scaling would otherwise leak in).
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: DPR, mobile: false });
  await page.goto(ORIGIN + '/');
  if (SW) { await page.evaluate(() => localStorage.setItem('chrome-demo-opts', JSON.stringify({ gpu: false, jit: false }))); await page.reload(); }
  await page.waitForFunction(() => !document.getElementById('start-btn').disabled, null, { timeout: 180000 });
  await page.click('#start-btn');
  await page.waitForFunction(() => document.getElementById('screen').classList.contains('ready') && window.geckoEvalChrome, null, { timeout: 300000 });
  await page.waitForTimeout(3000);
  const hv = await page.evaluate(() => ({ w: innerWidth, h: innerHeight, d: devicePixelRatio }));
  check(`${label}: host innerWidth/Height/dpr = override`, hv.w === W && hv.h === H && Math.abs(hv.d - DPR) < 1e-3, `${hv.w}x${hv.h}@${hv.d} want ${W}x${H}@${DPR}`);
  console.log(`launched (${label})`);
}

// Four fixed solid-colour buttons in the content viewport corners (80x50 CSS px).
const BTN = { tl: [255, 0, 0], tr: [0, 200, 0], bl: [0, 0, 255], br: [255, 220, 0] };
const PAGE = `<!doctype html><meta charset=utf-8><body style="margin:0;background:#fff">${Object.entries(BTN).map(([id, c]) =>
  `<button id="${id}" style="position:fixed;width:80px;height:50px;border:0;padding:0;background:rgb(${c});${id[0] === 't' ? 'top' : 'bottom'}:0;${id[1] === 'l' ? 'left' : 'right'}:0"></button>`).join('')}</body>`;

async function injectContent() {
  // evalChrome does not await promises: start the async work, then poll a flag.
  await ev(`(() => { window.__inj = 'pending'; (async () => {
    const b = gBrowser.selectedBrowser;
    const url = ${JSON.stringify('data:text/html;charset=utf-8,')} + encodeURIComponent(${JSON.stringify(PAGE)});
    b.loadURI(Services.io.newURI(url), { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
    for (let i = 0; i < 100; i++) { await new Promise(r => setTimeout(r, 100));
      const d = b.contentDocument; if (d && d.getElementById && d.getElementById('br')) break; }
    const d = b.contentDocument;
    if (!d || !d.getElementById('br')) { window.__inj = 'no-content-doc'; return; }
    const w = b.contentWindow;
    w.__ev = []; for (const t of ['mousedown','contextmenu']) d.addEventListener(t, e => w.__ev.push([t, e.target.id, e.clientX, e.clientY]), true);
    window.__inj = 'ok';
  })().catch(e => { window.__inj = 'err ' + e; }); return 'started'; })()`);
  let r = 'pending';
  for (let i = 0; i < 60 && /pending/.test(r); i++) { await page.waitForTimeout(500); r = String(await ev('String(window.__inj)')); }
  await page.waitForTimeout(1000); // let the first paint of the new page land
  check('content page injected', /ok/.test(r), r);
}
const evJson = async js => JSON.parse(String(await ev(`JSON.stringify(${js})`)).replace(/^"|"$/g, '').replace(/\\"/g, '"'));

async function geometry(label, expDpr) {
  const g = await page.evaluate(() => { const c = document.getElementById('screen'); const r = c.getBoundingClientRect();
    return { cw: c.width, ch: c.height, rw: r.width, rh: r.height, iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio }; });
  console.log(label, JSON.stringify(g));
  check(`${label}: dpr`, Math.abs(g.dpr - expDpr) < 1e-3, g.dpr);
  check(`${label}: canvas backing = round(inner*dpr)`, Math.abs(g.cw - g.iw * g.dpr) <= 1 && Math.abs(g.ch - g.ih * g.dpr) <= 1, `${g.cw}x${g.ch}`);
  check(`${label}: canvas css fills viewport`, Math.abs(g.rw - g.iw) <= 1 && Math.abs(g.rh - g.ih) <= 1, `${g.rw}x${g.rh}`);
  const d = await ev('String(window.devicePixelRatio)').catch(() => 'err');
  check(`${label}: engine devicePixelRatio`, Math.abs(parseFloat(d) - expDpr) < 0.01, d);
  const ew = await ev('window.innerWidth+"x"+window.innerHeight').catch(() => 'err');
  check(`${label}: engine inner size = CSS viewport`, String(ew).replace(/"/g, '') === `${g.iw}x${g.ih}`, ew);
  return g;
}

// Content viewport rect in CSS px relative to the canvas/page origin.
const browserRect = async () => evJson(`(() => { const r = gBrowser.selectedBrowser.getBoundingClientRect(); return {l: r.left, t: r.top, w: r.width, h: r.height}; })()`);

async function contentSize(label) {
  const R = await browserRect();
  const c = await evJson('(() => { const w = gBrowser.selectedBrowser.contentWindow; return {w: w.innerWidth, h: w.innerHeight, d: w.devicePixelRatio}; })()');
  check(`${label}: content innerWidth/Height = browser rect`, Math.abs(c.w - R.w) <= 1.5 && Math.abs(c.h - R.h) <= 1.5, `content ${c.w}x${c.h} rect ${R.w}x${R.h}`);
}

async function colours(label, dpr) {
  const R = await browserRect();
  console.log(label, 'browser rect', JSON.stringify(R));
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const png = Buffer.from(shot.data, 'base64');
  fs.writeFileSync(path.join(OUT, `${TAG}-${label}.png`), png);
  const pw = png.readUInt32BE(16), ph = png.readUInt32BE(20);
  const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight, d: devicePixelRatio }));
  check(`${label}: screenshot PNG size = round(inner*dpr)`, Math.abs(pw - vp.w * vp.d) <= 1 && Math.abs(ph - vp.h * vp.d) <= 1, `${pw}x${ph} vs ${vp.w * vp.d}x${vp.h * vp.d}`);
  const s = await page.evaluate(async ([b64, R, dpr, BTN]) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const x = c.getContext('2d'); x.drawImage(img, 0, 0);
    const ctr = { tl: [40, 25], tr: [R.w - 40, 25], bl: [40, R.h - 25], br: [R.w - 40, R.h - 25] };
    const out = {};
    for (const id in BTN) { const px = Math.round((R.l + ctr[id][0]) * dpr), py = Math.round((R.t + ctr[id][1]) * dpr);
      out[id] = Array.from(x.getImageData(px, py, 1, 1).data.slice(0, 3)); }
    // outermost pixel of each button corner (checks no clipping/shift at the very edge)
    const edge = { tl: [1, 1], tr: [R.w - 2, 1], bl: [1, R.h - 2], br: [R.w - 2, R.h - 2] };
    out.edge = {};
    for (const id in BTN) { const px = Math.round((R.l + edge[id][0]) * dpr), py = Math.round((R.t + edge[id][1]) * dpr);
      out.edge[id] = Array.from(x.getImageData(px, py, 1, 1).data.slice(0, 3)); }
    return out;
  }, [png.toString('base64'), R, pw / vp.w, BTN]);
  for (const id in BTN) {
    const near = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i]))) <= 12;
    check(`${label}: button ${id} centre colour`, near(s[id], BTN[id]), `got ${s[id]} want ${BTN[id]}`);
    check(`${label}: button ${id} corner pixel colour`, near(s.edge[id], BTN[id]), `got ${s.edge[id]} want ${BTN[id]}`);
  }
}

async function clicks(label) {
  const R = await browserRect();
  await ev('gBrowser.selectedBrowser.contentWindow.__ev.length = 0; "ok"');
  const pts = [['tl', 40, 25], ['tr', R.w - 40, 25], ['bl', 40, R.h - 25], ['br', R.w - 40, R.h - 25],
    ['br', R.w - 3, R.h - 3], ['tl', 3, 3], ['', R.w / 2 | 0, R.h / 2 | 0]];
  let n = 0;
  for (const [id, x, y] of pts) {
    await page.mouse.click(R.l + x, R.t + y); await page.waitForTimeout(300);
    const ev_ = await evJson('gBrowser.selectedBrowser.contentWindow.__ev');
    const got = ev_.filter(e => e[0] === 'mousedown')[n++];
    if (!got) { check(`${label}: click ${id || 'body'} ${x},${y}`, false, 'no mousedown in content'); continue; }
    const err = Math.max(Math.abs(got[2] - x), Math.abs(got[3] - y));
    check(`${label}: click ${id || 'body'} ${x},${y} -> ${got[1] || 'body'} @ ${got[2]},${got[3]}`, got[1] === id && err <= 1.5, `err=${err.toFixed(2)}px`);
  }
  // right click on the bottom-right button
  const [rx, ry] = [R.w - 40, R.h - 25];
  await page.mouse.click(R.l + rx, R.t + ry, { button: 'right' }); await page.waitForTimeout(800);
  const all = await evJson('gBrowser.selectedBrowser.contentWindow.__ev');
  const cm = all.filter(e => e[0] === 'contextmenu').pop();
  check(`${label}: right click reaches content (contextmenu)`, !!cm && cm[1] === 'br' && Math.abs(cm[2] - rx) <= 1.5 && Math.abs(cm[3] - ry) <= 1.5, JSON.stringify(cm));
  const st = await ev(`(() => { const p = document.getElementById('contentAreaContextMenu'); return p ? p.state : 'none'; })()`);
  check(`${label}: context menu popup opened`, /open|showing/.test(String(st)), st);
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
}

async function suite(label, dpr) {
  await geometry(label, dpr);
  await injectContent();   // re-inject: viewport changes must not need a reload to be correct
  await contentSize(label);
  await colours(label, dpr);
  await clicks(label);
}

try {
  await launch('first');
  await suite('first', DPR);
  await launch('restart');
  await suite('restart', DPR);
  for (const [w, h, d] of [[1000, 700, DPR === 1 ? 2 : 1], [1366, 768, 1.5], [1200, 800, DPR]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: d, mobile: false });
    await page.waitForTimeout(Number(process.env.SETTLE_MS || 2500));
    await suite(`runtime-${w}x${h}@${d}`, d);
  }
} catch (e) { console.log('[fatal]', e.message); check('no fatal error', false, e.message); }
const failed = results.filter(r => !r.ok).length;
console.log(`SUMMARY ${TAG}: ${results.length - failed}/${results.length} passed`);
fs.writeFileSync(path.join(OUT, `${TAG}.json`), JSON.stringify(results, null, 1));
await browser.close();
process.exit(failed ? 1 : 0);
