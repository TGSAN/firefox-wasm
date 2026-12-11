// Regression: host hardware mouse input must reach Gecko as a non-test event so
// RDM's TouchSimulator (which drops MouseEvent.isSynthesized) converts it to touch.
// Run: node --test test/input-trusted.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const ts = read('../js/index.ts');
const header = read('../src/embed-xul.h');
const input = read('../src/embed-input.cpp');

test('XulCmd.trusted follows cursor in both C and JS layouts', () => {
  const struct = header.match(/struct XulCmd \{([\s\S]*?)\n\};/)[1];
  const fields = [...struct.matchAll(/^\s*\S.*?\b(\w+)(\[\d+\])?;/gm)].map((m) => m[1]);
  assert.deepEqual(fields.slice(-2), ['cursor', 'trusted']);
  assert.match(ts, /CURSOR = KEYVAL \+ 64, TRUSTED = CURSOR \+ 4;/);
  assert.match(ts, /set\(TRUSTED, item\.trusted \? 1 : 0\)/);
});

test('every host mouse command forwards Event.isTrusted', () => {
  const mouseRuns = ts.match(/this\.run\(\{ op: OP_MOUSE[^}]*\}/g);
  assert.ok(mouseRuns.length >= 5);
  for (const run of mouseRuns) assert.match(run, /trusted: (e|event)\.isTrusted/, run);
});

test('do_mouse marks only untrusted input as DOM-synthesized', () => {
  assert.match(input, /options\.mIsDOMEventSynthesized = !trusted;/);
  assert.doesNotMatch(input, /mIsWidgetEventSynthesized\s*=\s*true/);
});
