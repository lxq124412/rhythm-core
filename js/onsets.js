/* =========================================================================
   onsets.js v2 — 节拍重音检测 + BPM 估算 + 节拍量化 + 音高轨道分配
   改进：
   1) 更好的 onset strength: RMS → log-compress → 一阶差分 → 半波整流 → 3帧平滑
   2) 局部自适应阈值: rolling mean + k * rolling stddev（5 秒窗口），适合动态范围大的歌
   3) BPM 估算: onset 间隔直方图找主模态（众数），置信度不够时退回 120
   4) 节拍量化: 把 onset 时间对齐到最近的 8th-note 网格（量化强度 clamp 到 ±1/8 beat）
   5) 轨道分配: onset 附近算频谱重心（低/中/高频），低音→轨道0，高音→轨道3
   ========================================================================= */
window.APP = window.APP || {};
(function (A) {
  'use strict';

  /* 任意 AudioBuffer → mono 单声道重采样（线性插值） */
  function toMono(buf, targetSr) {
    const ch = buf.numberOfChannels;
    const srcSr = buf.sampleRate;
    const ratio = srcSr / targetSr;
    const outLen = Math.floor(buf.length / ratio);
    const out = new Float32Array(outLen);
    if (ch === 1) {
      const src = buf.getChannelData(0);
      for (let i = 0; i < outLen; i++) {
        const s = i * ratio;
        const i0 = Math.floor(s), t = s - i0;
        out[i] = src[i0] * (1 - t) + src[i0 + 1] * t;
      }
    } else {
      const chs = [];
      for (let c = 0; c < ch; c++) chs.push(buf.getChannelData(c));
      for (let i = 0; i < outLen; i++) {
        const s = i * ratio;
        const i0 = Math.floor(s), t = s - i0;
        let sum = 0;
        for (let c = 0; c < ch; c++) sum += (chs[c][i0] * (1 - t) + chs[c][i0 + 1] * t);
        out[i] = sum / ch;
      }
    }
    return out;
  }

  /* RMS 能量序列（滑窗） */
  function rmsSequence(mono, window, step) {
    const n = mono.length;
    const frames = Math.floor((n - window) / step) + 1;
    const seq = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
      let s = 0;
      const base = f * step;
      for (let i = 0; i < window; i++) {
        const v = mono[base + i];
        s += v * v;
      }
      seq[f] = Math.sqrt(s / window);
    }
    return seq;
  }

  /* onset strength = max(0, log1p(RMS[t]) - log1p(RMS[t-1]))，再 3 帧移动平均平滑 */
  function onsetStrength(seq) {
    const frames = seq.length;
    const onsets = new Float32Array(frames);
    let prev = Math.log1p(Math.max(1e-6, seq[0]));
    for (let i = 1; i < frames; i++) {
      const cur = Math.log1p(Math.max(1e-6, seq[i]));
      onsets[i] = Math.max(0, cur - prev);
      prev = cur;
    }
    // 3 帧均匀平滑（去掉尖锐噪声峰值）
    const out = new Float32Array(frames);
    for (let i = 1; i < frames - 1; i++) out[i] = (onsets[i - 1] + onsets[i] + onsets[i + 1]) / 3;
    out[0] = onsets[0]; out[frames - 1] = onsets[frames - 1];
    return out;
  }

  /* rolling mean / rolling stddev（窗口帧 W）——两边各 W/2，边界截断 */
  function rollingStats(arr, W) {
    const n = arr.length;
    const half = Math.floor(W / 2);
    const mean = new Float32Array(n);
    const sd = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - half), b = Math.min(n, i + half + 1);
      let s = 0;
      for (let j = a; j < b; j++) s += arr[j];
      const m = s / (b - a);
      let v = 0;
      for (let j = a; j < b; j++) v += (arr[j] - m) ** 2;
      mean[i] = m;
      sd[i] = Math.sqrt(v / (b - a));
    }
    return { mean, sd };
  }

  /* 峰值拾取：局部最大值 + 局部自适应阈值 + minGap 约束 */
  function peakPick(strength, sr, step, W_sec, k_thresh, minGap) {
    const frames = strength.length;
    const W = Math.max(11, Math.round((W_sec * sr) / step));  // 5 秒窗口
    const { mean, sd } = rollingStats(strength, W);
    const minGapFrames = Math.max(1, Math.round(minGap / (step / sr)));
    const out = [];
    let lastHit = -Infinity;
    for (let i = 1; i < frames - 1; i++) {
      const v = strength[i];
      const T = mean[i] + k_thresh * sd[i];
      if (v > T && v >= strength[i - 1] && v >= strength[i + 1]) {
        if (i - lastHit > minGapFrames) {
          out.push({ frame: i, t: (i * step) / sr, strength: v });
          lastHit = i;
        }
      }
    }
    return out;
  }

  /* BPM 估算：先从 onset 间隔直方图找众数 interval，
     然后在 interval×{1,2,3,4} 里选落在 0.45~1.1s 的最大 interval（避免倍频）
     范围 clamp 到 60~180 BPM */
  function estimateBPM(peaks) {
    if (peaks.length < 8) return 120;
    const dts = [];
    for (let i = 1; i < peaks.length; i++) dts.push(peaks[i].t - peaks[i - 1].t);
    // 只统计 0.06~1.2 秒（50~1000+ BPM 的 onset 间隔，过短是噪声）
    const bins = new Map();
    for (const dt of dts) {
      if (dt < 0.06 || dt > 1.2) continue;
      const b = Math.round(dt * 40) / 40;  // 0.025s 一格
      bins.set(b, (bins.get(b) || 0) + 1);
    }
    let bestBin = 0, bestCount = 0;
    bins.forEach((c, b) => { if (c > bestCount) { bestCount = c; bestBin = b; } });
    if (bestBin === 0) return 120;
    // 候选 interval：interval 和 interval × k（k=2,3,4,5,6,8）
    // 真正的 beat interval 应该在 0.45~1.1 秒（对应 BPM 55~133）
    // 取区间内"最小"的候选：宁可把歌判成正常速度，也不要把 120BPM 判成 60BPM
    // （判慢会让拍网格变粗，整拍音符被抽稀到每两拍一个）
    const candidates = [bestBin];
    for (const k of [2, 3, 4, 5, 6, 8]) candidates.push(bestBin * k);
    let beatInterval = 0;
    for (const c of candidates) {
      if (c >= 0.45 && c <= 1.1 && (beatInterval === 0 || c < beatInterval)) beatInterval = c;
    }
    if (beatInterval === 0) beatInterval = bestBin;  // 降级
    let bpm = Math.round(60 / beatInterval);
    // clamp 到 60~180（中文流行歌绝大多数在这个范围）
    if (bpm < 60) bpm = 60;
    if (bpm > 180) bpm = 180;
    console.log('[onsets] BPM candidates base', bestBin.toFixed(3), 'final beat interval', beatInterval.toFixed(3), 'bpm', bpm);
    return bpm;
  }

  /* 拍相位估计：所有 onset 对拍长取模，strength 加权直方图，找最强相位 → 第一拍位置（秒）。
     量化网格对齐这个相位才算真"卡点"。
     实现要点：
       1) 48 格（≈1/48 拍，120BPM 下 5ms 分辨率），比原来的 24 格精细一倍
       2) ±1 格平滑只用来"定位主峰区域"，避免孤立噪声峰抢位
       3) 在主峰 ±3 格内做加权重心：原始实现直接取平滑峰所在格，而 5 格平滑会把单峰
          摊成 5 格平台、`>` 比较取到平台最左端 → 相位系统性偏早 2 格（≈40ms）。
          这就是之前"音符听感比鼓点早一点/对不上"的元凶。 */
  function estimateBeatPhase(peaks, beatSec) {
    if (!beatSec || beatSec <= 0) return 0;
    const BINS = 48;
    const w = new Float32Array(BINS);
    for (const p of peaks) {
      const ph = ((p.t % beatSec) + beatSec) % beatSec;
      w[Math.floor(ph / beatSec * BINS) % BINS] += p.strength || 1;
    }
    const sm = new Float32Array(BINS);
    for (let i = 0; i < BINS; i++) sm[i] = w[(i - 1 + BINS) % BINS] + w[i] + w[(i + 1) % BINS];
    let best = 0;
    for (let i = 1; i < BINS; i++) if (sm[i] > sm[best]) best = i;

    // 亚格插值：主峰 ±3 格的强度加权重心
    let num = 0, den = 0;
    for (let d = -3; d <= 3; d++) {
      const idx = (best + d + BINS) % BINS;
      num += (best + d + 0.5) * w[idx];
      den += w[idx];
    }
    const binPos = den > 0 ? num / den : best + 0.5;
    let phase = (binPos / BINS) * beatSec;
    phase = ((phase % beatSec) + beatSec) % beatSec;
    console.log('[onsets] beat phase', phase.toFixed(3) + 's');
    return phase;
  }

  /* 节拍量化：只把"本来就贴着网格"的 onset 微调正（≤35ms），
     离网格远的音保持真实检测时刻 —— 绝不用网格去挪动真实鼓点，
     否则 BPM/相位一旦有偏差，整首歌的音符都会被推离音乐。
     dense（地狱）：不做 0.9 格去重（那会把三十二分连奏砍掉一半），只合并 20ms 内的重复检测 */
  function quantizeOnsets(peaks, bpm, beatPhase, dense) {
    if (!bpm || bpm < 40) return peaks;
    const beat = 60 / bpm;
    const step = beat / 4;            // 16th-note 网格
    const clamp = 0.035;              // 只做 35ms 以内的对齐修正
    const ph = ((beatPhase % step) + step) % step;
    if (!dense) {
      for (const p of peaks) {
        const rel = p.t - ph;
        const nearest = ph + Math.round(rel / step) * step;
        if (Math.abs(nearest - p.t) <= clamp) p.t = nearest;
      }
    }
    // 量化后可能贴一起：保留 strength 大的
    const mergeGap = dense ? 0.02 : step * 0.9;
    peaks.sort((a, b) => a.t - b.t);
    const out = [];
    for (const p of peaks) {
      if (out.length && p.t - out[out.length - 1].t < mergeGap) {
        if (p.strength > out[out.length - 1].strength) out[out.length - 1] = p;
      } else out.push(p);
    }
    return out;
  }

  /* 频谱重心估算（每个 onset 周围 ±64 样本窗口）：低音(0~500Hz)能量占比 → 高 or 低
     方法：把窗口分成低/中/高三段，比较各自 RMS，返回 0~3 的音高指标（0=最低） */
  function pitchEstimate(mono, sr, samplePos) {
    const win = Math.round(sr * 0.02);        // 20ms ≈ 一两个周期（低音 40Hz 一个周期 25ms）
    const start = Math.max(0, samplePos - Math.floor(win / 2));
    const end = Math.min(mono.length, start + win);
    if (end - start < 4) return 1;
    // 下采样到 1kHz（够分三段了）
    const ds = sr >= 1000 ? Math.round(sr / 1000) : 1;
    const seg = [];
    for (let i = start; i < end; i += ds) seg.push(mono[i]);
    const N = seg.length;
    // 简单 DFT 算 4 个 bin：DC, low(0~125), mid(125~375), high(375~500)
    // 用自相关代替 DFT 更稳：lag = 1 (高频), lag = N/4 (mid), lag = N/2 (low)
    let lowE = 0, midE = 0, highE = 0;
    for (let k = 0; k < N; k++) {
      // lag=1 自相关 ≈ 高频能量
      if (k + 1 < N) highE += seg[k] * seg[k + 1];
      // lag=N/4 自相关 ≈ 中频（周期≈4）
      const l4 = Math.floor(N / 4);
      if (k + l4 < N) midE += seg[k] * seg[k + l4];
      // lag=N/2 自相关 ≈ 低频
      const l2 = Math.floor(N / 2);
      if (k + l2 < N) lowE += seg[k] * seg[k + l2];
    }
    // 绝对值
    lowE = Math.abs(lowE); midE = Math.abs(midE); highE = Math.abs(highE);
    const total = lowE + midE + highE + 1e-9;
    // 分配到 4 轨：low → 0, low+mid → 1, mid+high → 2, high → 3
    const ratios = [lowE / total, midE / total, highE / total];
    // 贪心：选最高贡献的 bin
    let lane = 1;
    if (ratios[0] > ratios[1] && ratios[0] > ratios[2]) lane = 0;
    else if (ratios[2] > ratios[0] && ratios[2] > ratios[1]) lane = 3;
    else lane = 2;
    return lane;
  }

  /* 把 onset 序列编排成键型谱面（参考节奏大师键型体系）
     - 连打流（间隔<0.35s 且 ≥4 个）→ 快流用交互(两轨交替)、中速流用楼梯(1234波浪)
     - 孤立强重音 → 双押（中间双轨，间隔≥3.5s 限制频率）
     - 其余散拍 → 音高感知选轨（低音左、高音右） */
  function onsetsToChart(peaks, mono, sr, bpm, dense) {
    if (!peaks.length) return [];
    // dense（地狱）：同轨最小间隔压到 60ms，密集钢琴/鼓花不会被"避让"吃掉
    const MIN_GAP = dense ? 0.06 : 0.16;
    // 流/快流阈值全部相对节拍：慢歌的八分连打也算流（绝对秒数会让慢歌永远无流）
    const beatSec = bpm ? 60 / Math.min(200, Math.max(50, bpm)) : 0.5;
    const STREAM_GAP = beatSec * 0.55;   // 间隔 < 半拍出头 = 同一条连打流
    const FAST_GAP = beatSec * 0.30;     // 比八分还密（≈十六分）= 快流用交互
    const chart = [];
    const mk = (p, lane, kind) => {
      // 延长音符：下一个音隔了 >0.7 拍才来 → 拖长音，变长条 hold
      // 尾巴必须落在半拍网格上（0.5 / 1 / 1.5 / 2 拍），长条才不会"悬空"
      let hold = 0;
      if (kind !== 'db' && p.nextGap > beatSec * 0.7) {
        const beats = Math.min(2, Math.floor((p.nextGap / beatSec) * 2 + 1e-6) * 0.5);
        if (beats >= 0.5) { hold = beats * beatSec; stat.holds++; }
      }
      const o = { t: p.t, lane, hold, strength: p.strength };
      if (kind) o.kind = kind;
      chart.push(o);
      return o;
    };

    // strength 中位数（双押/强音判定基准）
    const ss = peaks.map(p => p.strength).sort((a, b) => a - b);
    const med = ss[Math.floor(ss.length / 2)] || 0;

    const laneBusy = [0, 0, 0, 0];   // 散拍分支的同轨保护
    let lastDoubleT = -10;           // 双押限频
    const stat = { ix: 0, roll: 0, mix: 0, doubles: 0, single: 0, streams: 0, holds: 0 };

    // 预处理：每个 onset 到下一个 onset 的间隔 → 长音检测用
    for (let idx = 0; idx < peaks.length; idx++) {
      peaks[idx].nextGap = idx + 1 < peaks.length ? peaks[idx + 1].t - peaks[idx].t : 0;
    }

    let i = 0;
    while (i < peaks.length) {
      // 1) 从 i 开始找连打流：连续间隔 < STREAM_GAP
      let j = i;
      while (j + 1 < peaks.length && peaks[j + 1].t - peaks[j].t < STREAM_GAP) j++;
      const runLen = j - i + 1;

      if (runLen >= 4) {
        /* ---- 键型段：通用池（楼梯/交互/隔轨/交叉混编），按流速调权重 ----
           每 4 音符一个单元，单元不重复 → 快歌慢歌都是多种键型混排 */
        stat.streams++;
        const avgGap = (peaks[j].t - peaks[i].t) / (runLen - 1);
        const fast = avgGap < FAST_GAP;
        const POOL = [
          { p: [0, 1, 2, 3], t: 'roll' },   // 上行楼梯
          { p: [3, 2, 1, 0], t: 'roll' },   // 下行楼梯
          { p: [0, 2, 1, 3], t: 'mix' },    // 交叉折返
          { p: [3, 1, 2, 0], t: 'mix' },    // 折返混合
          { p: [1, 0, 3, 2], t: 'mix' },    // 反交互跳
          { p: [0, 1, 0, 1], t: 'ix' },     // 交互(01)
          { p: [2, 3, 2, 3], t: 'ix' },     // 交互(23)
          { p: [1, 2, 1, 2], t: 'ix' },     // 交互(12)
          { p: [0, 2, 0, 2], t: 'ix' },     // 隔轨跳
          { p: [1, 3, 1, 3], t: 'ix' }      // 隔轨跳
        ];
        // 加权随机：快流偏交互、慢流偏楼梯，但两者都必然混入其他键型
        const w = POOL.map(e => {
          if (e.t === 'ix') return fast ? 3 : 1;
          if (e.t === 'roll') return fast ? 1 : 3;
          return 2;
        });
        const bag = [];
        w.forEach((x, idx) => { for (let q = 0; q < x; q++) bag.push(idx); });
        let lastPat = -1;
        let offset = 0;
        for (let u = i; u <= j; u += 4) {
          let pi;
          do { pi = bag[Math.floor(Math.random() * bag.length)]; } while (pi === lastPat && POOL.length > 1);
          lastPat = pi;
          const { p: pat, t: ptype } = POOL[pi];
          for (let k = 0; k < 4 && u + k <= j; k++) {
            const p = peaks[u + k];
            // 流内超强音 → 双押收点（限频 4 拍）
            if (p.strength > med * 2 && p.t - lastDoubleT > beatSec * 4) {
              mk(p, 1, 'db'); mk(p, 2, 'db');
              lastDoubleT = p.t;
              stat.doubles++;
            } else {
              mk(p, (pat[k] + offset) % 4, ptype);
              stat[ptype]++;
            }
          }
          offset = (offset + pat[pat.length - 1]) % 4;
        }
        i = j + 1;
      } else {
        // ---- 散拍 ----
        const p = peaks[i];
        // 孤立强重音 → 双押（中间两轨最顺手），限频 = 4 拍
        if (p.strength > med * 1.6 && p.t - lastDoubleT > beatSec * 4) {
          mk(p, 1, 'db'); mk(p, 2, 'db');
          lastDoubleT = p.t;
          stat.doubles++;
        } else {
          // 音高感知选轨 + 同轨保护（原 v2 逻辑）
          const samplePos = Math.round(p.t * sr);
          const desired = pitchEstimate(mono, sr, samplePos);
          let lane = desired;
          if (p.t - laneBusy[lane] < MIN_GAP) {
            const cands = [];
            for (let l = 0; l < 4; l++) if (p.t - laneBusy[l] >= MIN_GAP) cands.push(l);
            if (cands.length) {
              cands.sort((a, b) => Math.abs(a - desired) - Math.abs(b - desired));
              lane = cands[0];
            } else {
              lane = 0;
              for (let l = 1; l < 4; l++) if (laneBusy[l] < laneBusy[lane]) lane = l;
            }
          }
          laneBusy[lane] = p.t;
          mk(p, lane, 'sg');
          stat.single++;
        }
        i++;
      }
    }
    console.log('[chart-v3] streams', stat.streams, '· 交互', stat.ix, '· 楼梯', stat.roll, '· 混编', stat.mix, '· 双押', stat.doubles, '· 散拍', stat.single, '· 长条', stat.holds);
    return chart;
  }

  /* 主入口
     diff：难度序号。地狱（>=3）用 dense 模式 —— 去掉 140ms 的 onset 间隔限制、
     把自适应阈值压低，让密集的十六分/三十二分连奏也能逐音抓出来。 */
  A.onsets = {
    analyze(audioBuffer, diff) {
      const dense = diff >= 3;
      const sr = 16000;  // 16kHz 比 8kHz 更清晰，速度开销可接受
      const mono = toMono(audioBuffer, sr);
      console.log('[onsets] mono', mono.length, 'samples @', sr, 'duration', (mono.length / sr).toFixed(1) + 's', dense ? '· 地狱(dense)' : '');

      // 1) RMS + onset strength
      const window = Math.round(sr * 0.02);
      const step = Math.round(sr * 0.005);      // 5ms hop
      const seq = rmsSequence(mono, window, step);
      const strength = onsetStrength(seq);
      const maxStrength = Math.max(...strength);
      console.log('[onsets] strength max', maxStrength.toFixed(5), 'frames', strength.length);

      // 2) 自适应阈值 peak pick（地狱：间隔限制 140ms → 50ms，阈值系数 0.8 → 0.5）
      const raw = peakPick(strength, sr, step, 5.0, dense ? 0.5 : 0.8, dense ? 0.05 : 0.14);
      console.log('[onsets] raw peaks', raw.length);

      // 3) 过滤掉前奏 0.5s 和尾奏 0.5s
      let filtered = raw.filter(p => p.t > 0.5 && p.t < audioBuffer.duration - 0.5);
      console.log('[onsets] filtered', filtered.length);

      // 4) 估 BPM + 拍相位 + 相位对齐量化
      const bpm = estimateBPM(filtered);
      const beatPhase = estimateBeatPhase(filtered, 60 / bpm);
      filtered = quantizeOnsets(filtered, bpm, beatPhase, dense);
      console.log('[onsets] after quantize', filtered.length);

      // 5) 轨道分配（键型编排）
      const notes = onsetsToChart(filtered, mono, sr, bpm, dense);
      console.log('[onsets] chart notes', notes.length, '· bpm', bpm, '· phase', beatPhase.toFixed(3) + 's');

      // phase 必须带出去：谱面网格要以真实第一拍为原点，否则音符整体偏半拍
      return { notes, bpm, phase: beatPhase };
    }
  };
})(window.APP);
