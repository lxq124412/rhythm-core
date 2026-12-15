/* =========================================================================
   chart.js — 谱面难度处理（节拍细分制）
   核心思想：谱面以"节拍"为单位，难度 = 允许的节拍细分等级
     轻松：只保留整拍音符（慢歌从容、快歌也只打拍子）
     流畅：允许 1/2 拍（八分音符）
     狂热：允许 1/4 拍（十六分，仅强音处）
   下落速度 = 可见拍数 × 拍长（快歌自动快、慢歌自动慢）
   ========================================================================= */
window.APP = window.APP || {};
(function (A) {
  'use strict';

  /* sub: 最小细分（1=只整拍 / 2=半拍 / 4=十六分）
     vis: 屏幕上可见的拍数 → 决定下落速度 */
  const DIFF = [
    { name: '轻松', sub: 1, vis: 3.0, star: 3 },
    { name: '流畅', sub: 2, vis: 2.4, star: 6 },
    { name: '狂热', sub: 4, vis: 1.9, star: 9 }
  ];
  A.chart = { DIFF };

  /* raw: 同源谱面 [{t,lane,hold,strength?}] → 按难度输出可玩音符 */
  A.chart.build = function (raw, diff, bpm) {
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
    const step = beat / d.sub;                    // 最小格子 = 1/sub 拍

    // 1) 网格化：每格保留最强者；同一时刻的和弦（≤2 个不同轨）成组保留
    const grid = new Map();                       // k -> {t, group:[{lane,hold,strength}]}
    for (const n of raw) {
      const k = Math.round(n.t / step);
      const t = k * step;
      const cell = grid.get(k);
      const item = { lane: n.lane, hold: n.hold || 0, strength: n.strength || 0 };
      if (!cell) {
        grid.set(k, { t, group: [item] });
      } else if (Math.abs(t - cell.t) < 0.02 && cell.group.length < 2) {
        // 同时按（和弦）：直接并进同一组
        cell.group.push(item);
      } else {
        // 同格不同刻：比整组最强
        const curMax = Math.max(...cell.group.map(x => x.strength));
        if (item.strength > curMax) grid.set(k, { t, group: [item] });
      }
    }

    // 2) 密度忠实于歌曲：不按强度删音（用户要求：音符多不是问题，要贴合歌曲）
    //    难度只控制节拍细分等级：轻松=整拍、流畅=+半拍、狂热=全部（含十六分）
    const cells = [...grid.values()].sort((a, b) => a.t - b.t);
    const kept = [];
    for (const c of cells) {
      // 用格号判断层级（重新算 k）
      const k = Math.round(c.t / step);
      const isDown = (k % d.sub) === 0;
      const isHalf = d.sub >= 2 && (k % (d.sub / 2)) === 0;
      if (!isDown) {
        if (isHalf) { if (diff < 1) continue; }
        else { if (diff < 2) continue; }
      }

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
    return kept;
  };
})(window.APP);
