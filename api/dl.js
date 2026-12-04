// Vercel serverless function: GET /dl?url=<media url>&name=<filename>
// Proxies Kuaishou CDN media so the browser downloads it as a file.
// Only Kuaishou's own CDN hosts are allowed. Streams through, never buffers.
'use strict';

const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const ALLOWED_SUFFIXES = ['.kwimgs.com', '.yximgs.com', '.kuaishou.com', '.ksurl.com', '.xhscdn.com', '.xiaohongshu.com'];

module.exports = async (req, res) => {
  const target = ((req.query && req.query.url) || '').trim();
  if (!target) { res.writeHead(400); return res.end('missing url'); }
  let u;
  try {
    u = new URL(target);
  } catch (e) {
    res.writeHead(400); return res.end('bad url');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    res.writeHead(400); return res.end('bad protocol');
  }
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s))) {
    res.writeHead(403); return res.end('host not allowed');
  }
  let r;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 60000);
    r = await fetch(u.toString(), {
      headers: { 'User-Agent': UA, Referer: 'https://www.kuaishou.com/' },
      signal: ctrl.signal,
    });
    clearTimeout(t);
  } catch (e) {
    res.writeHead(502); return res.end('fetch failed');
  }
  if (!r.ok || !r.body) { res.writeHead(502); return res.end('upstream ' + r.status); }
  const ext = (u.pathname.match(/\.(mp4|m4a|webp|jpg|jpeg|png|gif|webm|mov)$/i) || [null, 'bin'])[1].toLowerCase();
  const name = (req.query.name || 'kuaishou').replace(/[^\w\-\u4e00-\u9fa5]+/g, '_').slice(0, 60) || 'kuaishou';
  res.writeHead(200, {
    'Content-Type': r.headers.get('content-type') || 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name}.${ext}"; filename*=UTF-8''${encodeURIComponent(name)}.${ext}`,
    ...(r.headers.get('content-length') ? { 'Content-Length': r.headers.get('content-length') } : {}),
  });
  const reader = r.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise((ok) => res.once('drain', ok));
    }
    res.end();
  } catch (e) {
    try { res.end(); } catch (_) { /* already closed */ }
  }
};
