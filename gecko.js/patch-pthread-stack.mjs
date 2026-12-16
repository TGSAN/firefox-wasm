import { readFileSync, writeFileSync } from 'node:fs';

const path = process.argv[2];
const source = readFileSync(path, 'utf8');
const anchor = 'function establishStackSpace(pthread_ptr) {';
const patch = `
  // 强制同步其他线程扩容后的共享视图；阻塞等待不会刷新旧 buffer。
  const descriptorEnd = (pthread_ptr >>> 0) + 56;
  if (wasmMemory.buffer.byteLength < descriptorEnd) {
    wasmMemory.grow(0);
    assert(wasmMemory.buffer.byteLength >= descriptorEnd, 'pthread descriptor outside shared memory');
  }
  updateMemoryViews();`;
if (source.split(anchor).length !== 2) throw new Error('Unexpected emscripten pthread stack glue');
if (!source.includes(anchor + patch)) writeFileSync(path, source.replace(anchor, anchor + patch));
