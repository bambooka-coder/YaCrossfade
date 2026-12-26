import { evalCurve, TRANSITION_FX_LABELS } from './audioEngine.js';

export class SpectrumVisualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.analyser = null;
    this.mode = 'bars';
    this.freqData = null;
    this.timeData = null;
    this.peaks = new Float32Array(64);
    this.width = 0;
    this.height = 0;
    this.raf = null;
    this.isPlaying = false;
    this.isTransitioning = false;
    this.idlePhase = 0;

    this._resizeObserver = new ResizeObserver(() => this._resize());
    this._resizeObserver.observe(canvas);
    this._resize();
    this._startLoop();
  }

  setAnalyser(analyser) {
    this.analyser = analyser;
    if (analyser) {
      this.freqData = new Uint8Array(analyser.frequencyBinCount);
      this.timeData = new Uint8Array(analyser.fftSize);
    }
  }

  setMode(mode) {
    this.mode = ['bars', 'wave', 'mirror'].includes(mode) ? mode : 'bars';
  }

  setPlaying(playing) {
    this.isPlaying = Boolean(playing);
  }

  setTransitioning(transitioning) {
    this.isTransitioning = Boolean(transitioning);
  }

  _resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(10, Math.floor(rect.width));
    this.height = Math.max(10, Math.floor(rect.height));
    this.canvas.width = Math.floor(this.width * dpr);
    this.canvas.height = Math.floor(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  _startLoop() {
    const render = () => {
      this._draw();
      this.raf = requestAnimationFrame(render);
    };
    this.raf = requestAnimationFrame(render);
  }

  _draw() {
    const { ctx, width, height } = this;
    ctx.clearRect(0, 0, width, height);
    this.idlePhase += 0.03;

    const hasSignal = Boolean(this.analyser && this.isPlaying);
    if (hasSignal) {
      if (this.mode === 'wave') {
        this.analyser.getByteTimeDomainData(this.timeData);
      } else {
        this.analyser.getByteFrequencyData(this.freqData);
      }
    }

    if (this.mode === 'wave') {
      this._drawWave(hasSignal);
    } else if (this.mode === 'mirror') {
      this._drawMirror(hasSignal);
    } else {
      this._drawBars(hasSignal);
    }
  }

  _makeGradient() {
    const grad = this.ctx.createLinearGradient(0, 0, this.width, 0);
    if (this.isTransitioning) {
      grad.addColorStop(0, '#ff6b4a');
      grad.addColorStop(0.5, '#ffcc00');
      grad.addColorStop(1, '#2de2e6');
    } else {
      grad.addColorStop(0, '#ffcc00');
      grad.addColorStop(0.55, '#ff8e3c');
      grad.addColorStop(1, '#2de2e6');
    }
    return grad;
  }

  _drawBars(hasSignal) {
    const { ctx, width, height } = this;
    const barCount = Math.min(64, Math.max(28, Math.floor(width / 10)));
    const gap = 3;
    const barW = Math.max(2, (width - gap * (barCount - 1)) / barCount);
    const grad = this._makeGradient();

    for (let i = 0; i < barCount; i++) {
      let norm = 0;
      if (hasSignal && this.freqData) {
        const idx = Math.floor(Math.pow(i / barCount, 1.35) * (this.freqData.length * 0.72));
        norm = this.freqData[idx] / 255;
      } else {
        norm = 0.08 + 0.06 * Math.sin(this.idlePhase + i * 0.28);
      }

      if (norm > this.peaks[i]) {
        this.peaks[i] = norm;
      } else {
        this.peaks[i] = Math.max(0.02, this.peaks[i] - 0.014);
      }

      const barH = Math.max(3, norm * (height - 8));
      const x = i * (barW + gap);
      const y = height - barH - 2;

      ctx.fillStyle = grad;
      ctx.globalAlpha = hasSignal ? 0.92 : 0.35;
      ctx.beginPath();
      ctx.roundRect(x, y, barW, barH, [3, 3, 1, 1]);
      ctx.fill();

      if (hasSignal) {
        const peakY = Math.max(1, height - this.peaks[i] * (height - 8) - 5);
        ctx.fillStyle = '#ffffff';
        ctx.globalAlpha = 0.65;
        ctx.fillRect(x, peakY, barW, 2);
      }
    }
    ctx.globalAlpha = 1;
  }

  _drawMirror(hasSignal) {
    const { ctx, width, height } = this;
    const halfCount = 32;
    const totalBars = halfCount * 2;
    const gap = 3;
    const barW = Math.max(2, (width - gap * (totalBars - 1)) / totalBars);
    const centerY = height / 2;
    const grad = this._makeGradient();

    ctx.fillStyle = grad;
    ctx.globalAlpha = hasSignal ? 0.9 : 0.35;

    for (let i = 0; i < halfCount; i++) {
      let norm = 0;
      if (hasSignal && this.freqData) {
        const idx = Math.floor(Math.pow(i / halfCount, 1.25) * (this.freqData.length * 0.65));
        norm = this.freqData[idx] / 255;
      } else {
        norm = 0.1 + 0.07 * Math.cos(this.idlePhase + i * 0.32);
      }
      const h = Math.max(3, norm * (height - 8));
      const xRight = width / 2 + i * (barW + gap) + gap / 2;
      const xLeft = width / 2 - (i + 1) * (barW + gap) + gap / 2;
      ctx.beginPath();
      ctx.roundRect(xRight, centerY - h / 2, barW, h, 3);
      ctx.roundRect(xLeft, centerY - h / 2, barW, h, 3);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  _drawWave(hasSignal) {
    const { ctx, width, height } = this;
    const grad = this._makeGradient();
    ctx.strokeStyle = grad;
    ctx.lineWidth = this.isTransitioning ? 2.6 : 2.1;
    ctx.shadowColor = this.isTransitioning ? '#2de2e6' : '#ffcc00';
    ctx.shadowBlur = hasSignal ? 8 : 3;
    ctx.globalAlpha = hasSignal ? 0.95 : 0.4;

    ctx.beginPath();
    const steps = 128;
    for (let i = 0; i <= steps; i++) {
      const x = (i / steps) * width;
      let y = height / 2;
      if (hasSignal && this.timeData) {
        const idx = Math.floor((i / steps) * (this.timeData.length - 1));
        const v = (this.timeData[idx] - 128) / 128;
        y = height / 2 + v * (height * 0.46);
      } else {
        y = height / 2 + Math.sin(this.idlePhase + i * 0.12) * 5;
      }
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
  }
}

export class CurvePreviewCanvas {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.curveType = 'equal-power';
    this.fxType = 'clean';
    this.durationSec = 2.2;
    this.progress = null;
    this.width = 0;
    this.height = 0;

    this._resizeObserver = new ResizeObserver(() => this._resize());
    this._resizeObserver.observe(canvas);
    this._resize();
  }

  _resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(40, Math.floor(rect.width));
    this.height = Math.max(40, Math.floor(rect.height));
    this.canvas.width = Math.floor(this.width * dpr);
    this.canvas.height = Math.floor(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  update({ curveType, fxType, durationSec, progress }) {
    if (curveType !== undefined) this.curveType = curveType;
    if (fxType !== undefined) this.fxType = fxType;
    if (durationSec !== undefined) this.durationSec = durationSec;
    if (progress !== undefined) this.progress = progress;
    this.draw();
  }

  draw() {
    const { ctx, width, height } = this;
    const padX = 14;
    const padTop = 18;
    const padBottom = 20;
    const plotW = width - padX * 2;
    const plotH = height - padTop - padBottom;

    ctx.clearRect(0, 0, width, height);

    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = padTop + (i / 4) * plotH;
      ctx.beginPath();
      ctx.moveTo(padX, y);
      ctx.lineTo(width - padX, y);
      ctx.stroke();
    }
    for (let i = 0; i <= 4; i++) {
      const x = padX + (i / 4) * plotW;
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
      ctx.stroke();
    }

    const drawCurve = (dir, stroke, fill) => {
      ctx.beginPath();
      const steps = 80;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const g = evalCurve(this.curveType, dir, t);
        const x = padX + t * plotW;
        const y = padTop + (1 - g) * plotH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2.4;
      ctx.stroke();

      ctx.lineTo(padX + plotW, padTop + plotH);
      ctx.lineTo(padX, padTop + plotH);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };

    drawCurve('out', '#ff6b4a', 'rgba(255, 107, 74, 0.14)');
    drawCurve('in', '#2de2e6', 'rgba(45, 226, 230, 0.14)');

    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.textAlign = 'left';
    ctx.fillText('100%', padX, padTop - 6);
    ctx.fillText('0.0 с', padX, height - 5);

    const fxLabel = TRANSITION_FX_LABELS[this.fxType] || 'Чистый';
    ctx.fillStyle = this.fxType === 'clean' ? 'rgba(255,255,255,0.5)' : this.fxType === 'auto-smart' ? '#2de2e6' : '#ffcc00';
    ctx.textAlign = 'center';
    ctx.fillText(this.fxType === 'auto-smart' ? '⚡ Авто-микс' : `FX: ${fxLabel}`, width / 2, padTop - 6);

    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.textAlign = 'right';
    ctx.fillText(`${Number(this.durationSec).toFixed(1)} с`, width - padX, height - 5);

    if (this.progress !== null && this.progress >= 0 && this.progress <= 1) {
      const px = padX + this.progress * plotW;
      const gOut = evalCurve(this.curveType, 'out', this.progress);
      const gIn = evalCurve(this.curveType, 'in', this.progress);

      ctx.strokeStyle = 'rgba(255, 204, 0, 0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, padTop);
      ctx.lineTo(px, padTop + plotH);
      ctx.stroke();

      ctx.fillStyle = '#ff6b4a';
      ctx.beginPath();
      ctx.arc(px, padTop + (1 - gOut) * plotH, 4.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#2de2e6';
      ctx.beginPath();
      ctx.arc(px, padTop + (1 - gIn) * plotH, 4.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

export class VuMeterRenderer {
  constructor(canvases, getLevelsFn) {
    this.canvases = canvases.filter(Boolean);
    this.getLevels = getLevelsFn;
    this.smoothL = 0;
    this.smoothR = 0;
    this.raf = null;
    this._start();
  }

  _start() {
    const tick = () => {
      const { left, right } = this.getLevels();
      this.smoothL = left > this.smoothL ? left : this.smoothL * 0.88;
      this.smoothR = right > this.smoothR ? right : this.smoothR * 0.88;

      for (const canvas of this.canvases) {
        this._drawOne(canvas, this.smoothL, this.smoothR);
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  _drawOne(canvas, l, r) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 4) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.floor(rect.width);
    const h = Math.floor(rect.height);
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const gap = 3;
    const barH = Math.max(2, (h - gap) / 2);

    const drawBar = (y, val) => {
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      ctx.beginPath();
      ctx.roundRect(0, y, w, barH, 2);
      ctx.fill();

      const fillW = Math.max(0, Math.min(w, val * w));
      if (fillW > 0.5) {
        const grad = ctx.createLinearGradient(0, 0, w, 0);
        grad.addColorStop(0, '#38d996');
        grad.addColorStop(0.68, '#ffcc00');
        grad.addColorStop(1, '#ff5c72');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.roundRect(0, y, fillW, barH, 2);
        ctx.fill();
      }
    };

    drawBar(0, l);
    drawBar(barH + gap, r);
  }
}
