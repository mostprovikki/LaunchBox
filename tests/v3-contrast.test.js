// Can the /v3 colours be read (claude-scheduler-6ei.8)? The tokens come out of the
// stylesheet the page ships, so a changed colour is checked, not a copy of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { paint, stripe, SKY } from '../public/v3/paint.js';

const css = readFileSync(join(import.meta.dirname, '..', 'public', 'v3', 'assets', 'v3.css'), 'utf8');

function tokensOf(selector) {
  const from = css.indexOf(selector + '{');
  assert.ok(from >= 0, `${selector} is in v3.css`);
  const body = css.slice(from, css.indexOf('}', from));
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):(#[0-9A-Fa-f]{6})\b/g)].map((m) => [m[1], m[2]]));
}
const light = tokensOf(':root');
const THEMES = { light, dark: { ...light, ...tokensOf('[data-theme=dark]') } };

// WCAG contrast, written here and not taken from paint.js: a test that used the
// code's own sum would agree with a wrong one.
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT = ['ink', 'ink-2', 'info', 'ok', 'bad', 'warn'];
const SURFACES = ['page', 'surface', 'surface-2', 'surface-3', 'hov'];
// Text that has one surface of its own.
const PAIRS = [['on-fill', 'info'], ['on-fill', 'info-hover'], ['alert-ink', 'alert'], ['page', 'ink'],
  ['ink', 'info-wash'], ['ok', 'ok-wash'], ['bad', 'bad-wash'], ['warn', 'warn-wash']];

test('the sum is right: black on white is 21, a colour on itself is 1', () => {
  assert.equal(contrast([0, 0, 0], [255, 255, 255]).toFixed(2), '21.00');
  assert.equal(contrast([9, 99, 199], [9, 99, 199]), 1);
});

for (const [theme, t] of Object.entries(THEMES)) {
  test(`every text colour can be read on every surface, ${theme}`, () => {
    const low = [];
    for (const [a, b] of [...TEXT.flatMap((x) => SURFACES.map((s) => [x, s])), ...PAIRS]) {
      assert.ok(t[a] && t[b], `--${a} and --${b} are in v3.css`);
      const c = contrast(hex(t[a]), hex(t[b]));
      if (c < 4.5) low.push(`--${a} on --${b}: ${c.toFixed(2)}`);
    }
    assert.deepEqual(low, []);
  });

  test(`a card painted with the hour can be read at every minute of the day, ${theme}`, () => {
    const sky = [0, 1, 2, 3, 4, 5].map((n) => t[`sky-${n}`]);
    const low = [];
    for (let min = 0; min < 1440; min++) {
      const m = paint(min, sky).match(/^--b:rgb\((\d+),(\d+),(\d+)\);--f:rgb\((\d+),(\d+),(\d+)\)$/);
      assert.ok(m, `minute ${min} gives two colours, got ${paint(min, sky)}`);
      const v = m.slice(1).map(Number);
      assert.ok(v.every((x) => x <= 255), `minute ${min} gives real colours`);
      const c = contrast(v.slice(0, 3), v.slice(3));
      if (c < 4.5) low.push(`${min}: ${c.toFixed(2)}`);
    }
    assert.deepEqual(low, []);
  });
}

test('the sky goes round: a day later and a day earlier look the same, and night is not noon', () => {
  const sky = [0, 1, 2, 3, 4, 5].map((n) => light[`sky-${n}`]);
  assert.equal(paint(-300, sky), paint(1140, sky));
  assert.equal(paint(1740, sky), paint(300, sky));
  assert.notEqual(paint(0, sky), paint(720, sky));
});

test('the stripe names only sky tokens and runs from left to right', () => {
  for (const now of [0, 525, 1439]) {
    const s = stripe(now);
    assert.match(s, /^linear-gradient\(90deg,/);
    const stops = [...s.matchAll(/var\(--sky-([0-5])\) (-?[\d.]+)%/g)];
    assert.equal(stops.length, (SKY.length - 1) * 3);
    const at = stops.map((m) => Number(m[2]));
    assert.deepEqual(at, [...at].sort((a, b) => a - b));
    assert.ok(at[0] <= 0 && at.at(-1) >= 100, 'the whole width has a colour');
  }
});
