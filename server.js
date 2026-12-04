// Kuaishou + Xiaohongshu share-link parser + downloader.
// Paste a share text/link -> server calls the parse API,
// returns title/author/platform/type + video URL or image list;
// /dl proxies the media so the browser downloads it instead of playing it.
// Xiaohongshu falls back to scraping the note page when the parse API
// says the note needs login (share links expire after a while).
// Node.js stdlib only. Listens on process.env.PORT (default 8081).
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '8081', 10);
const HOST = '0.0.0.0';
const PARSE_APIS = {
  kuaishou: 'https://api.bugpk.com/api/kuaishou?url=',
  xiaohongshu: 'https://api.bugpk.com/api/xhs?url=',
};
const PARSE_AGG = 'https://api.bugpk.com/api/short_videos?url=';
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// Only proxy media from Kuaishou / Xiaohongshu CDN hosts.
const ALLOWED_SUFFIXES = ['.kwimgs.com', '.yximgs.com', '.kuaishou.com', '.ksurl.com', '.xhscdn.com', '.xiaohongshu.com'];

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// Find the first URL in pasted text, preferring a Kuaishou/Xiaohongshu link.
function extractUrl(text) {
  const found = text.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
  if (!found.length) return null;
  const known = found.find((u) => /kuaishou\.com|chenzhongtech\.com|kwai\.com|xiaohongshu\.com|xhslink\.cn|xhslink\.com/i.test(u));
  return known || found[0];
}

function detectPlatform(link) {
  if (/xiaohongshu\.com|xhslink\.cn|xhslink\.com/i.test(link)) return 'xiaohongshu';
  if (/kuaishou\.com|chenzhongtech\.com|kwai\.com/i.test(link)) return 'kuaishou';
  return 'kuaishou';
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

function normalizeData(d, platform) {
  const images = Array.isArray(d.images) ? d.images.filter((u) => typeof u === 'string') : [];
  const videos = [];
  collectMediaUrls(d, videos);
  const explicit = [d.video, d.videoUrl, d.playUrl, d.play_url, d.url, d.video_url, d.downloadUrl]
    .filter((u) => typeof u === 'string');
  const videoUrl = explicit.find((u) => /\.(mp4|webm|mov|m4a)(\?|$)/i.test(u)) || videos.find((u) => /\.mp4(\?|$)/i.test(u)) || null;
  const music = typeof d.music === 'string' ? d.music : null;
  const author = d.author && typeof d.author === 'object' ? (d.author.name || d.author.nickname || '') : (d.author || '');
  const type = videoUrl ? 'video' : (images.length ? 'image' : (d.type || 'unknown'));
  return {
    code: 200,
    platform,
    title: d.title || '',
    author: author || '',
    avatar: d.avatar || '',
    type,
    count: d.count || images.length || 0,
    like: d.like || 0,
    videoUrl,
    images,
    music,
  };
}

async function bugpkParse(platform, link) {
  const api = PARSE_APIS[platform] + encodeURIComponent(link);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await fetch(api, { headers: { 'User-Agent': UA }, signal: ctrl.signal });
    const data = await r.json().catch(() => null);
    return { ok: r.ok && data && data.code === 200 && data.data, data: data && data.data, msg: (data && data.msg) || ('HTTP ' + r.status) };
  } catch (e) {
    return { ok: false, data: null, msg: '解析服务请求失败：' + (e.name || 'network error') };
  } finally {
    clearTimeout(t);
  }
}

// Aggregation endpoint: works for Xiaohongshu where the specific
// endpoint says login-needed, but it needs the FULL note URL
// (short links must be expanded first).
async function bugpkAgg(platform, link) {
  const api = PARSE_AGG + encodeURIComponent(link) + '&platform=' + platform;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await fetch(api, { headers: { 'User-Agent': UA }, signal: ctrl.signal });
    const data = await r.json().catch(() => null);
    return { ok: r.ok && data && data.code === 200 && data.data, data: data && data.data, msg: (data && data.msg) || ('HTTP ' + r.status) };
  } catch (e) {
    return { ok: false, data: null, msg: '解析服务请求失败：' + (e.name || 'network error') };
  } finally {
    clearTimeout(t);
  }
}

// Follow HTTP redirects manually (short links answer GET with a 302;
// a HEAD request just gets a 404 shell) and return the final URL.
async function expandUrl(link, maxHops = 5) {
  let current = link;
  for (let i = 0; i < maxHops; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    try {
      const r = await fetch(current, { headers: { 'User-Agent': UA }, redirect: 'manual', signal: ctrl.signal });
      const loc = r.headers.get('location');
      if ([301, 302, 303, 307, 308].includes(r.status) && loc) {
        current = new URL(loc, current).toString();
        continue;
      }
      return current;
    } catch (e) {
      return current;
    } finally {
      clearTimeout(t);
    }
  }
  return current;
}

// Fallback for Xiaohongshu when the parse API says login needed:
// fetch the note page and pull image / video URLs out of the HTML.
async function scrapeXhs(link) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  let html = '';
  try {
    const r = await fetch(link, {
      headers: {
        'User-Agent': UA_DESKTOP,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    html = await r.text();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
  if (!html || html.length < 500) return null;
  const images = [];
  const seen = new Set();
  const add = (u) => {
    if (!u || seen.has(u)) return;
    seen.add(u);
    images.push(u);
  };
  for (const m of html.matchAll(/https?:\/\/sns-[^\s"'\\]+?(?:webp|jpg|jpeg|png)[^\s"'\\]*/gi)) {
    let u = m[0].replace(/\\u002F/g, '/').replace(/\\\//g, '/');
    if (/\/notes_pre_post\//.test(u) || /avatar/i.test(u)) continue;
    if (u.includes('imageView')) u = u.split('?')[0];
    add(u);
  }
  for (const m of html.matchAll(/"url(?:Default|Pre)?"\s*:\s*"(https:[^"]+)"/g)) {
    const u = m[1].replace(/\\u002F/g, '/').replace(/\\\//g, '/');
    if (/xhscdn\.com/i.test(u) && /\.(webp|jpg|jpeg|png)/i.test(u)) add(u);
  }
  let videoUrl = null;
  const vm = html.match(/https?:\/\/sns-video[^\s"'\\]+\.mp4[^\s"'\\]*/i);
  if (vm) videoUrl = vm[0].replace(/\\u002F/g, '/').replace(/\\\//g, '/');
  let title = '';
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  if (og) title = og[1];
  if (!title) {
    const t = html.match(/<title>([^<]{1,120})<\/title>/i);
    if (t) title = t[1].replace(/\s*[-_|]\s*小红书.*$/i, '').trim();
  }
  if (!images.length && !videoUrl) return null;
  return { title, author: '', images, videoUrl, type: videoUrl ? 'video' : 'image' };
}

async function handleParse(req, res, query) {
  const raw = (query.get('url') || '').trim();
  if (!raw) return sendJson(res, 400, { code: 400, msg: '请先粘贴快手或小红书分享链接/分享文字' });
  const link = extractUrl(raw);
  if (!link) return sendJson(res, 400, { code: 400, msg: '没有找到链接，请粘贴包含 https:// 的分享内容' });
  const platform = detectPlatform(link);

  if (platform === 'xiaohongshu') {
    let full = link;
    if (/xhslink\.(cn|com)/i.test(link)) full = await expandUrl(link);
    full = full.replace(/^https?:\/\/(www\.)?rednote\.com/i, 'https://www.xiaohongshu.com');
    const agg = await bugpkAgg(platform, full);
    if (agg.ok) {
      const out = normalizeData(agg.data, platform);
      if (out.type !== 'unknown' || out.images.length || out.videoUrl) return sendJson(res, 200, out);
    }
    const parsed = await bugpkParse(platform, full);
    if (parsed.ok) {
      const out = normalizeData(parsed.data, platform);
      if (out.type !== 'unknown' || out.images.length || out.videoUrl) return sendJson(res, 200, out);
    }
    const scraped = await scrapeXhs(full);
    if (scraped) {
      return sendJson(res, 200, {
        code: 200,
        platform,
        title: scraped.title,
        author: '',
        avatar: '',
        type: scraped.type,
        count: scraped.images.length,
        like: 0,
        videoUrl: scraped.videoUrl,
        images: scraped.images,
        music: null,
      });
    }
    return sendJson(res, 502, { code: 502, msg: '小红书笔记解析失败：解析服务说该作品不可访问或需要登录，请确认笔记是公开的、链接刚复制的，或换一条笔记再试' });
  }

  const parsed = await bugpkParse(platform, link);
  if (parsed.ok) {
    const out = normalizeData(parsed.data, platform);
    if (out.type !== 'unknown' || out.images.length || out.videoUrl) return sendJson(res, 200, out);
  }
  return sendJson(res, 502, { code: 502, msg: '解析失败：' + (parsed.msg || '未知错误') });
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
      headers: {
        'User-Agent': UA,
        Referer: host.endsWith('.xhscdn.com') || host.endsWith('.xiaohongshu.com') ? 'https://www.xiaohongshu.com/' : 'https://www.kuaishou.com/',
      },
      signal: ctrl.signal,
    });
    clearTimeout(t);
  } catch (e) {
    res.writeHead(502); return res.end('fetch failed');
  }
  if (!r.ok || !r.body) { res.writeHead(502); return res.end('upstream ' + r.status); }
  // xiaohongshu image URLs have no extension in the path; the format
  // lives in the query (?imageView2/2/w/1080/format/jpg), so fall back
  // to that and then to the upstream Content-Type.
  let ext = (u.pathname.match(/\.(mp4|m4a|webp|jpg|jpeg|png|gif|webm|mov)$/i) || [])[1];
  if (!ext) {
    const f = u.search.match(/format\/(jpg|jpeg|png|webp|gif)/i);
    if (f) ext = f[1].toLowerCase() === 'jpeg' ? 'jpg' : f[1].toLowerCase();
  }
  if (!ext) {
    const ct = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3' }[ct] || 'bin';
  }
  ext = ext.toLowerCase();
  const name = (query.get('name') || 'media').replace(/[^\w\-\u4e00-\u9fa5]+/g, '_').slice(0, 60) || 'media';
  const inline = query.get('inline') === '1';
  // Node rejects non-Latin1 characters in header values: a Chinese
  // filename in filename="..." throws ERR_INVALID_CHAR and crashes
  // the whole function (500 FUNCTION_INVOCATION_FAILED). Keep the
  // plain filename ASCII-only; the real name rides in filename*
  // (percent-encoded, so it is ASCII and safe).
  const asciiName = name.replace(/[^\x20-\x7E]/g, '').replace(/"/g, '').trim() || 'media';
  res.writeHead(200, {
    'Content-Type': r.headers.get('content-type') || 'application/octet-stream',
    ...(inline ? {} : { 'Content-Disposition': `attachment; filename="${asciiName}.${ext}"; filename*=UTF-8''${encodeURIComponent(name)}.${ext}` }),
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
