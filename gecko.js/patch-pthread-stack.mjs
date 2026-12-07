import { readFileSync, writeFileSync } from 'node:fs';

const path = process.argv[2];
const source = readFileSync(path, 'utf8');
const anchor = 'function establishStackSpace(pthread_ptr) {';
const patch = `
  // Wait for the pthread descriptor to become visible, then refresh typed views.
  if (wasmMemory.buffer.byteLength < pthread_ptr + 56) {
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 5000 && wasmMemory.buffer.byteLength < pthread_ptr + 56; i++) {
      Atomics.wait(wait, 0, 0, 1);
    }
  }
  updateMemoryViews();`;
if (source.split(anchor).length !== 2) throw new Error('Unexpected emscripten pthread stack glue');
if (!source.includes(anchor + patch)) writeFileSync(path, source.replace(anchor, anchor + patch));
