// Vercel serverless function: GET /api/parse?url=<pasted share text or link>
// Supports Kuaishou and Xiaohongshu. Calls the parse API and returns a
// normalized result; Xiaohongshu falls back to scraping the note page
// when the API says the note needs login (share links expire).
'use strict';

const PARSE_APIS = {
  kuaishou: 'https://api.bugpk.com/api/kuaishou?url=',
  xiaohongshu: 'https://api.bugpk.com/api/xhs?url=',
};
const PARSE_AGG = 'https://api.bugpk.com/api/short_videos?url=';
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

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

module.exports = async (req, res) => {
  const raw = ((req.query && req.query.url) || '').trim();
  if (!raw) return res.status(400).json({ code: 400, msg: '请先粘贴快手或小红书分享链接/分享文字' });
  const link = extractUrl(raw);
  if (!link) return res.status(400).json({ code: 400, msg: '没有找到链接，请粘贴包含 https:// 的分享内容' });
  const platform = detectPlatform(link);

  if (platform === 'xiaohongshu') {
    let full = link;
    if (/xhslink\.(cn|com)/i.test(link)) full = await expandUrl(link);
    full = full.replace(/^https?:\/\/(www\.)?rednote\.com/i, 'https://www.xiaohongshu.com');
    const agg = await bugpkAgg(platform, full);
    if (agg.ok) {
      const out = normalizeData(agg.data, platform);
      if (out.type !== 'unknown' || out.images.length || out.videoUrl) return res.status(200).json(out);
    }
    const parsed = await bugpkParse(platform, full);
    if (parsed.ok) {
      const out = normalizeData(parsed.data, platform);
      if (out.type !== 'unknown' || out.images.length || out.videoUrl) return res.status(200).json(out);
    }
    const scraped = await scrapeXhs(full);
    if (scraped) {
      return res.status(200).json({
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
    return res.status(502).json({ code: 502, msg: '小红书笔记解析失败：解析服务说该作品不可访问或需要登录，请确认笔记是公开的、链接刚复制的，或换一条笔记再试' });
  }

  const parsed = await bugpkParse(platform, link);
  if (parsed.ok) {
    const out = normalizeData(parsed.data, platform);
    if (out.type !== 'unknown' || out.images.length || out.videoUrl) return res.status(200).json(out);
  }
  return res.status(502).json({ code: 502, msg: '解析失败：' + (parsed.msg || '未知错误') });
};
