// lib/beads-graph.js
// `bd graph --html` calls its own output "self-contained". It is not: the page
// loads D3 from https://d3js.org. This daemon is local-only, so that reference
// is rewritten to a vendored copy before the page is ever served, and anything
// else pointing off-box is refused rather than passed through.
//
// The refusal path matters as much as the rewrite. A future `bd` version could
// swap in a different CDN; quietly serving that page would put third-party
// script inside the daemon's own origin, next to its API token. So this fails
// closed: an origin the rewrite does not recognise is an error, never output.
//
// Pure and I/O-free on purpose — it unit-tests without a daemon, a repo, or bd.
export const D3_CDN_SRC = 'https://d3js.org/d3.v7.min.js';
export const LOCAL_D3_SRC = '/v2/assets/d3.v7.min.js';
// bd 1.1.0 sizes EVERY svg to the window, also the two sample lines in its legend. The
// legend then covers the graph. Put in before the first </style>, so it wins as the last rule.
const LEGEND_FIX = '#legend svg { width: 30px; height: 10px; flex: none; }\n';
export const MAX_GRAPH_BYTES = 2_000_000;

// Only attribute URLs count as references the browser would actually fetch;
// a URL sitting in prose or in inline script data reaches nothing by itself.
// Two shapes are scanned:
//   1. src=/href= values — the ordinary fetch triggers a browser resolves on
//      its own, absolute (https:) or protocol-relative (//host).
//   2. on*= event-handler attributes (onerror, onload, ...) — a URL inside
//      one of these only fires when the handler runs, but it still reaches
//      the page verbatim, so it is refused the same way as a direct fetch.
// Both are matched case-insensitively (ONERROR is as live as onerror),
// against either quote character, and accept a bare protocol-relative host.
const ATTR_URL = /(?:src|href)\s*=\s*["'](?:https?:)?\/\/([a-zA-Z0-9.-]+)/gi;
const HANDLER_ATTR = /\bon[a-zA-Z]+\s*=\s*(["'])([\s\S]*?)\1/gi;
const URL_IN_TEXT = /(?:https?:)?\/\/([a-zA-Z0-9.-]+)/gi;

export function externalOrigins(html) {
  const str = String(html);
  const hosts = new Set();
  for (const m of str.matchAll(ATTR_URL)) hosts.add(m[1].toLowerCase());
  for (const attr of str.matchAll(HANDLER_ATTR)) {
    for (const m of attr[2].matchAll(URL_IN_TEXT)) hosts.add(m[1].toLowerCase());
  }
  return [...hosts];
}

function fail(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function localiseGraphHtml(html, { maxBytes = MAX_GRAPH_BYTES } = {}) {
  const src = String(html ?? '');
  // Cap before any work: a runaway graph should be refused, not buffered.
  if (Buffer.byteLength(src, 'utf8') > maxBytes) {
    throw fail(`the graph page is larger than ${maxBytes} bytes`, 'graph_too_large');
  }
  const parts = src.split(D3_CDN_SRC);
  const rewrote = parts.length - 1;
  const out = parts.join(LOCAL_D3_SRC);
  // Checked on the OUTPUT, after rewriting: whatever survives here is an origin
  // this module does not know how to make local, so the page is not served.
  const left = externalOrigins(out);
  if (left.length) {
    throw fail(`the graph page references ${left.join(', ')}`, 'graph_external_origin');
  }
  return { html: out.replace('</style>', `${LEGEND_FIX}</style>`), rewrote };
}
