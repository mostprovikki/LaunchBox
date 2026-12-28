// The sky: one colour for each hour (docs/design/v3/README.md, section 1). Pure
// functions: the colours come in, so a test can try every minute without a page.
// ui.js reads them from the stylesheet.

// [hour, sky token]: --sky-0 is night, --sky-5 is day.
export const SKY = [[0, 0], [4, 1], [6, 2], [7.5, 3], [8.75, 4], [11.5, 5], [16, 5], [18.5, 3], [20.5, 1], [22, 0], [24, 0]];

const DARK_INK = [20, 32, 58];
const LIGHT_INK = [255, 255, 255];

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const lum = (c) => {
  const [r, g, b] = c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
};

/**
 * A card painted with the hour, as a style value: --b is the card, --f the text.
 * `minute` counts from midnight and may lie outside the day; `sky` is the six
 * --sky-N colours as #RRGGBB. At dawn and dusk neither ink reads well, so the
 * colour moves until one does.
 */
export function paint(minute, sky) {
  const h = ((minute / 60) % 24 + 24) % 24;
  const i = SKY.findIndex((_, n) => SKY[n + 1] && h < SKY[n + 1][0]);
  const [from, a] = SKY[i];
  const [to, b] = SKY[i + 1];
  const f = (h - from) / (to - from);
  const p = rgb(sky[a]);
  const q = rgb(sky[b]);
  let c = p.map((v, n) => v + (q[n] - v) * f);
  const ink = ratio(c, DARK_INK) >= ratio(c, LIGHT_INK) ? DARK_INK : LIGHT_INK;
  const away = ink === DARK_INK ? LIGHT_INK : [0, 0, 0];
  while (ratio(c, ink) < 5) c = c.map((v, n) => v + (away[n] - v) * 0.06);
  return `--b:rgb(${c.map(Math.round)});--f:rgb(${ink})`;
}

/** The stripe on top of a page: the sky from ten hours ago to ten hours ahead. */
export function stripe(minute) {
  const start = minute - 600;
  const stops = [];
  for (let day = -1; day < 2; day++) {
    for (const [h, n] of SKY.slice(0, -1)) {
      stops.push(`var(--sky-${n}) ${((day * 1440 + h * 60 - start) / 12).toFixed(1)}%`);
    }
  }
  return `linear-gradient(90deg,${stops.join(',')})`;
}
