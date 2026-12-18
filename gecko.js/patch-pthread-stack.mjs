import { readFileSync, writeFileSync } from 'node:fs';

const path = process.argv[2];
const source = readFileSync(path, 'utf8');
const anchor = 'function establishStackSpace(pthread_ptr) {';
const patch = `
  // Force a sync of the shared view after another thread grew memory; a blocking wait does not refresh the old buffer.
  const descriptorEnd = (pthread_ptr >>> 0) + 56;
  if (wasmMemory.buffer.byteLength < descriptorEnd) {
    wasmMemory.grow(0);
    assert(wasmMemory.buffer.byteLength >= descriptorEnd, 'pthread descriptor outside shared memory');
  }
  updateMemoryViews();`;
// Each pthread occupies a host Worker. A cap of 72 kept the host responsive during bursts of 600+ requests.
// Asynchronous canvas transfers have already reported success to the caller.
const spawnAnchor = '  var worker = PThread.getNewWorker();\n  if (!worker) {';
const spawnPatch = '  if (!threadParams.cmd && Object.keys(PThread.pthreads).length >= 72) return 6;\n';
if (source.split(anchor).length !== 2) throw new Error('Unexpected emscripten pthread stack glue');
if (source.split(spawnAnchor).length !== 2) throw new Error('Unexpected emscripten spawnThread glue');
let result = source;
// Older builds have the same stack code with a different comment.
const stackCode = patch.slice(patch.indexOf('  const descriptorEnd'));
if (!result.includes(stackCode)) result = result.replace(anchor, anchor + patch);
if (!result.includes(spawnPatch + spawnAnchor)) result = result.replace(spawnAnchor, spawnPatch + spawnAnchor);
if (result !== source) writeFileSync(path, result);
