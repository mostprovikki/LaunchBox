// lib/run-proxy.js — the only way out of a locked run (lib/run-lock.js).
//
// An HTTP proxy on loopback that passes CONNECT to port 443 of the names on its list. The lock
// leaves a run no other route, and no name lookup of its own.
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';

const HOST_RE = /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export async function startRunProxy({ hosts, connect = netConnect }) {
  for (const h of hosts) if (!HOST_RE.test(h) || /^[\d.]+$/.test(h)) throw new Error(`run proxy: not a host name: ${JSON.stringify(h)}`);
  const allowed = new Set(hosts);
  const open = new Set();
  const server = createServer((req, res) => { res.writeHead(403); res.end('only CONNECT to a listed host\n'); });
  server.on('connect', (req, client, head) => {
    client.on('error', () => client.destroy());
    const m = /^([^:]+):443$/.exec(String(req.url).toLowerCase());
    if (!m || !allowed.has(m[1])) { client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n'); return; }
    const up = connect({ host: m[1], port: 443 });
    open.add(client); open.add(up);
    const end = () => { client.destroy(); up.destroy(); open.delete(client); open.delete(up); };
    let through = false;
    up.on('error', () => { if (!through && client.writable) client.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); end(); });
    up.on('close', end); client.on('close', end);
    up.on('connect', () => {
      through = true;
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(client); client.pipe(up);
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    port: server.address().port,
    close: () => { for (const s of open) s.destroy(); return new Promise((r) => server.close(r)); },
  };
}
