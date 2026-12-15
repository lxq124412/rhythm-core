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

/* ---------------- 本地 NCM 换链服务 ---------------- */
const NCM_BASE = process.env.NCM_BASE || 'http://127.0.0.1:3000';
let ncmStarting = null, ncmChild = null;
let ncmFailUntil = 0;   // NCM 启动失败后的退避期：期间不再尝试拉起（防止每请求卡 20s）

/* NCM 位置：Docker 里装在 /app/node_modules，本地复用 001-song 的 */
function findNcmApp() {
  const candidates = [
    path.join(__dirname, 'node_modules', 'NeteaseCloudMusicApi', 'app.js'),
    path.resolve(__dirname, '..', '001-song', 'node_modules', 'NeteaseCloudMusicApi', 'app.js')
  ];
  return candidates.find(p => fs.existsSync(p)) || null;
}

async function ncmAlive() {
  try {
    const r = await fetch(NCM_BASE + '/search?keywords=a&limit=1', { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

async function ensureNCM() {
  if (process.env.NO_NCM === '1') return false;
  if (await ncmAlive()) return true;
  if (Date.now() < ncmFailUntil) return false;    // 退避期内直接放弃
  if (ncmStarting) return ncmStarting;
  const NCM_APP = findNcmApp();
  if (!NCM_APP) {
    console.log('[NCM] 未找到 NeteaseCloudMusicApi，VIP 歌将走公共音源');
    return false;
  }
  ncmStarting = (async () => {
    console.log('[NCM] 正在启动 VIP 换链服务…');
    const child = spawn(process.execPath, [NCM_APP], {
      cwd: path.dirname(NCM_APP), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { const s = String(d).trim(); if (s) console.log('[NCM] ' + s.slice(0, 160)); });
    child.stderr.on('data', d => { const s = String(d).trim(); if (s) console.log('[NCM!] ' + s.slice(0, 160)); });
    child.on('exit', c => {
      console.log('[NCM] 进程退出 code=' + c);
      ncmStarting = null;
      ncmFailUntil = Date.now() + 90 * 1000;      // 崩溃后退避 90 秒
    });
    ncmChild = child;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 500));
      if (await ncmAlive()) { console.log('[NCM] ✅ 已就绪 127.0.0.1:3000'); return true; }
    }
    console.log('[NCM] ❌ 启动超时，部分 VIP 歌可能无法播放');
    ncmStarting = null;
    ncmFailUntil = Date.now() + 90 * 1000;
    return false;
  })();
  return ncmStarting;
}

/* 请求最多等 NCM ms 毫秒，超时即放弃（走官方/公共源），绝不拖慢接口 */
function ncmReady(ms) {
  return Promise.race([ensureNCM(), new Promise(r => setTimeout(() => r(false), ms))]);
}

/* ---------------- VIP 换链第三方音源 ---------------- */
const METING_BASES = [
  'https://api.injahow.cn/meting',
  'https://api.i-meto.com/meting',
  'https://m7.nn.ci/meting'
];
const GDS_BASE = 'https://music-api.gdstudio.xyz/api.php';
const gdCache = new Map();
const GD_TTL = 8 * 60 * 1000;
const MIN_FULL_BYTES = 900 * 1024;   // 30s 试听约 0.5MB，≥900KB 才算整曲

async function probeSize(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    const len = Number(r.headers.get('content-length') || 0);
    if (len > 0) return len;
  } catch { }
  try {
    const r2 = await fetch(url, { headers: { Range: 'bytes=0-1' }, signal: AbortSignal.timeout(8000) });
    const cr = r2.headers.get('content-range');
    if (cr && cr.includes('/')) return Number(cr.split('/')[1] || 0);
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

  let best = null;
  for (const u of candidates) {
    const size = await probeSize(u);
    if (size >= MIN_FULL_BYTES) { best = u; break; }
  }
  if (best) gdCache.set(key, { url: best, at: Date.now() });
  else gdCache.delete(key);
  return best;
}

/* 酷狗同名换源：网易云版权严的歌（NCM 匿名只给试听），用歌名去酷狗找免费整曲 */
async function songMeta(id) {
  try {
    if (await ncmAlive()) {
      const r = await fetch(NCM_BASE + '/song/detail?ids=' + id, { signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const d = await r.json();
        const s = d.songs && d.songs[0];
        if (s) return { name: s.name, artist: (s.ar || []).map(a => a.name).join('/') };
      }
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
  // 先 1.5s 快探 NCM 是否响应，僵死就直接走官方批量（绝不干等超时）
  if (!(await ncmAlive())) return await fetchUrlMapOfficial(nums, urlMap);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(NCM_BASE + '/song/url?id=' + nums.join(','), { signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const d = await r.json();
        (d.data || []).forEach(item => {
          if (item && item.url) urlMap.set(item.id, { url: item.url, trial: !!item.freeTrialInfo });
        });
        if (urlMap.size > 0) return urlMap;
        break;
      }
      break;
    } catch (e) {
      if (attempt === 0) {
        console.log('[NCM] 批量换链失败，退避并走官方:', e.message);
        ncmFailUntil = Date.now() + 90 * 1000;
        return await fetchUrlMapOfficial(nums, urlMap);
      }
      console.log('[NCM] 不可用:', e.message);
    }
  }
  return urlMap;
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
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (!(await ncmAlive())) break;   // NCM 僵死/退避期 → 直接走公共音源，不干等
      const r = await fetch(NCM_BASE + '/song/url?id=' + id, { signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const d = await r.json();
        const item = d.data && d.data[0];
        if (item && item.url) {
          if (!item.freeTrialInfo) return item.url;
          trialUrl = item.url;
        }
        break;
      }
      break;
    } catch (e) {
      if (attempt === 0) { await ncmReady(6000); continue; }
      console.log('[NCM] 换链不可用:', e.message);
    }
  }
  const full = await gdUrl(id, q);
  if (full) return full;
  // 网易云系拿不到整曲 → 酷狗同名换源（很多"版权严"的歌酷狗有免费整曲）
  const meta = await songMeta(id);
  if (meta) {
    const alt = await kugouUrl(meta.name, meta.artist);
    if (alt) {
      console.log('[酷狗] 同名整曲命中:', meta.name);
      gdCache.set(String(id) + '@full', { url: alt, at: Date.now() });
      return alt;
    }
  }
  if (trialUrl) return trialUrl;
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
    /* ---- 音频代理 ---- */
    if (p === '/api/wy/stream') {
      const target = u.searchParams.get('url');
      if (!target) { res.statusCode = 400; res.end('missing url'); return; }
      if (!/^https?:\/\//.test(target)) { res.statusCode = 400; res.end('bad url'); return; }
      try {
        console.log('[stream] fetching', target.slice(0, 80));
        const bu = new URL(target);
        const lib = bu.protocol === 'https:' ? require('https') : require('http');
        const buf = await new Promise((resolve, reject) => {
          const chunks = [];
          const req = lib.get(bu, {
            headers: { 'User-Agent': HEADERS['User-Agent'], 'Referer': HEADERS['Referer'] },
            timeout: 60000
          }, (upstream) => {
            console.log('[stream] upstream status', upstream.statusCode, 'ct', upstream.headers['content-type'], 'cl', upstream.headers['content-length']);
            if (!upstream.statusCode || upstream.statusCode >= 400) {
              req.destroy();
              reject(new Error('upstream ' + upstream.statusCode));
              return;
            }
            upstream.on('data', chunk => chunks.push(chunk));
            upstream.on('end', () => resolve(Buffer.concat(chunks)));
            upstream.on('error', reject);
          });
          req.on('error', reject);
          req.on('timeout', () => { req.destroy(new Error('timeout')); });
        });
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Content-Length', buf.length);
        res.statusCode = 200;
        res.end(buf);
        console.log('[stream] sent', buf.length, 'bytes');
      } catch (e) {
        console.log('[stream] catch', e.message);
        if (!res.headersSent) { res.statusCode = 502; res.end('proxy error: ' + String(e.message || '').slice(0, 120)); }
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
  await ensureNCM();
});

server.on('error', e => {
  console.error('[server] error:', e.message);
  process.exit(1);
});

process.on('SIGINT', () => {
  try { if (ncmChild) ncmChild.kill(); } catch {}
  process.exit(0);
});
