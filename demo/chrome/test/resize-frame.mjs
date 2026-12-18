// Run: build gecko.js first, then node demo/chrome/test/resize-frame.mjs.
import assert from 'node:assert/strict';
import { Gecko } from '../../../gecko.js/dist/gecko.js';

// Only the timing of thread command completion is simulated; runCmd, blit and popup drawing use the built implementation.
for (const gpu of [false, true]) {
  const heap = new SharedArrayBuffer(16384), words = new Int32Array(heap);
  let draws = 0, clears = 0;
  const ctx = {
    createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData: () => { draws++; }, clearRect: () => { clears++; },
  };
  const host = Object.assign(Object.create(Gecko.prototype), {
    W: 4, H: 2, gpu, ctx, popupCtx: ctx, cmd: 0,
    mod: { HEAP32: words, HEAPU8: new Uint8Array(heap) },
  });
  const frame = async (ptr, bytes, resize = false) => {
    const pending = host.runCmd({ op: 4 });
    if (resize) { host.W = 2; host.H = 4; } // Same pixel count, different row width.
    words[3] = ptr; words[4] = bytes; Atomics.store(words, 0, 3);
    await pending;
  };
  await frame(12000, 32, true);
  assert.equal(draws, 0, '不得呈现旧行宽的帧');
  await frame(12000, 28);
  assert.equal(draws, 0, '不得呈现不完整的帧');
  await frame(12000, 32);
  assert.equal(draws, 1, '下一张尺寸正确的帧必须显示');
  if (gpu) {
    await frame(0, 0);
    assert.equal(clears, 1, '空结果仍应关闭弹出层');
  }
}
console.log('软件画布与 GPU 弹出层帧尺寸回归通过');
