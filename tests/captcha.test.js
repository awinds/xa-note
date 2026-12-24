import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// Load the TypeScript captcha module via Node's built-in TS stripping (Node >= 22.18).
const { generateCaptcha } = await import('../functions/server/captcha.ts');

test('captcha is 5 unambiguous characters and embeds the same text in the SVG', () => {
  const { text, svg } = generateCaptcha(5);
  assert.equal(text.length, 5);
  assert.match(text, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/);
  // Each character is rendered as its own rotated <text> element.
  for (const ch of text) assert.ok(svg.includes(`>${ch}<`), `missing char ${ch}`);
  assert.equal((svg.match(/<text /g) || []).length, 5);
  assert.match(svg, /width="150" height="48"/);
  assert.match(svg, /feTurbulence/);
  assert.match(svg, /rotate\(/);
  assert.match(svg, /skewX\(/);
  // Noise: curves, lines, speckles.
  assert.ok((svg.match(/<path /g) || []).length >= 2);
  assert.ok((svg.match(/<line /g) || []).length >= 3);
  assert.ok((svg.match(/<circle /g) || []).length >= 20);
});

test('two generated captchas differ (not a static image)', () => {
  const a = generateCaptcha(5), b = generateCaptcha(5);
  assert.notEqual(a.svg, b.svg);
});

test('captcha length parameter is honoured', () => {
  assert.equal(generateCaptcha(6).text.length, 6);
  assert.equal((generateCaptcha(6).svg.match(/<text /g) || []).length, 6);
});

test('injectable random makes generation deterministic for tests', () => {
  let seed = 0.42;
  const rnd = () => { seed = (seed * 9301 + 49297) % 233280 / 233280; return seed; };
  const a = generateCaptcha(5, rnd);
  let seed2 = 0.42;
  const rnd2 = () => { seed2 = (seed2 * 9301 + 49297) % 233280 / 233280; return seed2; };
  const b = generateCaptcha(5, rnd2);
  assert.equal(a.text, b.text);
  assert.equal(a.svg, b.svg);
});
