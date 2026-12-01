import {randomBytes, timingSafeEqual} from 'node:crypto';
import type {Request, Response, NextFunction} from 'express';
import {permitsRegistryRequest} from './browser-boundary.js';

const processToken = randomBytes(32).toString('hex');
export const CONTROL_HEADER = 'x-agent-bridge-control';

export function controlBoundary(req: Request, res: Response, next: NextFunction) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const remote = req.socket.remoteAddress;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote ?? '') || !permitsRegistryRequest(req)) {
    res.status(403).json({error: 'Chỉ cho phép trang cùng nguồn trên máy này'}); return;
  }
  if (req.path === '/session' && req.headers['sec-fetch-site'] !== 'same-origin') {
    res.status(403).json({error: 'Mở bảng điều khiển từ registry'}); return;
  }
  if (!['GET', 'HEAD'].includes(req.method)) {
    const got = Buffer.from(String(req.headers[CONTROL_HEADER] ?? ''));
    if (req.headers.origin !== `http://${req.headers.host}` || got.length !== processToken.length || !timingSafeEqual(got, Buffer.from(processToken))) {
      res.status(403).json({error: 'Phiên điều khiển không hợp lệ; tải lại trang'}); return;
    }
  }
  next();
}
export const controlSession = () => ({token: processToken});

const secretKey = /(?:token|secret|password|passwd|cookie|authorization|credential|capability|api[_-]?key|access[_-]?key)s?$/i;
export function redactText(text: string): string {
  if (/^\s*[\[{]/.test(text)) {
    try {
      const parsed = JSON.parse(text), safe = publicValue(parsed);
      return JSON.stringify(parsed) === JSON.stringify(safe) ? text : JSON.stringify(safe, null, 2);
    } catch { /* prose and log fragments are scrubbed below */ }
  }
  return text
    .replace(/\b(?:set-cookie|cookie)\s*:\s*[^\r\n]+/gi, 'Cookie: [đã ẩn]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[đã ẩn khóa]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.~-]+/gi, '[đã ẩn xác thực]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|ya29\.)[A-Za-z0-9_.-]+/g, '[đã ẩn khóa]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[đã ẩn JWT]')
    .replace(/((?:["']?[\w.-]*(?:token|secret|password|passwd|cookie|authorization|api[_-]?key|credential)[\w.-]*["']?)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;\n}]+)/gi, '$1[đã ẩn]');
}
export function publicValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(publicValue);
  if (value && typeof value === 'object') {
    const policy = value as Record<string, unknown>;
    const upload = ['approved', 'pending', 'denied'].includes(String(policy.status)) && typeof policy.destination === 'string' && typeof policy.scope === 'string' && typeof policy.browserUnrestrictedFileAccess === 'boolean';
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k,
      secretKey.test(k) && !(upload && k === 'authorization' && typeof v === 'string' && /^(?:User\b|Approved\b|Người dùng\b)/i.test(v)) ? '[đã ẩn]' : publicValue(v)]));
  }
  return value;
}
export function assertNoSecrets(value: unknown) {
  if (JSON.stringify(publicValue(value)) !== JSON.stringify(value)) throw Error('Nội dung có thông tin xác thực; không lưu từ bảng điều khiển');
}

export const sensitivePath = (path: string) => /(?:^|[/\\])(?:auth\.json|\.env(?:\.[^/\\]*)?|[^/\\]*\.(?:pem|key)|agent-gateway\.token|cookies?(?:\.[^/\\]*)?)(?:$|[/\\])/i.test(path);
