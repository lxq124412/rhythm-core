/* =========================================================================
   api/[[default]].js — 音游在线曲库 API（IGA Pages serverless）
   云端模式（等同 NO_NCM=1）：
     /api/wy/search?kw=  搜索（网易云官方多入口 + QQ 音乐补充）
     /api/wy/url?id=     换播放链（Meting → GD Studio → 网易云官方，VIP 走公共音源）
     /api/wy/stream?url= 音频代理（流式转发，带 Referer，供 decodeAudioData 用）
   ========================================================================= */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const HEADERS = { Referer: 'https://music.163.com', 'User-Agent': UA };

/* ---- CORS 头 ---- */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
};

function json(obj, code = 200) {
  return new Response(JSON.stringify(obj), {
    status: code,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS }
  });
}

/* ---- 第三方音源（VIP 歌整曲）：多源级联 + 整曲验证 ---- */
const METING_BASES = [
  'https://api.injahow.cn/meting',
  'https://api.i-meto.com/meting',
  'https://m7.nn.ci/meting'
];
const GDS_BASE = 'https://music-api.gdstudio.xyz/api.php';
const gdCache = new Map();          // 实例热身期间复用
const GD_TTL = 8 * 60 * 1000;
const MIN_FULL_BYTES = 900 * 1024;  // 30s 试听约 0.5MB，≥900KB 才算整曲

/* HEAD 探测音频文件大小（字节），用于区分整曲 vs 试听片段 */
async function probeSize(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    const len = Number(r.headers.get('content-length') || 0);
    if (len > 0) return len;
  } catch { }
  try {
    const r2 = await fetch(url, { headers: { Range: 'bytes=0-1' }, signal: AbortSignal.timeout(8000) });
    const cr = r2.headers.get('content-range');           // "bytes 0-1/总大小"
    if (cr && cr.includes('/')) return Number(cr.split('/')[1] || 0);
  } catch { }
  return 0;
}

async function metingUrl(id) {
  for (const base of METING_BASES) {
    try {
      const r = await fetch(base + '?type=url&server=netease&id=' + encodeURIComponent(id), {
        redirect: 'manual', signal: AbortSignal.timeout(8000)
      });
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        if (loc && /^https?:\/\//.test(loc)) return loc;
      }
    } catch { }
  }
  return null;
}

async function gdUrlRaw(id, br) {
  try {
    const r = await fetch(GDS_BASE + '?types=url&source=netease&id=' + id + '&br=' + br, {
      signal: AbortSignal.timeout(6000)
    });
    if (r.ok) { const d = await r.json(); if (d && d.url) return d.url; }
  } catch { }
  return null;
}

/* 换整曲：聚合所有候选源 → 逐个验证大小 → 返回第一个"确认整曲"的链接
   全是试听时返回第一个候选（至少能听 30s） */
async function gdUrl(id, q = 'high') {
  const key = String(id) + '@full';
  const c = gdCache.get(key);
  if (c && Date.now() - c.at < GD_TTL) return c.url;

  const candidates = [];
  const meting = await metingUrl(id);
  if (meting) candidates.push(meting);
  const g1 = await gdUrlRaw(id, 320);
  if (g1 && !candidates.includes(g1)) candidates.push(g1);
  const g2 = await gdUrlRaw(id, 999);
  if (g2 && !candidates.includes(g2)) candidates.push(g2);

  let best = candidates[0] || null;
  for (const u of candidates) {
    const size = await probeSize(u);
    if (size >= MIN_FULL_BYTES) { best = u; break; }
  }
  if (best) gdCache.set(key, { url: best, at: Date.now() });
  else gdCache.delete(key);
  return best;
}

/* ---- QQ 音乐补充源 ---- */
const VK_BASE = 'https://api.vkeys.cn/v2/music';
const vkCache = new Map();

async function vkFetch(path) {
  const r = await fetch(VK_BASE + path, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
function vkDur(s) {
  const m = /(?:(\d+)分)?(?:(\d+)秒)?/.exec(String(s || ''));
  if (!m) return 0;
  return (+(m[1] || 0)) * 60 + (+(m[2] || 0));
}
async function vkSearch(kw) {
  try {
    const d = await vkFetch('/tencent?word=' + encodeURIComponent(kw) + '&num=10');
    const arr = (d && d.data) || [];
    return (Array.isArray(arr) ? arr : []).map(x => ({
      wyId: x.id, src: 'tencent', name: x.song || x.name || '',
      artist: x.singer || '未知歌手', album: x.album || '',
      cover: String(x.cover || '').replace(/^http:\/\//, 'https://'),
      dur: String(x.pay || '').includes('付费') ? 60 : vkDur(x.interval),
      tag: String(x.pay || '').includes('付费') ? 'QQ试听60s' : 'QQ',
      locked: false, trial: false
    })).filter(t => t.name);
  } catch { return []; }
}
async function vkUrl(id) {
  const c = vkCache.get(id);
  if (c && Date.now() - c.at < 8 * 60 * 1000) return c.url;
  let url = null;
  try {
    const d = await vkFetch('/tencent?id=' + encodeURIComponent(id));
    url = (d && d.data && d.data.url) || null;
  } catch { }
  // vkeys 经常抽风（503 系统错误）→ Meting 腾讯源兜底
  if (!url) {
    for (const base of METING_BASES) {
      try {
        const r = await fetch(base + '?type=url&server=tencent&id=' + encodeURIComponent(id), {
          redirect: 'manual', signal: AbortSignal.timeout(8000)
        });
        if (r.status >= 300 && r.status < 400) {
          const loc = r.headers.get('location');
          if (loc && /^https?:\/\//.test(loc)) { url = loc; break; }
        }
      } catch { }
    }
  }
  vkCache.set(id, { url, at: Date.now() });
  return url;
}

/* ---- 网易云 ---- */
async function wyGet(url) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('上游响应 ' + res.status);
  return res.json();
}

function mapTrack(t) {
  const artists = t.artists || t.ar || [];
  const album = t.album || t.al || {};
  return {
    wyId: t.id, name: t.name,
    artist: artists.map(a => a.name).join(' / ') || '未知歌手',
    album: album.name || '',
    cover: String(album.blurPicUrl || album.picUrl || '').replace(/^http:\/\//, 'https://'),
    dur: Math.round((t.duration || t.dt || 0) / 1000),
    tag: '完整'
  };
}

let lastSearchErr = '';

async function wySearchRaw(kw, offset) {
  offset = offset || 0;
  const q = encodeURIComponent(kw);
  const tries = [
    () => wyGet('https://music.163.com/api/search/get/web?s=' + q + '&type=1&limit=50&offset=' + offset),
    () => fetch('https://music.163.com/api/cloudsearch/pc', {
      method: 'POST',
      headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 's=' + q + '&type=1&limit=50&offset=' + offset,
      signal: AbortSignal.timeout(10000)
    }).then(r => r.json()),
    () => wyGet('https://music.163.com/api/search/get?s=' + q + '&type=1&limit=50&offset=' + offset)
  ];
  for (let i = 0; i < tries.length; i++) {
    try {
      const d = await tries[i]();
      const songs = (d && d.result && d.result.songs) || [];
      if (songs.length) { lastSearchErr = ''; return songs; }
      lastSearchErr = 'try' + i + ' 空结果';
    } catch (e) { lastSearchErr = 'try' + i + ' ' + (e.message || e); }
  }
  return [];
}

/* 云端换链：官方接口（VIP 歌返回 null，标 locked），试听整曲判断 */
async function fetchUrlMapOfficial(nums) {
  const urlMap = new Map();
  try {
    const data = await wyGet(
      'https://music.163.com/api/song/enhance/player/url' +
      '?ids=' + encodeURIComponent(JSON.stringify(nums)) + '&br=320000'
    );
    (data.data || []).forEach(d => { if (d.url) urlMap.set(d.id, { url: d.url, trial: false }); });
  } catch { }
  return urlMap;
}

async function wySearch(kw) {
  const [wySongs, vkList] = await Promise.all([wySearchRaw(kw), vkSearch(kw)]);
  const songs = wySongs.slice(0, 30);
  const urlMap = await fetchUrlMapOfficial(songs.map(s => s.id));
  const list = songs.map(t => {
    const m = mapTrack(t);
    const hit = urlMap.get(t.id);
    m.src = 'netease';
    m.locked = !hit;
    m.trial = false;
    m.tag = m.locked ? 'VIP·换源' : '完整';
    return m;
  });
  const norm = s => String(s || '').toLowerCase().replace(/[\s()（）·,，.。\-—_「」『』"']/g, '');
  const seen = new Set(list.map(s => norm(s.name) + '|' + norm(s.artist)));
  const extra = [];
  for (const t of vkList) {
    const k = norm(t.name) + '|' + norm(t.artist);
    if (seen.has(k)) continue;
    seen.add(k);
    extra.push(t);
  }
  if (extra.length) list.push(...extra);   // QQ 补充源排最后（免费接口多只有试听，避免误点）
  return list;
}

async function wyUrl(id, q = 'high') {
  // 云端：公共音源聚合 → 逐个验证整曲 → 失败退官方（VIP 大概率只给试听）
  const full = await gdUrl(id, q);
  console.log('[wyUrl]', id, full ? '拿到整曲' : '公共音源无整曲，退官方');
  if (full) return full;
  try {
    const br = q === 'standard' ? 128000 : (q === 'lossless' ? 999000 : 320000);
    const d = await wyGet(
      'https://music.163.com/api/song/enhance/player/url' +
      '?id=' + id + '&ids=' + encodeURIComponent(JSON.stringify([Number(id)])) + '&br=' + br
    );
    const item = d.data && d.data[0];
    return item && item.url ? item.url : null;
  } catch { return null; }
}

/* ---- 路由分发 ---- */
export default {
  async fetch(request) {
    const u = new URL(request.url);
    const p = u.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    try {
      if (p === '/api/wy/search') {
        const kw = (u.searchParams.get('kw') || '').trim();
        if (!kw) return json({ error: '缺少关键词' }, 400);
        const list = await wySearch(kw);
        return json(u.searchParams.get('debug') === '1' ? { list, dbg: lastSearchErr } : { list });
      }

      if (p === '/api/wy/url') {
        const id = u.searchParams.get('id');
        const src = u.searchParams.get('src') || 'netease';
        if (!id) return new Response('missing id', { status: 400, headers: CORS });
        const url = src === 'tencent' ? await vkUrl(id) : await wyUrl(id, u.searchParams.get('q') || 'high');
        if (!url) return new Response('', { status: 404, headers: CORS });
        return new Response(url, {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS }
        });
      }

      if (p === '/api/wy/stream') {
        const target = u.searchParams.get('url');
        if (!target) return new Response('missing url', { status: 400, headers: CORS });
        if (!/^https?:\/\//.test(target)) return new Response('bad url', { status: 400, headers: CORS });
        const upstream = await fetch(target, {
          headers: { 'User-Agent': UA, Referer: 'https://music.163.com' },
          redirect: 'follow',
          signal: AbortSignal.timeout(60000)
        });
        if (!upstream.ok) return new Response('upstream ' + upstream.status, { status: upstream.status, headers: CORS });
        // 流式透传：不落盘不缓冲，CPU 占用极低
        return new Response(upstream.body, {
          status: 200,
          headers: {
            'Content-Type': upstream.headers.get('content-type') || 'audio/mpeg',
            'Cache-Control': 'no-cache',
            ...CORS
          }
        });
      }

      return json({ error: 'not found', path: p }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }
};
