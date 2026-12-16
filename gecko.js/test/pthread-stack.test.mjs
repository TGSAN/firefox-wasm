import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('线程启动仅在描述符超出旧视图时同步共享内存', () => {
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
