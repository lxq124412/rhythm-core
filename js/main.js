/* =========================================================================
   main.js — 状态机 / 选曲 / 结算 / 存档
   ========================================================================= */
window.APP = window.APP || {};
(function (A) {
  'use strict';

  const LS_KEY = 'rhythmcore.best.v1';
  let diff = 0, curSong = -1;

  const $ = id => document.getElementById(id);

  /* ---------- 存档 ---------- */
  const store = {
    get() { try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch (e) { return {}; } },
    set(id, d, rec) {
      const s = this.get();
      s[id] = s[id] || {};
      if (!s[id][d] || rec.score > s[id][d].score) s[id][d] = rec;
      localStorage.setItem(LS_KEY, JSON.stringify(s));
      return s[id][d] === rec;
    }
  };

  /* ---------- 选曲列表 ---------- */
  function renderMenu() {
    const list = $('songList');
    const best = store.get();
    list.innerHTML = '';
    A.audio.songs.forEach((s, i) => {
      const rec = (best[s.id] || {})[diff];
      const el = document.createElement('div');
      el.className = 'song';
      el.innerHTML = `
        <h3>${s.title}</h3>
        <div class="meta"><span>BPM <b>${s.bpm}</b></span><span>难度 <b>${'★'.repeat(A.chart.DIFF[diff].star)}</b></span></div>
        <div class="best">${rec ? `<b>${rec.score.toLocaleString()}</b>${(rec.acc * 100).toFixed(1)}%` : '未挑战'}</div>
        ${rec ? `<div class="rank">${rec.rank} ${rec.full ? '· FC' : ''}</div>` : ''}`;
      el.addEventListener('click', () => startSong(i));
      list.appendChild(el);
    });
  }

  function show(screen) {
    document.querySelectorAll('.screen').forEach(x => x.classList.remove('on'));
    $(screen).classList.add('on');
  }

  /* ---------- 开始游戏 ---------- */
  async function startSong(idx) {
    const s = A.audio.songs[idx];
    $('bootTxt').textContent = `正在合成《${s.title}》……`;
    $('boot').classList.remove('gone');
    $('boot').style.opacity = 1;

    try {
      const rendered = await A.audio.renderSong(idx, p => {
        $('bootTxt').textContent = `正在合成《${s.title}》 ${Math.round(p * 100)}%`;
        if (p >= 1) $('bootTxt').textContent = '合成完成，正在进入游戏……';
      });
      console.log('[rhythm] 合成完成', s.title, '时长', rendered.duration.toFixed(1) + 's', '音符', rendered.chart.length);
      curSong = idx;
      A.game.hue = s.hue;
      A.game.start($('cv'), rendered, diff);
      $('songTitle').textContent = `${s.title} · ${A.chart.DIFF[diff].name}`;

      show('screen-play');
      console.log('[rhythm] 切换到游戏画面');
      A.game.resize();

      const ctx = A.audio.live();
      if (ctx.state === 'suspended') await ctx.resume();
      const startAt = ctx.currentTime + 3.0;
      A.game.beginAt(startAt);
      console.log('[rhythm] 游戏启动，开始时间', startAt.toFixed(2), '当前', ctx.currentTime.toFixed(2));

      const src = ctx.createBufferSource();
      src.buffer = rendered.buffer;
      src.connect(ctx.destination);
      src.start(startAt);
      A.game._src = src;

      A.game.onEnd = onEnd;
      console.log('[rhythm] 音频源已启动，游戏就绪');
    } catch (err) {
      console.error('[rhythm] 启动失败', err);
      $('bootTxt').textContent = '启动失败：' + err.message;
      setTimeout(() => { $('boot').classList.add('gone'); show('screen-menu'); }, 2200);
      return;
    }
    $('boot').style.opacity = '';
    $('boot').classList.add('gone');
  }

  /* ---------- 结算 ---------- */
  function onEnd(stats) {
    const s = A.audio.songs[curSong];
    const isNew = store.set(s.id, diff, {
      score: stats.score, acc: stats.acc, rank: stats.rank, full: stats.full
    });
    $('resRank').textContent = stats.rank;
    $('resSong').textContent = `${s.title} · ${A.chart.DIFF[diff].name}`;
    $('resScore').textContent = stats.score.toLocaleString();
    const [p, g, gd, m] = stats.counts;
    $('rPerfect').textContent = p;
    $('rGreat').textContent = g;
    $('rGood').textContent = gd;
    $('rMiss').textContent = m;
    const bestEl = $('resBest');
    if (isNew) {
      bestEl.textContent = '★ 新纪录！';
      bestEl.className = 'new';
    } else {
      bestEl.textContent = `历史最佳 ${store.get()[s.id][diff].score.toLocaleString()}`;
      bestEl.className = '';
    }
    setTimeout(() => show('screen-result'), 500);
  }

  /* ---------- 退出 / 重试 ---------- */
  function quit() {
    A.game.stop();
    if (A.game._src) { try { A.game._src.stop(); } catch (e) { } }
    onlineCur = null;
    renderMenu();
    show('screen-menu');
  }

  /* ---------- 在线曲库 ---------- */
  const DBG_KEY = 'rhythmcore.proxy.v1';
  let currentTab = 'local';
  let onlineList = [];

  function proxyBase() {
    // 同域一体化 server.js 跑起来就用相对路径；调试时可在 localStorage 里填别的地址
    const stored = localStorage.getItem(DBG_KEY);
    if (stored !== null && stored !== '') return stored.replace(/\/$/, '');
    return '';
  }

  function saveProxyUrl(url) {
    localStorage.setItem(DBG_KEY, url.replace(/\/$/, ''));
  }

  async function searchOnline(kw) {
    const base = proxyBase();
    const url = `${base}/api/wy/search?kw=${encodeURIComponent(kw)}&debug=1`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(45000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      onlineList = (d.list || []).map((t, i) => ({
        id: t.wyId, title: t.name || t.title,
        artist: t.artist || '未知',
        duration: t.dur || 0, locked: !!t.locked, tag: t.tag, rank: i + 1,
        src: t.src || 'netease'          // QQ 补充源的歌必须带着，换链时传给后端
      }));
      renderOnlineList();
    } catch (e) {
      const warm = /timeout|timed out|abort/i.test(e.message || '');
      $('onlineList').innerHTML = warm
        ? `<div class="empty">⏰ 免费服务器正在唤醒（休眠后首次访问需约 1 分钟）。<br><b>请等 30 秒后再搜一次</b>，之后就会飞快。</div>`
        : `<div class="empty">搜索失败：${e.message}。<br>确认听歌网站已在 ${base} 启动？</div>`;
      console.error('[online] search fail', e);
    }
  }

  function renderOnlineList() {
    const el = $('onlineList');
    if (!onlineList.length) {
      el.innerHTML = `<div class="hint">输入歌名或歌手，从你的听歌网站曲库加载</div>`;
      return;
    }
    el.innerHTML = onlineList.map(t => {
      const mins = Math.floor(t.duration / 60), sec = Math.floor(t.duration % 60);
      const durStr = mins ? `${mins}:${String(sec).padStart(2, '0')}` : '';
      return `<div class="online-song" data-id="${t.id}">
        <div class="rank">${t.rank}</div>
        <div class="info">
          <div class="title">${t.title}</div>
          <div class="artist">${t.artist}${durStr ? ` · ${durStr}` : ''}${t.tag ? ` <span class="vip">${t.tag}</span>` : ''}</div>
        </div>
      </div>`;
    }).join('');
    el.querySelectorAll('.online-song').forEach(e => {
      e.addEventListener('click', () => startOnlineSong(onlineList.find(x => String(x.id) === e.dataset.id)));
    });
  }

  async function startOnlineSong(track) {
    const base = proxyBase();
    $('bootTxt').textContent = `加载《${track.title}》...`;
    $('boot').classList.remove('gone');
    $('boot').style.opacity = 1;

    try {
      // 1) 从听歌网站拿播放链接（QQ 补充源的歌必须带 src=tencent，否则 ID 会被当成网易云 ID 处理）
      const src = track.src || 'netease';
      const urlResp = await fetch(`${base}/api/wy/url?id=${track.id}&src=${src}`, { signal: AbortSignal.timeout(60000) });
      if (!urlResp.ok) throw new Error(`链接获取失败 ${urlResp.status}`);
      const realUrl = (await urlResp.text()).trim();
      if (!realUrl) throw new Error('这首歌可能是 VIP 锁定，拿不到播放链接');
      console.log('[online] 拿到播放链接', realUrl.slice(0, 60) + '...');

      // 2) 拉音频：优先直连网易云 CDN（该 CDN 返回 ACAO:*，可跨域；
      //    和听歌网站一样直接从国内 CDN 下载，不经过美国服务器，快很多）
      const proxyUrl = `${base}/api/wy/stream?url=${encodeURIComponent(realUrl)}`;
      $('bootTxt').textContent = `连接音频源（${track.title.slice(0, 12)}）...`;
      let audioResp;
      try {
        audioResp = await fetch(realUrl, { signal: AbortSignal.timeout(90000) });
        if (!audioResp.ok) throw new Error('状态 ' + audioResp.status);
        console.log('[online] CDN 直连成功');
      } catch (e) {
        console.warn('[online] 直连失败，改走代理：', e.message);
        audioResp = await fetch(proxyUrl, { signal: AbortSignal.timeout(240000) });
        if (!audioResp.ok) throw new Error(`音频拉取失败 ${audioResp.status}`);
      }
      const total = Number(audioResp.headers.get('Content-Length') || 0);
      let blob;
      if (audioResp.body && total > 0) {
        const reader = audioResp.body.getReader();
        const chunks = [];
        let got = 0, lastPct = -1;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          got += value.length;
          const pct = Math.min(99, Math.floor(got / total * 100));
          if (pct !== lastPct) {
            lastPct = pct;
            const mb = n => (n / 1048576).toFixed(1);
            $('bootTxt').textContent = `下载音频 ${pct}%（${mb(got)}/${mb(total)}MB）`;
          }
        }
        blob = new Blob(chunks, { type: 'audio/mpeg' });
      } else {
        blob = await audioResp.blob();
      }
      console.log('[online] 音频大小', (blob.size / 1048576).toFixed(2) + 'MB');

      // 3) 解码
      $('bootTxt').textContent = '解码音频...';
      const ab = await blob.arrayBuffer();
      const ctx = A.audio.live();
      const audioBuffer = await ctx.decodeAudioData(ab.slice(0));
      console.log('[online] 解码完成', audioBuffer.duration.toFixed(1) + 's');

      // 4) 节拍分析
      $('bootTxt').textContent = '分析节拍...';
      const analyzed = A.onsets.analyze(audioBuffer, diff);
      console.log('[online] 生成谱面音符', analyzed.notes.length, '· BPM', analyzed.bpm);

      // 5) 用原始音频播放（不是 renderSong 合成的那种）
      await startWithBuffer(track, audioBuffer, analyzed.notes, analyzed.bpm, analyzed.phase);
    } catch (err) {
      console.error('[online] 启动失败', err);
      let msg = err.message;
      if ((track.tag || '').includes('QQ')) msg = 'QQ 源歌曲暂不可用（免费接口拿不到版权音频），换个网易云源的歌玩吧';
      $('bootTxt').textContent = '启动失败：' + msg;
      setTimeout(() => { $('boot').style.opacity = ''; $('boot').classList.add('gone'); }, 2000);
    }
  }

  /* 用外部 AudioBuffer 启动游戏（不走 renderSong 合成流程） */
  async function startWithBuffer(track, audioBuffer, rawChart, bpm, phase) {
    curSong = -1;                            // 内置曲目的 curSong 是 index，-1 表示在线
    onlineCur = track;
    // 试听检测：总长不足 65 秒，或明显短于标称时长 → 版权限制只给了片段
    const isShort = audioBuffer.duration < 65;
    const shorterThanMeta = track.duration && audioBuffer.duration < track.duration * 0.75;
    let trialTag = '';
    if (isShort || shorterThanMeta) {
      trialTag = ' · ⚠️仅试听';
      console.warn('[online] 试听片段:', audioBuffer.duration.toFixed(0) + 's / 标称 ' + (track.duration || '未知') + 's');
    }
    // chart 传原始谱面，由 A.game.start 统一 build 一次（避免二次网格化再次挪动音符）
    const rendered = { buffer: audioBuffer, chart: rawChart, duration: audioBuffer.duration, bpm: bpm || 120, phase: phase || 0 };

    const s = { title: track.title + trialTag, hue: ['#ff6a3c', '#ffcf5c'], bpm: bpm || 120 };
    A.game.hue = s.hue;
    A.game.start($('cv'), rendered, diff);
    console.log('[online] 难度后音符', A.game.notes.length);
    $('songTitle').textContent = `${track.title}${trialTag} · ${track.artist}`;

    show('screen-play');
    console.log('[rhythm] 切换到游戏画面');
    A.game.resize();

    const ctx = A.audio.live();
    if (ctx.state === 'suspended') await ctx.resume();
    const startAt = ctx.currentTime + 3.0;
    A.game.beginAt(startAt);
    console.log('[rhythm] 在线曲游戏启动', '音符', A.game.notes.length);

    const src = ctx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(ctx.destination);
    src.start(startAt);
    A.game._src = src;

    A.game.onEnd = (stats) => onEndOnline(stats, track);
    $('boot').style.opacity = '';
    $('boot').classList.add('gone');
  }

  let onlineCur = null;
  function onEndOnline(stats, track) {
    $('resRank').textContent = stats.rank;
    $('resSong').textContent = `${track.title} · 在线曲库`;
    $('resScore').textContent = stats.score.toLocaleString();
    const [p, g, gd, m] = stats.counts;
    $('rPerfect').textContent = p;
    $('rGreat').textContent = g;
    $('rGood').textContent = gd;
    $('rMiss').textContent = m;
    $('resBest').textContent = `音符 ${A.game.notes.length} · 准确率 ${(stats.acc * 100).toFixed(1)}%`;
    $('resBest').className = '';
    setTimeout(() => show('screen-result'), 500);
  }

  /* ---------- 初始化 ---------- */
  function init() {
    // 标签切换
    document.querySelectorAll('#tabs .tab').forEach(b => {
      b.addEventListener('click', () => {
        currentTab = b.dataset.tab;
        document.querySelectorAll('#tabs .tab').forEach(x => x.classList.toggle('on', x === b));
        $('songList').style.display = currentTab === 'local' ? '' : 'none';
        $('onlinePanel').style.display = currentTab === 'online' ? '' : 'none';
      });
    });

    // 搜索框
    $('searchBtn').addEventListener('click', () => {
      const kw = $('searchInput').value.trim();
      if (kw) searchOnline(kw);
    });
    $('searchInput').addEventListener('keydown', e => {
      if (e.key === 'Enter' && $('searchInput').value.trim()) searchOnline($('searchInput').value.trim());
    });

    // 代理地址
    $('proxyUrl').value = proxyBase();
    $('proxyUrl').addEventListener('change', () => saveProxyUrl($('proxyUrl').value));

    // 难度切换
    document.querySelectorAll('#diffRow button').forEach(b => {
      b.addEventListener('click', () => {
        diff = +b.dataset.d;
        document.querySelectorAll('#diffRow button').forEach(x => {
          x.classList.toggle('on', x === b);
          x.classList.toggle('hard', x === b && diff >= 2);
        });
        renderMenu();
      });
    });
    $('btnQuit').addEventListener('click', quit);
    $('btnBack').addEventListener('click', quit);
    $('btnRetry').addEventListener('click', () => {
      if (onlineCur) startOnlineSong(onlineCur);
      else startSong(curSong);
    });

    window.addEventListener('resize', () => {
      if (A.game.running) A.game.resize();
    });

    renderMenu();

    // 旧版 Service Worker 会用 cache-first 缓存 /api/ 换链结果，
    // 导致 VIP 歌永远只拿到旧的 30s 试听 URL。这里主动注销并清空缓存。
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations()
        .then(rs => rs.forEach(r => r.unregister()))
        .catch(() => { });
    }
    if (window.caches) {
      caches.keys()
        .then(ks => Promise.all(ks.map(k => caches.delete(k))))
        .catch(() => { });
    }

    setTimeout(() => $('boot').classList.add('gone'), 400);
  }

  window.addEventListener('DOMContentLoaded', init);
})(window.APP);
