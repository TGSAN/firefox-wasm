// Deterministic regression tests for lib/wisp-net.js reconnect handling.
// Run: node --test test/wisp-net.test.mjs   (fake timers, fake wisp-js client)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(fileURLToPath(new URL('../lib/wisp-net.js', import.meta.url)), 'utf8');

function setup() {
  const lib = {};
  const calls = [];
  const timers = new Map();
  let tid = 0;
  const clients = [];
  class FakeClient {
    constructor(url) { this.url = url; this.closed = 0; this.streamThrows = false; this.streams = []; clients.push(this); }
    create_stream(h, p) {
      if (this.streamThrows) throw new Error('InvalidStateError');
      const s = { h, p, onmessage() {}, onclose() {}, send() {}, close() {} };
      this.streams.push(s); return s;
    }
    close() { this.closed++; }
  }
  const ctx = {
    LibraryManager: { library: lib },
    mergeInto: (a, b) => Object.assign(a, b),
    Module: { wispUrl: 'ws://x/', WispClientConnection: FakeClient, wispHandshakeTimeoutMs: 1000 },
    err: () => {},
    DNS: { lookup_addr: () => 'example.com', lookup_name: () => '1.2.3.4' },
    HEAPU8: new Uint8Array(64),
    _malloc: () => 0, _free() {},
    _wisp_deliver: (id) => calls.push(['deliver', id]),
    _wisp_set_connected: (id) => calls.push(['connected', id]),
    _wisp_set_eof: (id) => calls.push(['eof', id]),
    _wisp_set_error: (id, e) => calls.push(['error', id, e]),
    setTimeout: (f) => { timers.set(++tid, f); return tid; },
    clearTimeout: (t) => timers.delete(t),
  };
  vm.runInNewContext(src, ctx);
  const WISP = lib.$WISP;
  // emscripten makes $WISP a global; the library methods reference it by name.
  vm.runInContext('0', vm.createContext(ctx));
  ctx.WISP = WISP;
  return { WISP, calls, timers, clients, fire() { const t = [...timers]; timers.clear(); t.forEach(([, f]) => f()); } };
}

test('error invalidates once, fails queued connects, next request gets a fresh conn', () => {
  const t = setup();
  t.WISP.doConnect(1, 0x04030201, 80);
  const old = t.clients[0];
  old.onerror(); old.onerror(); old.onclose();
  assert.deepEqual(t.calls, [['error', 1, 111]]);
  assert.equal(old.closed, 1);
  assert.equal(t.timers.size, 0);
  assert.equal(t.WISP.conn, null);
  t.WISP.doConnect(2, 0x04030201, 80);
  assert.equal(t.clients.length, 2);
});

test('handshake timeout gives ETIMEDOUT and a late onopen is ignored', () => {
  const t = setup();
  t.WISP.doConnect(1, 0x04030201, 80);
  const old = t.clients[0];
  const onopen = old.onopen;
  t.fire();
  assert.deepEqual(t.calls, [['error', 1, 110]]);
  onopen();
  assert.equal(t.calls.length, 1);
  assert.equal(old.streams.length, 0);
  assert.equal(t.WISP.conn, null);
});

test('onopen clears timer; stale callbacks never touch the new connection', () => {
  const t = setup();
  t.WISP.doConnect(1, 0x04030201, 80);
  const old = t.clients[0];
  old.onopen();
  assert.equal(t.timers.size, 0);
  assert.deepEqual(t.calls, [['connected', 1]]);
  const oldStream = old.streams[0];
  old.onclose();
  assert.deepEqual(t.calls.at(-1), ['eof', 1]);
  t.WISP.doConnect(2, 0x04030201, 80);
  t.clients[1].onopen();
  const n = t.calls.length;
  oldStream.onclose(); oldStream.onmessage(new Uint8Array([1]));
  old.onclose(); old.onerror();
  assert.equal(t.calls.length, n);
  assert.ok(t.WISP.conn.streams[2]);
});

test('send failure invalidates the conn and errors streams', () => {
  const t = setup();
  t.WISP.doConnect(1, 0x04030201, 80);
  const c = t.clients[0]; c.onopen();
  c.streams[0].send = () => { throw new Error('closed'); };
  t.WISP.doSend(1, 0, 1);
  assert.deepEqual(t.calls.at(-1), ['error', 1, 32]);
  assert.equal(t.WISP.conn, null);
  assert.equal(c.closed, 1);
});

test('create_stream throw invalidates the conn', () => {
  const t = setup();
  t.WISP.doConnect(1, 0x04030201, 80);
  const c = t.clients[0]; c.streamThrows = true; c.onopen();
  assert.ok(t.calls.some((x) => x[0] === 'error' && x[1] === 1));
  assert.equal(t.WISP.conn, null);
});

test('explicit rejection backs off only the same target and is re-decided by the gateway after expiry', () => {
  const t = setup();
  t.WISP.doConnect(1, 0x04030201, 443);
  const c = t.clients[0];
  c.onopen();
  c.streams[0].onclose(0x48);
  t.WISP.doConnect(2, 0x04030201, 443);
  assert.equal(c.streams.length, 1);
  assert.deepEqual(t.calls.at(-1), ['error', 1, 111]);
  const [[retryId, retry]] = [...t.timers].slice(-1);
  t.timers.delete(retryId);
  retry();
  assert.deepEqual(t.calls.slice(-2), [['error', 1, 111], ['error', 2, 111]]);
  t.WISP.doConnect(3, 0x04030201, 80);
  c.streams[1].onclose(2);
  assert.deepEqual(t.calls.at(-1), ['eof', 3]);
  t.fire();
  t.WISP.doConnect(4, 0x04030201, 443);
  assert.equal(c.streams.length, 3);
});
