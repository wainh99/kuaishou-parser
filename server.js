// Kuaishou share-link parser + downloader.
// Paste a Kuaishou share text/link -> server calls the parse API,
// returns title/author/type + video URL or image list; /dl proxies
// the media so the browser downloads it instead of playing it.
// Node.js stdlib only. Listens on process.env.PORT (default 8081).
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '8081', 10);
const HOST = '0.0.0.0';
const PARSE_API = 'https://api.bugpk.com/api/kuaishou?url=';
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
// Only proxy media from Kuaishou's own CDN hosts.
const ALLOWED_SUFFIXES = ['.kwimgs.com', '.yximgs.com', '.kuaishou.com', '.ksurl.com'];

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// Find the first URL in pasted text, preferring a Kuaishou link.
function extractUrl(text) {
  const found = text.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
  if (!found.length) return null;
  const ks = found.find((u) => /kuaishou\.com|chenzhongtech\.com|kwai\.com/i.test(u));
  return ks || found[0];
}

// Recursively collect string values that look like media URLs.
function collectMediaUrls(obj, out) {
  if (typeof obj === 'string') {
    if (/^https?:\/\/[^\s"'<>]+$/.test(obj) && /\.(mp4|m4a|webm|mov)(\?|$)/i.test(obj)) out.push(obj);
    return;
  }
  if (Array.isArray(obj)) { for (const v of obj) collectMediaUrls(v, out); return; }
  if (obj && typeof obj === 'object') { for (const v of Object.values(obj)) collectMediaUrls(v, out); }
}

async function handleParse(req, res, query) {
  const raw = (query.get('url') || '').trim();
  if (!raw) return sendJson(res, 400, { code: 400, msg: '请先粘贴快手分享链接或分享文字' });
  const link = extractUrl(raw);
  if (!link) return sendJson(res, 400, { code: 400, msg: '没有找到链接，请粘贴包含 https:// 的分享内容' });

  const api = PARSE_API + encodeURIComponent(link);
  let r;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 25000);
    r = await fetch(api, { headers: { 'User-Agent': UA }, signal: ctrl.signal });
    clearTimeout(t);
  } catch (e) {
    return sendJson(res, 502, { code: 502, msg: '解析服务请求失败：' + (e.name || 'network error') });
  }
  let data;
  try {
    data = await r.json();
  } catch (e) {
    return sendJson(res, 502, { code: 502, msg: '解析服务返回了无法识别的内容' });
  }
  if (!r.ok || data.code !== 200 || !data.data) {
    return sendJson(res, 502, { code: 502, msg: '解析失败：' + (data.msg || ('HTTP ' + r.status)) });
  }
  const d = data.data;
  const images = Array.isArray(d.images) ? d.images.filter((u) => typeof u === 'string') : [];
  const videos = [];
  collectMediaUrls(d, videos);
  // Prefer an explicit video field when present.
  const explicit = [d.video, d.videoUrl, d.playUrl, d.url, d.downloadUrl].filter((u) => typeof u === 'string');
  const videoUrl = explicit.find((u) => /\.(mp4|webm|mov)(\?|$)/i.test(u)) || videos.find((u) => /\.mp4(\?|$)/i.test(u)) || null;
  const music = typeof d.music === 'string' ? d.music : null;
  const type = videoUrl ? 'video' : (images.length ? 'image' : (d.type || 'unknown'));
  sendJson(res, 200, {
    code: 200,
    title: d.title || '',
    author: d.author || '',
    avatar: d.avatar || '',
    type,
    count: d.count || images.length || 0,
    like: d.like || 0,
    videoUrl,
    images,
    music,
  });
}

async function handleDownload(req, res, query) {
  const target = (query.get('url') || '').trim();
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
  const name = (query.get('name') || 'kuaishou').replace(/[^\w\-\u4e00-\u9fa5]+/g, '_').slice(0, 60) || 'kuaishou';
  res.writeHead(200, {
    'Content-Type': r.headers.get('content-type') || 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name}.${ext}"; filename*=UTF-8''${encodeURIComponent(name)}.${ext}`,
    ...(r.headers.get('content-length') ? { 'Content-Length': r.headers.get('content-length') } : {}),
  });
  // Stream through; never buffer the whole file in memory.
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
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && u.pathname === '/health') {
      return sendJson(res, 200, { status: 'ok' });
    }
    if (req.method === 'GET' && u.pathname === '/api/parse') {
      return await handleParse(req, res, u.searchParams);
    }
    if (req.method === 'GET' && u.pathname === '/dl') {
      return await handleDownload(req, res, u.searchParams);
    }
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      const file = fs.readFileSync(path.join(__dirname, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(file);
    }
    res.writeHead(404);
    res.end('not found');
  } catch (e) {
    log('error', e && e.message);
    if (!res.headersSent) sendJson(res, 500, { code: 500, msg: '服务器出错了' });
    else try { res.end(); } catch (_) { /* noop */ }
  }
});

server.listen(PORT, HOST, () => {
  log(`kuaishou-parser listening on ${HOST}:${PORT}`);
});
