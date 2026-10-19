import type { IncomingMessage } from 'node:http';

/** Browser-origin/Host boundary, not authentication against other local processes. */
export function permitsRegistryRequest(req: IncomingMessage): boolean {
  const port = req.socket.localPort;
  const host = req.headers.host;
  if (!port || !host) return false;
  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  if (!allowedHosts.has(host)) return false;
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) return false;
  const site = req.headers['sec-fetch-site'];
  return site !== 'cross-site' && site !== 'same-site';
}
