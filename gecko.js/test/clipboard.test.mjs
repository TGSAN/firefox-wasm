import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const src = readFileSync(new URL('../js/index.ts', import.meta.url), 'utf8');
const methods = src.slice(src.indexOf('  private attachInput()'), src.indexOf('\n}', src.indexOf('  private attachInput()')));
const js = ts.transpile(`class Input {${methods}\n}`, { target: ts.ScriptTarget.ES2022 });
const Input = Function('OP_KEY', 'OP_CLIP_SET', 'MOD_CTRL', `${js};return Input`)(2, 9, 2);

function setup() {
  const input = new Input(), commands = [], events = {};
  input.canvas = { addEventListener(k, fn) { events[k] = fn; }, hasAttribute: () => true };
  input.canvas.ownerDocument = {
    activeElement: input.canvas, hasFocus: () => true,
    createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {} }),
  };
  input.opts = {};
  input.mod = { ENV: { GECKO_CHROME: '1' } };
  input.detach = [];
  input.run = async cmd => { commands.push(cmd); return 0; };
  input.evalChrome = async script => {
    assert.ok(Buffer.byteLength(script) < 8190);
    commands.push(script);
    return script.includes('clip.setData') ? 'true' : 'ok';
  };
  input.attachInput();
  const paste = (files, isTrusted = true) => events.paste({isTrusted, preventDefault() {}, clipboardData: {files, getData: () => 'text'}});
  return {commands, events, paste};
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const png = new Blob([Uint8Array.of(137,80,78,71,13,10,26,10), new Uint8Array(12000)], {type:'image/png'});

test('rejects synthetic paste and imports text only from trusted events', async () => {
  const {commands, events, paste} = setup();
  events.keydown({ctrlKey:true,key:'v',preventDefault:assert.fail});
  paste([], false);
  assert.deepEqual(commands, []);
  paste([]); await tick();
  assert.deepEqual(commands.map(c => c.op), [9,2]);
});
test('pastes a chunked PNG only once and cancels on blur', async () => {
  const {commands, events, paste} = setup();
  paste([png]); await tick();
  assert.equal(commands.filter(c => typeof c === 'string' && c.includes('atob')).length, 3);
  assert.equal(commands.at(-1).op, 2);
  commands.length = 0;
  paste([png]); events.blur(); await tick();
  assert.ok(!commands.some(c => c.op === 2));
});
