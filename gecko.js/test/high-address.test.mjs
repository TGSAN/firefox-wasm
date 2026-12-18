import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// GECKO_SRC lets the test run against an older copy of index.ts (to confirm it fails there).
const src = readFileSync(process.env.GECKO_SRC || new URL('../js/index.ts', import.meta.url), 'utf8');
const start = src.indexOf('  private async runCmd('), end = src.indexOf('\n  // BGRA', start);
const js = ts.transpile(`class G {${src.slice(start, end)}\n}`, { target: ts.ScriptTarget.ES2022 });
const C = { ST: 0, W: 4, H: 8, RES: 12, LEN: 16, URLOFF: 20, OP: 8212, EVTYPE: 8216, EX: 8220, EY: 8224, BTN: 8228,
  BTNS: 8232, CLICKS: 8236, MODS: 8240, KEYCODE: 8244, CHARCODE: 8248, DX: 8252, DY: 8256, TRUSTED: 8328,
  KEYVAL: 8260, CURSOR: 8324, OP_LOAD: 0, OP_MOUSE: 1, OP_KEY: 2, OP_EVAL: 5, OP_CLIP_SET: 9, OP_SET_DPR: 10, CURSORS: [] };
// Fake clock: the pre-fix code polls a bogus status word, so fail fast instead of waiting 120s.
let t = 0;
const performance = { now: () => (t += 60000) };
const G = Function('Atomics', 'performance', 'setTimeout', ...Object.keys(C), `${js};return G`)(
  { store: (a, i, v) => (a[i] = v), load: (a, i) => a[i], notify: (a, i) => { a[i] = 3; } }, performance, fn => fn(), ...Object.values(C));

// Simulates a >2GB heap without allocating: the cmd block and result sit above 0x80000000,
// so (ptr >> 2) is negative while (ptr >>> 2) is the real word index.
function setup(cmd, resPtr, payload, heapLen = 0xC0000000) {
  const words = new Map([[(cmd + C.RES) >>> 2, resPtr | 0], [(cmd + C.LEN) >>> 2, payload.length], [(cmd + C.ST) >>> 2, 3]]);
  const i32 = new Proxy({}, { get: (_, k) => words.get(Number(k)), set: (_, k, v) => (words.set(Number(k), v), true) });
  const u8 = { length: heapLen, set() {}, subarray(a, b) { assert.ok(a >= 0 && b <= heapLen); return payload; } };
  const g = new G();
  Object.assign(g, { mod: { HEAP32: i32, HEAPU8: u8 }, cmd, W: 1, H: 1, enc: new TextEncoder(), dec: new TextDecoder() });
  return g;
}

test('evalChrome result pointer is read as unsigned when the heap exceeds 2GB', async () => {
  const g = setup(0x80001000, 0x90000000, new TextEncoder().encode('你好 ok'));
  assert.equal(await g.runCmd({ op: 5, url: '1' }), '你好 ok');
});
test('signed address from a real run: addr=-2129153976 (unsigned 2165813320), len=1360, heap 3301048320', async () => {
  assert.equal(2165813320 | 0, -2129153976);
  const text = 'x'.repeat(1360);
  const g = setup(0x80001000, 2165813320, new TextEncoder().encode(text), 3301048320);
  assert.equal(await g.runCmd({ op: 5, url: '1' }), text);
});
test('refuses to read a result that is out of bounds', async () => {
  const g = setup(0x80001000, 0xBFFFFFF0, new Uint8Array(64));
  assert.equal(await g.runCmd({ op: 5, url: '1' }), null);
});

test('command completion wakes a hidden opener without polling timers', async () => {
  const Engine = Function('setTimeout', ...Object.keys(C), `${js};return G`)(
    () => assert.fail('opener timers may be throttled'), ...Object.values(C));
  const words = new Int32Array(new SharedArrayBuffer(16384));
  const g = Object.assign(new Engine(), {
    mod: { HEAP32: words, HEAPU8: new Uint8Array(words.buffer) }, cmd: 0, W: 1, H: 1, enc: new TextEncoder(),
  });
  const result = g.runCmd({ op: C.OP_SET_DPR, url: '1' });
  assert.equal(Atomics.load(words, 0), 1);
  Atomics.store(words, 0, 2);
  Atomics.store(words, 0, 3);
  assert.equal(Atomics.notify(words, 0), 1);
  assert.equal(await result, 0);
});
