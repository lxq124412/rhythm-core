/* =========================================================================
   audio.js — 程序合成音乐引擎
   整曲用 OfflineAudioContext 离线渲染成 AudioBuffer，节奏绝对稳定。
   编曲数据同时导出谱面音符（chart），实现"音乐与谱面同源、卡点绝对精准"。
   ========================================================================= */
window.APP = window.APP || {};
(function (A) {
  'use strict';

  const SR = 44100;
  const midiF = m => 440 * Math.pow(2, (m - 69) / 12);

  /* ---------------- 合成器（写入 OfflineAudioContext） ---------------- */

  function kick(ctx, out, t, g) {
    const o = ctx.createOscillator(), gn = ctx.createGain();
    o.frequency.setValueAtTime(160, t);
    o.frequency.exponentialRampToValueAtTime(46, t + 0.11);
    gn.gain.setValueAtTime(g * 1.15, t);
    gn.gain.exponentialRampToValueAtTime(0.001, t + 0.26);
    o.connect(gn).connect(out);
    o.start(t); o.stop(t + 0.3);
    // 击打瞬态
    const n = noiseSrc(ctx), ng = ctx.createGain(), hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 900;
    ng.gain.setValueAtTime(g * 0.5, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.02);
    n.connect(hp).connect(ng).connect(out); n.start(t); n.stop(t + 0.04);
  }

  function snare(ctx, out, t, g) {
    const n = noiseSrc(ctx), bp = ctx.createBiquadFilter(), gn = ctx.createGain();
    bp.type = 'bandpass'; bp.frequency.value = 1900; bp.Q.value = 0.9;
    gn.gain.setValueAtTime(g * 0.9, t);
    gn.gain.exponentialRampToValueAtTime(0.001, t + 0.17);
    n.connect(bp).connect(gn).connect(out); n.start(t); n.stop(t + 0.2);
    const o = ctx.createOscillator(), og = ctx.createGain();
    o.frequency.setValueAtTime(210, t);
    og.gain.setValueAtTime(g * 0.55, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
    o.connect(og).connect(out); o.start(t); o.stop(t + 0.1);
  }

  function clap(ctx, out, t, g) {
    [0, 0.012, 0.026].forEach((d, i) => {
      const n = noiseSrc(ctx), bp = ctx.createBiquadFilter(), gn = ctx.createGain();
      bp.type = 'bandpass'; bp.frequency.value = 1300; bp.Q.value = 1.6;
      gn.gain.setValueAtTime(g * (i === 2 ? 0.9 : 0.5), t + d);
      gn.gain.exponentialRampToValueAtTime(0.001, t + d + 0.12);
      n.connect(bp).connect(gn).connect(out); n.start(t + d); n.stop(t + d + 0.15);
    });
  }

  function hat(ctx, out, t, g, open) {
    const dur = open ? 0.22 : 0.045;
    const n = noiseSrc(ctx), hp = ctx.createBiquadFilter(), gn = ctx.createGain();
    hp.type = 'highpass'; hp.frequency.value = 8200;
    gn.gain.setValueAtTime(g * 0.42, t);
    gn.gain.exponentialRampToValueAtTime(0.001, t + dur);
    n.connect(hp).connect(gn).connect(out); n.start(t); n.stop(t + dur + 0.02);
  }

  function bass(ctx, out, t, freq, dur, g) {
    const o = ctx.createOscillator(), gn = ctx.createGain(), lp = ctx.createBiquadFilter();
    o.type = 'sawtooth'; o.frequency.value = freq;
    lp.type = 'lowpass'; lp.Q.value = 6;
    lp.frequency.setValueAtTime(1100, t);
    lp.frequency.exponentialRampToValueAtTime(220, t + Math.min(dur, 0.24));
    gn.gain.setValueAtTime(0, t);
    gn.gain.linearRampToValueAtTime(g * 0.72, t + 0.008);
    gn.gain.setValueAtTime(g * 0.6, t + dur * 0.7);
    gn.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(lp).connect(gn).connect(out);
    o.start(t); o.stop(t + dur + 0.05);
    // 副八度增加厚度
    const o2 = ctx.createOscillator(), g2 = ctx.createGain();
    o2.type = 'square'; o2.frequency.value = freq / 2;
    g2.gain.setValueAtTime(g * 0.3, t);
    g2.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o2.connect(g2).connect(out); o2.start(t); o2.stop(t + dur + 0.05);
  }

  function pad(ctx, out, t, freqs, dur, g) {
    freqs.forEach(f => {
      [0, 6].forEach(det => {
        const o = ctx.createOscillator(), gn = ctx.createGain(), lp = ctx.createBiquadFilter();
        o.type = 'sawtooth'; o.frequency.value = f; o.detune.value = det;
        lp.type = 'lowpass'; lp.frequency.value = 1500;
        gn.gain.setValueAtTime(0, t);
        gn.gain.linearRampToValueAtTime(g * 0.16, t + 0.4);
        gn.gain.setValueAtTime(g * 0.14, t + dur * 0.8);
        gn.gain.exponentialRampToValueAtTime(0.001, t + dur);
        o.connect(lp).connect(gn).connect(out);
        o.start(t); o.stop(t + dur + 0.1);
      });
    });
  }

  function lead(ctx, out, t, freq, dur, g, delay) {
    const o = ctx.createOscillator(), gn = ctx.createGain(), lp = ctx.createBiquadFilter();
    o.type = 'sawtooth'; o.frequency.value = freq;
    lp.type = 'lowpass'; lp.Q.value = 2.5;
    lp.frequency.setValueAtTime(freq * 6, t);
    lp.frequency.exponentialRampToValueAtTime(freq * 1.6, t + dur * 0.85);
    gn.gain.setValueAtTime(0, t);
    gn.gain.linearRampToValueAtTime(g * 0.5, t + 0.015);
    gn.gain.setValueAtTime(g * 0.42, t + dur * 0.72);
    gn.gain.exponentialRampToValueAtTime(0.001, t + dur + 0.06);
    o.connect(lp).connect(gn);
    gn.connect(out);
    if (delay) gn.connect(delay.input);
    o.start(t); o.stop(t + dur + 0.1);
  }

  function riser(ctx, out, t, dur, g) {
    const n = noiseSrc(ctx), bp = ctx.createBiquadFilter(), gn = ctx.createGain();
    bp.type = 'bandpass'; bp.Q.value = 1.2;
    bp.frequency.setValueAtTime(300, t);
    bp.frequency.exponentialRampToValueAtTime(6400, t + dur);
    gn.gain.setValueAtTime(0.001, t);
    gn.gain.exponentialRampToValueAtTime(g * 0.5, t + dur * 0.92);
    gn.gain.exponentialRampToValueAtTime(0.001, t + dur);
    n.connect(bp).connect(gn).connect(out); n.start(t); n.stop(t + dur + 0.05);
  }

  function crash(ctx, out, t, g) {
    const n = noiseSrc(ctx), hp = ctx.createBiquadFilter(), gn = ctx.createGain();
    hp.type = 'highpass'; hp.frequency.value = 5200;
    gn.gain.setValueAtTime(g * 0.5, t);
    gn.gain.exponentialRampToValueAtTime(0.001, t + 1.3);
    n.connect(hp).connect(gn).connect(out); n.start(t); n.stop(t + 1.35);
  }

  const noiseBufMap = new WeakMap();
  function noiseBuffer(ctx) {
    let buf = noiseBufMap.get(ctx);
    if (!buf) {
      const len = Math.ceil(ctx.sampleRate * 1.2);
      buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      noiseBufMap.set(ctx, buf);
    }
    return buf;
  }
  function noiseSrc(ctx) {
    const s = ctx.createBufferSource();
    s.buffer = noiseBuffer(ctx);
    s.loop = true;
    s.playbackRate.value = 0.9 + Math.random() * 0.2;
    return s;
  }

  /* feedback delay 总线（给 lead 用） */
  function makeDelay(ctx, time, fb, mix) {
    const input = ctx.createGain();
    const dl = ctx.createDelay(1); dl.delayTime.value = time;
    const g = ctx.createGain(); g.gain.value = fb;
    const wet = ctx.createGain(); wet.gain.value = mix;
    input.connect(dl); dl.connect(g); g.connect(dl);
    dl.connect(wet); wet.connect(ctx.destination);
    return { input };
  }

  /* ---------------- 编曲数据 → 事件列表 + 谱面 ---------------- */
  // 事件: {t, kind, freq?, dur?, g?}   谱面: {t, lane, hold}
  // 和弦（MIDI 根音）进行
  const PROG_AM = [57, 53, 60, 55];        // Am F C G
  const PROG_DOR = [57, 65, 63, 60];       // Am F Em C（偏 dorian，更暗）
  const PENTA = [0, 3, 5, 7, 10];          // 小调五声音阶

  /* lead 旋律：以 8 分音符为网格的 [格, midi, 长度格] 列表，2 小节一个动机 */
  function motifA(base) {  // 明亮上行的 house 动机
    const B = base + 12;
    return [
      [0, B + 4, 1], [2, B + 0, 1], [4, B - 3, 1], [6, B + 0, 1], [7, B + 2, 1],
      [8, B + 4, 2], [12, B + 0, 1], [14, B + 2, 2],
      [16, B + 7, 1], [18, B + 4, 1], [20, B + 2, 1], [21, B + 0, 1], [22, B + 2, 1],
      [24, B + 4, 3], [28, B - 3, 1], [30, B, 2]
    ];
  }
  function motifB(base) {  // 下行回答句
    const B = base + 12;
    return [
      [0, B + 7, 1], [2, B + 4, 1], [4, B + 5, 2], [8, B + 4, 1], [10, B + 2, 1],
      [12, B, 4],
      [16, B + 2, 1], [18, B + 4, 1], [20, B + 2, 2], [24, B, 1], [26, B - 3, 1],
      [28, B, 4]
    ];
  }

  /* 一首曲子的编曲主函数 */
  function arrangeSong(cfg) {
    const beat = 60 / cfg.bpm;                 // 一拍秒数
    const grid8 = beat / 2;                    // 8 分音符
    const bar = beat * 4;                      // 一小节
    const ev = [], chart = [];
    const prog = cfg.prog, N = cfg.bars;

    // 段落规划：intro 4 → verse 8 → build 4 → drop 8 → [break 4 → drop 8]×n → outro 4
    const SECT = [];
    let s = 0;
    const push = (name, n) => { SECT.push({ name, from: s, to: s + n }); s += n; };
    push('intro', 4); push('verse', 8); push('build', 4); push('drop', 8);
    while (N - s > 4) {
      const remain = N - s - 4;                // 末尾保留 outro
      if (remain >= 12) { push('break', 4); push('drop', 8); }
      else if (remain >= 8) push('drop', 8);
      else push('break', 4);
    }
    push('outro', 4);
    const sectAt = b => SECT.find(x => b >= x.from && b < x.to).name;

    const base = cfg.key;
    const motifs = [motifA(base), motifB(base)];

    for (let b = 0; b < N; b++) {
      const sect = sectAt(b);
      const t0 = b * bar;
      const chordRoot = prog[b % prog.length];
      const chord = [0, 3, 7].map(iv => midiF(chordRoot + 12 + iv));  // 小三和弦

      /* --- pad：除 build 外都铺底 --- */
      if (sect !== 'build')
        ev.push({ t: t0, kind: 'pad', freqs: chord, dur: bar * 0.98,
          g: sect === 'intro' || sect === 'break' ? 1.0 : 0.6 });

      /* --- 鼓组 --- */
      for (let q = 0; q < 4; q++) {          // 每拍
        const tq = t0 + q * beat;
        if (sect === 'verse' || sect === 'drop' || sect === 'outro') {
          if (sect !== 'outro' || q % 2 === 0) ev.push({ t: tq, kind: 'kick', g: 1.0 });
        }
        if ((sect === 'verse' || sect === 'drop') && (q === 1 || q === 3))
          ev.push({ t: tq, kind: sect === 'drop' ? 'clap' : 'snare', g: 0.8 });
        // hat：verse 反拍，drop 16 分
        if (sect === 'verse' || sect === 'intro') {
          if (q >= 1 || sect === 'verse') ev.push({ t: tq + grid8, kind: 'hat', g: 0.8 });
        } else if (sect === 'drop') {
          ev.push({ t: tq + grid8, kind: 'hat', g: 0.7, open: q === 3 });
          if (q === 3) { /* 反拍开镲已含 */ }
        }
      }
      // drop 加 16 分闭镲
      if (sect === 'drop') {
        for (let k = 0; k < 16; k += 2)
          if (k % 4 !== 2) ev.push({ t: t0 + k * grid8, kind: 'hat', g: 0.4 });
      }
      // 每段最后一小节 fill
      const isFillBar = SECT.some(x => x.to === b + 1) && sect !== 'intro' && sect !== 'outro';
      if (isFillBar) {
        for (let k = 8; k < 16; k++)
          ev.push({ t: t0 + k * grid8, kind: 'snare', g: 0.35 + (k - 8) * 0.08 });
      }
      if (isFillBar && (sect === 'build')) ev.push({ t: t0, kind: 'riser', dur: bar, g: 0.5 });
      if (SECT.find(x => x.from === b && x.name === 'drop'))
        ev.push({ t: t0, kind: 'crash', g: 0.9 });

      /* --- bass --- */
      if (sect === 'verse' || sect === 'drop') {
        for (let k = 0; k < 8; k++) {
          if (sect === 'drop' || k % 2 === 1) {       // drop 走八分，verse 走反拍
            ev.push({
              t: t0 + k * grid8, kind: 'bass',
              freq: midiF(chordRoot - 12), dur: grid8 * 0.9, g: sect === 'drop' ? 1 : 0.8
            });
          }
        }
      }

      /* --- lead 旋律（drop 段）→ 同源谱面 --- */
      if (sect === 'drop') {
        const m = motifs[Math.floor(b / 2) % 2];
        const offsetBar = b % 2;
        m.forEach(([g0, midi, durG]) => {
          if (offsetBar === 1 && g0 < 16) return;    // 第二小节只放后半句
          const gpos = offsetBar === 0 ? g0 : g0 - 16;
          if (gpos < 0) return;
          const t = t0 + gpos * grid8;
          const dur = durG * grid8;
          ev.push({ t, kind: 'lead', freq: midiF(midi), dur: Math.max(dur, grid8 * 0.9), g: 1.0 });
          chart.push({ t, lane: laneOf(midi), hold: durG >= 3 ? dur : 0 });
        });
      }

      /* --- verse 段：kick/clap 也进谱面，保证有得打 --- */
      if (sect === 'verse' || sect === 'break') {
        for (let q = 0; q < 4; q++) {
          const tq = t0 + q * beat;
          if (sect === 'verse' && (q === 0 || q === 2))
            chart.push({ t: tq, lane: laneOf(chordRoot + q), hold: 0 });
          if (sect === 'break' && q === 3)
            chart.push({ t: tq, lane: laneOf(chordRoot + 7), hold: beat * 1.2 });
        }
      }
      // build 段 snare roll 后半段进谱面（狂热难度素材）
      if (sect === 'build') {
        for (let k = 8; k < 16; k += 2)
          chart.push({ t: t0 + k * grid8, lane: (k - 8) % 4, hold: 0 });
      }
    }

    // drop 段开头给一个和弦重拍谱面点
    SECT.filter(x => x.name === 'drop').forEach(x => {
      chart.push({ t: x.from * bar, lane: 1, hold: 0 });
      chart.push({ t: x.from * bar, lane: 2, hold: 0 });
    });

    return { ev, chart, duration: N * bar + 2.2, beat, bar };
  }

  /* 音高 → 轨道：五声相对音高映射 0..3 */
  function laneOf(midi) {
    const r = ((midi % 12) + 12) % 12;
    if (r <= 2) return 0;
    if (r <= 5) return 1;
    if (r <= 8) return 2;
    return 3;
  }

  /* ---------------- 三首曲子配置 ---------------- */
  A.audio = {};
  const SONGS = [
    {
      id: 'neon', title: '霓虹脉冲', sub: 'NEON PULSE', bpm: 128, bars: 44,
      key: 57, prog: PROG_AM, lv: [3, 5, 8], hue: ['#7b5fff', '#31e6c8']
    },
    {
      id: 'drive', title: '午夜疾驰', sub: 'MIDNIGHT DRIVE', bpm: 142, bars: 48,
      key: 55, prog: PROG_DOR, lv: [5, 7, 9], hue: ['#ff6a3c', '#ffcf5c']
    },
    {
      id: 'storm', title: '机械狂潮', sub: 'MACHINE STORM', bpm: 170, bars: 56,
      key: 52, prog: PROG_AM, lv: [7, 9, 12], hue: ['#ff4060', '#b06aff']
    }
  ];

  /* ---------------- 渲染：编曲数据 → AudioBuffer ---------------- */
  let ctxLazy = null;
  function liveCtx() {
    if (!ctxLazy) ctxLazy = new (window.AudioContext || window.webkitAudioContext)();
    return ctxLazy;
  }
  A.audio.live = liveCtx;

  const cache = {};
  A.audio.songs = SONGS;

  /* IndexedDB 缓存 AudioBuffer——避免每次打开都重合成 */
  const DB_KEY = 'rhythmcore.audiobuf.v2';   // v2: 缓存带 bpm 字段
  async function loadCacheFromIdxdb(id) {
    try {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open(DB_KEY);
        r.onupgradeneeded = () => r.result.createObjectStore('buf');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const item = await new Promise((res, rej) => {
        const tx = db.transaction('buf', 'readonly').objectStore('buf').get(id);
        tx.onsuccess = () => res(tx.result);
        tx.onerror = () => rej(tx.error);
      });
      if (!item) return null;
      // 把 Float32Array samples 还原成 AudioBuffer
      const live = liveCtx();
      const buf = live.createBuffer(item.channels, item.length, item.sampleRate);
      for (let c = 0; c < item.channels; c++)
        buf.copyToChannel(new Float32Array(item.channelData[c]), c);
      return { buffer: buf, chart: item.chart, duration: item.duration, bpm: item.bpm };
    } catch (e) { return null; }
  }
  async function saveCacheToIdxdb(id, rendered) {
    try {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open(DB_KEY);
        r.onupgradeneeded = () => r.result.createObjectStore('buf');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const channels = rendered.buffer.numberOfChannels;
      const channelData = [];
      for (let c = 0; c < channels; c++) channelData.push([...rendered.buffer.getChannelData(c)]);
      await new Promise((res, rej) => {
        const tx = db.transaction('buf', 'readwrite').objectStore('buf').put({
          channels, length: rendered.buffer.length, sampleRate: rendered.buffer.sampleRate,
          channelData, chart: rendered.chart, duration: rendered.duration, bpm: rendered.bpm
        }, id);
        tx.onsuccess = () => res();
        tx.onerror = () => rej(tx.error);
      });
    } catch (e) { /* 缓存失败不阻断 */ }
  }

  /* 渲染某一首（带缓存），返回 {buffer, chart, duration} */
  A.audio.renderSong = async function (idx, onProgress) {
    const cfg = SONGS[idx];
    if (cache[cfg.id]) return cache[cfg.id];
    const fromDb = await loadCacheFromIdxdb(cfg.id);
    if (fromDb) { cache[cfg.id] = fromDb; if (onProgress) onProgress(1); return fromDb; }
    if (onProgress) onProgress(0.1);

    const { ev, chart, duration } = arrangeSong(cfg);
    console.log('[rhythm] 开始合成', cfg.title, '事件', ev.length, '音符', chart.length);

    return new Promise((res, rej) => {
      setTimeout(() => {
        try {
          const oc = new OfflineAudioContext(2, Math.ceil(duration * SR), SR);
          const master = oc.createGain();
          master.gain.value = 0.85;
          const comp = oc.createDynamicsCompressor();
          comp.threshold.value = -14; comp.ratio.value = 5;
          master.connect(comp).connect(oc.destination);
          const delay = makeDelay(oc, (60 / cfg.bpm) * 0.75, 0.32, 0.24);

          for (const e of ev) {
            switch (e.kind) {
              case 'kick': kick(oc, master, e.t, e.g); break;
              case 'snare': snare(oc, master, e.t, e.g); break;
              case 'clap': clap(oc, master, e.t, e.g); break;
              case 'hat': hat(oc, master, e.t, e.g, e.open); break;
              case 'bass': bass(oc, master, e.t, e.freq, e.dur, e.g); break;
              case 'pad': pad(oc, master, e.t, e.freqs, e.dur, e.g); break;
              case 'lead': lead(oc, master, e.t, e.freq, e.dur, e.g, delay); break;
              case 'riser': riser(oc, master, e.t, e.dur, e.g); break;
              case 'crash': crash(oc, master, e.t, e.g); break;
            }
          }
          const totalMs = Math.ceil(duration * 1000);
          oc.startRendering().then(buffer => {
            const out = { buffer, chart: chart.slice().sort((a, b) => a.t - b.t), duration, bpm: cfg.bpm };
            cache[cfg.id] = out;
            saveCacheToIdxdb(cfg.id, out);
            if (onProgress) onProgress(1);
            res(out);
          }).catch(rej);
          setTimeout(() => {
            if (!cache[cfg.id]) rej(new Error('音频渲染超时，请刷新页面重试'));
          }, Math.max(60000, totalMs * 3));
        } catch (err) { rej(err); }
      }, 30);
    });
  };
})(window.APP);
