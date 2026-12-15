/* =========================================================================
   chart.js — 谱面难度处理（节拍细分制 + 1:1 复刻制）
   核心思想：谱面以"节拍"为单位，难度 = 允许的节拍细分等级
     轻松：只保留整拍音符（慢歌从容、快歌也只打拍子）
     流畅：允许 1/2 拍（八分音符）
     狂热：允许 1/4 拍（十六分，仅强音处）
     地狱：不做任何筛选 / 不吸附 / 不抽稀，检测到多少 onset 就出多少音符
            —— 音乐里有的每个音都对应一个音符（1:1 复刻节奏）
   下落速度 = 可见拍数 × 拍长（快歌自动快、慢歌自动慢）
   ========================================================================= */
window.APP = window.APP || {};
(function (A) {
  'use strict';

  /* sub: 最小细分（1=只整拍 / 2=半拍 / 4=十六分 / 8=不细分，全部 onset）
     vis: 屏幕上可见的拍数 → 决定下落速度 */
  const DIFF = [
    { name: '轻松', sub: 1, vis: 3.0, star: 3 },
    { name: '流畅', sub: 2, vis: 2.4, star: 6 },
    { name: '狂热', sub: 4, vis: 1.9, star: 9 },
    { name: '地狱', sub: 8, vis: 1.6, star: 12 }
  ];
  A.chart = { DIFF };

  /* 地狱：1:1 复刻 —— 每个 onset 都成为音符，时间用真实检测值，不吸附不抽稀。
     唯一保留的约束是"同一轨道 60ms 内不能出现两个音符"（手指物理极限），
     撞车时换到最近的空轨；4 轨全满（>60 音符/秒的极端段）才丢弃那一个。 */
  function buildExact(raw) {
    const LANE_GAP = 0.06;
    const notes = [];
    const busy = [-10, -10, -10, -10];
    for (const n of raw) {
      let lane = n.lane;
      if (n.t - busy[lane] < LANE_GAP) {
        const cands = [];
        for (let l = 0; l < 4; l++) if (n.t - busy[l] >= LANE_GAP) cands.push(l);
        if (!cands.length) continue;
        cands.sort((a, b) => Math.abs(a - n.lane) - Math.abs(b - n.lane));
        lane = cands[0];
      }
      busy[lane] = n.t;
      notes.push({ t: n.t, lane, hold: n.hold || 0, state: 0, judged: false });
    }
    console.log('[chart] 地狱 · 1:1 复刻', raw.length, '→', notes.length, '音符');
    return notes;
  }

  /* raw: 同源谱面 [{t,lane,hold,strength?}] → 按难度输出可玩音符
     phase: 第一拍相位（秒）。在线曲必须传，否则网格原点落在 0 秒，
            音符会被整体挪动最多半拍 —— 这就是「音符和鼓点对不上」的根因。
     原则：只在音符本来就贴着网格时才吸附；离网格远的音保留真实时间（狂热难度），
           绝不用网格去"发明"一个音乐里不存在的点。 */
  A.chart.build = function (raw, diff, bpm, phase) {
    if (diff >= 3) return buildExact(raw);        // 地狱：完全按音乐走，不筛不吸不抽稀
    const d = DIFF[diff];
    const beat = bpm ? 60 / Math.min(200, Math.max(50, bpm)) : 0;

    /* ---- BPM 无效：退回固定间隔兜底 ---- */
    if (!beat) {
      const gap = [0.42, 0.30, 0.185][diff] || 0.3;
      const notes = [];
      let lastT = -10, lastLane = -1, sameRun = 0;
      for (const n of raw) {
        if (n.t - lastT < gap) continue;
        let lane = n.lane;
        if (lane === lastLane) {
          sameRun++;
          if (sameRun >= 2) lane = (lane + 1 + (lane === 1 ? 2 : 0)) % 4;
        } else sameRun = 0;
        notes.push({ t: n.t, lane, hold: n.hold || 0, state: 0, judged: false });
        lastT = n.t; lastLane = lane;
      }
      return notes;
    }

    /* ---- 节拍细分模式 ---- */
    const quarter = beat / 4;                     // 统一用 1/4 拍（十六分）网格
    const ph = ((phase || 0) % beat + beat) % beat;            // 网格原点 = 真实第一拍（保留整拍位置）
    const TOL = quarter * 0.45;                   // 离网格超过这个距离就算"非网格真实音"

    // 1) 网格化：每格保留最强者；同一时刻的和弦（≤2 个不同轨）成组保留
    const grid = new Map();                       // key -> {t, group:[{lane,hold,strength}]}
    let offSeq = 0;
    for (const n of raw) {
      const k = Math.round((n.t - ph) / quarter);
      const gridT = ph + k * quarter;
      const onGrid = Math.abs(n.t - gridT) <= TOL;
      // 层级：0=整拍 2=正半拍 1/3=十六分 -1=不在网格上的真实音
      const level = onGrid ? ((k % 4) + 4) % 4 : -1;

      // 2) 难度只决定"打哪几层"，不决定"能不能打"
      if (level === -1) { if (diff < 2) continue; }
      else if (level !== 0) {
        if (diff < 1) continue;                   // 轻松：只打整拍
        if (level !== 2 && diff < 2) continue;    // 流畅：再加正半拍
      }

      const t = onGrid ? gridT : n.t;             // 非网格音保持真实时刻
      const item = { lane: n.lane, hold: n.hold || 0, strength: n.strength || 0 };
      const key = onGrid ? 'g' + k : 'o' + (offSeq++);
      const cell = grid.get(key);
      if (!cell) {
        grid.set(key, { t, group: [item] });
      } else if (Math.abs(t - cell.t) < 0.02 && cell.group.length < 2) {
        // 同时按（和弦）：直接并进同一组
        cell.group.push(item);
      } else {
        // 同格不同刻：比整组最强
        const curMax = Math.max(...cell.group.map(x => x.strength));
        if (item.strength > curMax) grid.set(key, { t, group: [item] });
      }
    }

    // 3) 密度忠实于歌曲：不按强度删音（用户要求：音符多不是问题，要贴合歌曲）
    const cells = [...grid.values()].sort((a, b) => a.t - b.t);
    const kept = [];
    for (const c of cells) {
      // 4) 同轨连打打散（和弦组两个 lane 不同，不需要打散）
      let lane = c.group[0].lane;
      const prev = kept[kept.length - 1];
      if (prev && lane === prev.lane && c.t - prev.t < beat * 0.5) {
        lane = (lane + 1 + (lane === 1 ? 2 : 0)) % 4;
      }

      if (c.group.length >= 2) {
        // 和弦：双押
        kept.push({ t: c.t, lane, hold: 0, state: 0, judged: false });
        kept.push({ t: c.t, lane: (lane + 2) % 4, hold: 0, state: 0, judged: false });
      } else {
        kept.push({ t: c.t, lane, hold: c.group[0].hold || 0, state: 0, judged: false });
      }
    }
    console.log('[chart] 难度', diff, '· 原始', raw.length, '→ 输出', kept.length, '· 网格相位', ph.toFixed(3) + 's');
    return kept;
  };
})(window.APP);
