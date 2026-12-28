// The addresses of /v3 (docs/design/v3/README.md, section 2): #<page>, #<page>/<id>,
// and ?key=value after either. The old addresses of v2 keep working.
//
// A page registers one handler:
//
//   registerRoute('runs', ({ id, query }, host) => { ...draw into host...; return stop; })
//
// It runs again each time the address changes. What it returns, if a function, is
// called before the next page is drawn: clear timers there.

// The token rule is v2's own code: `#token=<64 hex>` is taken, stored and removed
// from the address, and the rest of the address stays.
import { captureTokenFromHash } from '../v2/router.js';

export { captureTokenFromHash };

export const DEFAULT_ROUTE = 'today';

// Old name -> page. v2 wrote the id as ?id=, so both forms are read.
const ALIASES = new Map([
  ['overview', 'today'], ['inbox', 'today'], ['review', 'today'],
  ['project', 'projects'], ['graph', 'projects'],
  ['session', 'sessions'],
]);

const routes = new Map();
const listeners = new Set();
let current = null;
let stop = null;
let turn = 0;

export function registerRoute(name, handler) { routes.set(name, handler); }

/** Called with the page's name as soon as the address changes, before the page is drawn. */
export function onRoute(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const currentRouteName = () => current;

const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

/** What an address means. A name nobody registered is Today, never an empty page. */
export function parseHash(hash = location.hash) {
  const raw = (hash || '').replace(/^#/, '');
  const cut = raw.indexOf('?');
  const path = cut === -1 ? raw : raw.slice(0, cut);
  const query = new URLSearchParams(cut === -1 ? '' : raw.slice(cut + 1));
  const slash = path.indexOf('/');
  const name = slash === -1 ? path : path.slice(0, slash);
  const id = (slash === -1 ? '' : decode(path.slice(slash + 1))) || query.get('id') || null;
  const route = ALIASES.get(name) ?? name;
  return routes.has(route) ? { route, id, query } : { route: DEFAULT_ROUTE, id: null, query };
}

async function render() {
  captureTokenFromHash();
  const mine = ++turn;
  const { route, id, query } = parseHash();
  current = route;
  stop?.();
  stop = null;
  for (const fn of listeners) fn(route);
  const host = document.getElementById('page');
  const done = await routes.get(route)?.({ id, query }, host);
  if (typeof done !== 'function') return;
  // Someone went on to another page while this one was still being read.
  if (mine === turn) stop = done; else done();
}

window.addEventListener('hashchange', render);

/** Draw the page the address names. Call once, after every registerRoute(). */
export const startRouter = () => render();
