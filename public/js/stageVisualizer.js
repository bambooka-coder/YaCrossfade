// YaCrossfade Stage — Fullscreen Audio-Reactive VJ Visualizer for Second Monitor
// Receives zero-latency audio frames & track state from main player via BroadcastChannel.

const CHANNEL_NAME = 'ya-crossfade-viz';
const STORAGE_KEY = 'yaCrossfadeStagePrefs_v1';

const SCENES = ['pulsar', 'synthwave', 'cosmos', 'club', 'kaleidoscope', 'club-brand', 'newyear'];

// Preload configurable venue logo
const clubLogoImg = new Image();
clubLogoImg.src = '/api/branding/logo';
let clubLogoReady = false;
clubLogoImg.onload = () => {
  clubLogoReady = true;
};

function applyStageBranding(b) {
  if (!b) return;
  const clubName = String(b.clubName || 'YaCrossfade').trim();
  const clubSub = String(b.clubSubtitle || '').trim();
  const logoUrl = b.logoUrl || '/api/branding/logo';
  const qrSubEl = document.getElementById('stage-qr-sub');
  if (qrSubEl) qrSubEl.textContent = clubName;
  const standbySubEl = document.getElementById('stage-standby-sub');
  if (standbySubEl) standbySubEl.textContent = `${(clubSub || clubName).toUpperCase()} • ПАУЗА`;
  const clubBtn = document.getElementById('hud-scene-club-btn');
  if (clubBtn) clubBtn.textContent = clubName;
  const standbyLogo = document.getElementById('stage-standby-logo');
  if (standbyLogo) {
    standbyLogo.alt = clubName;
    if (standbyLogo.dataset.logoUrl !== logoUrl) {
      standbyLogo.dataset.logoUrl = logoUrl;
      standbyLogo.src = logoUrl;
    }
  }
  if (clubLogoImg.dataset?.logoUrl !== logoUrl) {
    clubLogoReady = false;
    clubLogoImg.dataset.logoUrl = logoUrl;
    clubLogoImg.src = logoUrl;
  }
}

fetch('/api/branding').then((r) => r.json()).then(applyStageBranding).catch(() => {});

// Champagne bubbles pool for club branding scene
const bubbles = Array.from({ length: 110 }, () => ({
  x: Math.random(),
  y: Math.random(),
  r: 1.5 + Math.random() * 5.2,
  speed: 0.0008 + Math.random() * 0.0028,
  wobble: Math.random() * Math.PI * 2,
  alpha: 0.16 + Math.random() * 0.45,
}));

// Snowflakes & fireworks pools for "Новый Год"
const snowflakes = Array.from({ length: 140 }, () => ({
  x: Math.random(),
  y: Math.random(),
  r: 1.0 + Math.random() * 3.4,
  speed: 0.0009 + Math.random() * 0.0028,
  drift: (Math.random() - 0.5) * 0.0012,
  phase: Math.random() * Math.PI * 2,
  alpha: 0.35 + Math.random() * 0.6,
}));

const fireworks = [];
let lastFireworkAt = 0;

function spawnFirework(xNorm, yNorm) {
  const colors = ['#ffd166', '#ff4d6d', '#06d6a0', '#4cc9f0', '#ffffff', '#ff9f1c'];
  const c1 = colors[Math.floor(Math.random() * colors.length)];
  const c2 = colors[Math.floor(Math.random() * colors.length)];
  const count = 42 + Math.floor(Math.random() * 24);
  const particles = [];
  for (let i = 0; i < count; i++) {
    const ang = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.14;
    const spd = 1.6 + Math.random() * 4.4;
    particles.push({
      x: xNorm * W,
      y: yNorm * H,
      vx: Math.cos(ang) * spd,
      vy: Math.sin(ang) * spd,
      color: i % 2 === 0 ? c1 : c2,
      life: 1.0,
      decay: 0.011 + Math.random() * 0.012,
      size: 1.8 + Math.random() * 2.2,
    });
  }
  fireworks.push(particles);
  if (fireworks.length > 7) fireworks.shift();
}

const PALETTES = {
  neon: { label: 'Неон', a: '#ffcc00', b: '#ff6b4a', c: '#2de2e6', bg: '#07080f' },
  cyberpunk: { label: 'Киберпанк', a: '#ff2a85', b: '#7b2cbf', c: '#00f5d4', bg: '#090312' },
  ocean: { label: 'Океан', a: '#00e5ff', b: '#2979ff', c: '#64ffda', bg: '#020b14' },
  fire: { label: 'Огонь', a: '#ffbe0b', b: '#fb5607', c: '#ff006e', bg: '#100405' },
};
const PALETTE_KEYS = ['neon', 'cyberpunk', 'ocean', 'fire'];

const FX_LABELS = {
  clean: 'Кроссфейд',
  'bass-swap': 'Bass Swap',
  'filter-sweep': 'Filter Sweep',
  'echo-out': 'Echo Out',
  'vinyl-brake': 'Vinyl Brake',
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return {
      scene: 'pulsar',
      paletteMode: 'neon', // 'neon' | 'cyberpunk' | 'ocean' | 'fire' | 'auto'
      autoCycle: false,
      showOverlay: true,
      ...(raw ? JSON.parse(raw) : {}),
    };
  } catch {
    return { scene: 'pulsar', paletteMode: 'neon', autoCycle: false, showOverlay: true };
  }
}

function savePrefs(p) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
  } catch {
    // Ignore
  }
}

const prefs = loadPrefs();
let activePaletteKey = PALETTE_KEYS.includes(prefs.paletteMode) ? prefs.paletteMode : 'neon';

// --- DOM Elements ---
const canvas = document.getElementById('stage-canvas');
const ctx = canvas.getContext('2d');
const statusEl = document.getElementById('stage-status');
const npEl = document.getElementById('stage-np');
const coverEl = document.getElementById('stage-cover');
const coverPhEl = document.getElementById('stage-cover-ph');
const titleEl = document.getElementById('stage-title');
const artistEl = document.getElementById('stage-artist');
const bpmEl = document.getElementById('stage-bpm');
const fxBadgeEl = document.getElementById('stage-fx-badge');
const bannerEl = document.getElementById('stage-banner');
const countdownEl = document.getElementById('stage-countdown');
const countdownLabelEl = document.getElementById('stage-countdown-label');
const countdownTimeEl = document.getElementById('stage-countdown-time');
const lyricsEl = document.getElementById('stage-lyrics');
const lyricPrevEl = document.getElementById('lyric-prev');
const lyricCurrentEl = document.getElementById('lyric-current');
const lyricNext1El = document.getElementById('lyric-next1');
const lyricNext2El = document.getElementById('lyric-next2');
const lyricNext3El = document.getElementById('lyric-next3');
const reactionsEl = document.getElementById('stage-reactions');
const battleEl = document.getElementById('stage-battle');
const greetingEl = document.getElementById('stage-greeting');
const qrEl = document.getElementById('stage-qr');
const qrImgEl = document.getElementById('stage-qr-img');
const standbyEl = document.getElementById('stage-standby');

let showState = {
  bannerTimer: null,
  countdownMode: 'off', // 'off' | 'newyear' | 'test10'
  countdownTargetMs: 0,
  countdownCelebrated: false,
  karaoke: true,
  strobe: false,
  showQr: false,
  standby: false,
  qrHost: '',
};

function setStandbyVisible(enabled) {
  showState.standby = Boolean(enabled);
  standbyEl?.classList.toggle('hidden', !showState.standby);
}
let lastLyricsKey = '';
let lastShowLyrics = null;
let greetingTimer = null;

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function spawnReactions(items) {
  if (!reactionsEl || !Array.isArray(items)) return;
  for (const emoji of items.slice(0, 18)) {
    const bubble = document.createElement('div');
    bubble.className = 'stage-react-bubble';
    bubble.textContent = String(emoji || '🔥');
    const leftPct = 10 + Math.random() * 80;
    const drift = Math.round((Math.random() - 0.5) * 90);
    const size = 38 + Math.round(Math.random() * 20);
    bubble.style.left = `${leftPct}%`;
    bubble.style.fontSize = `${size}px`;
    bubble.style.setProperty('--drift', `${drift}px`);
    reactionsEl.appendChild(bubble);
    setTimeout(() => bubble.remove(), 3300);
  }
}

function showGreetingCard({ guestName = 'Гость', tableNumber = '', text = '', durationMs = 12000 } = {}) {
  if (!greetingEl) return;
  if (!text) {
    greetingEl.classList.add('hidden');
    return;
  }
  const tbl = tableNumber ? ` · Столик ${escHtml(tableNumber)}` : '';
  greetingEl.innerHTML = `
    <div class="stage-greeting-from">💌 Поздравление от ${escHtml(guestName)}${tbl}</div>
    <div class="stage-greeting-text">${escHtml(text)}</div>
  `;
  greetingEl.classList.remove('hidden');
  clearTimeout(greetingTimer);
  greetingTimer = setTimeout(() => {
    greetingEl.classList.add('hidden');
  }, durationMs);
}

function renderBattleOverlay(battle) {
  if (!battleEl) return;
  if (!battle || !Array.isArray(battle.options) || battle.options.length === 0) {
    battleEl.classList.add('hidden');
    return;
  }
  const optsHtml = battle.options
    .map(
      (opt) => `
      <div class="battle-opt-row">
        <div class="battle-bar-fill" style="width:${opt.pct || 0}%"></div>
        <div class="battle-opt-text">${escHtml(opt.title)} — <span style="opacity:0.72;font-weight:500;">${escHtml(opt.artist || '')}</span></div>
        <div class="battle-opt-pct">${opt.pct || 0}% (${opt.votes || 0})</div>
      </div>`
    )
    .join('');
  battleEl.innerHTML = `
    <div class="stage-battle-head">
      <div class="stage-battle-title">⚔ ${escHtml(battle.title || 'Баттл за следующий трек')}</div>
      <div class="stage-battle-timer">${Math.max(0, battle.remainingSec || 0)} с</div>
    </div>
    ${optsHtml}
    <div style="margin-top:8px;font-size:12px;color:rgba(255,255,255,0.6);text-align:center;">
      Голосуйте с телефона по QR-коду · Всего голосов: ${battle.totalVotes || 0}
    </div>
  `;
  battleEl.classList.remove('hidden');
}

function showStageBanner(text, durationMs = 7000) {
  if (!text) {
    bannerEl.classList.add('hidden');
    return;
  }
  bannerEl.textContent = text;
  bannerEl.classList.remove('hidden');
  clearTimeout(showState.bannerTimer);
  if (durationMs > 0) {
    showState.bannerTimer = setTimeout(() => {
      bannerEl.classList.add('hidden');
    }, durationMs);
  }
}

function setCountdownMode(mode) {
  showState.countdownMode = mode || 'off';
  showState.countdownCelebrated = false;
  if (showState.countdownMode === 'newyear') {
    const now = new Date();
    const nextYear = now.getFullYear() + 1;
    showState.countdownTargetMs = new Date(nextYear, 0, 1, 0, 0, 0).getTime();
    countdownLabelEl.textContent = `До Нового ${nextYear} Года`;
    countdownEl.classList.remove('hidden');
  } else if (showState.countdownMode === 'test10') {
    showState.countdownTargetMs = Date.now() + 10_500;
    countdownLabelEl.textContent = 'Отсчёт до старта';
    countdownEl.classList.remove('hidden');
  } else {
    countdownEl.classList.add('hidden');
    countdownEl.classList.remove('final');
  }
}

function updateCountdownTick() {
  if (showState.countdownMode === 'off') return;
  const remMs = showState.countdownTargetMs - Date.now();
  if (remMs <= 0) {
    countdownTimeEl.textContent = '00:00:00';
    if (!showState.countdownCelebrated) {
      showState.countdownCelebrated = true;
      countdownEl.classList.add('final');
      showStageBanner('🎆 С НОВЫМ ГОДОМ! 🎆', 12000);
      for (let i = 0; i < 6; i++) {
        setTimeout(() => spawnFirework(0.15 + Math.random() * 0.7, 0.14 + Math.random() * 0.3), i * 260);
      }
      setTimeout(() => setCountdownMode('off'), 6000);
    }
    return;
  }
  const totalSec = Math.ceil(remMs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
  countdownTimeEl.textContent = h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  countdownEl.classList.toggle('final', totalSec <= 10);
}

function setQrVisible(visible, host = '') {
  showState.showQr = Boolean(visible);
  if (host) showState.qrHost = host;
  if (showState.showQr) {
    const src = `/api/guest/qr${showState.qrHost ? `?host=${encodeURIComponent(showState.qrHost)}` : ''}`;
    if (!qrImgEl.getAttribute('src') || qrImgEl.getAttribute('src') !== src || !qrImgEl.complete || qrImgEl.naturalWidth === 0) {
      qrImgEl.src = src;
    }
    qrEl.classList.remove('hidden');
  } else {
    qrEl.classList.add('hidden');
  }
  updateHudUI();
}

const scenePills = document.getElementById('scene-pills');
const btnPalette = document.getElementById('btn-palette');
const btnAutoCycle = document.getElementById('btn-autocycle');
const btnOverlay = document.getElementById('btn-overlay');
const btnKaraoke = document.getElementById('btn-karaoke');
const btnQr = document.getElementById('btn-qr');
const btnFullscreen = document.getElementById('btn-fullscreen');

// --- Canvas Sizing ---
let W = 1280;
let H = 720;
function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.floor(W * dpr);
  canvas.height = Math.floor(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', resize);
resize();

// --- Live Audio State ---
const freqSmooth = new Float32Array(64);
const waveSmooth = new Float32Array(64);
const peaks = new Float32Array(64);
let bass = 0;
let mid = 0;
let high = 0;
let beatPulse = 0;
let prevBass = 0;
let vuL = 0;
let vuR = 0;
let isPlaying = false;
let currentBpm = 120;
let hasReceivedFrame = false;
let lastFrameAt = 0;
let currentTrackId = null;
let currentCoverImg = null;
let currentCoverUrl = '';
let activeSenderId = null;
let activeSenderPlaying = false;
let activeSenderActionAt = 0;
let lastActiveSenderSeenAt = 0;
let lastPlayingFrameAt = 0;
let lastTitle = '';
let lastArtist = '';
let lastBpmText = '';
let lastFxText = '';
let lastShowNp = false;
let crossfadeState = { active: false, progress: 0, fx: 'clean' };
let time = 0;
let gridOffset = 0;
let autoCycleTimer = null;

// --- Scene Particle Pools ---
const stars = Array.from({ length: 220 }, () => ({
  x: (Math.random() - 0.5) * 2,
  y: (Math.random() - 0.5) * 2,
  z: Math.random(),
  pz: 1,
}));

const dust = Array.from({ length: 90 }, () => ({
  angle: Math.random() * Math.PI * 2,
  radius: 0.22 + Math.random() * 0.65,
  speed: (0.2 + Math.random() * 0.6) * (Math.random() < 0.5 ? 1 : -1),
  size: 1.2 + Math.random() * 2.8,
  alpha: 0.3 + Math.random() * 0.6,
}));

const shockwaves = [];

// --- Helpers ---
function hexToRgba(hex, alpha) {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function getPalette() {
  return PALETTES[activePaletteKey] || PALETTES.neon;
}

function updateHudUI() {
  scenePills.querySelectorAll('.hud-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.scene === prefs.scene);
  });
  const pLabel = prefs.paletteMode === 'auto' ? 'Авто' : getPalette().label;
  btnPalette.textContent = `Палитра: ${pLabel}`;
  btnAutoCycle.classList.toggle('active', Boolean(prefs.autoCycle));
  btnOverlay.classList.toggle('active', Boolean(prefs.showOverlay));
  btnKaraoke?.classList.toggle('active', Boolean(showState.karaoke));
  btnQr?.classList.toggle('active', Boolean(showState.showQr));
  npEl.classList.toggle('hidden', !prefs.showOverlay || !currentTrackId);
}

function setScene(scene) {
  if (!SCENES.includes(scene)) return;
  prefs.scene = scene;
  savePrefs(prefs);
  updateHudUI();
}

function nextScene() {
  const idx = (SCENES.indexOf(prefs.scene) + 1) % SCENES.length;
  setScene(SCENES[idx]);
}

function cyclePalette() {
  const modes = [...PALETTE_KEYS, 'auto'];
  const idx = (modes.indexOf(prefs.paletteMode) + 1) % modes.length;
  prefs.paletteMode = modes[idx];
  if (prefs.paletteMode !== 'auto') activePaletteKey = prefs.paletteMode;
  savePrefs(prefs);
  updateHudUI();
}

function rotateAutoPalette() {
  const idx = (PALETTE_KEYS.indexOf(activePaletteKey) + 1) % PALETTE_KEYS.length;
  activePaletteKey = PALETTE_KEYS[idx];
}

function restartAutoCycleTimer() {
  if (autoCycleTimer) clearInterval(autoCycleTimer);
  autoCycleTimer = null;
  if (prefs.autoCycle) {
    autoCycleTimer = setInterval(() => {
      if (isPlaying) {
        nextScene();
        if (prefs.paletteMode === 'auto') rotateAutoPalette();
      }
    }, 30000);
  }
}

function loadCoverImage(url) {
  if (!url) {
    if (currentCoverUrl !== '') {
      currentCoverImg = null;
      currentCoverUrl = '';
      coverEl.classList.add('hidden');
      coverPhEl.classList.remove('hidden');
    }
    return;
  }
  if (url === currentCoverUrl) return;
  currentCoverUrl = url;
  if (coverEl.getAttribute('src') !== url) {
    coverEl.src = url;
  }
  coverEl.classList.remove('hidden');
  coverPhEl.classList.add('hidden');

  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (currentCoverUrl === url) {
      currentCoverImg = img;
    }
  };
  img.onerror = () => {
    if (currentCoverUrl === url) {
      currentCoverImg = null;
    }
  };
  img.src = url;
}

// --- BroadcastChannel ---
const channel = new BroadcastChannel(CHANNEL_NAME);

function sendHello() {
  channel.postMessage({ type: 'viz-hello' });
}

channel.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'viz-branding') {
    applyStageBranding(msg.branding);
    return;
  }

  if (msg.type === 'viz-show-sync') {
    if (typeof msg.karaoke === 'boolean') {
      showState.karaoke = msg.karaoke;
      if (!showState.karaoke) lyricsEl.classList.add('hidden');
    }
    if (typeof msg.strobe === 'boolean') {
      showState.strobe = msg.strobe;
    }
    if (typeof msg.showQr === 'boolean') {
      setQrVisible(msg.showQr, msg.qrHost || showState.qrHost);
    }
    if (typeof msg.standby === 'boolean') {
      setStandbyVisible(msg.standby);
    }
    if (typeof msg.countdown === 'string' && msg.countdown !== showState.countdownMode) {
      setCountdownMode(msg.countdown);
    }
    updateHudUI();
    return;
  }

  if (msg.type === 'viz-show') {
    if (msg.action === 'banner') {
      showStageBanner(msg.text, msg.durationMs ?? 7000);
    } else if (msg.action === 'hide-banner') {
      showStageBanner('', 0);
    } else if (msg.action === 'countdown') {
      setCountdownMode(msg.mode);
    } else if (msg.action === 'karaoke') {
      showState.karaoke = Boolean(msg.enabled);
      if (!showState.karaoke) lyricsEl.classList.add('hidden');
      updateHudUI();
    } else if (msg.action === 'strobe') {
      showState.strobe = Boolean(msg.enabled);
    } else if (msg.action === 'qr') {
      setQrVisible(msg.enabled, msg.host || '');
    } else if (msg.action === 'standby') {
      setStandbyVisible(msg.enabled);
    } else if (msg.action === 'reactions') {
      spawnReactions(msg.items);
    } else if (msg.action === 'greeting') {
      showGreetingCard(msg);
    } else if (msg.action === 'battle') {
      renderBattleOverlay(msg.battle);
    } else if (msg.action === 'scene') {
      setScene(msg.scene);
    }
    return;
  }

  if (msg.type !== 'viz-frame') return;

  const now = performance.now();
  const msgSender = msg.senderId || 'legacy';
  const actionAt = Number(msg.lastActionAt) || 0;
  const msgPlaying = Boolean(msg.playing);

  if (activeSenderId && msgSender !== activeSenderId && now - lastActiveSenderSeenAt < 4500) {
    if (activeSenderPlaying && !msgPlaying) {
      return;
    }
    if (msgPlaying === activeSenderPlaying && actionAt <= activeSenderActionAt) {
      return;
    }
  }
  activeSenderId = msgSender;
  activeSenderPlaying = msgPlaying;
  if (actionAt > activeSenderActionAt) activeSenderActionAt = actionAt;
  lastActiveSenderSeenAt = now;
  if (msgPlaying) {
    lastPlayingFrameAt = now;
  }

  hasReceivedFrame = true;
  lastFrameAt = now;
  if (!statusEl.classList.contains('hidden')) {
    statusEl.classList.add('hidden');
  }

  isPlaying = Boolean(msg.playing);
  const nextBpmText = msg.bpm ? `${msg.bpm} BPM` : '';
  if (nextBpmText !== lastBpmText) {
    lastBpmText = nextBpmText;
    if (nextBpmText) {
      bpmEl.textContent = nextBpmText;
      bpmEl.classList.remove('hidden');
    } else {
      bpmEl.classList.add('hidden');
    }
  }

  vuL = vuL * 0.7 + (msg.vuL || 0) * 0.3;
  vuR = vuR * 0.7 + (msg.vuR || 0) * 0.3;

  if (msg.freq && msg.freq.length) {
    for (let i = 0; i < 64; i++) {
      const target = (msg.freq[i] || 0) / 255;
      freqSmooth[i] = target > freqSmooth[i] ? freqSmooth[i] * 0.4 + target * 0.6 : freqSmooth[i] * 0.84 + target * 0.16;
      if (freqSmooth[i] > peaks[i]) peaks[i] = freqSmooth[i];
      else peaks[i] = Math.max(0.01, peaks[i] - 0.012);
    }
  }
  if (msg.wave && msg.wave.length) {
    for (let i = 0; i < 64; i++) {
      const target = ((msg.wave[i] ?? 128) - 128) / 128;
      waveSmooth[i] = waveSmooth[i] * 0.5 + target * 0.5;
    }
  }

  const rawBass = msg.bass ?? 0;
  bass = bass * 0.72 + rawBass * 0.28;
  mid = mid * 0.76 + (msg.mid ?? 0) * 0.24;
  high = high * 0.78 + (msg.high ?? 0) * 0.22;

  if (rawBass > 0.36 && rawBass - prevBass > 0.09) {
    beatPulse = 1.0;
    shockwaves.push({ r: 0.09, alpha: 0.75 });
    if (shockwaves.length > 8) shockwaves.shift();
  }
  prevBass = rawBass;

  if (msg.bpm) {
    currentBpm = msg.bpm;
  }

  if (msg.track) {
    const isNewTrack = msg.track.id !== currentTrackId;
    currentTrackId = msg.track.id;

    const nextTitle = msg.track.title || 'Без названия';
    if (nextTitle !== lastTitle) {
      lastTitle = nextTitle;
      titleEl.textContent = nextTitle;
    }

    const nextArtist = msg.track.artist || '';
    if (nextArtist !== lastArtist) {
      lastArtist = nextArtist;
      artistEl.textContent = nextArtist;
    }

    loadCoverImage(msg.track.coverUrl || '');

    const showNp = Boolean(prefs.showOverlay);
    if (showNp !== lastShowNp) {
      lastShowNp = showNp;
      npEl.classList.toggle('hidden', !showNp);
    }

    if (isNewTrack) {
      npEl.classList.add('bump');
      setTimeout(() => npEl.classList.remove('bump'), 350);
      if (prefs.paletteMode === 'auto') rotateAutoPalette();
      if (prefs.autoCycle && hasReceivedFrame) nextScene();
    }
  }

  if (msg.crossfade) {
    crossfadeState = msg.crossfade;
    const nextFxText = crossfadeState.active
      ? `${FX_LABELS[crossfadeState.fx] || 'Кроссфейд'} · ${Math.round((crossfadeState.progress || 0) * 100)}%`
      : '';
    if (nextFxText !== lastFxText) {
      lastFxText = nextFxText;
      if (nextFxText) {
        fxBadgeEl.textContent = nextFxText;
        fxBadgeEl.classList.remove('hidden');
      } else {
        fxBadgeEl.classList.add('hidden');
      }
    }
  }

  // Synced 5-line karaoke teleprompter (diff-guarded to eliminate flicker)
  const lyr = msg.lyrics;
  const shouldShowLyrics = Boolean(showState.karaoke && lyr && (lyr.current || lyr.next1 || lyr.next));
  if (shouldShowLyrics !== lastShowLyrics) {
    lastShowLyrics = shouldShowLyrics;
    lyricsEl.classList.toggle('hidden', !shouldShowLyrics);
  }
  if (shouldShowLyrics) {
    const p = lyr.prev || '';
    const c = lyr.current || '';
    const n1 = lyr.next1 ?? lyr.next ?? '';
    const n2 = lyr.next2 || '';
    const n3 = lyr.next3 || '';
    const key = `${p}\0${c}\0${n1}\0${n2}\0${n3}`;
    if (key !== lastLyricsKey) {
      lastLyricsKey = key;
      if (lyricPrevEl) lyricPrevEl.textContent = p;
      if (lyricCurrentEl) lyricCurrentEl.textContent = c;
      if (lyricNext1El) lyricNext1El.textContent = n1;
      if (lyricNext2El) lyricNext2El.textContent = n2;
      if (lyricNext3El) lyricNext3El.textContent = n3;
    }
  } else if (lastLyricsKey !== '') {
    lastLyricsKey = '';
  }
});

sendHello();
setInterval(() => {
  channel.postMessage({ type: 'viz-ping' });
  if (hasReceivedFrame && performance.now() - lastFrameAt > 5000) {
    statusEl.classList.remove('hidden');
  }
}, 1500);

// --- Auto-Hiding HUD ---
let hudHideTimer = null;
function wakeHud() {
  document.body.classList.remove('hud-hidden');
  if (hudHideTimer) clearTimeout(hudHideTimer);
  hudHideTimer = setTimeout(() => {
    document.body.classList.add('hud-hidden');
  }, 2600);
}
window.addEventListener('mousemove', wakeHud);
window.addEventListener('mousedown', wakeHud);
wakeHud();

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

// --- Bind Controls & Shortcuts ---
scenePills.querySelectorAll('.hud-btn').forEach((btn) => {
  btn.addEventListener('click', () => setScene(btn.dataset.scene));
});
btnPalette.addEventListener('click', cyclePalette);
btnAutoCycle.addEventListener('click', () => {
  prefs.autoCycle = !prefs.autoCycle;
  savePrefs(prefs);
  restartAutoCycleTimer();
  updateHudUI();
});
function toggleKaraoke() {
  showState.karaoke = !showState.karaoke;
  if (!showState.karaoke) lyricsEl.classList.add('hidden');
  updateHudUI();
  channel.postMessage({ type: 'viz-show-state', karaoke: showState.karaoke, showQr: showState.showQr });
}

function toggleQr() {
  setQrVisible(!showState.showQr, showState.qrHost);
  channel.postMessage({ type: 'viz-show-state', karaoke: showState.karaoke, showQr: showState.showQr });
}

btnOverlay.addEventListener('click', () => {
  prefs.showOverlay = !prefs.showOverlay;
  savePrefs(prefs);
  updateHudUI();
});
btnKaraoke?.addEventListener('click', toggleKaraoke);
btnQr?.addEventListener('click', toggleQr);
btnFullscreen.addEventListener('click', toggleFullscreen);
canvas.addEventListener('dblclick', toggleFullscreen);

window.addEventListener('keydown', (e) => {
  wakeHud();
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const code = e.code;
  if (code === 'Digit1' || code === 'Numpad1') setScene('pulsar');
  else if (code === 'Digit2' || code === 'Numpad2') setScene('synthwave');
  else if (code === 'Digit3' || code === 'Numpad3') setScene('cosmos');
  else if (code === 'Digit4' || code === 'Numpad4') setScene('club');
  else if (code === 'Digit5' || code === 'Numpad5') setScene('kaleidoscope');
  else if (code === 'Digit6' || code === 'Numpad6') setScene('club-brand');
  else if (code === 'Digit7' || code === 'Numpad7') setScene('newyear');
  else if (code === 'KeyC') cyclePalette();
  else if (code === 'KeyA') {
    prefs.autoCycle = !prefs.autoCycle;
    savePrefs(prefs);
    restartAutoCycleTimer();
    updateHudUI();
  } else if (code === 'KeyT') {
    prefs.showOverlay = !prefs.showOverlay;
    savePrefs(prefs);
    updateHudUI();
  } else if (code === 'KeyF') {
    toggleFullscreen();
  } else if (code === 'Space') {
    e.preventDefault();
    channel.postMessage({ type: 'viz-cmd', action: 'toggle-play' });
  } else if (code === 'KeyN') {
    channel.postMessage({ type: 'viz-cmd', action: 'next' });
  } else if (code === 'KeyP') {
    channel.postMessage({ type: 'viz-cmd', action: 'prev' });
  } else if (code === 'KeyK') {
    toggleKaraoke();
  } else if (code === 'KeyS') {
    showState.strobe = !showState.strobe;
  } else if (code === 'KeyQ') {
    toggleQr();
  }
});

updateHudUI();
restartAutoCycleTimer();

// --- Idle Synthetic Signal (gentle breathing when paused/waiting) ---
function tickIdleSignal() {
  if (!isPlaying || performance.now() - lastFrameAt > 1200) {
    bass = 0.14 + 0.08 * Math.sin(time * 1.6);
    mid = 0.12 + 0.06 * Math.sin(time * 2.1 + 1);
    high = 0.1 + 0.05 * Math.cos(time * 2.6);
    for (let i = 0; i < 64; i++) {
      freqSmooth[i] = 0.12 + 0.1 * Math.sin(time * 1.8 + i * 0.24) * Math.sin(time * 0.7 + i * 0.09);
      waveSmooth[i] = Math.sin(time * 2.2 + i * 0.22) * 0.16;
      peaks[i] = Math.max(peaks[i] * 0.96, freqSmooth[i]);
    }
  }
  beatPulse *= 0.91;
}

// ========================================================
// 5 FULLSCREEN VJ SCENES
// ========================================================

function drawPulsar(pal) {
  const cx = W / 2;
  const cy = H / 2;
  const minDim = Math.min(W, H);
  const baseR = minDim * (0.16 + bass * 0.045 + beatPulse * 0.025);

  // Deep radial background glow
  const bgGrad = ctx.createRadialGradient(cx, cy, baseR * 0.3, cx, cy, minDim * 0.72);
  bgGrad.addColorStop(0, hexToRgba(pal.a, 0.22 + beatPulse * 0.18));
  bgGrad.addColorStop(0.45, hexToRgba(pal.b, 0.1 + bass * 0.12));
  bgGrad.addColorStop(1, pal.bg);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // Orbiting glowing dust particles
  for (const p of dust) {
    p.angle += p.speed * 0.004 * (1 + bass * 2.5);
    const r = p.radius * minDim * (0.88 + mid * 0.16);
    const px = cx + Math.cos(p.angle) * r;
    const py = cy + Math.sin(p.angle) * r;
    ctx.fillStyle = hexToRgba(pal.c, p.alpha * (0.45 + high * 0.55));
    ctx.beginPath();
    ctx.arc(px, py, p.size * (1 + beatPulse * 0.5), 0, Math.PI * 2);
    ctx.fill();
  }

  // Shockwave rings on kick
  for (let i = shockwaves.length - 1; i >= 0; i--) {
    const sw = shockwaves[i];
    sw.r += 0.012 + bass * 0.012;
    sw.alpha *= 0.945;
    if (sw.alpha < 0.02) {
      shockwaves.splice(i, 1);
      continue;
    }
    ctx.strokeStyle = hexToRgba(pal.c, sw.alpha);
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(cx, cy, sw.r * minDim, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 128 mirrored radial spectrum rays
  const rayCount = 128;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(time * 0.08);
  for (let i = 0; i < rayCount; i++) {
    const idx = i < 64 ? i : 127 - i;
    const v = freqSmooth[idx];
    const angle = (i / rayCount) * Math.PI * 2;
    const len = 10 + v * minDim * 0.25;
    const x1 = Math.cos(angle) * (baseR + 8);
    const y1 = Math.sin(angle) * (baseR + 8);
    const x2 = Math.cos(angle) * (baseR + 8 + len);
    const y2 = Math.sin(angle) * (baseR + 8 + len);

    const t = idx / 63;
    ctx.strokeStyle = t < 0.35 ? pal.a : t < 0.7 ? pal.b : pal.c;
    ctx.lineWidth = Math.max(2, minDim * 0.0045);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }
  ctx.restore();

  // Central orb with clipped album cover
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, baseR, 0, Math.PI * 2);
  ctx.closePath();
  ctx.shadowColor = crossfadeState.active ? pal.c : pal.a;
  ctx.shadowBlur = 28 + beatPulse * 24;
  ctx.fillStyle = '#0c0e15';
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.clip();

  if (currentCoverImg) {
    ctx.translate(cx, cy);
    ctx.rotate(time * 0.14);
    ctx.drawImage(currentCoverImg, -baseR, -baseR, baseR * 2, baseR * 2);
  } else {
    const orbGrad = ctx.createLinearGradient(cx - baseR, cy - baseR, cx + baseR, cy + baseR);
    orbGrad.addColorStop(0, pal.a);
    orbGrad.addColorStop(0.5, pal.b);
    orbGrad.addColorStop(1, pal.c);
    ctx.fillStyle = orbGrad;
    ctx.fillRect(cx - baseR, cy - baseR, baseR * 2, baseR * 2);
  }
  ctx.restore();

  // Glowing rim ring
  ctx.strokeStyle = hexToRgba(crossfadeState.active ? '#ffffff' : pal.a, 0.85);
  ctx.lineWidth = 3 + beatPulse * 3;
  ctx.beginPath();
  ctx.arc(cx, cy, baseR, 0, Math.PI * 2);
  ctx.stroke();
}

function drawSynthwave(pal) {
  const horizonY = H * 0.56;
  const cx = W / 2;

  // Sky gradient
  const sky = ctx.createLinearGradient(0, 0, 0, horizonY);
  sky.addColorStop(0, pal.bg);
  sky.addColorStop(0.7, hexToRgba(pal.b, 0.28 + bass * 0.2));
  sky.addColorStop(1, hexToRgba(pal.a, 0.45 + beatPulse * 0.22));
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, horizonY);

  // Retro pulsing sun with horizontal slices
  const sunR = Math.min(W, H) * (0.19 + bass * 0.035);
  const sunY = horizonY - sunR * 0.28;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, sunY, sunR, 0, Math.PI * 2);
  ctx.clip();
  const sunGrad = ctx.createLinearGradient(cx, sunY - sunR, cx, sunY + sunR);
  sunGrad.addColorStop(0, pal.a);
  sunGrad.addColorStop(0.6, pal.b);
  sunGrad.addColorStop(1, '#ff006e');
  ctx.fillStyle = sunGrad;
  ctx.fillRect(cx - sunR, sunY - sunR, sunR * 2, sunR * 2);

  // Scanline cutouts
  ctx.fillStyle = pal.bg;
  for (let i = 0; i < 6; i++) {
    const sy = sunY + i * (sunR * 0.16) - sunR * 0.05;
    const sh = 3 + i * 2.4;
    ctx.fillRect(cx - sunR, sy, sunR * 2, sh);
  }
  ctx.restore();

  // Twin horizon spectrum mountains
  ctx.beginPath();
  ctx.moveTo(0, horizonY);
  const steps = 64;
  for (let i = 0; i <= steps; i++) {
    const idx = i < 32 ? 31 - i : i - 32;
    const amp = freqSmooth[idx] * H * 0.22;
    const x = (i / steps) * W;
    ctx.lineTo(x, horizonY - amp);
  }
  ctx.lineTo(W, horizonY);
  ctx.closePath();
  ctx.fillStyle = hexToRgba(pal.bg, 0.85);
  ctx.fill();
  ctx.strokeStyle = pal.c;
  ctx.lineWidth = 2.5;
  ctx.stroke();

  // Ground fill
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, horizonY, W, H - horizonY);

  // 3D perspective scrolling neon grid
  const speed = (currentBpm / 120) * (0.012 + bass * 0.018);
  gridOffset = (gridOffset + speed) % 1;

  ctx.strokeStyle = hexToRgba(pal.c, 0.55 + mid * 0.35);
  ctx.lineWidth = 1.6;
  const gridLines = 16;
  for (let i = 0; i < gridLines; i++) {
    const t = Math.pow((i + gridOffset) / gridLines, 2.2);
    const y = horizonY + t * (H - horizonY);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.stroke();
  }

  ctx.strokeStyle = hexToRgba(pal.b, 0.5 + bass * 0.3);
  const cols = 18;
  for (let i = -cols; i <= cols; i++) {
    const xBottom = cx + i * (W / 10);
    const xTop = cx + i * (W / 70);
    ctx.beginPath();
    ctx.moveTo(xTop, horizonY);
    ctx.lineTo(xBottom, H);
    ctx.stroke();
  }

  // Horizon glow line
  ctx.strokeStyle = pal.a;
  ctx.lineWidth = 3 + beatPulse * 3;
  ctx.shadowColor = pal.a;
  ctx.shadowBlur = 16;
  ctx.beginPath();
  ctx.moveTo(0, horizonY);
  ctx.lineTo(W, horizonY);
  ctx.stroke();
  ctx.shadowBlur = 0;
}

function drawCosmos(pal) {
  ctx.fillStyle = hexToRgba(pal.bg, 0.28);
  ctx.fillRect(0, 0, W, H);

  // Multi-layered pulsing nebula clouds
  const clouds = [
    { x: W * (0.3 + 0.1 * Math.sin(time * 0.25)), y: H * 0.4, r: Math.max(W, H) * (0.36 + bass * 0.12), c: pal.b },
    { x: W * (0.7 + 0.1 * Math.cos(time * 0.2)), y: H * 0.55, r: Math.max(W, H) * (0.34 + mid * 0.12), c: pal.c },
    { x: W * 0.5, y: H * (0.5 + 0.08 * Math.sin(time * 0.3)), r: Math.max(W, H) * (0.28 + beatPulse * 0.14), c: pal.a },
  ];
  for (const cl of clouds) {
    const g = ctx.createRadialGradient(cl.x, cl.y, 10, cl.x, cl.y, cl.r);
    g.addColorStop(0, hexToRgba(cl.c, 0.24));
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }

  // 3D Warp-speed starfield
  const cx = W / 2;
  const cy = H / 2;
  const starSpeed = 0.004 + bass * 0.02 + beatPulse * 0.025;
  for (const s of stars) {
    s.pz = s.z;
    s.z -= starSpeed;
    if (s.z <= 0.02) {
      s.x = (Math.random() - 0.5) * 2;
      s.y = (Math.random() - 0.5) * 2;
      s.z = 1;
      s.pz = 1;
    }
    const sx = cx + (s.x / s.z) * cx;
    const sy = cy + (s.y / s.z) * cy;
    const px = cx + (s.x / s.pz) * cx;
    const py = cy + (s.y / s.pz) * cy;

    const alpha = Math.min(1, (1 - s.z) * 1.2);
    ctx.strokeStyle = hexToRgba(s.z < 0.3 ? pal.c : '#ffffff', alpha);
    ctx.lineWidth = Math.max(1, (1 - s.z) * 3.2);
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(sx, sy);
    ctx.stroke();
  }

  // Dual flowing glowing waveform ribbons
  const drawRibbon = (color, ampScale, phase, offset) => {
    ctx.beginPath();
    for (let i = 0; i < 64; i++) {
      const x = (i / 63) * W;
      const wv = waveSmooth[i] * H * ampScale;
      const flow = Math.sin(time * 2.2 + i * 0.16 + phase) * 22 * (0.4 + mid);
      const y = cy + offset + wv + flow;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 3 + beatPulse * 2;
    ctx.shadowColor = color;
    ctx.shadowBlur = 18;
    ctx.stroke();
    ctx.shadowBlur = 0;
  };
  drawRibbon(pal.a, 0.32, 0, -14);
  drawRibbon(pal.c, 0.28, Math.PI * 0.65, 14);
}

function drawClub(pal) {
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);

  // Volumetric sweeping spotlight beams from top corners
  const drawBeam = (originX, angle, color, alpha) => {
    ctx.save();
    ctx.translate(originX, -40);
    ctx.rotate(angle);
    const beamLen = Math.max(W, H) * 1.4;
    const beamGrad = ctx.createLinearGradient(0, 0, 0, beamLen);
    beamGrad.addColorStop(0, hexToRgba(color, alpha));
    beamGrad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = beamGrad;
    ctx.beginPath();
    ctx.moveTo(-25, 0);
    ctx.lineTo(25, 0);
    ctx.lineTo(240, beamLen);
    ctx.lineTo(-240, beamLen);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };

  drawBeam(W * 0.15, -0.35 + Math.sin(time * 1.1) * 0.45, pal.a, 0.2 + bass * 0.2);
  drawBeam(W * 0.85, 0.35 - Math.cos(time * 0.95) * 0.45, pal.c, 0.2 + high * 0.25);
  drawBeam(W * 0.5, Math.sin(time * 0.7) * 0.55, pal.b, 0.14 + mid * 0.2);

  // Full-width mirrored club spectrum bars
  const half = 40;
  const total = half * 2;
  const gap = 4;
  const barW = Math.max(3, (W - gap * (total - 1)) / total);
  const centerY = H * 0.52;

  for (let i = 0; i < half; i++) {
    const idx = Math.floor((i / half) * 58);
    const v = freqSmooth[idx];
    const pk = peaks[idx];
    const barH = Math.max(6, v * H * 0.42);
    const peakOffset = pk * H * 0.42 + 8;

    const grad = ctx.createLinearGradient(0, centerY - barH, 0, centerY + barH);
    grad.addColorStop(0, pal.c);
    grad.addColorStop(0.5, pal.a);
    grad.addColorStop(1, pal.b);

    const xR = W / 2 + i * (barW + gap) + gap / 2;
    const xL = W / 2 - (i + 1) * (barW + gap) + gap / 2;

    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(xR, centerY - barH, barW, barH * 2, 4);
    ctx.roundRect(xL, centerY - barH, barW, barH * 2, 4);
    ctx.fill();

    // Floating white peak caps
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    ctx.fillRect(xR, centerY - peakOffset, barW, 3);
    ctx.fillRect(xL, centerY - peakOffset, barW, 3);
    ctx.fillRect(xR, centerY + peakOffset - 3, barW, 3);
    ctx.fillRect(xL, centerY + peakOffset - 3, barW, 3);
  }
}

function drawKaleidoscope(pal) {
  // Subtle trail persistence
  ctx.fillStyle = hexToRgba(pal.bg, 0.22);
  ctx.fillRect(0, 0, W, H);

  const cx = W / 2;
  const cy = H / 2;
  const minDim = Math.min(W, H);
  const petals = 10;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(time * 0.18 + beatPulse * 0.08);

  for (let p = 0; p < petals; p++) {
    ctx.save();
    ctx.rotate((p / petals) * Math.PI * 2);

    ctx.beginPath();
    for (let i = 0; i < 48; i++) {
      const t = i / 47;
      const v = freqSmooth[i];
      const wv = waveSmooth[i];
      const r = minDim * (0.06 + t * 0.42 + v * 0.14 + beatPulse * 0.05);
      const ang = t * 0.9 + wv * 0.8 + Math.sin(time * 1.4 + t * 4) * 0.15;
      const x = Math.cos(ang) * r;
      const y = Math.sin(ang) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    const color = p % 3 === 0 ? pal.a : p % 3 === 1 ? pal.b : pal.c;
    ctx.strokeStyle = hexToRgba(color, 0.72);
    ctx.lineWidth = 2.4 + bass * 2.5;
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;
    ctx.stroke();

    // Mirrored petal
    ctx.scale(1, -1);
    ctx.stroke();
    ctx.restore();
  }

  // Center jewel
  const jR = minDim * (0.04 + bass * 0.045);
  ctx.shadowColor = pal.a;
  ctx.shadowBlur = 24;
  ctx.fillStyle = pal.a;
  ctx.beginPath();
  ctx.arc(0, 0, jR, 0, Math.PI * 2);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.restore();
}

function drawClubBrand() {
  const cx = W / 2;
  const cy = H * 0.48;
  const minDim = Math.min(W, H);

  // Warm burgundy-velvet & gold banquet backdrop
  const bg = ctx.createRadialGradient(cx, cy, minDim * 0.08, cx, cy, Math.max(W, H) * 0.72);
  bg.addColorStop(0, `rgba(110, 32, 24, ${0.95})`);
  bg.addColorStop(0.42, '#2d0b0e');
  bg.addColorStop(1, '#0b0405');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Sweeping warm champagne spotlights
  const drawSpot = (ox, angle, alpha) => {
    ctx.save();
    ctx.translate(ox, -50);
    ctx.rotate(angle);
    const len = Math.max(W, H) * 1.4;
    const g = ctx.createLinearGradient(0, 0, 0, len);
    g.addColorStop(0, `rgba(255, 224, 150, ${alpha})`);
    g.addColorStop(0.6, `rgba(218, 165, 65, ${alpha * 0.28})`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(-24, 0);
    ctx.lineTo(24, 0);
    ctx.lineTo(260, len);
    ctx.lineTo(-260, len);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };
  drawSpot(W * 0.14, -0.32 + Math.sin(time * 0.65) * 0.3, 0.18 + mid * 0.18);
  drawSpot(W * 0.86, 0.32 - Math.cos(time * 0.58) * 0.3, 0.18 + high * 0.2);

  // Rising golden champagne bubbles
  for (const b of bubbles) {
    b.y -= b.speed * (1 + bass * 2.4 + beatPulse * 1.4);
    b.wobble += 0.025;
    if (b.y < -0.04) {
      b.y = 1.04;
      b.x = Math.random();
    }
    const bx = (b.x + Math.sin(b.wobble) * 0.012) * W;
    const by = b.y * H;
    ctx.fillStyle = `rgba(255, 222, 138, ${b.alpha * (0.65 + high * 0.45)})`;
    ctx.beginPath();
    ctx.arc(bx, by, b.r * (1 + beatPulse * 0.22), 0, Math.PI * 2);
    ctx.fill();
  }

  // Golden radial Art-Deco spectrum halo around club emblem
  const haloR = minDim * (0.26 + bass * 0.03 + beatPulse * 0.02);
  ctx.save();
  ctx.translate(cx, cy);
  const rays = 96;
  for (let i = 0; i < rays; i++) {
    const idx = i < 48 ? i : 95 - i;
    const v = freqSmooth[Math.min(63, idx)];
    const ang = (i / rays) * Math.PI * 2 - Math.PI / 2;
    const len = 6 + v * minDim * 0.15;
    ctx.strokeStyle = i % 2 === 0
      ? `rgba(255, 214, 112, ${0.42 + v * 0.52})`
      : `rgba(232, 152, 72, ${0.35 + v * 0.55})`;
    ctx.lineWidth = Math.max(2, minDim * 0.0042);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(Math.cos(ang) * haloR, Math.sin(ang) * haloR);
    ctx.lineTo(Math.cos(ang) * (haloR + len), Math.sin(ang) * (haloR + len));
    ctx.stroke();
  }
  ctx.restore();

  // Pulsing golden aura behind logo
  const aura = ctx.createRadialGradient(cx, cy, minDim * 0.06, cx, cy, minDim * (0.34 + beatPulse * 0.06));
  aura.addColorStop(0, `rgba(255, 218, 128, ${0.36 + beatPulse * 0.22})`);
  aura.addColorStop(0.55, `rgba(214, 126, 48, ${0.14 + bass * 0.12})`);
  aura.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = aura;
  ctx.beginPath();
  ctx.arc(cx, cy, minDim * 0.42, 0, Math.PI * 2);
  ctx.fill();

  // Centered venue logo
  if (clubLogoReady && clubLogoImg.naturalWidth > 0) {
    const aspect = clubLogoImg.naturalWidth / clubLogoImg.naturalHeight;
    const scale = 1 + bass * 0.055 + beatPulse * 0.045;
    const drawH = minDim * 0.44 * scale;
    const drawW = drawH * aspect;
    ctx.save();
    ctx.shadowColor = crossfadeState.active ? '#fff0b8' : '#e6a83a';
    ctx.shadowBlur = 24 + beatPulse * 26;
    ctx.drawImage(clubLogoImg, cx - drawW / 2, cy - drawH / 2, drawW, drawH);
    ctx.restore();
  }

  // Subtle mirrored warm gold equalizer at bottom edge
  const half = 36;
  const gap = 4;
  const barW = Math.max(3, (W * 0.72) / (half * 2) - gap);
  const startR = cx + gap / 2;
  const startL = cx - gap / 2 - barW;
  for (let i = 0; i < half; i++) {
    const v = freqSmooth[Math.floor((i / half) * 56)];
    const h = Math.max(3, v * H * 0.11);
    const grad = ctx.createLinearGradient(0, H - h, 0, H);
    grad.addColorStop(0, '#ffe8a3');
    grad.addColorStop(1, 'rgba(186, 86, 36, 0.25)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(startR + i * (barW + gap), H - h, barW, h, [3, 3, 0, 0]);
    ctx.roundRect(startL - i * (barW + gap), H - h, barW, h, [3, 3, 0, 0]);
    ctx.fill();
  }

  // Extra golden firework sparks during active DJ crossfade
  if (crossfadeState.active && performance.now() - lastFireworkAt > 420) {
    lastFireworkAt = performance.now();
    spawnFirework(0.2 + Math.random() * 0.6, 0.18 + Math.random() * 0.3);
  }
  for (let f = fireworks.length - 1; f >= 0; f--) {
    const arr = fireworks[f];
    let alive = 0;
    for (const p of arr) {
      if (p.life <= 0) continue;
      alive++;
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.06;
      p.life -= p.decay;
      ctx.fillStyle = hexToRgba(p.color, Math.max(0, p.life));
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    if (alive === 0) fireworks.splice(f, 1);
  }
}

function drawNewYear() {
  const cx = W / 2;

  // Starry midnight winter sky
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, '#030816');
  sky.addColorStop(0.6, '#07142e');
  sky.addColorStop(1, '#0d223f');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);

  // Aurora ribbons driven by live waveform
  const drawAurora = (yBase, color, alpha, phase) => {
    ctx.beginPath();
    for (let i = 0; i < 64; i++) {
      const x = (i / 63) * W;
      const y = yBase + Math.sin(time * 0.9 + i * 0.18 + phase) * 38 + waveSmooth[i] * 55;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineTo(W, 0);
    ctx.lineTo(0, 0);
    ctx.closePath();
    const ag = ctx.createLinearGradient(0, yBase - 80, 0, yBase + 60);
    ag.addColorStop(0, 'rgba(0,0,0,0)');
    ag.addColorStop(1, hexToRgba(color, alpha));
    ctx.fillStyle = ag;
    ctx.fill();
  };
  drawAurora(H * 0.28, '#06d6a0', 0.16 + mid * 0.14, 0);
  drawAurora(H * 0.34, '#4cc9f0', 0.12 + high * 0.12, 2.2);

  // Beat-reactive Fireworks (Салют)
  const now = performance.now();
  if (
    ((beatPulse > 0.78 && bass > 0.42 && now - lastFireworkAt > 850) ||
      (crossfadeState.active && now - lastFireworkAt > 380))
  ) {
    lastFireworkAt = now;
    const xPos = Math.random() < 0.5 ? 0.14 + Math.random() * 0.22 : 0.64 + Math.random() * 0.22;
    spawnFirework(xPos, 0.16 + Math.random() * 0.26);
  }
  for (let f = fireworks.length - 1; f >= 0; f--) {
    const arr = fireworks[f];
    let alive = 0;
    for (const p of arr) {
      if (p.life <= 0) continue;
      alive++;
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.055;
      p.life -= p.decay;
      ctx.fillStyle = hexToRgba(p.color, Math.max(0, p.life));
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    if (alive === 0) fireworks.splice(f, 1);
  }

  // Audio-reactive glowing spiral New Year Tree in the center
  const treeTopY = H * 0.19;
  const treeBotY = H * 0.84;
  const treeH = treeBotY - treeTopY;
  const treeMaxW = Math.min(W, H) * 0.28;
  const bulbColors = ['#ffd166', '#ff4d6d', '#06d6a0', '#4cc9f0', '#ff9f1c'];

  // Soft emerald glow under tree
  const treeGlow = ctx.createRadialGradient(cx, treeTopY + treeH * 0.6, 20, cx, treeTopY + treeH * 0.6, treeMaxW * 1.45);
  treeGlow.addColorStop(0, `rgba(16, 185, 129, ${0.26 + bass * 0.16})`);
  treeGlow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = treeGlow;
  ctx.beginPath();
  ctx.arc(cx, treeTopY + treeH * 0.6, treeMaxW * 1.5, 0, Math.PI * 2);
  ctx.fill();

  // Luminous spiral ribbon around cone
  ctx.beginPath();
  const turns = 7.5;
  const pts = 180;
  for (let i = 0; i <= pts; i++) {
    const t = i / pts;
    const freqV = freqSmooth[Math.floor(t * 58)];
    const r = t * treeMaxW * (1 + freqV * 0.18 + beatPulse * 0.04);
    const ang = t * turns * Math.PI * 2 + time * 0.9;
    const px = cx + Math.cos(ang) * r;
    const py = treeTopY + t * treeH;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.strokeStyle = '#18d49c';
  ctx.lineWidth = 3 + bass * 2;
  ctx.shadowColor = '#06d6a0';
  ctx.shadowBlur = 14;
  ctx.stroke();
  ctx.shadowBlur = 0;

  // Ornaments along spiral pulsing to spectrum
  for (let i = 0; i < 42; i++) {
    const t = (i + 1) / 43;
    const v = freqSmooth[Math.floor(t * 60)];
    const r = t * treeMaxW * (1 + v * 0.12);
    const ang = t * turns * Math.PI * 2 + time * 0.9;
    const px = cx + Math.cos(ang) * r;
    const py = treeTopY + t * treeH;
    const col = bulbColors[i % bulbColors.length];
    const sz = 3.2 + v * 5.2 + beatPulse * 1.4;
    ctx.shadowColor = col;
    ctx.shadowBlur = 12;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(px, py, sz, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.shadowBlur = 0;

  // Radiant Golden Star on top of the tree
  const starR = Math.min(W, H) * (0.042 + beatPulse * 0.016);
  ctx.save();
  ctx.translate(cx, treeTopY - starR * 0.25);
  ctx.shadowColor = '#ffd166';
  ctx.shadowBlur = 26 + beatPulse * 24;
  ctx.fillStyle = '#ffe58a';
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 === 0 ? starR : starR * 0.42;
    const a = (i / 10) * Math.PI * 2 - Math.PI / 2;
    if (i === 0) ctx.moveTo(Math.cos(a) * rad, Math.sin(a) * rad);
    else ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Subtle snowy ground hill
  ctx.fillStyle = 'rgba(220, 238, 255, 0.14)';
  ctx.beginPath();
  ctx.ellipse(cx, H + 40, W * 0.65, H * 0.18, 0, 0, Math.PI * 2);
  ctx.fill();

  // Festive top Garland (гирлянда)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let i = 0; i <= 40; i++) {
    const t = i / 40;
    const gx = t * W;
    const sag = Math.abs(Math.sin(t * Math.PI * 2)) * 42;
    const gy = 14 + sag;
    if (i === 0) ctx.moveTo(gx, gy);
    else ctx.lineTo(gx, gy);
  }
  ctx.stroke();

  const garlandCount = 26;
  for (let i = 0; i < garlandCount; i++) {
    const t = (i + 0.5) / garlandCount;
    const gx = t * W;
    const gy = 18 + Math.abs(Math.sin(t * Math.PI * 2)) * 42;
    const col = bulbColors[i % bulbColors.length];
    const pulse = 0.55 + 0.45 * Math.sin(time * 4 + i * 0.9) + beatPulse * 0.35;
    ctx.shadowColor = col;
    ctx.shadowBlur = 14 * pulse;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(gx, gy, 4 + pulse * 2.2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.shadowBlur = 0;

  // Falling swirling snowflakes
  for (const s of snowflakes) {
    s.y += s.speed * (1 + bass * 0.8);
    s.x += s.drift + Math.sin(time * 1.4 + s.phase) * 0.0007 * (1 + high * 2);
    if (s.y > 1.03) {
      s.y = -0.03;
      s.x = Math.random();
    }
    if (s.x < -0.02) s.x = 1.02;
    if (s.x > 1.02) s.x = -0.02;

    ctx.fillStyle = `rgba(255, 255, 255, ${s.alpha})`;
    ctx.beginPath();
    ctx.arc(s.x * W, s.y * H, s.r, 0, Math.PI * 2);
    ctx.fill();
  }
}

// --- Main Loop ---
function render() {
  time += 0.016;
  tickIdleSignal();
  const pal = getPalette();

  if (prefs.scene === 'synthwave') drawSynthwave(pal);
  else if (prefs.scene === 'cosmos') drawCosmos(pal);
  else if (prefs.scene === 'club') drawClub(pal);
  else if (prefs.scene === 'kaleidoscope') drawKaleidoscope(pal);
  else if (prefs.scene === 'club-brand') drawClubBrand();
  else if (prefs.scene === 'newyear') drawNewYear();
  else drawPulsar(pal);

  // Subtle crossfade FX edge flash during active DJ transition
  if (crossfadeState.active) {
    const edgeGrad = ctx.createRadialGradient(
      W / 2, H / 2, Math.min(W, H) * 0.35,
      W / 2, H / 2, Math.max(W, H) * 0.72
    );
    edgeGrad.addColorStop(0, 'rgba(0,0,0,0)');
    edgeGrad.addColorStop(1, hexToRgba(pal.c, 0.25 * Math.sin(crossfadeState.progress * Math.PI)));
    ctx.fillStyle = edgeGrad;
    ctx.fillRect(0, 0, W, H);
  }

  // Beat-reactive Auto-Strobe / Wash (when enabled)
  if (showState.strobe && beatPulse > 0.45 && bass > 0.36) {
    const wash = ctx.createRadialGradient(
      W / 2, H / 2, Math.min(W, H) * 0.2,
      W / 2, H / 2, Math.max(W, H) * 0.72
    );
    wash.addColorStop(0, hexToRgba('#ffffff', 0.08 * beatPulse));
    wash.addColorStop(1, hexToRgba(pal.a, 0.36 * beatPulse));
    ctx.fillStyle = wash;
    ctx.fillRect(0, 0, W, H);
  }

  updateCountdownTick();

  requestAnimationFrame(render);
}

requestAnimationFrame(render);
