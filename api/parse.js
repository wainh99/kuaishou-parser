// Vercel serverless function: GET /api/parse?url=<pasted Kuaishou text or link>
// Calls the parse API and returns a normalized result.
'use strict';

const PARSE_API = 'https://api.bugpk.com/api/kuaishou?url=';
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

function extractUrl(text) {
  const found = text.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
  if (!found.length) return null;
  const ks = found.find((u) => /kuaishou\.com|chenzhongtech\.com|kwai\.com/i.test(u));
  return ks || found[0];
}

function collectMediaUrls(obj, out) {
  if (typeof obj === 'string') {
    if (/^https?:\/\/[^\s"'<>]+$/.test(obj) && /\.(mp4|m4a|webm|mov)(\?|$)/i.test(obj)) out.push(obj);
    return;
  }
  if (Array.isArray(obj)) { for (const v of obj) collectMediaUrls(v, out); return; }
  if (obj && typeof obj === 'object') { for (const v of Object.values(obj)) collectMediaUrls(v, out); }
}

module.exports = async (req, res) => {
  const raw = ((req.query && req.query.url) || '').trim();
  if (!raw) return res.status(400).json({ code: 400, msg: '请先粘贴快手分享链接或分享文字' });
  const link = extractUrl(raw);
  if (!link) return res.status(400).json({ code: 400, msg: '没有找到链接，请粘贴包含 https:// 的分享内容' });

  let r;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 25000);
    r = await fetch(PARSE_API + encodeURIComponent(link), { headers: { 'User-Agent': UA }, signal: ctrl.signal });
    clearTimeout(t);
  } catch (e) {
    return res.status(502).json({ code: 502, msg: '解析服务请求失败：' + (e.name || 'network error') });
  }
  let data;
  try {
    data = await r.json();
  } catch (e) {
    return res.status(502).json({ code: 502, msg: '解析服务返回了无法识别的内容' });
  }
  if (!r.ok || data.code !== 200 || !data.data) {
    return res.status(502).json({ code: 502, msg: '解析失败：' + (data.msg || ('HTTP ' + r.status)) });
  }
  const d = data.data;
  const images = Array.isArray(d.images) ? d.images.filter((u) => typeof u === 'string') : [];
  const videos = [];
  collectMediaUrls(d, videos);
  const explicit = [d.video, d.videoUrl, d.playUrl, d.url, d.downloadUrl].filter((u) => typeof u === 'string');
  const videoUrl = explicit.find((u) => /\.(mp4|webm|mov)(\?|$)/i.test(u)) || videos.find((u) => /\.mp4(\?|$)/i.test(u)) || null;
  const music = typeof d.music === 'string' ? d.music : null;
  const type = videoUrl ? 'video' : (images.length ? 'image' : (d.type || 'unknown'));
  return res.status(200).json({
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
};
