import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('thread start syncs shared memory only when the descriptor lies beyond the old view', () => {
  const source = readFileSync(new URL('../patch-pthread-stack.mjs', import.meta.url), 'utf8');
  const patch = source.split('`')[1];
  let syncs = 0, views = 0;
  const wasmMemory = { buffer: { byteLength: 65536 }, grow(n) {
    assert.equal(n, 0);
    syncs++;
    this.buffer = { byteLength: 131072 };
  } };
  const start = pthread_ptr => runInNewContext(patch, {
    pthread_ptr, wasmMemory, assert, updateMemoryViews() { views++; },
  });
  start(65536 - 56);
  assert.equal(syncs, 0);
  start(65536);
  assert.equal(syncs, 1);
  assert.throws(() => start(-4096), /outside shared memory/);
  assert.equal(views, 2);
});

test('Return EAGAIN at the thread limit, allow async transfers and reuse released slots', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pthread-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'glue.js');
  const script = fileURLToPath(new URL('../patch-pthread-stack.mjs', import.meta.url));
  const apply = () => execFileSync(process.execPath, [script, file], { stdio: 'pipe' });
  const base = `function establishStackSpace(pthread_ptr) {}
(threadParams => {
  var worker = PThread.getNewWorker();
  if (!worker) { return 6; }
  return 0;
})`;
  writeFileSync(file, base);
  apply();
  const patched = readFileSync(file, 'utf8');
  apply();
  assert.equal(readFileSync(file, 'utf8'), patched);
  let allocated = 0;
  const pthreads = Array(71).fill({});
  const previous = patched.replace(/  \/\/[^\n]+/, '  // Previous stack comment');
  assert.notEqual(previous, patched);
  writeFileSync(file, previous);
  apply();
  assert.equal(readFileSync(file, 'utf8'), previous);
  const spawn = runInNewContext(patched, { PThread: { pthreads, getNewWorker: () => ++allocated } });
  assert.equal(spawn({}), 0);
  pthreads.push({});
  assert.equal(spawn({}), 6);
  assert.equal(allocated, 1);
  assert.equal(spawn({ cmd: 5 }), 0);
  pthreads.pop();
  assert.equal(spawn({}), 0);
  writeFileSync(file, base.replace('getNewWorker', 'unknown'));
  assert.throws(apply, /spawnThread glue/);
});
