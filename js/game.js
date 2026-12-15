/* =========================================================================
   game.js — 游戏核心：四轨下落、触摸判定、连击分数、命中特效
   时钟基准 = AudioContext.currentTime，音画同步绝对一致
   ========================================================================= */
window.APP = window.APP || {};
(function (A) {
  'use strict';

  const JUDGE = [
    { name: 'PERFECT', win: 0.08, score: 1000, cls: 'perfect' },
    { name: 'GREAT',   win: 0.15, score: 600,  cls: 'great' },
    { name: 'GOOD',    win: 0.22, score: 300,  cls: 'good' }
  ];
  const MISS_WIN = 0.22;          // 超过该偏差未击 → Miss
  const LANES = 4;

  const G = A.game = {
    notes: [], running: false,
    score: 0, combo: 0, maxCombo: 0,
    counts: [0, 0, 0, 0],          // perfect/great/good/miss
    hitFx: [], laneGlow: [0, 0, 0, 0],
    holding: [null, null, null, null],

    /* ---------- 开始一局 ---------- */
    start(canvas, song, diff) {
      this.cv = canvas;
      this.gl = canvas.getContext('2d');
      this.notes = A.chart.build(song.chart, diff, song.bpm, song.phase);
      this.duration = song.duration;
      this.diffName = A.chart.DIFF[diff].name;
      // 下落速度 = 可见拍数 × 拍长：快歌自动快、慢歌自动从容
      const beatSec = 60 / Math.min(200, Math.max(50, song.bpm || 120));
      const vis = A.chart.DIFF[diff].vis || 2.4;
      this.approach = Math.max(0.9, Math.min(2.6, beatSec * vis));
      console.log('[game] bpm', song.bpm, 'approach', this.approach.toFixed(2) + 's');
      this.score = 0; this.combo = 0; this.maxCombo = 0;
      this.counts = [0, 0, 0, 0];
      this.hitFx = []; this.laneGlow = [0, 0, 0, 0];
      this.holding = [null, null, null, null];
      this.running = true;
      this.finished = false;
      this.onEnd = null;
      this.resize();
      this.bindTouch();
    },

    /* 音频启动后设定时钟 */
    beginAt(startTime) {
      this.startTime = startTime;
      this.lastFrame = performance.now();
      if (!this._raf) {
        const loop = () => {
          if (!this.running) { this._raf = null; return; }
          this._raf = requestAnimationFrame(loop);
          this.frame();
        };
        this._raf = requestAnimationFrame(loop);
      }
    },

    now() {
      return A.audio.live().currentTime - this.startTime;
    },

    resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const w = this.cv.clientWidth, h = this.cv.clientHeight;
      this.cv.width = w * dpr; this.cv.height = h * dpr;
      this.gl.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.W = w; this.H = h;
    },

    /* ---------- 触摸判定 ---------- */
    bindTouch() {
      if (this._bound) return;
      this._bound = true;
      const cv = this.cv;
      cv.addEventListener('touchstart', e => {
        e.preventDefault();
        for (const t of e.changedTouches) this.tap(t.clientX - cv.getBoundingClientRect().left);
      }, { passive: false });
      cv.addEventListener('touchend', e => {
        e.preventDefault();
        for (const t of e.changedTouches) this.release();
      }, { passive: false });
      cv.addEventListener('mousedown', e => this.tap(e.clientX - cv.getBoundingClientRect().left));
      window.addEventListener('mouseup', () => this.release());
    },

    laneAt(x) {
      const laneW = this.W / LANES;
      return Math.max(0, Math.min(LANES - 1, Math.floor(x / laneW)));
    },

    tap(px) {
      if (!this.running || !this.startTime) return;
      const lane = this.laneAt(px);
      const t = this.now();
      this.laneGlow[lane] = 1;

      // 找该轨道最近的未击音符
      let best = null, bestDt = 9;
      for (const n of this.notes) {
        if (n.judged || n.lane !== lane) continue;
        const dt = n.t - t;
        if (Math.abs(dt) < Math.abs(bestDt)) { best = n; bestDt = dt; }
        if (dt > 0.4) break;
      }
      if (!best || Math.abs(bestDt) > MISS_WIN) {
        this.flashJudge('', '');               // 空按不惩罚不显示
        return;
      }
      this.hitNote(best, Math.abs(bestDt));
    },

    release() {
      // hold 简化策略：按下即完整命中，无需持续按住
    },

    hitNote(n, absDt) {
      let ji = -1;
      for (let i = 0; i < JUDGE.length; i++)
        if (absDt <= JUDGE[i].win) { ji = i; break; }
      if (ji < 0) ji = 2;

      n.judged = true;
      this.counts[ji]++;
      this.combo++;
      this.maxCombo = Math.max(this.maxCombo, this.combo);
      const bonus = 1 + Math.min(this.combo, 500) * 0.001;
      this.score += Math.round(JUDGE[ji].score * bonus);
      this.spawnFx(n.lane, ji);
      this.flashJudge(JUDGE[ji].name, JUDGE[ji].cls);
      this.updateHud();

      // 音效反馈（打击感）
      A.sfx.tap(ji);
    },

    missNote(n) {
      n.judged = true;
      this.counts[3]++;
      this.combo = 0;
      this.flashJudge('MISS', 'miss');
      this.updateHud();
    },

    /* ---------- 每帧 ---------- */
    frame() {
      const t = this.now();
      // 未击且过窗 → Miss
      for (const n of this.notes) {
        if (!n.judged && n.t + MISS_WIN < t) this.missNote(n);
        if (n.t > t + 0.5) break;
      }
      // 曲终
      if (!this.finished && t > this.duration) {
        this.finished = true;
        this.running = false;
        if (this.onEnd) this.onEnd(this.stats());
        return;
      }
      this.draw(t);
    },

    stats() {
      const total = this.notes.length;
      const [p, g, gd, m] = this.counts;
      const acc = total ? (p * 100 + g * 60 + gd * 30) / (total * 100) : 0;
      let rank = 'C';
      if (acc >= 0.95) rank = 'S';
      else if (acc >= 0.88) rank = 'A';
      else if (acc >= 0.75) rank = 'B';
      else if (acc >= 0.55) rank = 'C';
      else rank = 'D';
      return {
        score: this.score, maxCombo: this.maxCombo,
        counts: [p, g, gd, m], acc, rank,
        full: m === 0 && gd === 0
      };
    },

    stop() {
      this.running = false;
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = null;
    },

    /* ---------- HUD ---------- */
    updateHud() {
      document.getElementById('score').textContent = this.score.toLocaleString();
      const total = this.notes.length;
      const [p, g, gd, m] = this.counts;
      const done = p + g + gd + m;
      const acc = done ? (p * 100 + g * 60 + gd * 30) / (done * 100) : 1;
      document.getElementById('acc').textContent = (acc * 100).toFixed(1) + '%';
      const cb = document.getElementById('combo');
      if (this.combo >= 3) {
        cb.classList.add('on');
        document.getElementById('comboNum').textContent = this.combo;
      } else cb.classList.remove('on');
    },

    flashJudge(name, cls) {
      const el = document.getElementById('judge');
      if (!name) { el.className = ''; el.style.opacity = 0; return; }
      el.textContent = name;
      el.className = cls;
      el.classList.remove('pop');
      void el.offsetWidth;                     // 重启动画
      el.classList.add('pop');
    },

    spawnFx(lane, ji) {
      this.hitFx.push({ lane, ji, t: performance.now() });
      this.laneGlow[lane] = 1;
    },

    /* ---------- 绘制 ---------- */
    draw(t) {
      const g = this.gl, W = this.W, H = this.H;
      const judgeY = H * 0.80;
      const laneW = W / LANES;
      const hue = this.hue || ['#7b5fff', '#31e6c8'];

      g.clearRect(0, 0, W, H);

      // 背景：轨道分隔
      const grad = g.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, 'rgba(10,8,18,0)');
      grad.addColorStop(1, 'rgba(20,16,42,.55)');
      g.fillStyle = grad;
      g.fillRect(0, 0, W, H);
      g.strokeStyle = 'rgba(123,95,255,.14)';
      g.lineWidth = 1;
      for (let i = 1; i < LANES; i++) {
        g.beginPath();
        g.moveTo(i * laneW, 0); g.lineTo(i * laneW, H);
        g.stroke();
      }

      // 判定线
      const jl = g.createLinearGradient(0, judgeY - 2, W, judgeY + 2);
      jl.addColorStop(0, 'rgba(49,230,200,0)');
      jl.addColorStop(0.5, '#31e6c8');
      jl.addColorStop(1, 'rgba(49,230,200,0)');
      g.fillStyle = jl;
      g.fillRect(0, judgeY - 1.5, W, 3);
      g.fillStyle = 'rgba(49,230,200,.12)';
      g.fillRect(0, judgeY - 7, W, 14);

      // 轨道按下辉光
      for (let i = 0; i < LANES; i++) {
        if (this.laneGlow[i] > 0.01) {
          g.fillStyle = `rgba(123,95,255,${0.16 * this.laneGlow[i]})`;
          g.fillRect(i * laneW + 2, judgeY - 90, laneW - 4, 90);
          this.laneGlow[i] *= 0.86;
        }
      }

      // 音符
      const noteH = Math.min(26, laneW * 0.30);
      const visible = [];
      for (const n of this.notes) {
        const dt = n.t - t;
        if (dt > this.approach + 0.2) break;
        if (n.judged) continue;
        if (dt < -MISS_WIN) continue;
        visible.push(n);
        const y = judgeY - (dt / this.approach) * (judgeY - 40);
        if (y < -noteH) continue;

        // hold 音符画长条（青绿色醒目+描边）
        if (n.hold > 0) {
          const yTail = judgeY - ((dt - n.hold) / this.approach) * (judgeY - 40);
          const hx = n.lane * laneW + laneW * 0.2;
          const hw = laneW * 0.6;
          const hy = Math.min(y, yTail), hh = Math.max(6, Math.abs(y - yTail));
          g.fillStyle = 'rgba(49,230,200,.42)';
          g.fillRect(hx, hy, hw, hh);
          g.strokeStyle = '#31e6c8';
          g.lineWidth = 2;
          g.strokeRect(hx, hy, hw, hh);
        }
        // 音符本体
        const x = n.lane * laneW + laneW * 0.11;
        const nw = laneW * 0.78;
        const ng = g.createLinearGradient(x, y - noteH, x + nw, y + noteH);
        ng.addColorStop(0, hue[0]);
        ng.addColorStop(1, hue[1]);
        g.fillStyle = ng;
        g.shadowColor = hue[1];
        g.shadowBlur = 12;
        roundRect(g, x, y - noteH / 2, nw, noteH, noteH / 2);
        g.fill();
        g.shadowBlur = 0;
        g.fillStyle = 'rgba(255,255,255,.85)';
        roundRect(g, x + nw * 0.12, y - noteH / 6, nw * 0.76, noteH / 3, noteH / 6);
        g.fill();
      }

      // 命中特效
      const now2 = performance.now();
      this.hitFx = this.hitFx.filter(fx => now2 - fx.t < 380);
      for (const fx of this.hitFx) {
        const k = (now2 - fx.t) / 380;
        const cx = fx.lane * laneW + laneW / 2;
        const col = ['#ffd75c', '#31e6c8', '#8a9dff'][fx.ji];
        g.strokeStyle = col;
        g.globalAlpha = 1 - k;
        g.lineWidth = 3 * (1 - k) + 1;
        g.beginPath();
        g.arc(cx, judgeY, 10 + k * 46, 0, Math.PI * 2);
        g.stroke();
        g.globalAlpha = 1;
      }

      // 准备倒计时
      if (t < 0) {
        g.fillStyle = 'rgba(216,204,255,.9)';
        g.font = `200 ${Math.round(W * 0.18)}px system-ui`;
        g.textAlign = 'center';
        g.fillText(Math.ceil(-t), W / 2, H * 0.45);
        g.font = `300 ${Math.round(W * 0.035)}px system-ui`;
        g.fillStyle = 'rgba(138,128,176,.9)';
        g.fillText('R E A D Y', W / 2, H * 0.52);
      }
    }
  };

  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }

  /* 打击音效（实时合成，极短） */
  A.sfx = {
    ctx: null,
    ensure() { if (!this.ctx) this.ctx = A.audio.live(); },
    tap(ji) {
      try {
        this.ensure();
        const c = this.ctx, t = c.currentTime;
        const o = c.createOscillator(), gn = c.createGain();
        const f = [1600, 1300, 1000, 700][ji];
        o.frequency.setValueAtTime(f, t);
        o.frequency.exponentialRampToValueAtTime(f * 0.5, t + 0.07);
        gn.gain.setValueAtTime(0.16, t);
        gn.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
        o.connect(gn).connect(c.destination);
        o.start(t); o.stop(t + 0.1);
      } catch (e) { /* 音频未就绪时忽略 */ }
    }
  };
})(window.APP);
