/**
 * 节奏核心 · 音游一体化服务器
 * 同时提供：
 *   1. 静态文件托管（index.html + js/ + icons/ + manifest + sw.js）
 *   2. 网易云搜索 / 换链 / 音频代理（音游在线曲库）
 *   3. 自动拉起本地 NeteaseCloudMusicApi（VIP 换链）
 * 启动: node server.js    然后浏览器打开 http://localhost:8849/index.html
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, exec } = require('child_process');

const PORT = Number(process.env.PORT) || 8849;
const IS_WIN = process.platform === 'win32';
const ROOT = __dirname;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const HEADERS = { Referer: 'https://music.163.com', 'User-Agent': UA };

/* ---------------- NCM 换链（函数式内嵌，无子进程，省一半内存） ---------------- */
let ncmMod = null, ncmCookie = '', ncmIniting = null, ncmErr = '';

async function initNCM(force) {
  if (ncmMod && ncmCookie && !force) return true;
  if (process.env.NO_NCM === '1') { ncmErr = 'NO_NCM=1'; return false; }
  if (ncmIniting && !force) return ncmIniting;
  ncmIniting = (async () => {
    try {
      ncmMod = require('NeteaseCloudMusicApi');
    } catch (e) {
      ncmErr = 'require 失败: ' + e.message;
      console.log('[NCM] 模块未安装，VIP 歌走公共音源');
      return false;
    }
    try {
      const r = await ncmMod.register_anonimous();
      const arr = Array.isArray(r && r.cookie) ? r.cookie : [];
      ncmCookie = (r && r.body && r.body.cookie) || arr.join('; ') || '';
      ncmErr = 'status=' + (r && r.status) +
        ' code=' + (r && r.body && r.body.code) +
        ' cookieArr=' + arr.length +
        ' bodyKeys=' + (r && r.body ? Object.keys(r.body).slice(0, 8).join(',') : 'null');
      if (ncmCookie) {
        console.log('[NCM] ✅ 匿名注册成功');
        return true;
      }
      console.log('[NCM] 匿名注册无 cookie → ' + ncmErr);
      return false;
    } catch (e) {
      ncmErr = '异常: ' + (e && e.message);
      console.log('[NCM] 匿名注册失败:', e && e.message);
      return false;
    }
  })();
  return ncmIniting;
}

async function ncmAlive() {
  if (ncmMod && ncmCookie) return true;
  return await initNCM();
}

/* NCM 函数调用：失败返回 null（不抛错），超时保护由外层 race 控制 */
async function ncmCall(fn, params) {
  if (!ncmMod || !ncmCookie) return null;
  try {
    const r = await fn(Object.assign({}, params, { cookie: ncmCookie }));
    return (r && r.body) || null;
  } catch (e) {
    console.log('[NCM] 调用失败:', (e && e.message) || e);
    return null;
  }
}

/* ---------------- VIP 换链第三方音源 ---------------- */
const METING_BASES = [
  'https://api.qijieya.cn/meting/',   // 实测能给 VIP 整曲（与 001-song 同款，优先）
  'https://api.injahow.cn/meting',
  'https://api.i-meto.com/meting',
  'https://m7.nn.ci/meting'
];
const GDS_BASE = 'https://music-api.gdstudio.xyz/api.php';
const gdCache = new Map();
const GD_TTL = 8 * 60 * 1000;
const MIN_FULL_BYTES = 900 * 1024;   // 30s 试听约 0.5MB，≥900KB 才算整曲

async function probeSize(url) {
  // Range GET 优先：能拿到 content-range 的总长度，且天然跟随重定向
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-1' }, signal: AbortSignal.timeout(10000) });
    const cr = r.headers.get('content-range');
    if (cr && cr.includes('/')) {
      const total = Number(cr.split('/')[1] || 0);
      if (total > 0) return total;
    }
    const len = Number(r.headers.get('content-length') || 0);
    if (len > 2) return len;
  } catch { }
  try {
    const r2 = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    return Number(r2.headers.get('content-length') || 0);
  } catch { }
  return 0;
}

async function metingUrl(id, server = 'netease') {
  for (const base of METING_BASES) {
    try {
      const r = await fetch(base + '?type=url&server=' + server + '&id=' + encodeURIComponent(id), {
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
    const r = await fetch(GDS_BASE + '?types=url&source=netease&id=' + id + '&br=' + br,
      { signal: AbortSignal.timeout(6000) });
    if (r.ok) { const d = await r.json(); if (d && d.url) return d.url; }
  } catch { }
  return null;
}
/* 公共源聚合 + 整曲验证：试听片段(<900KB)直接判不合格 */
async function gdUrl(id, q = 'high') {
  const key = String(id) + '@full';
  const c = gdCache.get(key);
  if (c && Date.now() - c.at < GD_TTL) return c.url;

  const candidates = [];
  const m = await metingUrl(id);
  if (m) candidates.push(m);
  const g1 = await gdUrlRaw(id, 320);
  if (g1 && !candidates.includes(g1)) candidates.push(g1);
  const g2 = await gdUrlRaw(id, 999);
  if (g2 && !candidates.includes(g2)) candidates.push(g2);

  let best = null, unknown = null;
  for (const u of candidates) {
    const size = await probeSize(u);
    if (size >= MIN_FULL_BYTES) { best = u; break; }        // 明确整曲
    if (size === 0 && !unknown) unknown = u;                // 测不出（CDN 不返回长度）→ 乐观接受
    // 0 < size < 900KB：明确是试听片段，跳过
  }
  if (!best && unknown) best = unknown;
  if (best) gdCache.set(key, { url: best, at: Date.now() });
  else gdCache.delete(key);
  return best;
}

/* 酷狗同名换源：网易云版权严的歌（NCM 匿名只给试听），用歌名去酷狗找免费整曲 */
async function songMeta(id) {
  try {
    if (await ncmAlive()) {
      const d = await ncmCall(ncmMod.song_detail, { ids: id });
      const s = d && d.songs && d.songs[0];
      if (s) return { name: s.name, artist: (s.ar || []).map(a => a.name).join('/') };
    }
  } catch { }
  try {
    const d = await wyGet('https://music.163.com/api/song/detail?ids=%5B' + Number(id) + '%5D');
    const s = d.songs && d.songs[0];
    if (s) return { name: s.name, artist: (s.artists || []).map(a => a.name).join('/') };
  } catch { }
  return null;
}
async function kugouUrl(name, artist) {
  try {
    const q = encodeURIComponent((name + ' ' + artist).trim());
    const r = await fetch(GDS_BASE + '?types=search&source=kugou&name=' + q + '&count=3&pages=1',
      { signal: AbortSignal.timeout(7000) });
    if (!r.ok) return null;
    const d = await r.json();
    const arr = Array.isArray(d) ? d : (d.data || []);
    const hit = arr.find(x => x && x.id != null);
    if (!hit) return null;
    const r2 = await fetch(GDS_BASE + '?types=url&source=kugou&id=' + hit.id + '&br=320',
      { signal: AbortSignal.timeout(7000) });
    if (!r2.ok) return null;
    const d2 = await r2.json();
    if (!d2 || !d2.url) return null;
    const size = await probeSize(d2.url);
    return size >= MIN_FULL_BYTES ? d2.url : null;
  } catch { }
  return null;
}

/* ---------------- QQ 音乐补充 ---------------- */
const VK_BASE = 'https://api.vkeys.cn/v2/music';
const vkCache = new Map();

async function vkFetch(path) {
  const r = await fetch(VK_BASE + path, { signal: AbortSignal.timeout(6000) });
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
      cover: (x.cover || '').replace(/^http:\/\//, 'https://'),
      dur: String(x.pay || '').includes('付费') ? 60 : vkDur(x.interval),
      tag: String(x.pay || '').includes('付费') ? 'QQ试听60s' : 'QQ',
      locked: false, trial: false
    })).filter(t => t.name);
  } catch (e) { console.log('[VK] 搜索失败:', e.message); return []; }
}
async function vkUrl(id) {
  const c = vkCache.get(id);
  if (c && Date.now() - c.at < 8 * 60 * 1000) return c.url;
  let url = null;
  try {
    const d = await vkFetch('/tencent?id=' + encodeURIComponent(id));
    url = (d && d.data && d.data.url) || null;
  } catch (e) { console.log('[VK] 换链失败:', e.message); }
  vkCache.set(id, { url, at: Date.now() });
  return url;
}

/* ---------------- 网易云 ---------------- */
async function wyGet(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error('上游响应 ' + res.status);
  return res.json();
}
async function fetchUrlMap(ids) {
  const nums = ids.map(Number).filter(n => Number.isFinite(n));
  if (!nums.length) return new Map();
  const urlMap = new Map();
  // NCM 未就绪直接走官方批量（绝不拖慢搜索）
  if (!(await ncmAlive())) return await fetchUrlMapOfficial(nums, urlMap);
  const d = await ncmCall(ncmMod.song_url, { id: nums.join(','), br: 320000 });
  if (d && Array.isArray(d.data)) {
    d.data.forEach(item => {
      if (item && item.url) urlMap.set(item.id, { url: item.url, trial: !!item.freeTrialInfo });
    });
    if (urlMap.size > 0) return urlMap;
  }
  return await fetchUrlMapOfficial(nums, urlMap);
}
/* 官方批量换链（不依赖 NCM，一次请求搞定整页歌曲的 tag 判定） */
async function fetchUrlMapOfficial(nums, urlMap) {
  try {
    const data = await wyGet(
      'https://music.163.com/api/song/enhance/player/url' +
      '?ids=' + encodeURIComponent(JSON.stringify(nums)) + '&br=320000'
    );
    (data.data || []).forEach(d => { if (d.url) urlMap.set(d.id, { url: d.url, trial: false }); });
  } catch (e) { console.log('[官方] 换链失败:', e.message); }
  return urlMap;
}
function mapTrack(t) {
  const artists = t.artists || t.ar || [];
  const album = t.album || t.al || {};
  return {
    wyId: t.id, name: t.name,
    artist: artists.map(a => a.name).join(' / ') || '未知歌手',
    album: album.name || '',
    cover: (album.blurPicUrl || album.picUrl || '').replace(/^http:\/\//, 'https://'),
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
const searchCache = new Map();   // kw → { at, list }
async function wySearch(kw) {
  const c = searchCache.get(kw);
  if (c && Date.now() - c.at < 60 * 1000) return c.list;
  const [wySongs, vkList] = await Promise.all([wySearchRaw(kw), vkSearch(kw)]);
  const songs = wySongs.slice(0, 30);
  const urlMap = await fetchUrlMap(songs.map(s => s.id));
  const list = songs.map(t => {
    const m = mapTrack(t);
    const hit = urlMap.get(t.id);
    m.src = 'netease';
    m.locked = !hit;
    m.trial = !!(hit && hit.trial);
    m.tag = m.locked ? 'VIP' : (m.trial ? 'VIP·换源' : '完整');
    return m;
  });
  // 合并 QQ 结果（同歌名+歌手去重，插到前5条之后）
  const norm = s => String(s || '').toLowerCase().replace(/[\s()（）·,，.。\-—_「」『」"']/g, '');
  const seen = new Set(list.map(s => norm(s.name) + '|' + norm(s.artist)));
  const extra = [];
  for (const t of vkList) {
    const k = norm(t.name) + '|' + norm(t.artist);
    if (seen.has(k)) continue;
    seen.add(k);
    extra.push(t);
  }
  if (extra.length) list.splice(Math.min(5, list.length), 0, ...extra);
  if (searchCache.size > 30) searchCache.clear();
  searchCache.set(kw, { at: Date.now(), list });
  return list;
}
async function wyUrl(id, q = 'high') {
  let trialUrl = null;
  for (let round = 0; round < 2; round++) {
    if (!(await ncmAlive())) break;
    const d = await ncmCall(ncmMod.song_url, { id, br: 320000 });
    const item = d && d.data && d.data[0];
    if (item && item.url) {
      if (!item.freeTrialInfo) return item.url;
      trialUrl = item.url;
    }
    // NCM 只给试听 → 重新匿名注册换新票再试（匿名账号权限有波动，注册仅 1-2 秒）
    if (round === 0 && trialUrl) {
      console.log('[NCM] 拿到试听票，重新匿名注册重试…');
      ncmCookie = '';
      await initNCM();
    }
  }
  const full = await gdUrl(id, q);
  if (full) return full;
  if (trialUrl) return trialUrl;
  const any = await metingUrl(id);   // 最后兜底：试听 30s 也比 404 强（前端会标"⚠️试听片段"）
  return any;
}

/* ---------------- HTTP 服务 ---------------- */
function sendJSON(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

// MIME 表（够用就行）
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json'
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;

  // 全局 CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }

  try {
    /* ---- 搜索 ---- */
    if (p === '/debug') {
      if (u.searchParams.get('retry') === '1') {
        ncmCookie = '';
        await initNCM(true);
      }
      return sendJSON(res, {
        ncmLoaded: !!ncmMod,
        ncmCookie: ncmCookie ? ncmCookie.slice(0, 20) + '…(' + ncmCookie.length + ')' : '',
        ncmErr: ncmErr,
        memory: Math.round(process.memoryUsage().rss / 1048576) + 'MB',
        uptime: Math.round(process.uptime()) + 's'
      });
    }
    if (p === '/api/wy/search') {
      const kw = (u.searchParams.get('kw') || '').trim();
      if (!kw) return sendJSON(res, { error: '缺少关键词' }, 400);
      const list = await wySearch(kw);
      return sendJSON(res, u.searchParams.get('debug') === '1' ? { list, dbg: lastSearchErr } : { list });
    }
    /* ---- 换链 ---- */
    if (p === '/api/wy/url') {
      const id = u.searchParams.get('id');
      const src = u.searchParams.get('src') || 'netease';
      if (!id) { res.writeHead(400); return res.end('missing id'); }
      const url = src === 'tencent' ? await vkUrl(id) : await wyUrl(id, u.searchParams.get('q') || 'high');
      if (!url) { res.writeHead(404); return res.end(''); }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(url);
    }
    /* ---- 音频代理（流式转发 + 跟随重定向） ---- */
    if (p === '/api/wy/stream') {
      const target = u.searchParams.get('url');
      if (!target) { res.statusCode = 400; res.end('missing url'); return; }
      if (!/^https?:\/\//.test(target)) { res.statusCode = 400; res.end('bad url'); return; }
      const openUpstream = (urlStr, depth) => new Promise((resolve, reject) => {
        if (depth > 5) return reject(new Error('重定向过多'));
        let bu;
        try { bu = new URL(urlStr); } catch { return reject(new Error('URL 非法')); }
        const lib = bu.protocol === 'https:' ? require('https') : require('http');
        const req = lib.get(bu, {
          headers: { 'User-Agent': HEADERS['User-Agent'], 'Referer': HEADERS['Referer'] },
          timeout: 30000
        }, up => {
          const code = up.statusCode || 0;
          if (code >= 300 && code < 400 && up.headers.location && depth < 5) {
            up.resume();
            let next;
            try { next = new URL(up.headers.location, urlStr).toString(); } catch { return reject(new Error('重定向地址非法')); }
            resolve(openUpstream(next, depth + 1));
            return;
          }
          if (code >= 400) { up.resume(); return reject(new Error('上游 ' + code)); }
          resolve(up);
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('上游超时')));
      });
      try {
        const up = await openUpstream(target, 0);
        const ct = up.headers['content-type'] || 'audio/mpeg';
        res.setHeader('Content-Type', ct);
        res.setHeader('Cache-Control', 'no-cache');
        if (up.headers['content-length']) res.setHeader('Content-Length', up.headers['content-length']);
        res.statusCode = 200;
        if (req.method === 'HEAD') { up.destroy(); return res.end(); }
        let sent = 0;
        up.on('data', c => { sent += c.length; });
        up.on('error', e => { console.log('[stream] 中断', e.message, '已发', sent); try { res.destroy(); } catch { } });
        up.pipe(res);
        res.on('close', () => { if (sent) console.log('[stream] 完成', sent, 'bytes'); up.destroy(); });
      } catch (e) {
        console.log('[stream] 失败', e.message);
        if (!res.headersSent) { res.statusCode = 502; res.end('proxy error: ' + String(e.message || '').slice(0, 120)); }
        else { try { res.destroy(); } catch { } }
      }
      return;
    }

    /* ---- 静态文件 ---- */
    let rel = p === '/' ? '/index.html' : p;
    // 安全：禁止目录穿越
    rel = rel.replace(/^\/+/, '').replace(/\.\.\//g, '');
    const full = path.join(ROOT, rel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const ext = path.extname(full).toLowerCase();
      const type = MIME[ext] || 'application/octet-stream';
      const cache = ext === '.html' || ext === '.js' || ext === '.webmanifest' || ext === '.sw.js'
        ? 'no-cache' : 'public, max-age=86400';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
      return fs.createReadStream(full).pipe(res);
    }

    res.statusCode = 404; res.end('404');
  } catch (e) {
    console.log('[server] err:', e.message);
    if (!res.headersSent) sendJSON(res, { error: String(e.message || e) }, 502);
  }
});

function lanIps() {
  const nets = os.networkInterfaces();
  const out = [];
  Object.keys(nets).forEach(k => {
    (nets[k] || []).forEach(n => {
      if (n.family === 'IPv4' && !n.internal) out.push(n.address);
    });
  });
  return out;
}

server.listen(PORT, '0.0.0.0', async () => {
  console.log('=================================');
  console.log('  🎮 节奏核心 · 一体化服务器');
  console.log('  电脑打开: http://localhost:' + PORT + '/index.html');
  lanIps().forEach(ip => console.log('  手机打开: http://' + ip + ':' + PORT + '/index.html'));
  console.log('  （手机需与电脑连同一个 WiFi）');
  console.log('=================================');
  if (IS_WIN) exec('start "" "http://localhost:' + PORT + '/index.html"');
  await initNCM();
});

server.on('error', e => {
  console.error('[server] error:', e.message);
  process.exit(1);
});

process.on('SIGINT', () => {
  process.exit(0);
});
