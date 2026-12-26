import { api, SUPPORTS_MP4_AUDIO } from './api.js';
import { getDemoTracks } from './demoAudio.js';
import {
  DualDeckAudioEngine,
  HeadphoneCueMonitor,
  analyzeTrackMusicStart,
  analyzeTrackProfile,
  TRANSITION_FX_LABELS,
} from './audioEngine.js';
import { SoundboardEngine, SOUNDPAD_PADS } from './soundboard.js';
import { SpectrumVisualizer, CurvePreviewCanvas, VuMeterRenderer } from './visualizer.js';

const STORAGE_KEY = 'yaCrossfadeSettings_v2';
const QUEUE_STORAGE_KEY = 'yaCrossfadeQueueState_v1';

const WAVE_SEEDS = [
  { id: 'activity:party', label: 'Вечеринка 🎉' },
  { id: 'genre:dance', label: 'Танцевальная 💃' },
  { id: 'mood:energetic', label: 'Бодрое ⚡' },
  { id: 'mood:happy', label: 'Весёлое ☀️' },
  { id: 'genre:pop', label: 'Поп-хиты 🎤' },
  { id: 'epoch:nineties', label: 'Хиты 90-х 📼' },
  { id: 'epoch:twothousands', label: 'Хиты 2000-х 💿' },
  { id: 'mood:calm', label: 'Спокойное 🌙' },
  { id: 'user:onyourwave', label: 'Моя волна' },
];

const WAVE_DIVERSITIES = [
  { id: 'discover', label: 'Все схожие / Открытия' },
  { id: 'popular', label: 'Популярные хиты' },
  { id: 'default', label: 'Смешанное' },
  { id: 'favorite', label: 'Мои любимые' },
];

const DEFAULT_SETTINGS = {
  nextCrossfadeEnabled: true,
  nextCrossfadeDuration: 2.2,
  autoCrossfadeEnabled: true,
  autoCrossfadeDuration: 4.5,
  curveType: 'equal-power',
  transitionFx: 'clean',
  useApiFade: true,
  normalizeR128: true,
  microFade: true,
  autoIntro: false,
  quality: 'lossless',
  vizMode: 'bars',
  volume: 0.8,
  cueVolume: 0.85,
  soundpadVolume: 0.9,
  masterSinkId: 'default',
  cueSinkId: 'default',
  duckMaster: false,
  waveDiversity: 'discover',
  waveExcludeLiked: true,
  waveLanguage: 'any',
  guestAutoDj: false,
  guestAutoDjBanner: true,
  guestAntiRepeat: true,
  guestAntiRepeatMinutes: 45,
  guestBlockExplicit: false,
  guestStopListText: '',
  offlineFallbackEnabled: true,
  vocalRemover: 0,
  nightMode: false,
  autoTalkoverThresh: 0.06,
  queueDockCollapsed: false,
  continuousPlay: true,
  autoplaySource: 'similar',
  showKaraoke: true,
  showStrobe: false,
  showQr: false,
  selectedGuestHost: '',
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(s) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    // Ignore storage quota errors
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function artistsText(track) {
  if (!track?.artists?.length) return 'Неизвестный исполнитель';
  return track.artists.map((a) => a.name).join(', ');
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

// --- App State ---
const initialSettings = loadSettings();
const state = {
  authenticated: false,
  account: null,
  mode: 'demo',
  view: 'wave',
  studioTab: 'dj',
  settings: initialSettings,

  queue: [],
  queueSource: null,
  queueLabel: 'Очередь',
  queueArchive: [], // snapshots of previous playlists/queues (up to 8)
  playedHistory: [], // persistent list of played tracks across playlists (up to 35)
  currentIndex: -1,
  shuffle: false,
  repeat: false,
  preloadedTrackId: null,
  preloadedReady: false,

  // Custom DJ Sets ("Мой сет")
  sets: [{ id: 'default', name: 'Мой сет', tracks: [] }],
  activeSetId: 'default',
  setFormMode: null, // null | 'create' | 'rename'
  setQuickQuery: '',
  setQuickResults: [],
  trackCues: {}, // trackId -> { inSec, outSec, bpm }
  autoAnalyzedIds: new Set(),
  currentLyrics: { trackId: null, synced: false, lines: [] },
  guestRequests: [],
  guestGreetings: [],
  activeBattle: null,
  battleFinalizingId: null,
  guestInfo: null,
  selectedGuestHost: initialSettings.selectedGuestHost || '',
  showKaraoke: Boolean(initialSettings.showKaraoke),
  showStrobe: Boolean(initialSettings.showStrobe),
  showQr: Boolean(initialSettings.showQr),
  showStandby: false,
  isLocked: false,
  manualTalkover: false,
  autoTalkoverActive: false,
  autoTalkoverStream: null,
  autoTalkoverTimer: null,
  showCountdown: 'off',

  waveSessionId: null,
  waveSeed: 'activity:party',
  waveTrackMeta: null, // { id, title, artist } when playing wave by track
  waveTracks: [],
  waveLoadingMore: false,
  waveExhausted: false,
  waveEmptyStreak: 0,
  autoplaySessionId: null,
  autoplaySeedTrackId: null,
  autoplayLoading: false,
  queueHistoryOpen: false,
  pickerTrack: null,
  fallbackTracks: [],
  fallbackFolderPath: '',
  fallbackFolderValid: false,
  fallbackCursor: 0,
  lastFallbackTriggerAt: 0,
  aiKaraokeAvailable: false,
  aiKaraokeCachedIds: new Set(),
  aiMinusActiveTrackId: null,
  aiMinusBusyTrackId: null,
  aiMinusPollTimer: null,
  autoKaraokeApplied: false,

  branding: {
    clubName: 'YaCrossfade',
    clubSubtitle: 'DJ & Karaoke Club',
    farewellText: 'Спасибо, что были с нами! До новых встреч ✨',
    logoUrl: '/api/branding/logo',
    hasCustomLogo: false,
  },

  aiConfig: { provider: 'gigachat-oauth', scope: 'GIGACHAT_API_PERS', configured: false, maskedKey: '', model: 'GigaChat-2' },
  aiPrompt: '',
  aiCount: 12,
  aiKaraokeOnly: false,
  aiTracks: [],
  aiToastOccasion: '',
  aiToastRecipient: '',
  aiToastStyle: 'Весёлый',
  aiToastResult: null,
  aiBusy: false,

  likesTracks: [],
  likesFilter: '',
  karaokeOnlyFilter: false,
  playlists: [],
  activePlaylist: null,
  activeAlbum: null,
  activeArtist: null,
  searchQuery: '',
  searchTab: 'all',
  searchResults: { tracks: [], albums: [], artists: [] },

  isSeeking: false,
  isCueSeeking: false,
  devicePollTimer: null,
  deviceSessionId: null,
};

// --- DOM refs ---
const el = {
  appShell: document.querySelector('.app-shell'),
  contentArea: document.getElementById('content-area'),
  viewTitle: document.getElementById('view-title'),
  navSetCount: document.getElementById('nav-set-count'),
  navRequestsCount: document.getElementById('nav-requests-count'),
  modePill: document.getElementById('mode-pill'),
  accountName: document.getElementById('account-name'),
  accountBadge: document.getElementById('account-badge'),
  authActionBtn: document.getElementById('auth-action-btn'),
  studioPanel: document.getElementById('studio-panel'),
  studioTabs: document.getElementById('studio-tabs'),
  openVisualizerBtn: document.getElementById('open-visualizer-btn'),
  toggleShowBtn: document.getElementById('toggle-show-btn'),
  showPopover: document.getElementById('show-popover'),
  closeShowBtn: document.getElementById('close-show-btn'),
  showLyricsStatus: document.getElementById('show-lyrics-status'),
  btnTalkover: document.getElementById('btn-talkover'),
  optAutoTalkover: document.getElementById('opt-auto-talkover'),
  autoTalkoverRow: document.getElementById('auto-talkover-row'),
  autoTalkoverThresh: document.getElementById('auto-talkover-thresh'),
  micActivityBadge: document.getElementById('mic-activity-badge'),
  btnVocalRemover: document.getElementById('btn-vocal-remover'),
  banquetVocalRange: document.getElementById('banquet-vocal-range'),
  banquetVocalVal: document.getElementById('banquet-vocal-val'),
  showOptVocalRemover: document.getElementById('show-opt-vocal-remover'),
  showVocalRange: document.getElementById('show-vocal-range'),
  showVocalVal: document.getElementById('show-vocal-val'),
  btnAiMinus: document.getElementById('btn-ai-minus'),
  showBtnAiMinus: document.getElementById('show-btn-ai-minus'),
  aiMinusStatus: document.getElementById('ai-minus-status'),
  optNightMode: document.getElementById('opt-night-mode'),
  btnStageStandby: document.getElementById('btn-stage-standby'),
  showOptStandby: document.getElementById('show-opt-standby'),
  btnLockMode: document.getElementById('btn-lock-mode'),
  lockOverlay: document.getElementById('lock-overlay'),
  lockTrackInfo: document.getElementById('lock-track-info'),
  btnUnlockHold: document.getElementById('btn-unlock-hold'),
  unlockProgress: document.getElementById('unlock-progress'),
  hostPinInput: document.getElementById('host-pin-input'),
  btnSaveHostPin: document.getElementById('btn-save-host-pin'),
  hostRemoteUrl: document.getElementById('host-remote-url'),
  btnToggleHostQr: document.getElementById('btn-toggle-host-qr'),
  hostQrBox: document.getElementById('host-qr-box'),
  brandLogoPreview: document.getElementById('brand-logo-preview'),
  brandNameInput: document.getElementById('brand-name-input'),
  brandSubInput: document.getElementById('brand-sub-input'),
  brandFarewellInput: document.getElementById('brand-farewell-input'),
  btnBrandUploadLogo: document.getElementById('btn-brand-upload-logo'),
  btnBrandResetLogo: document.getElementById('btn-brand-reset-logo'),
  btnBrandSave: document.getElementById('btn-brand-save'),
  brandLogoFile: document.getElementById('brand-logo-file'),
  showSceneClubBtn: document.getElementById('show-scene-club-btn'),
  btnBeatRoll: document.getElementById('btn-beat-roll'),
  optOfflineFallback: document.getElementById('opt-offline-fallback'),
  btnPickFallbackFolder: document.getElementById('btn-pick-fallback-folder'),
  fallbackFolderBar: document.getElementById('fallback-folder-bar'),
  fallbackFolderPath: document.getElementById('fallback-folder-path'),
  btnRescanFallback: document.getElementById('btn-rescan-fallback'),
  btnUnlinkFallbackFolder: document.getElementById('btn-unlink-fallback-folder'),
  btnUploadFallback: document.getElementById('btn-upload-fallback'),
  btnPlayFallback: document.getElementById('btn-play-fallback'),
  fallbackFileInput: document.getElementById('fallback-file-input'),
  fallbackTracksList: document.getElementById('fallback-tracks-list'),
  fallbackCountBadge: document.getElementById('fallback-count-badge'),
  btnNewEvening: document.getElementById('btn-new-evening'),
  btnEveningSummary: document.getElementById('btn-evening-summary'),
  summaryModal: document.getElementById('summary-modal'),
  summaryModalClose: document.getElementById('summary-modal-close'),
  summaryStats: document.getElementById('summary-stats'),
  summaryTracksList: document.getElementById('summary-tracks-list'),
  summaryPlName: document.getElementById('summary-pl-name'),
  btnSummarySavePl: document.getElementById('btn-summary-save-pl'),
  btnSummaryNewEvening: document.getElementById('btn-summary-new-evening'),
  soundpadGrid: document.getElementById('soundpad-grid'),
  padFileInput: document.getElementById('pad-file-input'),
  soundpadVolume: document.getElementById('soundpad-volume'),
  valSoundpadVol: document.getElementById('val-soundpad-vol'),
  queuePanel: document.getElementById('queue-panel'),
  toggleQueueBtn: document.getElementById('toggle-queue-btn'),
  closeQueueBtn: document.getElementById('close-queue-btn'),
  queueAutoplayFooter: document.getElementById('queue-autoplay-footer'),
  selectAutoplaySource: document.getElementById('select-autoplay-source'),
  toggleStudioBtn: document.getElementById('toggle-studio-btn'),
  closeStudioBtn: document.getElementById('close-studio-btn'),

  // Deck UI
  deckCardA: document.getElementById('deck-card-A'),
  deckCardB: document.getElementById('deck-card-B'),
  deckStatusA: document.getElementById('deck-status-A'),
  deckStatusB: document.getElementById('deck-status-B'),
  deckTitleA: document.getElementById('deck-title-A'),
  deckTitleB: document.getElementById('deck-title-B'),
  deckBarA: document.getElementById('deck-bar-A'),
  deckBarB: document.getElementById('deck-bar-B'),
  curveStatusLabel: document.getElementById('curve-status-label'),

  // Transition controls
  fxPills: document.getElementById('fx-pills'),
  smartMixInfo: document.getElementById('smart-mix-info'),
  normGainBadge: document.getElementById('norm-gain-badge'),
  curvePills: document.getElementById('curve-pills'),
  optNextCf: document.getElementById('opt-next-cf'),
  rangeNextCf: document.getElementById('range-next-cf'),
  valNextCf: document.getElementById('val-next-cf'),
  optAutoCf: document.getElementById('opt-auto-cf'),
  rangeAutoCf: document.getElementById('range-auto-cf'),
  valAutoCf: document.getElementById('val-auto-cf'),
  optApiFade: document.getElementById('opt-api-fade'),
  optR128: document.getElementById('opt-r128'),
  optMicroFade: document.getElementById('opt-micro-fade'),
  optAutoIntro: document.getElementById('opt-auto-intro'),
  selectQuality: document.getElementById('select-quality'),
  queueList: document.getElementById('queue-list'),
  queueCount: document.getElementById('queue-count'),

  // DJ controls
  djBpmReadout: document.getElementById('dj-bpm-readout'),
  djFilterRange: document.getElementById('dj-filter-range'),
  djFilterVal: document.getElementById('dj-filter-val'),
  djFilterReset: document.getElementById('dj-filter-reset'),
  djEqReset: document.getElementById('dj-eq-reset'),
  djRateRange: document.getElementById('dj-rate-range'),
  djRateVal: document.getElementById('dj-rate-val'),
  djPreservePitch: document.getElementById('dj-preserve-pitch'),
  macroSlowed: document.getElementById('macro-slowed'),
  macroBass: document.getElementById('macro-bass'),
  macroLimiter: document.getElementById('macro-limiter'),
  btnHotCue: document.getElementById('btn-hot-cue'),
  btnClearCue: document.getElementById('btn-clear-cue'),
  masterSetIn: document.getElementById('master-set-in'),
  masterSetOut: document.getElementById('master-set-out'),
  masterAutoStart: document.getElementById('master-auto-start'),
  masterResetTrim: document.getElementById('master-reset-trim'),
  masterTrimInfo: document.getElementById('master-trim-info'),

  // Headphones / Cue tab
  selectMasterSink: document.getElementById('select-master-sink'),
  selectCueSink: document.getElementById('select-cue-sink'),
  btnDiscoverDevices: document.getElementById('btn-discover-devices'),
  btnTestAudio: document.getElementById('btn-test-audio'),
  routingSupportNote: document.getElementById('routing-support-note'),
  optDuckMaster: document.getElementById('opt-duck-master'),
  cueStatusBadge: document.getElementById('cue-status-badge'),
  cueCover: document.getElementById('cue-cover'),
  cueCoverPh: document.getElementById('cue-cover-ph'),
  cueTitle: document.getElementById('cue-title'),
  cueArtist: document.getElementById('cue-artist'),
  cueTimeCur: document.getElementById('cue-time-cur'),
  cueTimeDur: document.getElementById('cue-time-dur'),
  cueSeek: document.getElementById('cue-seek'),
  cueSetIn: document.getElementById('cue-set-in'),
  cueSetOut: document.getElementById('cue-set-out'),
  cueAutoStart: document.getElementById('cue-auto-start'),
  cueResetTrim: document.getElementById('cue-reset-trim'),
  cueTrimInfo: document.getElementById('cue-trim-info'),
  cuePlayBtn: document.getElementById('cue-play-btn'),
  cueStopBtn: document.getElementById('cue-stop-btn'),
  cueVolume: document.getElementById('cue-volume'),
  cueQueueNextBtn: document.getElementById('cue-queue-next-btn'),
  cueSendLiveBtn: document.getElementById('cue-send-live-btn'),

  // Player bar
  npCover: document.getElementById('np-cover'),
  npCoverPh: document.getElementById('np-cover-placeholder'),
  npTitle: document.getElementById('np-title'),
  npArtist: document.getElementById('np-artist'),
  npQuality: document.getElementById('np-quality'),
  npBpm: document.getElementById('np-bpm'),
  npCuePill: document.getElementById('np-cue-pill'),
  npWaveBtn: document.getElementById('np-wave-btn'),
  npPlaylistBtn: document.getElementById('np-playlist-btn'),
  npLikeBtn: document.getElementById('np-like-btn'),
  btnShuffle: document.getElementById('btn-shuffle'),
  btnPrev: document.getElementById('btn-prev'),
  btnPlay: document.getElementById('btn-play'),
  iconPlay: document.getElementById('icon-play'),
  iconPause: document.getElementById('icon-pause'),
  btnNext: document.getElementById('btn-next'),
  btnRepeat: document.getElementById('btn-repeat'),
  seekRange: document.getElementById('seek-range'),
  seekFill: document.getElementById('seek-fill'),
  fadeMarkerIn: document.getElementById('fade-marker-in'),
  fadeMarkerOut: document.getElementById('fade-marker-out'),
  customInMarker: document.getElementById('custom-in-marker'),
  customOutMarker: document.getElementById('custom-out-marker'),
  cueMarker: document.getElementById('cue-marker'),
  timeCurrent: document.getElementById('time-current'),
  timeDuration: document.getElementById('time-duration'),
  volumeRange: document.getElementById('volume-range'),
  vizModeCycle: document.getElementById('viz-mode-cycle'),

  // Auth modal
  authModal: document.getElementById('auth-modal'),
  authModalClose: document.getElementById('auth-modal-close'),
  tokenInput: document.getElementById('token-input'),
  tokenSubmitBtn: document.getElementById('token-submit-btn'),
  deviceStartBtn: document.getElementById('device-start-btn'),
  deviceCodeBox: document.getElementById('device-code-box'),
  deviceUrl: document.getElementById('device-url'),
  deviceUserCode: document.getElementById('device-user-code'),
  deviceStatus: document.getElementById('device-status'),
  authError: document.getElementById('auth-error'),
  playlistPicker: document.getElementById('playlist-picker'),
  playlistPickerClose: document.getElementById('playlist-picker-close'),
  playlistPickerTrack: document.getElementById('playlist-picker-track'),
  pickerSetsList: document.getElementById('picker-sets-list'),
  pickerYandexSection: document.getElementById('picker-yandex-section'),
  pickerYandexList: document.getElementById('picker-yandex-list'),
  pickerNewPlInput: document.getElementById('picker-new-pl-input'),
  pickerNewPlBtn: document.getElementById('picker-new-pl-btn'),
};

// --- Audio Engine, Cue Monitor & Visualizers ---
const getStreamUrl = (track) => api.getStreamUrl(track.id, state.settings.quality);
const engine = new DualDeckAudioEngine(getStreamUrl);
const cueMonitor = new HeadphoneCueMonitor(getStreamUrl);
const spectrumViz = new SpectrumVisualizer(document.getElementById('spectrum-canvas'));
const curvePreview = new CurvePreviewCanvas(document.getElementById('curve-canvas'));
const vuMeter = new VuMeterRenderer(
  [document.getElementById('mini-vu-canvas'), document.getElementById('dj-vu-canvas')],
  () => engine.getStereoLevels()
);
const soundboard = new SoundboardEngine(
  () => engine.ensureContext(),
  (node) => engine.connectExternalNode(node)
);

function updateLyricsStatusUI() {
  if (!el.showLyricsStatus) return;
  const curTrack = engine.currentTrack;
  el.showLyricsStatus.classList.remove('ready', 'auto');
  if (!curTrack) {
    el.showLyricsStatus.textContent = 'Включите трек, чтобы проверить наличие текста';
    return;
  }
  if (state.currentLyrics.trackId !== curTrack.id) {
    el.showLyricsStatus.textContent = 'Загрузка текста...';
    return;
  }
  const { synced, lines } = state.currentLyrics;
  if (synced && lines.length) {
    el.showLyricsStatus.textContent = `✓ Синхронные тексты (${lines.length} стр.)`;
    el.showLyricsStatus.classList.add('ready');
  } else if (!synced && lines.length) {
    el.showLyricsStatus.textContent = `✓ Текст найден — автопрокрутка (${lines.length} стр.)`;
    el.showLyricsStatus.classList.add('auto');
  } else {
    el.showLyricsStatus.textContent = 'Для этого трека текста нет';
  }
}

function getActiveLyricPair() {
  const curTrack = engine.currentTrack;
  if (!state.showKaraoke || !curTrack || state.currentLyrics.trackId !== curTrack.id) {
    return null;
  }
  const { synced, lines } = state.currentLyrics;
  if (!lines.length) return null;
  let activeIdx = 0;
  if (synced) {
    const t = engine.currentTime;
    activeIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].timeSec <= t + 0.15) activeIdx = i;
      else break;
    }
    if (activeIdx < 0) {
      return {
        prev: '',
        current: '',
        next1: lines[0]?.text || '',
        next2: lines[1]?.text || '',
        next3: lines[2]?.text || '',
      };
    }
  } else {
    const dur = engine.duration || (curTrack.durationMs ? curTrack.durationMs / 1000 : 180);
    const usable = Math.max(15, dur - 12);
    const rel = Math.max(0, Math.min(0.999, (engine.currentTime - 4) / usable));
    activeIdx = Math.floor(rel * lines.length);
  }
  return {
    prev: lines[activeIdx - 1]?.text || '',
    current: lines[activeIdx]?.text || '',
    next1: lines[activeIdx + 1]?.text || '',
    next2: lines[activeIdx + 2]?.text || '',
    next3: lines[activeIdx + 3]?.text || '',
  };
}

async function fetchLyricsForTrack(track) {
  if (!track || track.isDemo || track.isLocal || !state.authenticated) {
    state.currentLyrics = { trackId: track?.id || null, synced: false, lines: [] };
    updateLyricsStatusUI();
    return;
  }
  if (state.currentLyrics.trackId === track.id && state.currentLyrics.lines.length > 0) {
    updateLyricsStatusUI();
    return;
  }
  state.currentLyrics = { trackId: track.id, synced: false, lines: [] };
  updateLyricsStatusUI();
  try {
    const data = await api.getLyrics(track.id);
    if (engine.currentTrack?.id === track.id) {
      state.currentLyrics = {
        trackId: track.id,
        synced: Boolean(data?.synced),
        lines: Array.isArray(data?.lines) ? data.lines : [],
      };
      updateLyricsStatusUI();
      sendVizFrameNow();
    }
  } catch {
    updateLyricsStatusUI();
  }
}

// --- Second-Monitor Visualizer BroadcastChannel ---
const vizTabId = Math.random().toString(36).slice(2, 10);
const vizChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('ya-crossfade-viz') : null;
let vizLastPingAt = 0;
let vizLastPostAt = 0;
let vizLastUserActionAt = Date.now();
let vizPopupRef = null;
let vizCrossfadeSnapshot = { active: false, progress: 0, fx: 'clean' };
const vizFreqOut = new Uint8Array(64);
const vizWaveOut = new Uint8Array(64);
let vizRawFreq = null;
let vizRawWave = null;

function buildVizPayload() {
  let bass = 0;
  let mid = 0;
  let high = 0;
  const analyser = engine.analyser;
  const playing = engine.isPlaying;

  if (analyser && playing) {
    if (!vizRawFreq || vizRawFreq.length !== analyser.frequencyBinCount) {
      vizRawFreq = new Uint8Array(analyser.frequencyBinCount);
    }
    if (!vizRawWave || vizRawWave.length !== analyser.fftSize) {
      vizRawWave = new Uint8Array(analyser.fftSize);
    }
    analyser.getByteFrequencyData(vizRawFreq);
    analyser.getByteTimeDomainData(vizRawWave);

    for (let i = 0; i < 64; i++) {
      const fi = Math.floor(Math.pow(i / 64, 1.3) * (vizRawFreq.length * 0.72));
      vizFreqOut[i] = vizRawFreq[fi] || 0;
      const wi = Math.floor((i / 63) * (vizRawWave.length - 1));
      vizWaveOut[i] = vizRawWave[wi] ?? 128;
    }

    let bSum = 0;
    let mSum = 0;
    let hSum = 0;
    for (let i = 0; i < 8; i++) bSum += vizFreqOut[i];
    for (let i = 8; i < 32; i++) mSum += vizFreqOut[i];
    for (let i = 32; i < 64; i++) hSum += vizFreqOut[i];
    bass = bSum / (8 * 255);
    mid = mSum / (24 * 255);
    high = hSum / (32 * 255);
  } else {
    vizFreqOut.fill(0);
    vizWaveOut.fill(128);
  }

  const levels = engine.getStereoLevels();
  const track = engine.currentTrack;

  return {
    type: 'viz-frame',
    senderId: vizTabId,
    lastActionAt: vizLastUserActionAt,
    freq: vizFreqOut,
    wave: vizWaveOut,
    bass,
    mid,
    high,
    vuL: levels.left,
    vuR: levels.right,
    playing,
    bpm: engine.detectedBpm,
    lyrics: getActiveLyricPair(),
    track: track
      ? {
          id: track.id,
          title: track.title,
          artist: artistsText(track),
          coverUrl: api.getCoverUrl(track.coverUri),
        }
      : null,
    crossfade: vizCrossfadeSnapshot,
  };
}

function sendVizShowSync() {
  if (!vizChannel) return;
  vizChannel.postMessage({
    type: 'viz-show-sync',
    showQr: state.showQr,
    qrHost: state.selectedGuestHost,
    karaoke: state.showKaraoke,
    strobe: state.showStrobe,
    standby: state.showStandby,
    countdown: state.showCountdown,
  });
}

function closeShowPopover() {
  el.showPopover?.classList.add('hidden');
}

function sendVizFrameNow() {
  if (!vizChannel) return;
  if (performance.now() - vizLastPingAt > 5000) return;
  vizChannel.postMessage(buildVizPayload());
}

if (vizChannel) {
  vizChannel.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === 'viz-hello') {
      vizLastPingAt = performance.now();
      sendVizShowSync();
      sendVizFrameNow();
    } else if (msg.type === 'viz-ping') {
      vizLastPingAt = performance.now();
      if (engine.isPlaying || engine.currentTrack) {
        sendVizFrameNow();
      }
    } else if (msg.type === 'viz-show-state') {
      if (typeof msg.karaoke === 'boolean') {
        state.showKaraoke = msg.karaoke;
        state.settings.showKaraoke = msg.karaoke;
        const chkK = document.getElementById('show-opt-karaoke');
        if (chkK) chkK.checked = msg.karaoke;
        if (msg.karaoke && engine.currentTrack) fetchLyricsForTrack(engine.currentTrack);
      }
      if (typeof msg.showQr === 'boolean') {
        state.showQr = msg.showQr;
        state.settings.showQr = msg.showQr;
        const chkQ = document.getElementById('show-opt-qr');
        if (chkQ) chkQ.checked = msg.showQr;
        if (state.view === 'requests') renderRequestsView();
      }
      saveSettings(state.settings);
    } else if (msg.type === 'viz-cmd') {
      if (msg.action === 'toggle-play') el.btnPlay.click();
      else if (msg.action === 'next') playNext({ isAuto: false });
      else if (msg.action === 'prev') playPrev();
    }
  });

  const vizLoop = (now) => {
    if (
      (engine.isPlaying || engine.isTransitioning) &&
      now - vizLastPingAt < 5000 &&
      now - vizLastPostAt >= 28
    ) {
      vizLastPostAt = now;
      vizChannel.postMessage(buildVizPayload());
    }
    requestAnimationFrame(vizLoop);
  };
  requestAnimationFrame(vizLoop);
}

function syncEngineSettings() {
  engine.updateSettings({
    nextCrossfadeEnabled: state.settings.nextCrossfadeEnabled,
    nextCrossfadeDuration: state.settings.nextCrossfadeDuration,
    autoCrossfadeEnabled: state.settings.autoCrossfadeEnabled,
    autoCrossfadeDuration: state.settings.autoCrossfadeDuration,
    curveType: state.settings.curveType,
    transitionFx: state.settings.transitionFx,
    useApiFade: state.settings.useApiFade,
    normalizeR128: state.settings.normalizeR128,
    microFade: state.settings.microFade,
  });
  engine.setVolume(state.settings.volume);
  engine.setVocalRemover((Number(state.settings.vocalRemover) || 0) / 100);
  engine.setNightMode(Boolean(state.settings.nightMode));
  cueMonitor.setVolume(state.settings.cueVolume);
  spectrumViz.setMode(state.settings.vizMode);
  curvePreview.update({
    curveType: state.settings.curveType,
    fxType: state.settings.transitionFx,
    durationSec: state.settings.nextCrossfadeDuration,
  });
}

function switchStudioTab(tab) {
  state.studioTab = tab;
  el.studioTabs.querySelectorAll('.studio-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.studioTab === tab);
  });
  document.getElementById('pane-dj')?.classList.toggle('hidden', tab !== 'dj');
  document.getElementById('pane-banquet')?.classList.toggle('hidden', tab !== 'banquet');
  document.getElementById('pane-cue')?.classList.toggle('hidden', tab !== 'cue');
  if (tab === 'dj') {
    requestAnimationFrame(() => curvePreview._resize());
  }
}

function openStudioDrawer(tab = null) {
  closeShowPopover();
  if (tab) switchStudioTab(tab);
  el.studioPanel?.classList.add('open');
  el.toggleStudioBtn?.classList.add('active');
  if ((tab || state.studioTab) === 'dj') {
    requestAnimationFrame(() => curvePreview._resize());
  }
}

function closeStudioDrawer() {
  el.studioPanel?.classList.remove('open');
  el.toggleStudioBtn?.classList.remove('active');
}

function toggleStudioDrawer() {
  if (el.studioPanel?.classList.contains('open')) closeStudioDrawer();
  else openStudioDrawer();
}

function applyQueueDockState() {
  const collapsed = Boolean(state.settings.queueDockCollapsed);
  el.appShell?.classList.toggle('queue-collapsed', collapsed);
  el.toggleQueueBtn?.classList.toggle('active', !collapsed);
}

function getNextQueueIndex() {
  if (state.queue.length === 0) return -1;
  if (state.shuffle && state.queue.length > 1) {
    let idx = Math.floor(Math.random() * state.queue.length);
    if (idx === state.currentIndex) idx = (idx + 1) % state.queue.length;
    return idx;
  }
  if (state.currentIndex + 1 < state.queue.length) return state.currentIndex + 1;
  if (state.repeat) return 0;
  return -1;
}

function getPrevQueueIndex() {
  if (state.queue.length === 0) return -1;
  if (state.currentIndex - 1 >= 0) return state.currentIndex - 1;
  if (state.repeat) return state.queue.length - 1;
  return 0;
}

// --- Track In / Out Cue Points & Auto Music-Start ---
function formatCueInfo(cue) {
  if (!cue) return '';
  const parts = [];
  if (typeof cue.inSec === 'number') parts.push(`In ${formatTime(cue.inSec)}`);
  if (typeof cue.outSec === 'number') parts.push(`Out ${formatTime(cue.outSec)}`);
  return parts.join(' · ');
}

function refreshTrimUI() {
  const mTrack = engine.currentTrack;
  const mCue = mTrack ? state.trackCues[mTrack.id] : null;
  if (el.masterTrimInfo) {
    el.masterTrimInfo.textContent = mCue ? formatCueInfo(mCue) : '';
  }

  const cTrack = cueMonitor.track;
  const cCue = cTrack ? state.trackCues[cTrack.id] : null;
  if (el.cueTrimInfo) {
    el.cueTrimInfo.textContent = cCue ? formatCueInfo(cCue) : '';
  }

  const dur = mTrack?.durationMs ? mTrack.durationMs / 1000 : engine.duration;
  if (el.customInMarker) {
    if (mCue && typeof mCue.inSec === 'number' && mCue.inSec > 0 && dur > 0) {
      el.customInMarker.style.left = `${Math.min(100, (mCue.inSec / dur) * 100)}%`;
      el.customInMarker.title = `Старт (In): ${formatTime(mCue.inSec)}`;
      el.customInMarker.classList.remove('hidden');
    } else {
      el.customInMarker.classList.add('hidden');
    }
  }
  if (el.customOutMarker) {
    if (mCue && typeof mCue.outSec === 'number' && mCue.outSec > 0 && dur > 0) {
      el.customOutMarker.style.left = `${Math.min(100, (mCue.outSec / dur) * 100)}%`;
      el.customOutMarker.title = `Конец (Out): ${formatTime(mCue.outSec)}`;
      el.customOutMarker.classList.remove('hidden');
    } else {
      el.customOutMarker.classList.add('hidden');
    }
  }
}

async function saveTrackCue(track, partial) {
  if (!track?.id) return;
  const prev = state.trackCues[track.id] || { inSec: null, outSec: null };
  const next = {
    inSec: partial.inSec !== undefined ? partial.inSec : prev.inSec,
    outSec: partial.outSec !== undefined ? partial.outSec : prev.outSec,
  };
  if (next.inSec === null && next.outSec === null) {
    delete state.trackCues[track.id];
    engine.setTrackCue(track.id, null);
  } else {
    state.trackCues[track.id] = next;
    engine.setTrackCue(track.id, next);
  }
  refreshTrimUI();
  if (state.view === 'set') renderSetView();
  if (!track.isLocal) {
    api.saveCue(track.id, next).catch(() => {});
  }
}

async function runAutoMusicStart(track, targetPlayer = 'cue', silent = false) {
  if (!track?.id) return;
  const url = track.audioUrl ? track.audioUrl : api.getStreamUrl(track.id, 'lq');
  const btn = targetPlayer === 'cue' ? el.cueAutoStart : el.masterAutoStart;
  if (!silent && btn) btn.disabled = true;
  if (!silent) showToast(`Анализирую начало «${track.title}»...`);
  try {
    const startSec = await analyzeTrackMusicStart(url, engine.ensureContext());
    if (startSec > 0) {
      await saveTrackCue(track, { inSec: startSec });
      if (!silent) {
        if (targetPlayer === 'cue' && cueMonitor.track?.id === track.id) {
          cueMonitor.seek(startSec);
        } else if (targetPlayer === 'master' && engine.currentTrack?.id === track.id) {
          engine.seek(startSec);
        }
        showToast(`Начало музыки найдено: ${formatTime(startSec)} (сохранено)`, 'success');
      }
    } else if (!silent) {
      showToast('Музыка начинается сразу с начала трека');
    }
  } catch (err) {
    if (!silent) showToast(err.message || 'Не удалось проанализировать трек', 'error');
  } finally {
    if (!silent && btn) btn.disabled = false;
  }
}

// --- Background Track Profile Analyzer (BPM / LUFS / Danceability) ---
const profilingInFlight = new Set();
let profileQueuePromise = Promise.resolve();

function updateNormGainBadge(deltaDb, source = 'none') {
  if (!el.normGainBadge) return;
  if (!state.settings.normalizeR128 || source === 'off' || source === 'none') {
    el.normGainBadge.classList.add('hidden');
    return;
  }
  const rounded = Math.round((Number(deltaDb) || 0) * 10) / 10;
  const sign = rounded > 0 ? '+' : '';
  el.normGainBadge.textContent = `${sign}${rounded} дБ`;
  el.normGainBadge.classList.remove('hidden');
  el.normGainBadge.title =
    source === 'r128'
      ? 'Выравнивание громкости по метаданным Яндекс Музыки (r128)'
      : 'Выравнивание громкости по анализу аудиопотока';
}

function ensureTrackProfile(track) {
  if (!track?.id || track.isDemo) return;
  const existing = engine.getTrackProfile(track.id);
  if (existing?.bpm && (existing?.lufs != null || track.r128?.i != null)) return;
  if (profilingInFlight.has(track.id)) return;

  const needProfile =
    state.settings.transitionFx === 'auto-smart' ||
    (state.settings.normalizeR128 && !track.r128);
  if (!needProfile) return;

  profilingInFlight.add(track.id);
  profileQueuePromise = profileQueuePromise.then(async () => {
    try {
      const url = track.audioUrl ? track.audioUrl : api.getStreamUrl(track.id, 'lq');
      const profile = await analyzeTrackProfile(url, engine.ensureContext());
      engine.setTrackProfile(track.id, profile);
      const prev = state.trackCues[track.id] || {
        inSec: null,
        outSec: null,
        bpm: null,
        lufs: null,
        danceability: null,
      };
      const merged = {
        ...prev,
        bpm: profile.bpm ?? prev.bpm,
        lufs: profile.lufs ?? prev.lufs,
        danceability: profile.danceability ?? prev.danceability,
      };
      state.trackCues[track.id] = merged;
      if (!track.isLocal) {
        api.saveCue(track.id, merged).catch(() => {});
      }
      if (state.view === 'set') renderSetView();
      if (engine.currentTrack?.id === track.id && profile.bpm && !engine.detectedBpm) {
        el.npBpm.textContent = `${profile.bpm} BPM`;
        el.npBpm.classList.remove('hidden');
        el.djBpmReadout.textContent = `${profile.bpm} BPM`;
      }
    } catch {
      // Non-fatal; smart mix gracefully uses metadata/live BPM
    } finally {
      profilingInFlight.delete(track.id);
    }
  });
}

function triggerPreloadUpcoming() {
  const nextIdx = getNextQueueIndex();
  if (nextIdx >= 0 && state.queue[nextIdx]) {
    const nextTrack = state.queue[nextIdx];
    engine.preloadNext(nextTrack);
    ensureTrackProfile(nextTrack);
    if (
      state.settings.autoIntro &&
      !state.trackCues[nextTrack.id]?.inSec &&
      !state.autoAnalyzedIds.has(nextTrack.id)
    ) {
      state.autoAnalyzedIds.add(nextTrack.id);
      runAutoMusicStart(nextTrack, 'master', true).then(() => {
        const foundIn = state.trackCues[nextTrack.id]?.inSec;
        if (foundIn > 0 && engine.inactiveDeck.trackId === nextTrack.id && engine.inactiveDeck.ready) {
          try {
            if ((engine.inactiveDeck.audio.currentTime || 0) < 0.5) {
              engine.inactiveDeck.audio.currentTime = foundIn;
            }
          } catch {
            // Ignore seek failure
          }
        }
      });
    }
  } else {
    engine.preloadNext(null);
  }
  renderQueue();
}

let waveInfiniteObserver = null;

function disconnectWaveObserver() {
  if (waveInfiniteObserver) {
    waveInfiniteObserver.disconnect();
    waveInfiniteObserver = null;
  }
}

async function loadMoreWaveTracks({ silent = false } = {}) {
  if (state.mode !== 'yandex' || !state.waveSessionId || state.waveLoadingMore || state.waveExhausted) {
    return 0;
  }
  state.waveLoadingMore = true;
  const loadBtn = document.getElementById('wave-load-more-btn');
  const statusEl = document.getElementById('wave-load-status');
  if (loadBtn) {
    loadBtn.disabled = true;
    loadBtn.textContent = 'Подгружаю ещё треки...';
  }
  if (statusEl) {
    statusEl.textContent = 'Ищу новые треки...';
  }

  let addedCount = 0;
  try {
    const lastTrack = state.waveTracks[state.waveTracks.length - 1];
    const excludeIds = state.waveTracks.slice(-150).map((t) => t.id);
    const data = await api.nextWaveTracks(state.waveSessionId, lastTrack?.id, excludeIds);
    const existingWave = new Set(state.waveTracks.map((t) => t.id));
    const fresh = (data?.tracks || []).filter((t) => t && t.id && !existingWave.has(t.id));

    if (fresh.length > 0) {
      state.waveEmptyStreak = 0;
      const startIdx = state.waveTracks.length;
      state.waveTracks.push(...fresh);
      addedCount = fresh.length;

      // Keep active wave playback queue extending seamlessly
      if (state.queueSource === 'wave') {
        const existingQueue = new Set(state.queue.map((t) => t.id));
        const qFresh = fresh.filter((t) => !existingQueue.has(t.id));
        if (qFresh.length) {
          state.queue.push(...qFresh);
          persistQueueState();
          triggerPreloadUpcoming();
        }
      }

      // Append DOM rows incrementally (no full re-render, scroll never jumps)
      if (state.view === 'wave') {
        const listEl = document.getElementById('wave-track-list');
        if (listEl) {
          const curId = state.queue[state.currentIndex]?.id;
          const cueId = cueMonitor.track?.id;
          const html = fresh.map((t, off) => renderTrackRowHtml(t, startIdx + off, curId, cueId)).join('');
          const tmp = document.createElement('div');
          tmp.innerHTML = html;
          const newRows = Array.from(tmp.children);
          for (const row of newRows) {
            listEl.appendChild(row);
            bindTrackRowElement(row, state.waveTracks, 'wave');
          }
        }
        const heading = document.getElementById('wave-count-heading');
        if (heading) heading.textContent = `Подборка (${state.waveTracks.length})`;
        const playBtn = document.getElementById('wave-play-btn');
        if (playBtn) playBtn.textContent = `▶ Слушать подборку (${state.waveTracks.length})`;
      }
      if (!silent) {
        showToast(`Подгружено ещё ${addedCount} треков`, 'success');
      }
    } else {
      state.waveEmptyStreak++;
      if (state.waveEmptyStreak >= 2) {
        state.waveExhausted = true;
      }
      if (!silent) {
        showToast('Больше новых треков в этой сессии пока нет — нажмите «Обновить»');
      }
    }
  } catch (err) {
    if (!silent) {
      showToast(err.message || 'Не удалось подгрузить треки', 'error');
    }
  } finally {
    state.waveLoadingMore = false;
    const btnAfter = document.getElementById('wave-load-more-btn');
    const stAfter = document.getElementById('wave-load-status');
    if (btnAfter) {
      btnAfter.disabled = false;
      btnAfter.textContent = state.waveExhausted ? '↻ Попробовать ещё' : '↓ Загрузить ещё треки';
    }
    if (stAfter) {
      stAfter.textContent = state.waveExhausted
        ? 'Сессия временно исчерпана — нажмите «Попробовать ещё» или «Обновить»'
        : 'Бесконечная лента — подгружается при прокрутке';
    }
  }
  return addedCount;
}

async function maybeExtendWave() {
  if (state.mode !== 'yandex' || !state.waveSessionId || state.waveLoadingMore) return;
  const remaining = state.queue.length - state.currentIndex - 1;
  if (remaining > 4) return;
  const isWaveQueue =
    state.queueSource === 'wave' ||
    (state.queue.length > 0 &&
      state.waveTracks.some((wt) => wt.id === state.queue[state.currentIndex]?.id));
  if (!isWaveQueue) return;

  await loadMoreWaveTracks({ silent: true });
}

function applyAutoplayUI() {
  if (state.settings.continuousPlay === false && state.settings.autoplaySource !== 'none') {
    state.settings.autoplaySource = 'none';
  }
  const val = state.settings.autoplaySource || 'similar';
  state.settings.continuousPlay = val !== 'none';
  if (el.selectAutoplaySource) {
    el.selectAutoplaySource.value = val;
  }
}

async function maybeExtendContinuousQueue(force = false) {
  const source = state.settings.autoplaySource || 'similar';
  if (source === 'none' || state.autoplayLoading) return false;
  if (state.queue.length === 0) return false;
  const remaining = state.queue.length - state.currentIndex - 1;
  if (!force && remaining > 2) return false;

  state.autoplayLoading = true;
  try {
    const recentIds = new Set(
      state.queue.slice(Math.max(0, state.queue.length - 60)).map((t) => t.id)
    );
    const appendFresh = (tracks, label) => {
      const fresh = (tracks || []).filter((t) => t && t.id && !recentIds.has(t.id)).slice(0, 10);
      if (!fresh.length) return false;
      state.queue.push(...fresh);
      persistQueueState();
      triggerPreloadUpcoming();
      if (label) {
        showToast(`∞ Автоподбор: +${fresh.length} тр. (${label})`, 'success');
      }
      return true;
    };

    if (state.authenticated) {
      // 1. Similar tracks based on the last Yandex track in the queue
      if (source === 'similar') {
        let anchor = null;
        for (let i = state.queue.length - 1; i >= 0; i--) {
          const t = state.queue[i];
          if (t && !t.isLocal && !t.isDemo) {
            anchor = t;
            break;
          }
        }
        if (anchor) {
          let res = null;
          if (state.autoplaySessionId && state.autoplaySeedTrackId === anchor.id) {
            res = await api.nextWaveTracks(state.autoplaySessionId, anchor.id).catch(() => null);
          }
          if (!res?.tracks?.length) {
            res = await api
              .startWave(`track:${anchor.id}`, {
                diversity: 'discover',
                excludeLiked: false,
                language: state.settings.waveLanguage || 'any',
              })
              .catch(() => null);
            if (res?.sessionId) {
              state.autoplaySessionId = res.sessionId;
              state.autoplaySeedTrackId = anchor.id;
            }
          }
          if (appendFresh(res?.tracks, `похожие на «${anchor.title}»`)) return true;
        }
      }

      // 2. Event / mood wave (also serves as fallback for 'similar')
      if (source === 'event' || source === 'similar') {
        const seed =
          state.waveSeed && !state.waveSeed.startsWith('track:')
            ? state.waveSeed
            : 'activity:party';
        const res = await api
          .startWave(seed, {
            diversity: state.settings.waveDiversity || 'discover',
            excludeLiked: Boolean(state.settings.waveExcludeLiked),
            language: state.settings.waveLanguage || 'any',
          })
          .catch(() => null);
        if (appendFresh(res?.tracks, 'волна события')) return true;
      }

      // 3. Shuffled "Мне нравится"
      if (source === 'likes' || source === 'event' || source === 'similar') {
        if (!state.likesTracks.length) {
          const d = await api.getLikes().catch(() => ({ tracks: [] }));
          state.likesTracks = d.tracks || [];
        }
        const pool = [...state.likesTracks];
        for (let i = pool.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [pool[i], pool[j]] = [pool[j], pool[i]];
        }
        if (appendFresh(pool, 'из «Мне нравится»')) return true;
      }
    }

    // Final fallback when offline or API returned nothing: replay from start
    if (force && state.queue.length > 1) {
      return false;
    }
    return false;
  } finally {
    state.autoplayLoading = false;
  }
}

// --- Persistent Queue & History (localStorage), Anti-Repeat, Guest Moderation & Offline Fallback ---
let persistQueueTimer = null;

function serializeTrackForStorage(t) {
  if (!t || t.id == null) return null;
  // Drop ephemeral blob: URLs from one-session local files; keep Yandex & persistent server fallback tracks
  if (t.isLocal && !t.isFallback) return null;
  if (typeof t.audioUrl === 'string' && t.audioUrl.startsWith('blob:')) return null;
  return { ...t };
}

function persistQueueStateNow() {
  clearTimeout(persistQueueTimer);
  persistQueueTimer = null;
  try {
    const curTrackId = state.queue[state.currentIndex]?.id || null;
    const cleanedQueue = state.queue
      .map(serializeTrackForStorage)
      .filter(Boolean)
      .slice(0, 200);
    let savedIndex = curTrackId ? cleanedQueue.findIndex((t) => t.id === curTrackId) : -1;
    if (savedIndex < -1) savedIndex = -1;

    const cleanedArchive = state.queueArchive
      .slice(0, 8)
      .map((snap) => ({
        id: snap.id,
        sig: snap.sig,
        label: snap.label,
        savedAt: snap.savedAt,
        currentIndex: snap.currentIndex,
        queueSource: snap.queueSource,
        tracks: (snap.tracks || []).map(serializeTrackForStorage).filter(Boolean).slice(0, 150),
      }))
      .filter((snap) => snap.tracks.length > 0);

    const cleanedHistory = state.playedHistory
      .map(serializeTrackForStorage)
      .filter(Boolean)
      .slice(0, 60);

    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify({
        queue: cleanedQueue,
        currentIndex: savedIndex,
        queueLabel: state.queueLabel,
        queueSource: state.queueSource,
        queueArchive: cleanedArchive,
        playedHistory: cleanedHistory,
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

function persistQueueState() {
  clearTimeout(persistQueueTimer);
  persistQueueTimer = setTimeout(persistQueueStateNow, 250);
}

function restoreQueueState() {
  try {
    const raw = localStorage.getItem(QUEUE_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return false;

    const q = Array.isArray(parsed.queue) ? parsed.queue.filter((t) => t && t.id != null) : [];
    const idx =
      typeof parsed.currentIndex === 'number' && parsed.currentIndex >= -1 && parsed.currentIndex < q.length
        ? parsed.currentIndex
        : -1;

    state.queue = q;
    state.currentIndex = idx;
    state.queueLabel = typeof parsed.queueLabel === 'string' && parsed.queueLabel ? parsed.queueLabel : 'Очередь';
    state.queueSource = typeof parsed.queueSource === 'string' ? parsed.queueSource : null;
    state.queueArchive = Array.isArray(parsed.queueArchive) ? parsed.queueArchive.slice(0, 8) : [];
    state.playedHistory = Array.isArray(parsed.playedHistory) ? parsed.playedHistory.slice(0, 60) : [];

    renderQueue();
    if (state.currentIndex >= 0 && state.queue[state.currentIndex]) {
      updateNowPlayingUI(state.queue[state.currentIndex]);
    }
    return q.length > 0 || state.playedHistory.length > 0 || state.queueArchive.length > 0;
  } catch {
    return false;
  }
}

function getRecentPlayedInfo(trackId) {
  if (!trackId) return null;
  const id = String(trackId);
  const curId = engine.currentTrack?.id || state.queue[state.currentIndex]?.id;
  if (curId && String(curId) === id) {
    return { isCurrent: true, minutesAgo: 0 };
  }
  const cooldownMin = Math.max(5, Number(state.settings.guestAntiRepeatMinutes) || 45);
  const now = Date.now();
  const entry = state.playedHistory.find((t) => t && String(t.id) === id && typeof t.playedAt === 'number');
  if (!entry) return null;
  const elapsedMs = now - entry.playedAt;
  if (elapsedMs >= 0 && elapsedMs <= cooldownMin * 60_000) {
    return { isCurrent: false, minutesAgo: Math.max(1, Math.round(elapsedMs / 60_000)) };
  }
  return null;
}

function parseStopList(text) {
  return String(text || '')
    .split(/[,\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 80);
}

function syncGuestModerationSettings() {
  return api.updateGuestSettings({
    autoDj: Boolean(state.settings.guestAutoDj),
    blockExplicit: Boolean(state.settings.guestBlockExplicit),
    stopList: parseStopList(state.settings.guestStopListText),
  });
}

function applyFallbackState(data) {
  state.fallbackFolderPath = typeof data?.folderPath === 'string' ? data.folderPath : '';
  state.fallbackFolderValid = Boolean(data?.folderValid);
  state.fallbackTracks = Array.isArray(data?.tracks) ? data.tracks : [];
  renderFallbackSection();
}

function renderFallbackSection() {
  const tracks = state.fallbackTracks || [];
  if (el.fallbackCountBadge) {
    el.fallbackCountBadge.textContent = `${tracks.length} тр.`;
  }
  if (el.optOfflineFallback) {
    el.optOfflineFallback.checked = Boolean(state.settings.offlineFallbackEnabled);
  }
  if (el.btnPlayFallback) {
    el.btnPlayFallback.disabled = tracks.length === 0;
  }
  if (el.fallbackFolderBar && el.fallbackFolderPath) {
    if (state.fallbackFolderPath) {
      el.fallbackFolderBar.classList.remove('hidden');
      const prefix = state.fallbackFolderValid ? '📁 ' : '⚠ Не найдена: ';
      el.fallbackFolderPath.textContent = `${prefix}${state.fallbackFolderPath}`;
      el.fallbackFolderPath.title = state.fallbackFolderPath;
    } else {
      el.fallbackFolderBar.classList.add('hidden');
      el.fallbackFolderPath.textContent = '';
    }
  }
  if (!el.fallbackTracksList) return;
  if (!tracks.length) {
    el.fallbackTracksList.innerHTML =
      '<div class="muted-sm" style="font-size:11px;line-height:1.35;">Подключите папку с музыкой с диска (без копирования) или загрузите файлы — при обрыве интернета музыка не остановится.</div>';
    return;
  }
  const preview = tracks.slice(0, 60);
  const moreCount = tracks.length - preview.length;
  el.fallbackTracksList.innerHTML =
    preview
      .map((t, idx) => {
        const isUpload = t.source === 'upload';
        const icon = isUpload ? '🛟' : '🎵';
        const label = t.artists?.[0]?.name && t.artists[0].name !== 'Папка на ПК' && t.artists[0].name !== 'Аварийный офлайн-трек'
          ? `${t.artists[0].name} — ${t.title}`
          : t.title;
        return `
          <div class="fallback-item clickable ${isUpload ? '' : 'no-del'}" data-fb-play="${idx}" title="Нажмите, чтобы включить этот трек (каталог в очередь)">
            <span class="fallback-item-name">${icon} ${escapeHtml(label)}</span>
            ${isUpload ? `<button class="fallback-del-btn" type="button" data-del-fallback="${escapeHtml(t.filename)}" title="Удалить загруженный файл">✕</button>` : ''}
          </div>`;
      })
      .join('') +
    (moreCount > 0 ? `<div class="fallback-more-note">… и ещё ${moreCount} тр. (нажмите «Играть всё»)</div>` : '');

  el.fallbackTracksList.querySelectorAll('[data-fb-play]').forEach((row) => {
    row.addEventListener('click', async (e) => {
      if (e.target.closest('.fallback-del-btn')) return;
      const idx = Number(row.dataset.fbPlay);
      if (!state.fallbackTracks[idx]) return;
      engine.ensureContext();
      replaceQueue(state.fallbackTracks, 'Аварийная страховка (офлайн)', 'fallback');
      await playFromQueue(idx, { crossfade: state.settings.nextCrossfadeEnabled });
    });
  });

  el.fallbackTracksList.querySelectorAll('[data-del-fallback]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const filename = btn.dataset.delFallback;
      try {
        const res = await api.deleteFallbackTrack(filename);
        applyFallbackState(res);
        showToast('Аварийный трек удалён');
      } catch (err) {
        showToast(err.message || 'Не удалось удалить файл', 'error');
      }
    });
  });
}

async function triggerOfflineFallback(manual = false) {
  if (!manual && !state.settings.offlineFallbackEnabled) return false;
  if (!state.fallbackTracks.length) return false;
  const now = Date.now();
  if (!manual && now - state.lastFallbackTriggerAt < 2500) return false;
  state.lastFallbackTriggerAt = now;

  const idx = state.fallbackCursor % state.fallbackTracks.length;
  state.fallbackCursor = (idx + 1) % state.fallbackTracks.length;
  const fbTrack = { ...state.fallbackTracks[idx] };

  let insertAt = 0;
  if (state.queue.length === 0) {
    state.queue = [fbTrack];
    insertAt = 0;
  } else {
    insertAt = Math.max(0, state.currentIndex + 1);
    state.queue.splice(insertAt, 0, fbTrack);
  }
  persistQueueState();
  showToast(
    manual
      ? `▶ Аварийный трек: «${fbTrack.title}»`
      : `⚠ Обрыв сети — включён аварийный трек: «${fbTrack.title}»`,
    manual ? 'info' : 'error'
  );
  await playFromQueue(insertAt, { crossfade: false });
  return true;
}

async function startNewEvening() {
  const ok = window.confirm(
    'Начать новый вечер?\n\nОчистит текущую очередь, историю треков, счётчик антиповтора и список заявок гостей.\n\nВаши сеты, метки In/Out и аварийные офлайн-треки сохранятся.'
  );
  if (!ok) return;

  if (engine.isPlaying) {
    engine.togglePlayPause();
  }
  engine.preloadNext(null);
  state.queue = [];
  state.currentIndex = -1;
  state.queueLabel = 'Очередь';
  state.queueSource = null;
  state.queueArchive = [];
  state.playedHistory = [];
  state.guestRequests = [];
  state.guestGreetings = [];
  state.activeBattle = null;
  state.battleFinalizingId = null;
  vizChannel?.postMessage({ type: 'viz-show', action: 'battle', battle: null });
  state.autoplaySessionId = null;
  state.autoplaySeedTrackId = null;
  state.preloadedTrackId = null;
  state.preloadedReady = false;
  state.currentLyrics = { trackId: null, synced: false, lines: [] };

  try {
    localStorage.removeItem(QUEUE_STORAGE_KEY);
  } catch {
    // Ignore
  }

  await api.clearGuestRequests().catch(() => {});
  api.updateGuestNowPlaying(null);

  if (el.npTitle) el.npTitle.textContent = 'Выберите трек';
  if (el.npArtist) el.npArtist.textContent = 'YaCrossfade Player';
  el.npCover?.classList.add('hidden');
  el.npCoverPh?.classList.remove('hidden');
  el.npQuality?.classList.add('hidden');
  el.npBpm?.classList.add('hidden');
  el.fadeMarkerIn?.classList.add('hidden');
  el.fadeMarkerOut?.classList.add('hidden');
  el.customInMarker?.classList.add('hidden');
  el.customOutMarker?.classList.add('hidden');

  updateRequestsBadge();
  updateLyricsStatusUI();
  renderQueue();
  highlightActiveTrackRows();
  sendVizFrameNow();
  if (state.view === 'requests') renderRequestsView();
  showToast('🧹 Новый вечер готов! Очередь, история и заявки очищены.', 'success');
}

function queueTrackNext(track) {
  if (!track) return;
  if (state.queue.length === 0) {
    state.queue = [{ ...track }];
    state.currentIndex = -1;
  } else {
    const insertAt = Math.max(0, state.currentIndex + 1);
    // Remove later duplicate so the track plays immediately next
    for (let i = state.queue.length - 1; i >= insertAt; i--) {
      if (state.queue[i].id === track.id) state.queue.splice(i, 1);
    }
    state.queue.splice(insertAt, 0, { ...track });
  }
  persistQueueState();
  triggerPreloadUpcoming();
  showToast(`«${track.title}» поставлен следующим`, 'success');
}

function archiveCurrentQueue() {
  if (!state.queue.length) return;
  const sig = state.queue.map((t) => t.id).join(',');
  const timeStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const fallbackLabel = state.queue[0]?.title ? `Очередь («${state.queue[0].title}»)` : 'Очередь';
  const label = state.queueLabel || fallbackLabel;

  if (state.queueArchive[0]?.sig === sig) {
    state.queueArchive[0].currentIndex = state.currentIndex;
    state.queueArchive[0].savedAt = timeStr;
    return;
  }

  state.queueArchive.unshift({
    id: `qa-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    sig,
    label,
    savedAt: timeStr,
    tracks: state.queue.map((t) => ({ ...t })),
    currentIndex: state.currentIndex,
    queueSource: state.queueSource,
  });
  if (state.queueArchive.length > 8) {
    state.queueArchive.length = 8;
  }
}

function replaceQueue(tracks, label = 'Очередь', source = null) {
  archiveCurrentQueue();
  state.queueSource = source;
  state.queueLabel = label || 'Очередь';
  state.queue = [...(tracks || [])];
  state.currentIndex = -1;
  persistQueueState();
}

function restoreArchivedQueue(archiveId) {
  const idx = state.queueArchive.findIndex((a) => a.id === archiveId);
  if (idx < 0) return;
  const [snap] = state.queueArchive.splice(idx, 1);
  if (state.queue.length) {
    archiveCurrentQueue();
  }
  state.queue = snap.tracks.map((t) => ({ ...t }));
  state.currentIndex = Math.max(-1, Math.min(snap.currentIndex, state.queue.length - 1));
  state.queueLabel = snap.label;
  state.queueSource = snap.queueSource;
  persistQueueState();
  triggerPreloadUpcoming();
  showToast(`↩ Возвращён список «${snap.label}» (${state.queue.length} тр.)`, 'success');
}

function pushPlayedHistory(track) {
  if (!track?.id) return;
  const id = String(track.id);
  state.playedHistory = state.playedHistory.filter((t) => t && String(t.id) !== id);
  state.playedHistory.unshift({ ...track, playedAt: Date.now() });
  if (state.playedHistory.length > 60) {
    state.playedHistory.length = 60;
  }
  persistQueueState();
}

function queueTrackLast(track) {
  if (!track) return;
  if (state.queue.length === 0) {
    state.queue = [{ ...track }];
    state.currentIndex = -1;
  } else {
    state.queue.push({ ...track });
  }
  persistQueueState();
  triggerPreloadUpcoming();
  showToast(`«${track.title}» добавлен в конец очереди`, 'success');
}

async function playFromQueue(index, options = {}) {
  if (index < 0 || index >= state.queue.length) return;
  vizLastUserActionAt = Date.now();
  engine.ensureContext();
  const prevTrack = state.queue[state.currentIndex];
  const prevTime = engine.currentTime;

  if (prevTrack && !prevTrack.isDemo && state.waveSessionId && options.reason) {
    api.sendWaveFeedback(state.waveSessionId, options.reason, prevTrack.id, prevTime);
  }

  state.currentIndex = index;
  const track = state.queue[index];
  if (prevTrack && prevTrack.id !== track.id) {
    pushPlayedHistory(prevTrack);
  }

  // Run auto music-start on direct click too when enabled (max 2.5s wait)
  if (
    state.settings.autoIntro &&
    !state.trackCues[track.id]?.inSec &&
    !state.autoAnalyzedIds.has(track.id)
  ) {
    state.autoAnalyzedIds.add(track.id);
    await Promise.race([
      runAutoMusicStart(track, 'master', true),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
  }

  await engine.playTrack(track, options);

  if (!track.isDemo && state.waveSessionId) {
    api.sendWaveFeedback(state.waveSessionId, 'trackStarted', track.id, 0);
  }

  renderQueue();
  highlightActiveTrackRows();
  persistQueueState();
  triggerPreloadUpcoming();
  maybeExtendWave();
  maybeExtendContinuousQueue(false);
}

async function playNext({ isAuto = false, durationSec = undefined, transitionFx = undefined } = {}) {
  let nextIdx = getNextQueueIndex();
  if (nextIdx < 0 && state.settings.autoplaySource !== 'none') {
    await maybeExtendContinuousQueue(true);
    nextIdx = getNextQueueIndex();
    if (nextIdx < 0 && state.queue.length > 1) {
      nextIdx = 0;
    }
  }
  if (nextIdx < 0) {
    showToast('Очередь закончилась');
    return;
  }
  await playFromQueue(nextIdx, {
    crossfade: isAuto ? state.settings.autoCrossfadeEnabled : state.settings.nextCrossfadeEnabled,
    durationSec,
    transitionFx,
    isAuto,
    reason: isAuto ? 'trackFinished' : 'skip',
  });
}

async function playPrev() {
  if (engine.currentTime > 4) {
    engine.seek(0);
    return;
  }
  const prevIdx = getPrevQueueIndex();
  if (prevIdx >= 0) {
    await playFromQueue(prevIdx, {
      crossfade: state.settings.nextCrossfadeEnabled,
      isAuto: false,
    });
  }
}

async function cueTrackInHeadphones(track) {
  if (!track) return;
  await cueMonitor.playTrack(track);
  highlightCueButtons();
  openStudioDrawer('cue');
}

// --- Audio Output Device Routing ---
async function refreshAudioOutputs(requestPermission = false) {
  if (!navigator.mediaDevices?.enumerateDevices) {
    el.routingSupportNote.textContent = 'Браузер не поддерживает выбор аудиоустройств.';
    return;
  }

  if (requestPermission && navigator.mediaDevices.getUserMedia) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
    } catch {
      showToast('Доступ отклонён — устройства показаны без полных имён', 'error');
    }
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    const optionsHtml = outputs.length
      ? outputs
          .map(
            (d, i) =>
              `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label || `Аудиовыход ${i + 1}`)}</option>`
          )
          .join('')
      : '<option value="default">По умолчанию</option>';

    el.selectMasterSink.innerHTML = optionsHtml;
    el.selectCueSink.innerHTML = optionsHtml;

    const ids = new Set(outputs.map((d) => d.deviceId));
    if (state.settings.masterSinkId && state.settings.masterSinkId !== 'default' && !ids.has(state.settings.masterSinkId)) {
      state.settings.masterSinkId = 'default';
      saveSettings(state.settings);
      engine.setMasterSinkId('default').catch(() => {});
    }
    if (state.settings.cueSinkId && state.settings.cueSinkId !== 'default' && !ids.has(state.settings.cueSinkId)) {
      state.settings.cueSinkId = 'default';
      saveSettings(state.settings);
      cueMonitor.setSinkId('default').catch(() => {});
    }
    el.selectMasterSink.value = ids.has(state.settings.masterSinkId) ? state.settings.masterSinkId : (outputs[0]?.deviceId || 'default');
    el.selectCueSink.value = ids.has(state.settings.cueSinkId) ? state.settings.cueSinkId : (outputs[0]?.deviceId || 'default');

    const supportsAudioSink = typeof HTMLMediaElement.prototype.setSinkId === 'function';
    const supportsCtxSink = typeof AudioContext.prototype.setSinkId === 'function';
    if (!supportsAudioSink || !supportsCtxSink) {
      el.routingSupportNote.textContent =
        'Для раздельного вывода на два устройства используйте Chrome или Edge. Можно включить приглушение основного выхода.';
    } else if (outputs.some((o) => !o.label)) {
      el.routingSupportNote.textContent =
        'Нажмите «Найти все устройства и имена», чтобы увидеть точные названия динамиков и наушников.';
    } else {
      el.routingSupportNote.textContent =
        `Найдено устройств вывода: ${outputs.length}. Выберите разные выходы для колонок и наушников.`;
    }
  } catch {
    el.routingSupportNote.textContent = 'Не удалось получить список аудиоустройств.';
  }
}

// --- Engine & Cue Event Listeners ---
engine.addEventListener('contextready', (e) => {
  spectrumViz.setAnalyser(e.detail.analyser);
});

engine.addEventListener('contextblocked', () => {
  showToast('Нажмите в любое место страницы, чтобы браузер включил звук', 'error');
});

engine.addEventListener('playstate', (e) => {
  const playing = e.detail.playing;
  if (playing) vizLastUserActionAt = Date.now();
  el.iconPlay.classList.toggle('hidden', playing);
  el.iconPause.classList.toggle('hidden', !playing);
  spectrumViz.setPlaying(playing);
  sendVizFrameNow();
});

engine.addEventListener('trackchange', (e) => {
  const { track, quality, normDeltaDb, normSource } = e.detail;
  updateNowPlayingUI(track, quality);
  updateNormGainBadge(normDeltaDb, normSource);
  if (state.aiMinusActiveTrackId && state.aiMinusActiveTrackId !== track?.id) {
    state.aiMinusActiveTrackId = null;
  }
  if (track?._karaokeOrder) {
    state.showKaraoke = true;
    state.settings.showKaraoke = true;
    const chkK = document.getElementById('show-opt-karaoke');
    if (chkK) chkK.checked = true;
    sendVizShowSync();
    const tbl = track._karaokeTable ? ` (столик ${track._karaokeTable})` : '';
    vizChannel?.postMessage({
      type: 'viz-show',
      action: 'banner',
      text: `🎤 КАРАОКЕ: ${track.title} — поёт ${track._karaokeSinger || 'Гость'}${tbl}!`,
      durationMs: 9000,
    });
    const safeKey = String(track.id || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    if (state.aiKaraokeCachedIds.has(safeKey)) {
      state.autoKaraokeApplied = false;
      window._applyVocalRemoverUI?.(0);
      engine.swapActiveTrackUrl(api.getKaraokeStreamUrl(track.id), 'AI MINUS');
      state.aiMinusActiveTrackId = track.id;
    } else {
      state.autoKaraokeApplied = true;
      window._applyVocalRemoverUI?.(85);
      if (state.aiKaraokeAvailable) {
        api.getKaraokeJob(track.id).then((job) => {
          if (engine.currentTrack?.id !== track.id) return;
          if (job?.status === 'ready') {
            state.aiKaraokeCachedIds.add(safeKey);
            state.autoKaraokeApplied = false;
            window._applyVocalRemoverUI?.(0);
            engine.swapActiveTrackUrl(api.getKaraokeStreamUrl(track.id), 'AI MINUS');
            state.aiMinusActiveTrackId = track.id;
            refreshAiMinusUI();
          } else {
            window._toggleAiMinusForCurrentTrack?.();
          }
        }).catch(() => {});
      }
    }
  } else if (state.autoKaraokeApplied) {
    state.autoKaraokeApplied = false;
    window._applyVocalRemoverUI?.(0);
  }
  refreshAiMinusUI();
  if (el.lockTrackInfo) {
    el.lockTrackInfo.textContent = track ? `♪ ${track.title} — ${artistsText(track)}` : '';
  }
  fetchLyricsForTrack(track);
  ensureTrackProfile(track);
  api.updateGuestNowPlaying(
    track
      ? {
          title: track.title,
          artist: artistsText(track),
          coverUri: track.coverUri || null,
        }
      : null
  );
  sendVizFrameNow();
});

engine.addEventListener('normupdate', (e) => {
  if (engine.currentTrack?.id === e.detail.trackId) {
    updateNormGainBadge(e.detail.deltaDb, e.detail.source);
  }
});

engine.addEventListener('smartdecision', (e) => {
  const d = e.detail;
  const fxName = TRANSITION_FX_LABELS[d.fx] || d.fx;
  const bpmTxt = d.fromBpm && d.toBpm ? ` (${d.fromBpm} → ${d.toBpm} BPM)` : '';
  const nudgeTxt = d.pitchNudgeRatio ? ' · питч-подгонка' : '';
  const line = `⚡ ${d.reason}: ${fxName} · ${Number(d.durationSec).toFixed(1)}с${bpmTxt}${nudgeTxt}`;
  if (el.smartMixInfo) {
    el.smartMixInfo.textContent = line;
    el.smartMixInfo.classList.remove('hidden');
  }
  showToast(line, 'success');
});

engine.addEventListener('qualityupdate', (e) => {
  const { trackId, quality } = e.detail;
  if (engine.currentTrack?.id === trackId && quality) {
    el.npQuality.textContent = quality;
    el.npQuality.classList.remove('hidden');
  }
});

engine.addEventListener('bpmupdate', (e) => {
  const bpm = e.detail.bpm;
  if (bpm) {
    el.npBpm.textContent = `${bpm} BPM`;
    el.npBpm.classList.remove('hidden');
    el.djBpmReadout.textContent = `${bpm} BPM`;
    const cur = engine.currentTrack;
    if (cur && !cur.isLocal && state.trackCues[cur.id]?.bpm !== bpm) {
      const prev = state.trackCues[cur.id] || { inSec: null, outSec: null, bpm: null };
      state.trackCues[cur.id] = { ...prev, bpm };
      api.saveCue(cur.id, state.trackCues[cur.id]).catch(() => {});
    }
  } else {
    el.npBpm.classList.add('hidden');
    el.djBpmReadout.textContent = '— BPM';
  }
});

engine.addEventListener('cuestate', (e) => {
  const { cuePointSec, duration } = e.detail;
  if (cuePointSec !== null && duration > 0) {
    el.cueMarker.style.left = `${Math.min(100, (cuePointSec / duration) * 100)}%`;
    el.cueMarker.classList.remove('hidden');
    el.btnHotCue.classList.add('active');
    el.btnHotCue.textContent = `Cue ${formatTime(cuePointSec)}`;
  } else {
    el.cueMarker.classList.add('hidden');
    el.btnHotCue.classList.remove('active');
    el.btnHotCue.textContent = 'Cue';
  }
});

engine.addEventListener('loopstate', (e) => {
  const sec = e.detail.loopSeconds;
  document.querySelectorAll('.loop-btn').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.loop) === sec);
  });
});

engine.addEventListener('timeupdate', (e) => {
  if (state.isSeeking) return;
  const { currentTime, duration } = e.detail;
  el.timeCurrent.textContent = formatTime(currentTime);
  el.timeDuration.textContent = formatTime(duration);
  const pct = duration > 0 ? (currentTime / duration) * 100 : 0;
  el.seekFill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
  el.seekRange.value = Math.round(pct * 10);
});

engine.addEventListener('crossfadeprogress', (e) => {
  const { active, progress, durationSec, fx } = e.detail;
  vizCrossfadeSnapshot = {
    active,
    progress,
    fx: fx || state.settings.transitionFx || 'clean',
  };
  sendVizFrameNow();
  spectrumViz.setTransitioning(active);
  el.btnNext.classList.toggle('crossfading', active);
  if (active) {
    el.curveStatusLabel.textContent = `Кроссфейд ${Math.round(progress * 100)}%`;
    curvePreview.update({ durationSec, progress });
  } else {
    el.curveStatusLabel.textContent = 'Ожидание';
    curvePreview.update({ durationSec: state.settings.nextCrossfadeDuration, progress: null });
  }
});

engine.addEventListener('deckstate', (e) => {
  const snap = e.detail;
  for (const id of ['A', 'B']) {
    const d = snap[id];
    const card = id === 'A' ? el.deckCardA : el.deckCardB;
    const statusEl = id === 'A' ? el.deckStatusA : el.deckStatusB;
    const titleEl = id === 'A' ? el.deckTitleA : el.deckTitleB;
    const barEl = id === 'A' ? el.deckBarA : el.deckBarB;

    card.classList.toggle(
      'active',
      snap.activeId === id || d.status === 'FADING_IN' || d.status === 'FADING_OUT'
    );
    titleEl.textContent = d.trackTitle || 'Свободна';
    barEl.style.width = `${Math.round(Math.max(0, Math.min(1, d.gain)) * 100)}%`;

    statusEl.className = 'deck-badge';
    if (d.status === 'LIVE') {
      statusEl.textContent = 'LIVE';
      statusEl.classList.add('live');
    } else if (d.status === 'READY') {
      statusEl.textContent = 'READY';
      statusEl.classList.add('ready');
    } else if (d.status === 'FADING_OUT') {
      statusEl.textContent = 'OUT';
      statusEl.classList.add('fading');
    } else if (d.status === 'FADING_IN') {
      statusEl.textContent = 'IN';
      statusEl.classList.add('fading');
    } else if (d.status === 'PRELOADING') {
      statusEl.textContent = 'LOAD';
    } else {
      statusEl.textContent = 'IDLE';
    }
  }
});

engine.addEventListener('preloadstate', (e) => {
  state.preloadedTrackId = e.detail.ready ? e.detail.trackId : null;
  state.preloadedReady = Boolean(e.detail.ready);
  renderQueue();
});

engine.addEventListener('autotriggernext', (e) => {
  playNext({ isAuto: true, durationSec: e.detail.suggestedDuration });
});

engine.addEventListener('ended', () => {
  playNext({ isAuto: true });
});

engine.addEventListener('transitioncomplete', () => {
  triggerPreloadUpcoming();
});

engine.addEventListener('error', (e) => {
  const failedId = e.detail?.trackId;
  const failedTrack =
    (engine.currentTrack?.id === failedId ? engine.currentTrack : null) ||
    state.queue.find((t) => t.id === failedId) ||
    null;
  const canAutoFallback =
    failedTrack && !failedTrack.isFallback && !failedTrack.isDemo && !failedTrack.isLocal;
  if (canAutoFallback && state.settings.offlineFallbackEnabled && state.fallbackTracks.length > 0) {
    triggerOfflineFallback(false);
    return;
  }
  showToast(e.detail.message || 'Ошибка воспроизведения', 'error');
});

// Headphone Cue Monitor events
cueMonitor.addEventListener('cueupdate', (e) => {
  const { track, playing, currentTime, duration } = e.detail;

  if (state.settings.duckMaster) {
    engine.setDuck(playing);
  } else {
    engine.setDuck(false);
  }

  el.npCuePill.classList.toggle('hidden', !playing);
  el.cueStatusBadge.className = 'deck-badge';
  if (playing) {
    el.cueStatusBadge.textContent = 'CUE LIVE';
    el.cueStatusBadge.classList.add('cue-live');
  } else if (track) {
    el.cueStatusBadge.textContent = 'PAUSE';
  } else {
    el.cueStatusBadge.textContent = 'IDLE';
  }

  el.cuePlayBtn.textContent = playing ? '⏸' : '▶';

  if (track) {
    el.cueTitle.textContent = track.title;
    el.cueArtist.textContent = artistsText(track);
    const cover = api.getCoverUrl(track.coverUri);
    if (cover) {
      el.cueCover.src = cover;
      el.cueCover.classList.remove('hidden');
      el.cueCoverPh.classList.add('hidden');
    } else {
      el.cueCover.classList.add('hidden');
      el.cueCoverPh.classList.remove('hidden');
    }
  } else {
    el.cueTitle.textContent = 'Выберите трек';
    el.cueArtist.textContent = 'Нажмите 🎧 на любом треке';
    el.cueCover.classList.add('hidden');
    el.cueCoverPh.classList.remove('hidden');
  }

  if (!state.isCueSeeking) {
    el.cueTimeCur.textContent = formatTime(currentTime);
    el.cueTimeDur.textContent = formatTime(duration);
    el.cueSeek.value = duration > 0 ? Math.round((currentTime / duration) * 1000) : 0;
  }

  refreshTrimUI();
  highlightCueButtons();
});

cueMonitor.addEventListener('cueerror', (e) => {
  showToast(e.detail.message || 'Ошибка наушников', 'error');
});

// --- UI Updaters ---
function updateNowPlayingUI(track, quality) {
  if (!track) return;
  el.npTitle.textContent = track.title;
  el.npArtist.textContent = artistsText(track);

  const cover = api.getCoverUrl(track.coverUri);
  if (cover) {
    el.npCover.src = cover;
    el.npCover.classList.remove('hidden');
    el.npCoverPh.classList.add('hidden');
  } else {
    el.npCover.classList.add('hidden');
    el.npCoverPh.classList.remove('hidden');
  }

  const q = quality || track.qualityLabel || '';
  if (q) {
    el.npQuality.textContent = q;
    el.npQuality.classList.remove('hidden');
  } else {
    el.npQuality.classList.add('hidden');
  }

  el.npLikeBtn.classList.toggle('liked', Boolean(track.liked));

  const dur = track.durationMs ? track.durationMs / 1000 : 0;
  if (dur > 0 && track.fade?.inStart > 0) {
    el.fadeMarkerIn.style.left = `${Math.min(100, (track.fade.inStart / dur) * 100)}%`;
    el.fadeMarkerIn.classList.remove('hidden');
  } else {
    el.fadeMarkerIn.classList.add('hidden');
  }
  if (dur > 0 && track.fade?.outStart > 0 && track.fade.outStart < dur) {
    el.fadeMarkerOut.style.left = `${Math.min(100, (track.fade.outStart / dur) * 100)}%`;
    el.fadeMarkerOut.classList.remove('hidden');
  } else {
    el.fadeMarkerOut.classList.add('hidden');
  }
  refreshTrimUI();
}

function updateAccountUI() {
  if (state.authenticated && state.account) {
    state.mode = 'yandex';
    el.accountName.textContent = state.account.fullName || state.account.login;
    el.accountBadge.textContent = state.account.hasPlus ? 'Яндекс Плюс · FLAC' : 'Без Плюса';
    el.accountBadge.classList.toggle('plus', Boolean(state.account.hasPlus));
    el.authActionBtn.textContent = 'Выйти';
    el.modePill.classList.add('hidden');
  } else {
    state.mode = 'demo';
    el.accountName.textContent = 'Гость (Демо)';
    el.accountBadge.textContent = 'Без входа';
    el.accountBadge.classList.remove('plus');
    el.authActionBtn.textContent = 'Войти';
    el.modePill.classList.remove('hidden');
  }
}

function highlightCueButtons() {
  const cueId = cueMonitor.track?.id;
  document.querySelectorAll('.cue-btn[data-cue-id]').forEach((b) => {
    b.classList.toggle('active', Boolean(cueId && b.dataset.cueId === cueId));
  });
}

let queueDragFromIdx = null;

function moveQueueItem(fromIdx, toIdx) {
  if (
    fromIdx === toIdx ||
    fromIdx <= state.currentIndex ||
    toIdx <= state.currentIndex ||
    fromIdx < 0 ||
    toIdx < 0 ||
    fromIdx >= state.queue.length ||
    toIdx >= state.queue.length
  ) {
    return;
  }
  const [moved] = state.queue.splice(fromIdx, 1);
  state.queue.splice(toIdx, 0, moved);
  persistQueueState();
  triggerPreloadUpcoming();
}

function removeQueueItem(idx) {
  if (idx <= state.currentIndex || idx < 0 || idx >= state.queue.length) return;
  state.queue.splice(idx, 1);
  persistQueueState();
  triggerPreloadUpcoming();
}

function renderQueue() {
  el.queueCount.textContent = String(state.queue.length);
  const nextIdx = getNextQueueIndex();

  // Collapsible history archive: previous playlists + persistent played tracks
  const archiveCount = state.queueArchive.length;
  const playedList = state.playedHistory.slice(0, 25);
  const hasHistory = archiveCount > 0 || playedList.length > 0;
  let historyHtml = '';
  if (hasHistory) {
    const parts = [];
    if (archiveCount > 0) parts.push(`${archiveCount} сп.`);
    if (playedList.length > 0) parts.push(`${playedList.length} тр.`);
    const arrow = state.queueHistoryOpen ? '▾' : '▸';
    const archiveRows = state.queueArchive
      .map(
        (snap) => `
          <div class="queue-archive-item">
            <div class="queue-item-meta">
              <div class="queue-item-title">${escapeHtml(snap.label)}</div>
              <div class="queue-item-artist">${escapeHtml(snap.savedAt)} · ${snap.tracks.length} тр.</div>
            </div>
            <button class="q-restore-btn" data-restore-qa="${escapeHtml(snap.id)}" title="Вернуть этот плейлист в очередь">↩</button>
          </div>`
      )
      .join('');

    const playedRows = playedList
      .map((t, hIdx) => {
        const isCued = cueMonitor.track?.id === t.id;
        return `
          <div class="queue-item history-item" data-hist-idx="${hIdx}">
            <div class="queue-item-meta">
              <div class="queue-item-title">${escapeHtml(t.title)}</div>
              <div class="queue-item-artist">${escapeHtml(artistsText(t))}</div>
            </div>
            <div class="queue-item-actions">
              <button class="q-mini-btn" data-hist-requeue="${hIdx}" title="ЛКМ — следующей · ПКМ — в конец очереди">⏭</button>
              <button class="cue-btn ${isCued ? 'active' : ''}" data-cue-id="${escapeHtml(t.id)}" data-hist-cue="${hIdx}" title="Предпрослушка в наушниках">🎧</button>
            </div>
          </div>`;
      })
      .join('');

    historyHtml = `
      <div class="queue-history-block">
        <button id="queue-history-toggle" class="queue-history-toggle" type="button">
          <span>История (${parts.join(' · ')})</span>
          <span>${arrow}</span>
        </button>
        ${
          state.queueHistoryOpen
            ? `<div class="queue-history-list">
                ${archiveRows ? `<div class="queue-hist-sublabel">Предыдущие плейлисты</div>${archiveRows}` : ''}
                ${playedRows ? `<div class="queue-hist-sublabel">Проигранные треки</div>${playedRows}` : ''}
              </div>`
            : ''
        }
      </div>
    `;
  }

  if (state.queue.length === 0) {
    el.queueList.innerHTML = historyHtml + '<div class="muted-sm" style="padding:8px 0;">Очередь пуста</div>';
    document.getElementById('queue-history-toggle')?.addEventListener('click', () => {
      state.queueHistoryOpen = !state.queueHistoryOpen;
      renderQueue();
    });
    el.queueList.querySelectorAll('[data-restore-qa]').forEach((btn) => {
      btn.addEventListener('click', () => restoreArchivedQueue(btn.dataset.restoreQa));
    });
    return;
  }

  const start = Math.max(0, state.currentIndex);
  const slice = state.queue.slice(start, start + 100);
  const upcomingHtml = slice
    .map((t, offset) => {
      const realIdx = start + offset;
      const isCurrent = realIdx === state.currentIndex;
      const isUpcoming = realIdx > state.currentIndex;
      const isPreloaded = realIdx === nextIdx && state.preloadedTrackId === t.id && state.preloadedReady;
      const isCued = cueMonitor.track?.id === t.id;
      return `
        <div class="queue-item ${isCurrent ? 'current' : ''}" ${isUpcoming ? 'draggable="true"' : ''} data-q-idx="${realIdx}">
          ${isUpcoming ? '<span class="q-drag-handle" title="Перетащите, чтобы поменять порядок">⠿</span>' : ''}
          <div class="queue-item-meta">
            <div class="queue-item-title">${escapeHtml(t.title)}</div>
            <div class="queue-item-artist">${escapeHtml(artistsText(t))}</div>
          </div>
          <div class="queue-item-actions">
            ${isPreloaded ? '<span class="preload-badge">Готов</span>' : ''}
            <button class="cue-btn ${isCued ? 'active' : ''}" data-cue-id="${escapeHtml(t.id)}" data-q-cue="${realIdx}" title="Предпрослушка в наушниках">🎧</button>
            ${isUpcoming ? `<button class="q-remove-btn" data-q-remove="${realIdx}" title="Убрать из очереди">✕</button>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  el.queueList.innerHTML = historyHtml + upcomingHtml;

  document.getElementById('queue-history-toggle')?.addEventListener('click', () => {
    state.queueHistoryOpen = !state.queueHistoryOpen;
    renderQueue();
  });

  el.queueList.querySelectorAll('[data-restore-qa]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      restoreArchivedQueue(btn.dataset.restoreQa);
    });
  });

  el.queueList.querySelectorAll('.queue-item[data-hist-idx]').forEach((node) => {
    const t = playedList[Number(node.dataset.histIdx)];
    node.addEventListener('click', (e) => {
      if (e.target.closest('.cue-btn') || e.target.closest('.q-mini-btn')) return;
      if (!t) return;
      const existing = state.queue.findIndex((x) => x.id === t.id);
      if (existing >= 0) {
        playFromQueue(existing, { crossfade: state.settings.nextCrossfadeEnabled });
      } else {
        const insertAt = Math.max(0, state.currentIndex + 1);
        state.queue.splice(insertAt, 0, { ...t });
        playFromQueue(insertAt, { crossfade: state.settings.nextCrossfadeEnabled });
      }
    });
  });

  el.queueList.querySelectorAll('[data-hist-requeue]').forEach((btn) => {
    const t = playedList[Number(btn.dataset.histRequeue)];
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      queueTrackNext(t);
    });
    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      queueTrackLast(t);
    });
  });

  el.queueList.querySelectorAll('[data-hist-cue]').forEach((btn) => {
    const t = playedList[Number(btn.dataset.histCue)];
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      cueTrackInHeadphones(t);
    });
  });

  el.queueList.querySelectorAll('.queue-item[data-q-idx]').forEach((node) => {
    const idx = Number(node.dataset.qIdx);
    node.addEventListener('click', (e) => {
      if (
        e.target.closest('.cue-btn') ||
        e.target.closest('.q-remove-btn') ||
        e.target.closest('.q-drag-handle') ||
        e.target.closest('.q-mini-btn')
      ) return;
      playFromQueue(idx, { crossfade: state.settings.nextCrossfadeEnabled });
    });

    if (idx > state.currentIndex) {
      node.addEventListener('dragstart', (e) => {
        queueDragFromIdx = idx;
        node.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(idx));
        }
      });
      node.addEventListener('dragend', () => {
        queueDragFromIdx = null;
        node.classList.remove('dragging');
        el.queueList.querySelectorAll('.queue-item').forEach((n) => n.classList.remove('drag-target'));
      });
      node.addEventListener('dragover', (e) => {
        if (queueDragFromIdx !== null && queueDragFromIdx !== idx) {
          e.preventDefault();
          node.classList.add('drag-target');
        }
      });
      node.addEventListener('dragleave', () => node.classList.remove('drag-target'));
      node.addEventListener('drop', (e) => {
        if (queueDragFromIdx !== null && queueDragFromIdx !== idx) {
          e.preventDefault();
          const from = queueDragFromIdx;
          queueDragFromIdx = null;
          moveQueueItem(from, idx);
        }
      });
    }
  });

  el.queueList.querySelectorAll('.cue-btn[data-q-cue]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.qCue);
      cueTrackInHeadphones(state.queue[idx]);
    });
  });

  el.queueList.querySelectorAll('.q-remove-btn[data-q-remove]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeQueueItem(Number(btn.dataset.qRemove));
    });
  });
}

function highlightActiveTrackRows() {
  const curId = state.queue[state.currentIndex]?.id;
  document.querySelectorAll('.track-row').forEach((row) => {
    row.classList.toggle('playing', curId && row.dataset.trackId === curId);
  });
}

// --- Custom DJ Sets Helpers ---
function getActiveSet() {
  return state.sets.find((s) => s.id === state.activeSetId) || state.sets[0];
}

function isTrackInActiveSet(trackId) {
  const set = getActiveSet();
  return Boolean(set && set.tracks.some((t) => t.id === trackId));
}

function updateNavSetCount() {
  const set = getActiveSet();
  if (el.navSetCount) {
    el.navSetCount.textContent = String(set?.tracks?.length || 0);
  }
}

function refreshAddSetButtons() {
  document.querySelectorAll('.add-set-btn[data-add-set]').forEach((btn) => {
    const added = isTrackInActiveSet(btn.dataset.addSet);
    btn.classList.toggle('added', added);
    btn.textContent = added ? '✓' : '+';
    btn.title = added ? 'Убрать из «Моего сета»' : 'Добавить в «Мой сет»';
  });
}

let persistSetsTimer = null;
function persistSets() {
  updateNavSetCount();
  refreshAddSetButtons();
  clearTimeout(persistSetsTimer);
  persistSetsTimer = setTimeout(() => {
    api.saveSets({ activeSetId: state.activeSetId, sets: state.sets }).catch(() => {});
  }, 150);
}

function syncQueueIfPlayingActiveSet() {
  const set = getActiveSet();
  if (!set || state.queueSource !== `set:${set.id}`) return;
  const curTrackId = state.queue[state.currentIndex]?.id;
  state.queue = [...set.tracks];
  if (curTrackId) {
    const newIdx = state.queue.findIndex((t) => t.id === curTrackId);
    state.currentIndex = newIdx >= 0 ? newIdx : Math.min(state.currentIndex, state.queue.length - 1);
  }
  persistQueueState();
  triggerPreloadUpcoming();
}

function toggleTrackInActiveSet(track) {
  const set = getActiveSet();
  if (!set || !track) return false;
  const idx = set.tracks.findIndex((t) => t.id === track.id);
  if (idx >= 0) {
    set.tracks.splice(idx, 1);
    showToast(`Убрано из «${set.name}»`);
    persistSets();
    syncQueueIfPlayingActiveSet();
    if (state.view === 'set') renderSetView();
    return false;
  } else {
    set.tracks.push({ ...track });
    showToast(`Добавлено в «${set.name}»`, 'success');
    persistSets();
    syncQueueIfPlayingActiveSet();
    if (state.view === 'set') renderSetView();
    return true;
  }
}

function removeTrackFromActiveSet(index) {
  const set = getActiveSet();
  if (!set || index < 0 || index >= set.tracks.length) return;
  set.tracks.splice(index, 1);
  persistSets();
  syncQueueIfPlayingActiveSet();
  if (state.view === 'set') renderSetView();
}

function moveTrackInActiveSet(fromIdx, toIdx) {
  const set = getActiveSet();
  if (!set) return;
  if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= set.tracks.length || toIdx >= set.tracks.length) {
    return;
  }
  const [item] = set.tracks.splice(fromIdx, 1);
  set.tracks.splice(toIdx, 0, item);
  persistSets();
  syncQueueIfPlayingActiveSet();
  if (state.view === 'set') renderSetView();
}

const AUDIO_EXT_RE = /\.(mp3|flac|wav|m4a|ogg|aac|opus|webm)$/i;

function parseLocalFilename(filename) {
  const clean = filename.replace(AUDIO_EXT_RE, '').trim();
  const dashIdx = clean.indexOf(' - ');
  if (dashIdx > 0) {
    return {
      artist: clean.slice(0, dashIdx).trim(),
      title: clean.slice(dashIdx + 3).trim() || clean,
    };
  }
  return { artist: 'Локальный файл', title: clean || filename };
}

function addLocalFilesToActiveSet(fileList) {
  const set = getActiveSet();
  if (!set || !fileList?.length) return;
  const files = Array.from(fileList).filter(
    (f) => (f.type && f.type.startsWith('audio/')) || AUDIO_EXT_RE.test(f.name)
  );
  if (!files.length) {
    showToast('Выберите аудиофайлы (MP3, FLAC, WAV, M4A, OGG)', 'error');
    return;
  }

  let addedCount = 0;
  for (const file of files) {
    const { artist, title } = parseLocalFilename(file.name);
    const blobUrl = URL.createObjectURL(file);
    const ext = (file.name.split('.').pop() || 'AUDIO').toUpperCase();
    const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const track = {
      id,
      albumId: null,
      title,
      version: '',
      artists: [{ id: null, name: artist }],
      albumTitle: 'С компьютера',
      coverUri: null,
      durationMs: 0,
      available: true,
      isLocal: true,
      audioUrl: blobUrl,
      qualityLabel: `LOCAL ${ext}`,
      fade: null,
      r128: null,
      liked: false,
    };
    set.tracks.push(track);
    addedCount++;

    // Probe real audio duration asynchronously
    const probe = new Audio();
    probe.preload = 'metadata';
    probe.src = blobUrl;
    probe.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(probe.duration) && probe.duration > 0) {
        track.durationMs = Math.round(probe.duration * 1000);
        if (state.view === 'set') renderSetView();
      }
    }, { once: true });
  }

  updateNavSetCount();
  syncQueueIfPlayingActiveSet();
  if (state.view === 'set') renderSetView();
  showToast(`Добавлено файлов с ПК: ${addedCount} (на одну сессию)`, 'success');
}

function closePlaylistPicker() {
  state.pickerTrack = null;
  el.playlistPicker?.classList.add('hidden');
}

async function openPlaylistPicker(track) {
  if (!track || !el.playlistPicker) return;
  state.pickerTrack = track;
  el.playlistPickerTrack.textContent = `${track.title} — ${artistsText(track)}`;
  el.playlistPicker.classList.remove('hidden');

  // Render local DJ sets
  const renderPickerSets = () => {
    el.pickerSetsList.innerHTML = state.sets
      .map((s) => {
        const added = s.tracks.some((t) => t.id === track.id);
        return `
          <button class="picker-item ${added ? 'added' : ''}" data-pick-set="${escapeHtml(s.id)}">
            <span>${added ? '✓ ' : '+ '}${escapeHtml(s.name)}</span>
            <span class="picker-item-count">${s.tracks.length} тр.</span>
          </button>`;
      })
      .join('');
    el.pickerSetsList.querySelectorAll('[data-pick-set]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetSet = state.sets.find((s) => s.id === btn.dataset.pickSet);
        if (!targetSet) return;
        const idx = targetSet.tracks.findIndex((t) => t.id === track.id);
        if (idx >= 0) {
          targetSet.tracks.splice(idx, 1);
          showToast(`Убрано из «${targetSet.name}»`);
        } else {
          targetSet.tracks.push({ ...track });
          showToast(`Добавлено в «${targetSet.name}»`, 'success');
        }
        persistSets();
        if (state.queueSource === `set:${targetSet.id}`) syncQueueIfPlayingActiveSet();
        if (state.view === 'set') renderSetView();
        renderPickerSets();
      });
    });
  };
  renderPickerSets();

  // Render Yandex Music playlists (only for real Yandex tracks)
  if (track.isLocal || track.isDemo || !state.authenticated) {
    el.pickerYandexSection?.classList.add('hidden');
    return;
  }
  el.pickerYandexSection?.classList.remove('hidden');

  const renderPickerYandex = () => {
    if (!state.playlists.length) {
      el.pickerYandexList.innerHTML = '<div class="muted-sm" style="padding:4px 0;">Плейлистов пока нет — создайте новый ниже</div>';
      return;
    }
    el.pickerYandexList.innerHTML = state.playlists
      .map(
        (p) => `
          <button class="picker-item" data-pick-pl="${escapeHtml(p.kind)}">
            <span>♫ ${escapeHtml(p.title)}</span>
            <span class="picker-item-count">${p.trackCount || 0} тр.</span>
          </button>`
      )
      .join('');
    el.pickerYandexList.querySelectorAll('[data-pick-pl]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kind = btn.dataset.pickPl;
        const pl = state.playlists.find((x) => x.kind === kind);
        btn.disabled = true;
        try {
          await api.addTrackToPlaylist(kind, track.id, track.albumId);
          if (pl) pl.trackCount = (pl.trackCount || 0) + 1;
          showToast(`Добавлено в плейлист «${pl?.title || 'Яндекс'}»`, 'success');
          closePlaylistPicker();
        } catch (err) {
          btn.disabled = false;
          showToast(err.message || 'Не удалось добавить в плейлист', 'error');
        }
      });
    });
  };

  if (state.playlists.length) {
    renderPickerYandex();
  } else {
    el.pickerYandexList.innerHTML = '<div class="muted-sm" style="padding:4px 0;">Загрузка плейлистов...</div>';
  }
  try {
    const data = await api.getPlaylists();
    state.playlists = data.playlists || [];
    if (state.pickerTrack?.id === track.id) renderPickerYandex();
  } catch {
    if (!state.playlists.length) {
      el.pickerYandexList.innerHTML = '<div class="muted-sm" style="padding:4px 0;">Не удалось загрузить плейлисты</div>';
    }
  }
}

function renderTrackRowHtml(t, i, curId, cueId) {
  const cover = api.getCoverUrl(t.coverUri);
  const fadeLabel = t.fade && t.fade.outStart > 0 ? `fade ${Math.round(t.fade.outStart)}с` : '';
  const lyricsBadge = t.hasSyncLyrics
    ? '<span class="lyrics-tag" title="Есть синхронный текст для караоке">🎤</span>'
    : t.hasLyrics
      ? '<span class="lyrics-tag plain" title="Есть текст песни">🎤</span>'
      : '';
  return `
    <div class="track-row ${curId === t.id ? 'playing' : ''}" data-track-idx="${i}" data-track-id="${escapeHtml(t.id)}">
      ${
        cover
          ? `<img class="track-cover" src="${escapeHtml(cover)}" loading="lazy" alt="" />`
          : `<div class="track-cover-ph">♪</div>`
      }
      <div class="track-main">
        <div class="track-title">
          ${escapeHtml(t.title)}
          ${t.version ? `<span class="track-version">(${escapeHtml(t.version)})</span>` : ''}
          ${lyricsBadge}
        </div>
        <div class="track-artist">${escapeHtml(artistsText(t))}</div>
      </div>
      <div class="track-album">${escapeHtml(t.albumTitle || '')}</div>
      <div class="track-fade-info">${escapeHtml(fadeLabel)}</div>
      <button class="wave-track-btn" data-wave-idx="${i}" title="Волна похожих треков по этой песне">🌊</button>
      <button class="add-pl-btn" data-pl-idx="${i}" title="Добавить в плейлист Яндекса или сет">☰+</button>
      <button class="play-next-btn" data-play-next-idx="${i}" title="ЛКМ — следующей в очередь · ПКМ — в конец очереди">⏭</button>
      <button class="cue-btn ${cueId === t.id ? 'active' : ''}" data-cue-id="${escapeHtml(t.id)}" data-track-cue="${i}" title="Предпрослушка в наушниках">🎧</button>
      <button class="icon-btn like-btn ${t.liked ? 'liked' : ''}" data-like-id="${escapeHtml(t.id)}" title="Нравится">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20s-7-4.4-9.2-8.4C1.2 8.6 3.1 5 6.8 5c2.1 0 3.7 1.1 5.2 2.8C13.5 6.1 15.1 5 17.2 5c3.7 0 5.6 3.6 4 6.6C19 15.6 12 20 12 20Z"/></svg>
      </button>
      <div class="track-dur">${formatTime((t.durationMs || 0) / 1000)}</div>
    </div>
  `;
}

function renderTrackListHtml(tracks, listId = '') {
  const curId = state.queue[state.currentIndex]?.id;
  const cueId = cueMonitor.track?.id;
  if (!tracks.length) {
    return '<div class="empty-state"><h3>Треков пока нет</h3></div>';
  }
  const idAttr = listId ? ` id="${escapeHtml(listId)}"` : '';
  return `
    <div class="track-list"${idAttr}>
      ${tracks.map((t, i) => renderTrackRowHtml(t, i, curId, cueId)).join('')}
    </div>
  `;
}

function bindTrackRowElement(row, tracks, queueSource = null) {
  if (!row) return;
  row.addEventListener('click', (e) => {
    if (
      e.target.closest('.like-btn') ||
      e.target.closest('.cue-btn') ||
      e.target.closest('.play-next-btn') ||
      e.target.closest('.wave-track-btn') ||
      e.target.closest('.add-pl-btn')
    ) return;
    const idx = Number(row.dataset.trackIdx);
    replaceQueue(tracks, el.viewTitle?.textContent || 'Плейлист', queueSource);
    playFromQueue(idx, { crossfade: state.settings.nextCrossfadeEnabled });
  });

  row.querySelector('.wave-track-btn[data-wave-idx]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    startWaveByTrack(tracks[Number(e.currentTarget.dataset.waveIdx)]);
  });

  row.querySelector('.add-pl-btn[data-pl-idx]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openPlaylistPicker(tracks[Number(e.currentTarget.dataset.plIdx)]);
  });

  const playNextBtn = row.querySelector('.play-next-btn[data-play-next-idx]');
  playNextBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    queueTrackNext(tracks[Number(e.currentTarget.dataset.playNextIdx)]);
  });
  playNextBtn?.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    queueTrackLast(tracks[Number(e.currentTarget.dataset.playNextIdx)]);
  });

  row.querySelector('.cue-btn[data-track-cue]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const idx = Number(e.currentTarget.dataset.trackCue);
    cueTrackInHeadphones(tracks[idx]);
  });

  row.querySelector('.like-btn[data-like-id]')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget;
    const id = btn.dataset.likeId;
    const track = tracks.find((t) => t.id === id);
    if (!track) return;
    await toggleLikeTrack(track);
    btn.classList.toggle('liked', Boolean(track.liked));
  });
}

function bindTrackListEvents(tracks, options = {}) {
  const container = options.container || el.contentArea;
  const queueSource = options.queueSource ?? null;
  container.querySelectorAll('.track-row').forEach((row) => {
    bindTrackRowElement(row, tracks, queueSource);
  });
}

async function toggleLikeTrack(track) {
  if (!track) return;
  if (track.isDemo || !state.authenticated) {
    track.liked = !track.liked;
    if (engine.currentTrack?.id === track.id) {
      el.npLikeBtn.classList.toggle('liked', track.liked);
    }
    return;
  }
  try {
    if (track.liked) {
      await api.unlikeTrack(track.id);
      track.liked = false;
      showToast('Убрано из «Мне нравится»');
    } else {
      await api.likeTrack(track.id);
      track.liked = true;
      showToast('Добавлено в «Мне нравится»', 'success');
      if (state.waveSessionId) {
        api.sendWaveFeedback(state.waveSessionId, 'like', track.id, engine.currentTime);
      }
    }
    if (engine.currentTrack?.id === track.id) {
      engine.currentTrack.liked = track.liked;
      el.npLikeBtn.classList.toggle('liked', track.liked);
    }
  } catch (err) {
    showToast(err.message || 'Не удалось обновить лайк', 'error');
  }
}

// --- View Renderers ---
function setActiveNav(view) {
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view);
  });
}

async function switchView(view) {
  closeShowPopover();
  disconnectWaveObserver();
  state.view = view;
  setActiveNav(view);

  if (view === 'wave') {
    el.viewTitle.textContent = 'Волна и подборки';
    renderWaveView();
  } else if (view === 'set') {
    el.viewTitle.textContent = 'Мой сет';
    renderSetView();
  } else if (view === 'requests') {
    el.viewTitle.textContent = 'Заявки гостей (QR)';
    await loadAndRenderRequests();
  } else if (view === 'ai') {
    el.viewTitle.textContent = 'ИИ-Диджей (Сбер GigaChat)';
    await loadAndRenderAiView();
  } else if (view === 'search') {
    el.viewTitle.textContent = 'Поиск';
    renderSearchView();
  } else if (view === 'likes') {
    el.viewTitle.textContent = 'Мне нравится';
    await loadAndRenderLikes();
  } else if (view === 'playlists') {
    el.viewTitle.textContent = 'Плейлисты';
    await loadAndRenderPlaylists();
  }
}

function renderAuthRequired(title, subtitle) {
  el.contentArea.innerHTML = `
    <div class="empty-state">
      <h3>${escapeHtml(title)}</h3>
      <p style="margin-bottom:18px;">${escapeHtml(subtitle)}</p>
      <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
        <button class="btn-gold" id="empty-login-btn">Войти в Яндекс Музыку</button>
      </div>
    </div>
  `;
  document.getElementById('empty-login-btn')?.addEventListener('click', openAuthModal);
}

function renderWaveView() {
  disconnectWaveObserver();
  if (!state.authenticated) {
    el.contentArea.innerHTML = `
      <div class="wave-hero">
        <div class="wave-hero-content">
          <h1>Волна и DJ-пульт</h1>
          <p>Двухдековый плеер Яндекс Музыки с Bass Swap, Filter Sweep, Echo Out, Vinyl Brake, 3-полосным EQ, караоке и заказом песен по QR.</p>
          <div class="wave-hero-actions">
            <button class="btn-gold" id="wave-login-btn">Подключить Яндекс Музыку</button>
          </div>
        </div>
      </div>
    `;
    document.getElementById('wave-login-btn')?.addEventListener('click', openAuthModal);
    return;
  }

  const trackBanner = state.waveTrackMeta
    ? `<div class="wave-track-badge">🌊 Похожие на: <b>${escapeHtml(state.waveTrackMeta.title)}</b> — ${escapeHtml(state.waveTrackMeta.artist)}</div>`
    : '';

  el.contentArea.innerHTML = `
    <div class="wave-hero">
      <div class="wave-hero-content">
        ${trackBanner}
        <h1>Волна по событию и настроению</h1>
        <p>Выбирайте атмосферу зала или нажмите <b>🌊</b> на любом треке — подборка загрузится без остановки текущей музыки.</p>
        <div class="wave-hero-actions">
          ${
            state.waveTracks.length
              ? `<button class="btn-gold" id="wave-play-btn">▶ Слушать подборку (${state.waveTracks.length})</button>
                 <button class="btn-primary" id="wave-refresh-btn">↻ Обновить</button>`
              : `<button class="btn-gold" id="wave-refresh-btn">Подобрать треки</button>`
          }
          ${state.queue.length ? '<button class="btn-ghost-sm" id="wave-next-btn">Следующий с переходом →</button>' : ''}
        </div>
        <div class="seed-pills">
          ${WAVE_SEEDS.map(
            (s) => `<button class="pill ${!state.waveTrackMeta && state.waveSeed === s.id ? 'active' : ''}" data-seed="${s.id}">${escapeHtml(s.label)}</button>`
          ).join('')}
        </div>
        <div class="wave-filters-row">
          <div class="pill-group" id="wave-diversity-pills">
            ${WAVE_DIVERSITIES.map(
              (d) => `<button class="pill ${state.settings.waveDiversity === d.id ? 'active' : ''}" data-div="${d.id}">${escapeHtml(d.label)}</button>`
            ).join('')}
          </div>
          <label class="toggle-label">
            <input type="checkbox" id="opt-wave-exclude-liked" ${state.settings.waveExcludeLiked ? 'checked' : ''} />
            <span>Без моих лайков (свежие треки)</span>
          </label>
          <label class="toggle-label">
            <input type="checkbox" id="opt-wave-russian" ${state.settings.waveLanguage === 'russian' ? 'checked' : ''} />
            <span>Только русское</span>
          </label>
          <label class="toggle-label">
            <input type="checkbox" id="opt-wave-karaoke-only" ${state.karaokeOnlyFilter ? 'checked' : ''} />
            <span>🎤 Только с текстом</span>
          </label>
        </div>
      </div>
    </div>
    ${(() => {
      const visibleWave = state.karaokeOnlyFilter
        ? state.waveTracks.filter((t) => t.hasLyrics || t.hasSyncLyrics)
        : state.waveTracks;
      if (!state.waveTracks.length) return '';
      return `
        <div class="section-heading"><h3 id="wave-count-heading">Подборка (${visibleWave.length}${state.karaokeOnlyFilter ? ` из ${state.waveTracks.length}` : ''})</h3></div>
        ${visibleWave.length ? renderTrackListHtml(visibleWave, 'wave-track-list') : '<div class="empty-state"><h3>В этой подборке нет треков с пометкой текста</h3><p>Нажмите «↓ Загрузить ещё треки» или снимите фильтр.</p></div>'}
        <div id="wave-infinite-footer" class="wave-infinite-footer">
          <button class="btn-ghost-sm" id="wave-load-more-btn" type="button">↓ Загрузить ещё треки</button>
          <span id="wave-load-status" class="muted-sm">Бесконечная лента — подгружается при прокрутке</span>
        </div>`;
    })()}
  `;

  document.getElementById('opt-wave-karaoke-only')?.addEventListener('change', (e) => {
    state.karaokeOnlyFilter = e.target.checked;
    renderWaveView();
  });

  document.getElementById('wave-play-btn')?.addEventListener('click', async () => {
    if (!state.waveTracks.length) return;
    engine.ensureContext();
    const wLabel = state.waveTrackMeta ? `Волна: ${state.waveTrackMeta.title}` : 'Волна по событию';
    replaceQueue(state.waveTracks, wLabel, 'wave');
    if (state.waveSessionId) {
      api.sendWaveFeedback(state.waveSessionId, 'radioStarted', null, 0);
    }
    await playFromQueue(0, { crossfade: state.settings.nextCrossfadeEnabled });
  });
  document.getElementById('wave-refresh-btn')?.addEventListener('click', () => loadWaveTracks(state.waveSeed));
  document.getElementById('wave-next-btn')?.addEventListener('click', () => playNext({ isAuto: false }));
  el.contentArea.querySelectorAll('.pill[data-seed]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.waveTrackMeta = null;
      state.waveSeed = btn.dataset.seed;
      loadWaveTracks(state.waveSeed);
    });
  });
  el.contentArea.querySelectorAll('#wave-diversity-pills [data-div]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.waveDiversity = btn.dataset.div;
      saveSettings(state.settings);
      loadWaveTracks(state.waveSeed);
    });
  });
  document.getElementById('opt-wave-exclude-liked')?.addEventListener('change', (e) => {
    state.settings.waveExcludeLiked = e.target.checked;
    saveSettings(state.settings);
    if (state.waveTracks.length) loadWaveTracks(state.waveSeed);
  });
  document.getElementById('opt-wave-russian')?.addEventListener('change', (e) => {
    state.settings.waveLanguage = e.target.checked ? 'russian' : 'any';
    saveSettings(state.settings);
    if (state.waveTracks.length) loadWaveTracks(state.waveSeed);
  });
  if (state.waveTracks.length) {
    bindTrackListEvents(state.waveTracks, { queueSource: 'wave' });
    document.getElementById('wave-load-more-btn')?.addEventListener('click', () => {
      state.waveExhausted = false;
      state.waveEmptyStreak = 0;
      loadMoreWaveTracks({ silent: false });
    });
    const footerEl = document.getElementById('wave-infinite-footer');
    if (footerEl && typeof IntersectionObserver !== 'undefined') {
      waveInfiniteObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((en) => en.isIntersecting) && !state.waveLoadingMore && !state.waveExhausted) {
            loadMoreWaveTracks({ silent: true });
          }
        },
        { root: el.contentArea, rootMargin: '280px' }
      );
      waveInfiniteObserver.observe(footerEl);
    }
  }
}

async function startWaveByTrack(track) {
  if (!track || track.isLocal || track.isDemo) return;
  if (!state.authenticated) {
    openAuthModal();
    return;
  }
  state.waveTrackMeta = { id: track.id, title: track.title, artist: artistsText(track) };
  const effectiveDiversity =
    state.settings.waveDiversity === 'favorite' ? 'discover' : state.settings.waveDiversity;
  if (state.view !== 'wave') {
    state.view = 'wave';
    setActiveNav('wave');
    el.viewTitle.textContent = 'Волна и подборки';
  }
  await loadWaveTracks(`track:${track.id}`, {
    diversity: effectiveDiversity,
    excludeLiked: state.settings.waveExcludeLiked,
  });
}

async function loadWaveTracks(seed, overrides = {}) {
  try {
    const isTrack = String(seed || '').startsWith('track:');
    if (!isTrack) state.waveTrackMeta = null;
    const diversity = overrides.diversity ?? state.settings.waveDiversity ?? 'discover';
    const excludeLiked = overrides.excludeLiked ?? Boolean(state.settings.waveExcludeLiked);
    const language = overrides.language ?? state.settings.waveLanguage ?? 'any';

    showToast(isTrack ? 'Подбираю похожие треки...' : 'Загружаю подборку...');
    const data = await api.startWave(seed, { diversity, excludeLiked, language });
    state.waveSessionId = data.sessionId;
    state.waveSeed = data.seed || seed;
    state.waveTracks = data.tracks || [];
    state.waveExhausted = false;
    state.waveEmptyStreak = 0;
    if (!state.waveTracks.length) {
      showToast('Не удалось получить треки для волны', 'error');
      return;
    }
    renderWaveView();
    showToast(`Подобрано треков: ${state.waveTracks.length} — нажмите «Слушать подборку» или любой трек`, 'success');
  } catch (err) {
    showToast(err.message || 'Ошибка загрузки волны', 'error');
  }
}

let searchTimer = null;
function renderSearchView() {
  if (!state.authenticated) {
    renderAuthRequired('Поиск по каталогу Яндекс Музыки', 'Войдите в аккаунт или откройте демо-режим для проверки плеера.');
    return;
  }

  el.contentArea.innerHTML = `
    <div class="search-bar">
      <input id="search-input" type="text" class="text-input" placeholder="Трек, альбом или исполнитель..." value="${escapeHtml(state.searchQuery)}" />
      <button id="search-go-btn" class="btn-gold">Найти</button>
    </div>
    <div class="pill-group" style="margin-bottom:14px;align-items:center;">
      ${[
        ['all', 'Всё'],
        ['track', 'Треки'],
        ['album', 'Альбомы'],
        ['artist', 'Исполнители'],
      ]
        .map(([k, l]) => `<button class="pill ${state.searchTab === k ? 'active' : ''}" data-stab="${k}">${l}</button>`)
        .join('')}
      <label class="toggle-label" style="margin-left:10px;">
        <input type="checkbox" id="opt-search-karaoke-only" ${state.karaokeOnlyFilter ? 'checked' : ''} />
        <span>🎤 Только с текстом</span>
      </label>
    </div>
    <div id="search-results"></div>
  `;

  const input = document.getElementById('search-input');
  const runSearch = async () => {
    const q = input.value.trim();
    state.searchQuery = q;
    const box = document.getElementById('search-results');
    if (!q) {
      box.innerHTML = '<div class="empty-state"><h3>Введите запрос для поиска</h3></div>';
      return;
    }
    box.innerHTML = '<div class="empty-state"><h3>Поиск...</h3></div>';
    try {
      state.searchResults = await api.search(q, state.searchTab, 0);
      renderSearchResults();
    } catch (err) {
      box.innerHTML = `<div class="empty-state"><h3>${escapeHtml(err.message)}</h3></div>`;
    }
  };

  input.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 420);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      clearTimeout(searchTimer);
      runSearch();
    }
  });
  document.getElementById('search-go-btn').addEventListener('click', () => {
    clearTimeout(searchTimer);
    runSearch();
  });
  el.contentArea.querySelectorAll('.pill[data-stab]').forEach((b) => {
    b.addEventListener('click', () => {
      state.searchTab = b.dataset.stab;
      renderSearchView();
      if (state.searchQuery) runSearch();
    });
  });
  document.getElementById('opt-search-karaoke-only')?.addEventListener('change', (e) => {
    state.karaokeOnlyFilter = e.target.checked;
    renderSearchResults();
  });

  if (state.searchQuery) renderSearchResults();
}

function renderSearchResults() {
  const box = document.getElementById('search-results');
  if (!box) return;
  const { tracks: rawTracks = [], albums = [], artists = [] } = state.searchResults;
  const tracks = state.karaokeOnlyFilter
    ? rawTracks.filter((t) => t.hasLyrics || t.hasSyncLyrics)
    : rawTracks;
  if (!tracks.length && !albums.length && !artists.length) {
    box.innerHTML = `<div class="empty-state"><h3>${state.karaokeOnlyFilter && rawTracks.length ? 'Нет треков с текстом по этому запросу' : 'Ничего не найдено'}</h3></div>`;
    return;
  }

  let html = '';
  if (tracks.length) {
    html += `<div class="section-heading"><h3>Треки (${tracks.length})</h3></div>`;
    html += renderTrackListHtml(tracks);
  }
  if (albums.length) {
    html += `<div class="section-heading"><h3>Альбомы</h3></div><div class="cards-grid">`;
    html += albums
      .map(
        (a) => `
      <div class="media-card" data-album-id="${escapeHtml(a.id)}">
        <img class="media-card-img" src="${escapeHtml(api.getCoverUrl(a.coverUri))}" loading="lazy" alt="" />
        <div class="media-card-title">${escapeHtml(a.title)}</div>
        <div class="media-card-sub">${escapeHtml(a.artists.map((x) => x.name).join(', '))}${a.year ? ` · ${a.year}` : ''}</div>
      </div>`
      )
      .join('');
    html += `</div>`;
  }
  if (artists.length) {
    html += `<div class="section-heading"><h3>Исполнители</h3></div><div class="cards-grid">`;
    html += artists
      .map(
        (a) => `
      <div class="media-card" data-artist-id="${escapeHtml(a.id)}">
        <img class="media-card-img round" src="${escapeHtml(api.getCoverUrl(a.coverUri))}" loading="lazy" alt="" />
        <div class="media-card-title">${escapeHtml(a.name)}</div>
        <div class="media-card-sub">Исполнитель</div>
      </div>`
      )
      .join('');
    html += `</div>`;
  }

  box.innerHTML = html;
  if (tracks.length) bindTrackListEvents(tracks);
  box.querySelectorAll('[data-album-id]').forEach((c) => {
    c.addEventListener('click', () => openAlbumView(c.dataset.albumId));
  });
  box.querySelectorAll('[data-artist-id]').forEach((c) => {
    c.addEventListener('click', () => openArtistView(c.dataset.artistId));
  });
}

async function openAlbumView(albumId) {
  el.contentArea.innerHTML = '<div class="empty-state"><h3>Загрузка альбома...</h3></div>';
  try {
    const data = await api.getAlbum(albumId);
    state.activeAlbum = data;
    el.viewTitle.textContent = data.album.title;
    el.contentArea.innerHTML = `
      <div class="section-heading">
        <div>
          <button class="btn-ghost-sm" id="back-search-btn" style="margin-right:10px;">← Назад</button>
          <span style="font-weight:700;">${escapeHtml(data.album.title)}</span>
          <span class="muted-sm" style="margin-left:8px;">${data.tracks.length} треков</span>
        </div>
        <button class="btn-gold" id="play-album-btn">Слушать всё</button>
      </div>
      ${renderTrackListHtml(data.tracks)}
    `;
    document.getElementById('back-search-btn').addEventListener('click', () => switchView('search'));
    document.getElementById('play-album-btn').addEventListener('click', () => {
      replaceQueue(data.tracks, `Альбом: ${data.album.title}`, null);
      playFromQueue(0, { crossfade: state.settings.nextCrossfadeEnabled });
    });
    bindTrackListEvents(data.tracks);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openArtistView(artistId) {
  el.contentArea.innerHTML = '<div class="empty-state"><h3>Загрузка исполнителя...</h3></div>';
  try {
    const data = await api.getArtist(artistId);
    state.activeArtist = data;
    el.viewTitle.textContent = data.artist.name;
    el.contentArea.innerHTML = `
      <div class="section-heading">
        <div>
          <button class="btn-ghost-sm" id="back-search-btn" style="margin-right:10px;">← Назад</button>
          <span style="font-weight:700;">${escapeHtml(data.artist.name)}</span>
        </div>
        <button class="btn-gold" id="play-artist-btn">Популярные треки</button>
      </div>
      ${renderTrackListHtml(data.tracks)}
      ${
        data.albums.length
          ? `<div class="section-heading"><h3>Альбомы</h3></div><div class="cards-grid">${data.albums
              .map(
                (a) => `
        <div class="media-card" data-album-id="${escapeHtml(a.id)}">
          <img class="media-card-img" src="${escapeHtml(api.getCoverUrl(a.coverUri))}" loading="lazy" alt="" />
          <div class="media-card-title">${escapeHtml(a.title)}</div>
          <div class="media-card-sub">${a.year || ''}</div>
        </div>`
              )
              .join('')}</div>`
          : ''
      }
    `;
    document.getElementById('back-search-btn').addEventListener('click', () => switchView('search'));
    document.getElementById('play-artist-btn').addEventListener('click', () => {
      replaceQueue(data.tracks, `Исполнитель: ${data.artist.name}`, null);
      playFromQueue(0, { crossfade: state.settings.nextCrossfadeEnabled });
    });
    bindTrackListEvents(data.tracks);
    el.contentArea.querySelectorAll('[data-album-id]').forEach((c) => {
      c.addEventListener('click', () => openAlbumView(c.dataset.albumId));
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadAndRenderLikes() {
  if (!state.authenticated) {
    renderAuthRequired('Коллекция «Мне нравится»', 'Войдите в аккаунт Яндекс Музыки, чтобы загрузить ваши лайкнутые треки.');
    return;
  }
  el.contentArea.innerHTML = '<div class="empty-state"><h3>Загрузка лайков...</h3></div>';
  try {
    const data = await api.getLikes();
    state.likesTracks = data.tracks || [];
    renderLikesView();
  } catch (err) {
    showToast(err.message, 'error');
    el.contentArea.innerHTML = `<div class="empty-state"><h3>${escapeHtml(err.message)}</h3></div>`;
  }
}

function renderLikesView() {
  const filter = state.likesFilter.toLowerCase();
  const filtered = state.likesTracks.filter((t) => {
    if (state.karaokeOnlyFilter && !t.hasLyrics && !t.hasSyncLyrics) return false;
    if (!filter) return true;
    return (
      t.title.toLowerCase().includes(filter) ||
      artistsText(t).toLowerCase().includes(filter)
    );
  });

  el.contentArea.innerHTML = `
    <div class="search-bar">
      <input id="likes-filter-input" type="text" class="text-input" placeholder="Фильтр по названию или исполнителю..." value="${escapeHtml(state.likesFilter)}" />
      <label class="toggle-label" style="white-space:nowrap;">
        <input type="checkbox" id="opt-likes-karaoke-only" ${state.karaokeOnlyFilter ? 'checked' : ''} />
        <span>🎤 С текстом</span>
      </label>
      <button id="likes-play-all" class="btn-gold">Слушать (${filtered.length})</button>
    </div>
    ${renderTrackListHtml(filtered)}
  `;
  const input = document.getElementById('likes-filter-input');
  input.addEventListener('input', () => {
    state.likesFilter = input.value;
    renderLikesView();
  });
  document.getElementById('opt-likes-karaoke-only')?.addEventListener('change', (e) => {
    state.karaokeOnlyFilter = e.target.checked;
    renderLikesView();
  });
  document.getElementById('likes-play-all').addEventListener('click', () => {
    if (!filtered.length) return;
    replaceQueue(filtered, 'Мне нравится', null);
    playFromQueue(0, { crossfade: state.settings.nextCrossfadeEnabled });
  });
  bindTrackListEvents(filtered);
}

async function loadAndRenderPlaylists() {
  if (!state.authenticated) {
    renderAuthRequired('Ваши плейлисты', 'Войдите в аккаунт Яндекс Музыки, чтобы открыть плейлисты.');
    return;
  }
  el.contentArea.innerHTML = '<div class="empty-state"><h3>Загрузка плейлистов...</h3></div>';
  try {
    const data = await api.getPlaylists();
    state.playlists = data.playlists || [];
    if (!state.playlists.length) {
      el.contentArea.innerHTML = '<div class="empty-state"><h3>Плейлистов пока нет</h3></div>';
      return;
    }
    el.contentArea.innerHTML = `
      <div class="cards-grid">
        ${state.playlists
          .map(
            (p) => `
          <div class="media-card" data-pl-uid="${escapeHtml(p.uid)}" data-pl-kind="${escapeHtml(p.kind)}">
            ${
              p.coverUri
                ? `<img class="media-card-img" src="${escapeHtml(api.getCoverUrl(p.coverUri))}" loading="lazy" alt="" />`
                : `<div class="media-card-img" style="display:grid;place-items:center;font-size:32px;color:#666e85;">♫</div>`
            }
            <div class="media-card-title">${escapeHtml(p.title)}</div>
            <div class="media-card-sub">${p.trackCount} треков</div>
          </div>`
          )
          .join('')}
      </div>
    `;
    el.contentArea.querySelectorAll('[data-pl-kind]').forEach((card) => {
      card.addEventListener('click', () => openPlaylistView(card.dataset.plUid, card.dataset.plKind));
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openPlaylistView(uid, kind) {
  el.contentArea.innerHTML = '<div class="empty-state"><h3>Загрузка плейлиста...</h3></div>';
  try {
    const data = await api.getPlaylistTracks(uid, kind);
    state.activePlaylist = data;
    el.viewTitle.textContent = data.playlist.title;
    el.contentArea.innerHTML = `
      <div class="section-heading">
        <div>
          <button class="btn-ghost-sm" id="back-pl-btn" style="margin-right:10px;">← Плейлисты</button>
          <span style="font-weight:700;">${escapeHtml(data.playlist.title)}</span>
          <span class="muted-sm" style="margin-left:8px;">${data.tracks.length} треков</span>
        </div>
        <button class="btn-gold" id="play-pl-btn">Слушать всё</button>
      </div>
      ${renderTrackListHtml(data.tracks)}
    `;
    document.getElementById('back-pl-btn').addEventListener('click', () => switchView('playlists'));
    document.getElementById('play-pl-btn').addEventListener('click', () => {
      replaceQueue(data.tracks, `Плейлист: ${data.playlist.title}`, null);
      playFromQueue(0, { crossfade: state.settings.nextCrossfadeEnabled });
    });
    bindTrackListEvents(data.tracks);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

let setQuickSearchTimer = null;
let dragFromIdx = null;

function renderSetBpmChartHtml(tracks) {
  const pts = [];
  tracks.forEach((t, idx) => {
    const bpm = state.trackCues[t.id]?.bpm;
    if (typeof bpm === 'number' && bpm >= 55 && bpm <= 200) {
      pts.push({ idx, bpm, title: t.title });
    }
  });
  if (pts.length < 2) return '';
  const minBpm = Math.min(...pts.map((p) => p.bpm)) - 6;
  const maxBpm = Math.max(...pts.map((p) => p.bpm)) + 6;
  const span = Math.max(12, maxBpm - minBpm);
  const w = 600;
  const h = 64;
  const padX = 16;
  const padY = 10;
  const coords = pts.map((p, i) => {
    const x = padX + (i / (pts.length - 1)) * (w - padX * 2);
    const y = h - padY - ((p.bpm - minBpm) / span) * (h - padY * 2);
    const color = p.bpm < 98 ? '#2de2e6' : p.bpm < 118 ? '#ffcc33' : '#ff6b4a';
    return { ...p, x, y, color };
  });
  const poly = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const dots = coords
    .map(
      (c) =>
        `<circle class="bpm-chart-dot" data-bpm-idx="${c.idx}" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4.5" fill="${c.color}"><title>${escapeHtml(c.title)} · ${c.bpm} BPM</title></circle>`
    )
    .join('');
  return `
    <div class="bpm-chart-card">
      <div class="bpm-chart-head">
        <span>📈 Кривая энергии сета (${pts.length} тр. с BPM)</span>
        <span>${Math.min(...pts.map((p) => p.bpm))} – ${Math.max(...pts.map((p) => p.bpm))} BPM</span>
      </div>
      <svg class="bpm-chart-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <polyline fill="none" stroke="rgba(255,204,51,0.5)" stroke-width="2" points="${poly}" />
        ${dots}
      </svg>
    </div>`;
}

function getSmartNextCandidates(activeSet) {
  const curTrack = engine.currentTrack;
  const curBpm = engine.detectedBpm || (curTrack ? state.trackCues[curTrack.id]?.bpm : null);
  if (!curBpm || !curTrack) return { curBpm: null, items: [] };
  const seen = new Set([curTrack.id]);
  const pool = [...(activeSet?.tracks || []), ...(state.likesTracks || [])];
  const matches = [];
  for (const t of pool) {
    if (!t?.id || seen.has(t.id)) continue;
    seen.add(t.id);
    const bpm = state.trackCues[t.id]?.bpm;
    if (typeof bpm !== 'number') continue;
    const diff = Math.abs(bpm - curBpm);
    if (diff <= 6) {
      matches.push({ track: t, bpm, diff });
    }
  }
  matches.sort((a, b) => a.diff - b.diff);
  return { curBpm, items: matches.slice(0, 4) };
}

function renderSetView() {
  const activeSet = getActiveSet();
  if (!activeSet) return;
  const curId = state.queue[state.currentIndex]?.id;
  const cueId = cueMonitor.track?.id;
  const bpmChartHtml = renderSetBpmChartHtml(activeSet.tracks);
  const smartNext = getSmartNextCandidates(activeSet);
  const smartNextHtml = smartNext.items.length
    ? `
      <div class="smart-next-card">
        <div class="muted-sm" style="color:var(--deck-b);font-weight:700;">✨ Хорошо ляжет следующим (к ${smartNext.curBpm} BPM):</div>
        <div class="smart-next-chips">
          ${smartNext.items
            .map(
              (m, mi) =>
                `<button class="smart-next-chip" type="button" data-smart-next="${mi}" title="Поставить следующим в очередь">⏭ ${escapeHtml(m.track.title)} <b>(${m.bpm})</b></button>`
            )
            .join('')}
        </div>
      </div>`
    : '';

  const formHtml =
    state.setFormMode === 'create'
      ? `
        <div class="set-inline-form">
          <input id="set-name-input" type="text" class="text-input" placeholder="Название нового сета..." maxlength="60" />
          <button id="set-form-save" class="btn-gold">Создать</button>
          <button id="set-form-cancel" class="btn-ghost-sm">Отмена</button>
        </div>`
      : state.setFormMode === 'rename'
        ? `
        <div class="set-inline-form">
          <input id="set-name-input" type="text" class="text-input" value="${escapeHtml(activeSet.name)}" maxlength="60" />
          <button id="set-form-save" class="btn-gold">Сохранить</button>
          <button id="set-form-cancel" class="btn-ghost-sm">Отмена</button>
        </div>`
        : '';

  const quickSearchHtml = state.authenticated
    ? `
      <div class="set-inline-search">
        <input id="set-quick-input" type="text" class="text-input" placeholder="Быстрый поиск в Яндекс Музыке, чтобы добавить трек в сет..." value="${escapeHtml(state.setQuickQuery)}" />
        <div id="set-quick-results"></div>
      </div>`
    : `
      <div class="set-inline-search" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
        <span class="muted-sm">Добавляйте любые треки кнопкой <b>+</b> в поиске, лайках и демо, или кидайте файлы с ПК ниже.</span>
        <button id="set-add-demo-btn" class="btn-ghost-sm">Добавить все демо-треки</button>
      </div>`;

  const tracksHtml = activeSet.tracks.length
    ? `
      <div class="track-list" id="set-track-list">
        ${activeSet.tracks
          .map((t, i) => {
            const cover = api.getCoverUrl(t.coverUri);
            const customCue = state.trackCues[t.id];
            const bpmTag = customCue?.bpm ? `<span class="bpm-tag">${customCue.bpm} BPM</span>` : '';
            const infoTag = t.isLocal
              ? `<span class="local-badge">LOCAL</span>`
              : customCue && typeof customCue.inSec === 'number'
                ? `<span class="in-tag" title="Пропуск интро до ${formatTime(customCue.inSec)}">In ${formatTime(customCue.inSec)}</span>`
                : t.fade && t.fade.outStart > 0
                  ? `<span class="track-fade-info">fade ${Math.round(t.fade.outStart)}с</span>`
                  : '';
            const badge = `<div class="set-badges">${bpmTag}${infoTag}</div>`;
            return `
              <div class="set-track-row ${curId === t.id ? 'playing' : ''}" draggable="true" data-set-idx="${i}" data-track-id="${escapeHtml(t.id)}">
                <div class="drag-handle" title="Перетащите для изменения порядка">⠿</div>
                ${
                  cover
                    ? `<img class="track-cover" src="${escapeHtml(cover)}" loading="lazy" alt="" />`
                    : `<div class="track-cover-ph">${t.isLocal ? '💿' : '♪'}</div>`
                }
                <div class="track-main">
                  <div class="track-title">${escapeHtml(t.title)}</div>
                  <div class="track-artist">${escapeHtml(artistsText(t))}</div>
                </div>
                ${badge}
                <button class="cue-btn ${cueId === t.id ? 'active' : ''}" data-cue-id="${escapeHtml(t.id)}" data-set-cue="${i}" title="Предпрослушка в наушниках">🎧</button>
                <div class="reorder-btns">
                  <button class="mini-icon-btn" data-move-up="${i}" ${i === 0 ? 'disabled' : ''} title="Поднять выше">↑</button>
                  <button class="mini-icon-btn" data-move-down="${i}" ${i === activeSet.tracks.length - 1 ? 'disabled' : ''} title="Опустить ниже">↓</button>
                </div>
                <button class="mini-icon-btn danger" data-remove-idx="${i}" title="Убрать из сета">✕</button>
                <div class="track-dur">${formatTime((t.durationMs || 0) / 1000)}</div>
              </div>
            `;
          })
          .join('')}
      </div>`
    : `
      <div class="empty-state">
        <h3>В сете «${escapeHtml(activeSet.name)}» пока пусто</h3>
        <p>Нажимайте <b>+</b> на любых треках или перетащите MP3 / FLAC / WAV файлы с компьютера в область выше.</p>
      </div>`;

  el.contentArea.innerHTML = `
    <div class="set-header-bar">
      <div class="set-tabs">
        ${state.sets
          .map(
            (s) =>
              `<button class="pill ${s.id === activeSet.id ? 'active' : ''}" data-select-set="${escapeHtml(s.id)}">${escapeHtml(s.name)} (${s.tracks.length})</button>`
          )
          .join('')}
        <button class="pill" id="btn-new-set">+ Новый сет</button>
      </div>
      <div class="set-actions">
        ${activeSet.tracks.length > 1 ? '<button class="btn-ghost-sm" id="btn-sort-bpm" title="Сортировать от спокойных к самым быстрым">По BPM ↑</button>' : ''}
        <button class="btn-ghost-sm" id="btn-backup-sets" title="Скачать резервную копию сетов и меток">Бэкап ↓</button>
        <button class="btn-ghost-sm" id="btn-import-sets" title="Загрузить резервную копию JSON">Импорт ↑</button>
        <input id="import-sets-input" type="file" accept="application/json" class="hidden" />
        <button class="btn-ghost-sm" id="btn-rename-set">Переименовать</button>
        ${state.sets.length > 1 ? '<button class="btn-ghost-sm" id="btn-delete-set">Удалить сет</button>' : ''}
        ${activeSet.tracks.length ? '<button class="btn-ghost-sm" id="btn-clear-set">Очистить</button>' : ''}
        <button class="btn-gold" id="btn-play-set" ${activeSet.tracks.length ? '' : 'disabled'}>Запустить сет (${activeSet.tracks.length})</button>
      </div>
    </div>

    ${formHtml}

    <div id="set-drop-zone" class="drop-zone">
      <div class="drop-zone-info">
        <div class="drop-zone-title">Перетащите аудиофайлы с компьютера сюда</div>
        <div class="muted-sm">Поддержка MP3, FLAC, WAV, M4A, OGG · играют со всеми DJ-эффектами и кроссфейдом (на текущую сессию)</div>
      </div>
      <button class="btn-primary" id="btn-pick-files">Выбрать файлы с ПК</button>
      <input id="local-file-input" type="file" multiple accept="audio/*" class="hidden" />
    </div>

    ${quickSearchHtml}
    ${smartNextHtml}
    ${bpmChartHtml}
    ${tracksHtml}
  `;

  el.contentArea.querySelectorAll('[data-smart-next]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = smartNext.items[Number(btn.dataset.smartNext)];
      if (m?.track) queueTrackNext(m.track);
    });
  });
  el.contentArea.querySelectorAll('.bpm-chart-dot[data-bpm-idx]').forEach((dot) => {
    dot.addEventListener('click', () => {
      const idx = Number(dot.dataset.bpmIdx);
      replaceQueue(activeSet.tracks, `Сет: ${activeSet.name}`, `set:${activeSet.id}`);
      playFromQueue(idx, { crossfade: state.settings.nextCrossfadeEnabled });
    });
  });

  // Bind Set tabs
  el.contentArea.querySelectorAll('[data-select-set]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeSetId = btn.dataset.selectSet;
      state.setFormMode = null;
      persistSets();
      renderSetView();
    });
  });

  document.getElementById('btn-new-set').addEventListener('click', () => {
    state.setFormMode = 'create';
    renderSetView();
    document.getElementById('set-name-input')?.focus();
  });

  document.getElementById('btn-rename-set').addEventListener('click', () => {
    state.setFormMode = 'rename';
    renderSetView();
    const inp = document.getElementById('set-name-input');
    inp?.focus();
    inp?.select();
  });

  document.getElementById('btn-delete-set')?.addEventListener('click', () => {
    if (state.sets.length <= 1) return;
    state.sets = state.sets.filter((s) => s.id !== activeSet.id);
    state.activeSetId = state.sets[0].id;
    persistSets();
    renderSetView();
  });

  document.getElementById('btn-clear-set')?.addEventListener('click', () => {
    activeSet.tracks = [];
    persistSets();
    syncQueueIfPlayingActiveSet();
    renderSetView();
  });

  document.getElementById('btn-sort-bpm')?.addEventListener('click', () => {
    activeSet.tracks.sort((a, b) => {
      const ba = state.trackCues[a.id]?.bpm ?? 9999;
      const bb = state.trackCues[b.id]?.bpm ?? 9999;
      return ba - bb;
    });
    persistSets();
    syncQueueIfPlayingActiveSet();
    renderSetView();
    showToast('Сет отсортирован по BPM (от спокойных к быстрым)', 'success');
  });

  document.getElementById('btn-backup-sets')?.addEventListener('click', () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      activeSetId: state.activeSetId,
      sets: state.sets,
      cues: state.trackCues,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `yacrossfade-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    showToast('Бэкап сетов и меток скачан', 'success');
  });

  const importInput = document.getElementById('import-sets-input');
  document.getElementById('btn-import-sets')?.addEventListener('click', () => importInput.click());
  importInput?.addEventListener('change', async () => {
    const file = importInput.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (Array.isArray(parsed.sets) && parsed.sets.length) {
        const saved = await api.saveSets({ activeSetId: parsed.activeSetId, sets: parsed.sets });
        state.sets = saved.sets;
        state.activeSetId = saved.activeSetId;
      }
      if (parsed.cues && typeof parsed.cues === 'object') {
        for (const [id, cue] of Object.entries(parsed.cues)) {
          state.trackCues[id] = cue;
          engine.setTrackCue(id, cue);
          await api.saveCue(id, cue);
        }
      }
      updateNavSetCount();
      renderSetView();
      showToast('Бэкап успешно импортирован', 'success');
    } catch {
      showToast('Неверный файл бэкапа JSON', 'error');
    }
    importInput.value = '';
  });

  document.getElementById('btn-play-set')?.addEventListener('click', () => {
    if (!activeSet.tracks.length) return;
    replaceQueue(activeSet.tracks, `Сет: ${activeSet.name}`, `set:${activeSet.id}`);
    playFromQueue(0, { crossfade: state.settings.nextCrossfadeEnabled });
  });

  // Inline create/rename form
  const saveForm = () => {
    const val = document.getElementById('set-name-input')?.value.trim();
    if (!val) return;
    if (state.setFormMode === 'create') {
      const id = `set-${Date.now()}`;
      state.sets.push({ id, name: val, tracks: [] });
      state.activeSetId = id;
    } else if (state.setFormMode === 'rename') {
      activeSet.name = val;
    }
    state.setFormMode = null;
    persistSets();
    renderSetView();
  };
  document.getElementById('set-form-save')?.addEventListener('click', saveForm);
  document.getElementById('set-form-cancel')?.addEventListener('click', () => {
    state.setFormMode = null;
    renderSetView();
  });
  document.getElementById('set-name-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveForm();
    if (e.key === 'Escape') {
      state.setFormMode = null;
      renderSetView();
    }
  });

  // Local files drop zone + picker
  const dropZone = document.getElementById('set-drop-zone');
  const fileInput = document.getElementById('local-file-input');
  document.getElementById('btn-pick-files').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    addLocalFilesToActiveSet(fileInput.files);
    fileInput.value = '';
  });

  dropZone.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      dropZone.classList.add('drag-over');
    }
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      dropZone.classList.remove('drag-over');
      addLocalFilesToActiveSet(e.dataTransfer.files);
    }
  });

  // Demo quick add
  document.getElementById('set-add-demo-btn')?.addEventListener('click', () => {
    const demos = getDemoTracks();
    let count = 0;
    for (const d of demos) {
      if (!activeSet.tracks.some((t) => t.id === d.id)) {
        activeSet.tracks.push({ ...d });
        count++;
      }
    }
    persistSets();
    syncQueueIfPlayingActiveSet();
    renderSetView();
    showToast(count ? `Добавлено демо-треков: ${count}` : 'Все демо-треки уже в сете', 'success');
  });

  // Inline Yandex quick search
  const quickInput = document.getElementById('set-quick-input');
  if (quickInput) {
    const renderQuickResults = () => {
      const box = document.getElementById('set-quick-results');
      if (!box) return;
      if (!state.setQuickResults.length) {
        box.innerHTML = '';
        return;
      }
      box.innerHTML = `
        <div class="set-quick-results">
          ${state.setQuickResults
            .map((t, i) => {
              const inSet = isTrackInActiveSet(t.id);
              const cover = api.getCoverUrl(t.coverUri);
              return `
                <div class="quick-row">
                  <img class="quick-cover" src="${escapeHtml(cover)}" alt="" />
                  <div class="track-main">
                    <div class="track-title" style="font-size:12.5px;">${escapeHtml(t.title)}</div>
                    <div class="track-artist">${escapeHtml(artistsText(t))}</div>
                  </div>
                  <button class="play-next-btn" data-quick-next="${i}" title="ЛКМ — следующей в очередь · ПКМ — в конец очереди">⏭</button>
                  <button class="cue-btn" data-quick-cue="${i}" title="Предпрослушка">🎧</button>
                  <button class="add-set-btn ${inSet ? 'added' : ''}" data-quick-add="${i}" title="${inSet ? 'Убрать из сета' : 'Добавить в сет'}">${inSet ? '✓' : '+'}</button>
                </div>`;
            })
            .join('')}
        </div>`;
      box.querySelectorAll('[data-quick-next]').forEach((b) => {
        b.addEventListener('click', () => {
          queueTrackNext(state.setQuickResults[Number(b.dataset.quickNext)]);
        });
        b.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          queueTrackLast(state.setQuickResults[Number(b.dataset.quickNext)]);
        });
      });
      box.querySelectorAll('[data-quick-add]').forEach((b) => {
        b.addEventListener('click', () => {
          toggleTrackInActiveSet(state.setQuickResults[Number(b.dataset.quickAdd)]);
        });
      });
      box.querySelectorAll('[data-quick-cue]').forEach((b) => {
        b.addEventListener('click', () => {
          cueTrackInHeadphones(state.setQuickResults[Number(b.dataset.quickCue)]);
        });
      });
    };

    renderQuickResults();
    quickInput.addEventListener('input', () => {
      const q = quickInput.value.trim();
      state.setQuickQuery = q;
      clearTimeout(setQuickSearchTimer);
      if (!q) {
        state.setQuickResults = [];
        renderQuickResults();
        return;
      }
      setQuickSearchTimer = setTimeout(async () => {
        try {
          const res = await api.search(q, 'track', 0);
          state.setQuickResults = (res.tracks || []).slice(0, 6);
          renderQuickResults();
        } catch {
          // Ignore quick search error
        }
      }, 360);
    });
  }

  // Bind set track rows (click, cue, up/down, remove, drag & drop reorder)
  el.contentArea.querySelectorAll('.set-track-row').forEach((row) => {
    const idx = Number(row.dataset.setIdx);

    row.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.closest('.drag-handle')) return;
      replaceQueue(activeSet.tracks, `Сет: ${activeSet.name}`, `set:${activeSet.id}`);
      playFromQueue(idx, { crossfade: state.settings.nextCrossfadeEnabled });
    });

    row.addEventListener('dragstart', (e) => {
      dragFromIdx = idx;
      row.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(idx));
      }
    });

    row.addEventListener('dragend', () => {
      dragFromIdx = null;
      row.classList.remove('dragging');
      el.contentArea.querySelectorAll('.set-track-row').forEach((r) => r.classList.remove('drag-target'));
    });

    row.addEventListener('dragover', (e) => {
      if (dragFromIdx !== null && dragFromIdx !== idx) {
        e.preventDefault();
        row.classList.add('drag-target');
      }
    });

    row.addEventListener('dragleave', () => row.classList.remove('drag-target'));

    row.addEventListener('drop', (e) => {
      if (e.dataTransfer?.files?.length) {
        e.preventDefault();
        addLocalFilesToActiveSet(e.dataTransfer.files);
        return;
      }
      if (dragFromIdx !== null && dragFromIdx !== idx) {
        e.preventDefault();
        const from = dragFromIdx;
        dragFromIdx = null;
        moveTrackInActiveSet(from, idx);
      }
    });
  });

  el.contentArea.querySelectorAll('[data-set-cue]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      cueTrackInHeadphones(activeSet.tracks[Number(b.dataset.setCue)]);
    });
  });

  el.contentArea.querySelectorAll('[data-move-up]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const i = Number(b.dataset.moveUp);
      moveTrackInActiveSet(i, i - 1);
    });
  });

  el.contentArea.querySelectorAll('[data-move-down]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const i = Number(b.dataset.moveDown);
      moveTrackInActiveSet(i, i + 1);
    });
  });

  el.contentArea.querySelectorAll('[data-remove-idx]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      removeTrackFromActiveSet(Number(b.dataset.removeIdx));
    });
  });
}

function prepareKaraokeOrder(track, singerName = 'Гость', tableNumber = '') {
  if (!track?.id) return track;
  const wrapped = {
    ...track,
    _karaokeOrder: true,
    _karaokeSinger: String(singerName || 'Гость').trim() || 'Гость',
    _karaokeTable: String(tableNumber || '').trim(),
  };
  const key = String(track.id).trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  if (state.aiKaraokeAvailable && !state.aiKaraokeCachedIds.has(key)) {
    api.startKaraokeSeparate(track.id, { audioUrl: track.audioUrl || null }).catch(() => {});
  }
  return wrapped;
}

// --- Guest QR Requests & Auto-DJ ---
function enqueueGuestTrackFifo(track) {
  if (!track?.id) return { added: false, reason: 'invalid' };
  const curId = state.queue[state.currentIndex]?.id;
  const upcomingIds = new Set(
    state.queue.slice(Math.max(0, state.currentIndex + 1)).map((t) => t.id)
  );
  if (curId === track.id || upcomingIds.has(track.id)) {
    return { added: false, reason: 'duplicate' };
  }

  const queuedTrack = { ...track, _guestOrder: true };
  let insertAt = 0;
  if (state.queue.length === 0) {
    state.queue.push(queuedTrack);
    insertAt = 0;
  } else {
    insertAt = Math.max(0, state.currentIndex + 1);
    while (insertAt < state.queue.length && state.queue[insertAt]?._guestOrder) {
      insertAt++;
    }
    state.queue.splice(insertAt, 0, queuedTrack);
  }
  persistQueueState();
  triggerPreloadUpcoming();
  if (!engine.isPlaying && !engine.isTransitioning) {
    playFromQueue(insertAt, { crossfade: Boolean(engine.currentTrack) });
  }
  return { added: true, insertAt };
}

function updateRequestsBadge() {
  const pending = state.guestRequests.filter((r) => r.status === 'pending').length;
  if (el.navRequestsCount) {
    el.navRequestsCount.textContent = String(pending);
    el.navRequestsCount.classList.toggle('hidden', pending === 0);
  }
}

async function pollGuestRequests() {
  try {
    const data = await api.getGuestRequests();
    const prevPending = state.guestRequests.filter((r) => r.status === 'pending').length;
    state.guestRequests = Array.isArray(data.requests) ? data.requests : [];

    // Auto-DJ mode: automatically enqueue pending guest orders in FIFO order
    if (state.settings.guestAutoDj) {
      const pending = state.guestRequests.filter((r) => r.status === 'pending').reverse();
      for (const r of pending) {
        if (state.settings.guestAntiRepeat) {
          const repeatInfo = getRecentPlayedInfo(r.track?.id);
          if (repeatInfo) {
            r.status = 'dismissed';
            await api.updateGuestRequest(r.id, 'dismissed').catch(() => {});
            const whenTxt = repeatInfo.isCurrent
              ? 'сейчас играет'
              : `была ${repeatInfo.minutesAgo} мин назад`;
            showToast(`⏭ Антиповтор: «${r.track.title}» (${whenTxt})`);
            continue;
          }
        }
        const orderTrack = r.karaoke
          ? prepareKaraokeOrder(r.track, r.guestName, r.tableNumber)
          : r.track;
        const res = enqueueGuestTrackFifo(orderTrack);
        r.status = 'accepted';
        await api.updateGuestRequest(r.id, 'accepted').catch(() => {});
        const tbl = r.tableNumber ? ` (столик ${r.tableNumber})` : '';
        if (res.added) {
          showToast(
            r.karaoke
              ? `🎤 Авто-диджей (караоке): «${r.track.title}» от ${r.guestName}`
              : `🤖 Авто-диджей: «${r.track.title}» от ${r.guestName}`,
            'success'
          );
          if (state.settings.guestAutoDjBanner) {
            vizChannel?.postMessage({
              type: 'viz-show',
              action: 'banner',
              text: `${r.karaoke ? '🎤 Караоке' : '🎵 Заказ'}: ${r.track.title} — ${r.guestName}${tbl}`,
              durationMs: 7000,
            });
          }
        }
      }
      updateRequestsBadge();
      if (pending.length && state.view === 'requests') renderRequestsView();
      return;
    }

    const nextPending = state.guestRequests.filter((r) => r.status === 'pending').length;
    updateRequestsBadge();
    if (nextPending > prevPending && prevPending >= 0 && state.guestRequests[0]) {
      const r = state.guestRequests[0];
      showToast(`Новая заявка: «${r.track.title}» от ${r.guestName}`, 'success');
    }
    if (state.view === 'requests') renderRequestsView();
  } catch {
    // Ignore polling failure
  }
}

async function loadAndRenderRequests() {
  try {
    const [info, reqData] = await Promise.all([
      api.getGuestInfo(state.selectedGuestHost),
      api.getGuestRequests(),
    ]);
    state.guestInfo = info;
    if (!state.selectedGuestHost && info.lanIps?.[0]?.address) {
      state.selectedGuestHost = info.lanIps[0].address;
    }
    state.guestRequests = Array.isArray(reqData.requests) ? reqData.requests : [];
    updateRequestsBadge();
  } catch {
    // Ignore
  }
  renderRequestsView();
}

function renderRequestsView() {
  const info = state.guestInfo || { lanIps: [], guestUrl: 'http://localhost:3456/guest.html' };
  const host = state.selectedGuestHost || info.lanIps?.[0]?.address || '';
  const qrSrc = `/api/guest/qr${host ? `?host=${encodeURIComponent(host)}` : ''}`;
  const urlDisplay = host ? `http://${host}:3456/guest.html` : info.guestUrl;

  const listHtml = state.guestRequests.length
    ? state.guestRequests
        .map((r, i) => {
          const cover = api.getCoverUrl(r.track?.coverUri);
          const artist = artistsText(r.track);
          const tableText = r.tableNumber ? ` · Столик ${escapeHtml(r.tableNumber)}` : '';
          const repeatInfo = getRecentPlayedInfo(r.track?.id);
          const repeatBadge = repeatInfo
            ? `<span class="req-warn-badge">⚠ ${repeatInfo.isCurrent ? 'Сейчас играет' : `Уже играла ${repeatInfo.minutesAgo} мин назад`}</span>`
            : '';
          const explicitBadge = r.track?.explicit ? '<span class="req-explicit-badge">18+</span>' : '';
          const karaokeBadge = r.karaoke ? '<span class="req-karaoke-badge">🎤 КАРАОКЕ</span>' : '';
          return `
            <div class="req-row ${escapeHtml(r.status)}">
              ${
                cover
                  ? `<img class="track-cover" src="${escapeHtml(cover)}" alt="" />`
                  : `<div class="track-cover-ph">♪</div>`
              }
              <div class="track-main">
                <div class="track-title">${escapeHtml(r.track?.title || '')}${karaokeBadge}${explicitBadge}${repeatBadge}</div>
                <div class="track-artist">${escapeHtml(artist)} · <b>${escapeHtml(r.guestName)}</b>${tableText}</div>
                ${r.message ? `<div class="req-meta-note">«${escapeHtml(r.message)}»</div>` : ''}
              </div>
              <div class="req-actions">
                <button class="cue-btn" data-req-cue="${i}" title="Предпрослушка в наушниках">🎧</button>
                <button class="btn-gold" style="padding:6px 10px;font-size:12px;" data-req-accept="${i}" title="Поставить следующей + тост на экран">⏭ Следующей</button>
                <button class="add-set-btn" data-req-set="${i}" title="Добавить в «Мой сет»">+</button>
                <button class="mini-icon-btn danger" data-req-dismiss="${i}" title="Отклонить">✕</button>
              </div>
            </div>
          `;
        })
        .join('')
    : '<div class="empty-state"><h3>Пока заявок нет</h3><p>Отсканируйте QR-код с телефона (в той же Wi-Fi сети), чтобы проверить заказ песни.</p></div>';

    const battleHtml = state.activeBattle
      ? `
        <div class="battle-dj-card">
          <div class="battle-dj-head">
            <b>⚔ Баттл идёт: осталось ${Math.max(0, state.activeBattle.remainingSec || 0)} с · голосов: ${state.activeBattle.totalVotes || 0}</b>
            <button class="btn-ghost-sm" id="btn-stop-battle" type="button">⏹ Остановить</button>
          </div>
          <div class="battle-dj-opts">
            ${(state.activeBattle.options || [])
              .map(
                (o) =>
                  `<div class="battle-dj-opt"><span>${escapeHtml(o.title)} — <span class="muted-sm">${escapeHtml(o.artist || '')}</span></span><b>${o.pct || 0}% (${o.votes || 0})</b></div>`
              )
              .join('')}
          </div>
        </div>`
      : `
        <div class="battle-dj-card">
          <div class="battle-dj-head">
            <div>
              <b>⚔ Баттл за следующий трек</b>
              <div class="muted-sm" style="margin-top:2px;">Гости проголосуют с телефонов за 45 сек — победитель сам встанет следующим!</div>
            </div>
            <button class="btn-gold" id="btn-start-battle" type="button" style="padding:7px 12px;font-size:12px;">⚔ Запустить (45с)</button>
          </div>
        </div>`;

    const greetingsHtml = state.guestGreetings.length
      ? `
        <div class="section-heading" style="margin-top:14px;">
          <h3>💌 Поздравления на экран (${state.guestGreetings.length})</h3>
          <button class="btn-ghost-sm" id="btn-clear-greetings" type="button">Очистить</button>
        </div>
        ${state.guestGreetings
          .map((g, gi) => {
            const tbl = g.tableNumber ? ` · Столик ${escapeHtml(g.tableNumber)}` : '';
            return `
              <div class="greeting-row ${escapeHtml(g.status)}">
                <div style="min-width:0;">
                  <div style="font-size:12px;color:var(--gold);font-weight:700;">${escapeHtml(g.guestName)}${tbl}</div>
                  <div style="font-size:13.5px;margin-top:2px;">${escapeHtml(g.text)}</div>
                </div>
                <div class="req-actions">
                  <button class="btn-gold" style="padding:6px 10px;font-size:12px;" data-greet-show="${gi}">📺 На экран</button>
                  <button class="mini-icon-btn danger" data-greet-del="${gi}" title="Скрыть">✕</button>
                </div>
              </div>`;
          })
          .join('')}`
      : '';

    el.contentArea.innerHTML = `
    <div class="qr-hero-card">
      <div class="qr-img-box"><img src="${escapeHtml(qrSrc)}" alt="QR-код" /></div>
      <div>
        <h2 style="margin-bottom:6px;">Заказ песен с телефона гостей</h2>
        <div class="muted-sm" style="margin-bottom:10px;">
          Гости сканируют QR-код в общей Wi-Fi сети клуба и заказывают треки с мобильной страницы <b>«${escapeHtml(state.branding.clubName || 'YaCrossfade')}»</b>.
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px;">
          <a href="${escapeHtml(urlDisplay)}" target="_blank" rel="noopener" style="font-weight:700;font-size:13px;">${escapeHtml(urlDisplay)}</a>
          ${
            (info.lanIps || []).length > 1
              ? `<select id="guest-ip-select" class="select-input">${info.lanIps
                  .map(
                    (ip) =>
                      `<option value="${escapeHtml(ip.address)}" ${ip.address === host ? 'selected' : ''}>${escapeHtml(ip.address)} (${escapeHtml(ip.name)})</option>`
                  )
                  .join('')}</select>`
              : ''
          }
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn-gold" id="btn-toggle-stage-qr">${state.showQr ? 'Скрыть QR со второго экрана' : 'Показать QR на втором экране'}</button>
          ${state.guestRequests.length ? '<button class="btn-ghost-sm" id="btn-clear-requests">Очистить список</button>' : ''}
          <button class="btn-ghost-sm" id="btn-req-summary" type="button">📊 Итоги</button>
          <button class="btn-ghost-sm danger-outline-btn" id="btn-req-new-evening">🧹 Новый вечер</button>
        </div>
      </div>
    </div>
    ${battleHtml}
    ${greetingsHtml}
    <div class="autodj-card ${state.settings.guestAutoDj ? 'active' : ''}">
      <label class="toggle-label" style="font-weight:700;">
        <input type="checkbox" id="opt-guest-autodj" ${state.settings.guestAutoDj ? 'checked' : ''} />
        <span>🤖 Авто-диджей: гости сами ставят треки в очередь (без подтверждения)</span>
      </label>
      <label class="toggle-label" style="margin-left:22px;color:var(--text-muted);">
        <input type="checkbox" id="opt-guest-autodj-banner" ${state.settings.guestAutoDjBanner ? 'checked' : ''} />
        <span>Выводить баннер заказа на 2-й экран</span>
      </label>
      <div class="guest-mod-grid">
        <div class="guest-mod-row">
          <label class="toggle-label">
            <input type="checkbox" id="opt-guest-antirepeat" ${state.settings.guestAntiRepeat ? 'checked' : ''} />
            <span>Антиповтор за вечер</span>
          </label>
          <select id="select-guest-antirepeat-min" class="select-input">
            ${[30, 45, 60, 120]
              .map(
                (m) =>
                  `<option value="${m}" ${Number(state.settings.guestAntiRepeatMinutes) === m ? 'selected' : ''}>${m} мин</option>`
              )
              .join('')}
          </select>
        </div>
        <label class="toggle-label">
          <input type="checkbox" id="opt-guest-block-explicit" ${state.settings.guestBlockExplicit ? 'checked' : ''} />
          <span>Без мата (скрыть 18+ / Explicit у гостей)</span>
        </label>
        <div class="stoplist-row">
          <input id="input-guest-stoplist" type="text" class="text-input" placeholder="Стоп-лист через запятую (исполнители или слова)..." value="${escapeHtml(state.settings.guestStopListText || '')}" />
          <button id="btn-save-stoplist" class="btn-ghost-sm" type="button">Сохранить</button>
        </div>
      </div>
    </div>
    ${listHtml}
  `;

  document.getElementById('opt-guest-autodj')?.addEventListener('change', (e) => {
    state.settings.guestAutoDj = e.target.checked;
    saveSettings(state.settings);
    syncGuestModerationSettings();
    showToast(
      state.settings.guestAutoDj
        ? '🤖 Авто-диджей включён: заказы гостей сразу идут в очередь'
        : 'Ручной режим заявок включён',
      state.settings.guestAutoDj ? 'success' : 'info'
    );
    if (state.settings.guestAutoDj) pollGuestRequests();
    else renderRequestsView();
  });

  document.getElementById('opt-guest-autodj-banner')?.addEventListener('change', (e) => {
    state.settings.guestAutoDjBanner = e.target.checked;
    saveSettings(state.settings);
  });

  document.getElementById('opt-guest-antirepeat')?.addEventListener('change', (e) => {
    state.settings.guestAntiRepeat = e.target.checked;
    saveSettings(state.settings);
    renderRequestsView();
  });

  document.getElementById('select-guest-antirepeat-min')?.addEventListener('change', (e) => {
    state.settings.guestAntiRepeatMinutes = Number(e.target.value) || 45;
    saveSettings(state.settings);
    renderRequestsView();
  });

  document.getElementById('opt-guest-block-explicit')?.addEventListener('change', async (e) => {
    state.settings.guestBlockExplicit = e.target.checked;
    saveSettings(state.settings);
    await syncGuestModerationSettings();
    showToast(
      state.settings.guestBlockExplicit
        ? 'Фильтр 18+ включён для поиска и заявок гостей'
        : 'Фильтр 18+ выключен',
      'success'
    );
  });

  const saveStopList = async () => {
    const inp = document.getElementById('input-guest-stoplist');
    state.settings.guestStopListText = (inp?.value || '').trim();
    saveSettings(state.settings);
    const terms = parseStopList(state.settings.guestStopListText);
    await syncGuestModerationSettings();
    showToast(
      terms.length
        ? `Стоп-лист сохранён (${terms.length} позиций)`
        : 'Стоп-лист очищен',
      'success'
    );
  };
  document.getElementById('btn-save-stoplist')?.addEventListener('click', saveStopList);
  document.getElementById('input-guest-stoplist')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveStopList();
  });

  document.getElementById('btn-req-summary')?.addEventListener('click', openEveningSummary);
  document.getElementById('btn-req-new-evening')?.addEventListener('click', startNewEvening);

  document.getElementById('btn-start-battle')?.addEventListener('click', async () => {
    const upcoming = state.queue.slice(Math.max(0, state.currentIndex + 1)).filter((t) => t && t.id && t.title);
    const pool = upcoming.length >= 2 ? upcoming : state.waveTracks;
    if (!pool || pool.length < 2) {
      showToast('Нужно минимум 2 трека в очереди или волне для баттла', 'error');
      return;
    }
    try {
      const res = await api.startBattle(pool.slice(0, 3), 45, 'Баттл за следующий трек');
      state.activeBattle = res.battle;
      state.battleFinalizingId = null;
      vizChannel?.postMessage({ type: 'viz-show', action: 'battle', battle: res.battle });
      showToast('⚔ Баттл запущен! Гости могут голосовать с телефонов', 'success');
      renderRequestsView();
    } catch (err) {
      showToast(err.message || 'Не удалось запустить баттл', 'error');
    }
  });

  document.getElementById('btn-stop-battle')?.addEventListener('click', async () => {
    await api.stopBattle().catch(() => {});
    state.activeBattle = null;
    vizChannel?.postMessage({ type: 'viz-show', action: 'battle', battle: null });
    showToast('Баттл остановлен');
    renderRequestsView();
  });

  document.getElementById('btn-clear-greetings')?.addEventListener('click', async () => {
    await api.clearGuestGreetings().catch(() => {});
    state.guestGreetings = [];
    renderRequestsView();
  });

  el.contentArea.querySelectorAll('[data-greet-show]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const g = state.guestGreetings[Number(btn.dataset.greetShow)];
      if (!g) return;
      vizChannel?.postMessage({
        type: 'viz-show',
        action: 'greeting',
        guestName: g.guestName,
        tableNumber: g.tableNumber,
        text: g.text,
        durationMs: 12000,
      });
      g.status = 'shown';
      await api.updateGuestGreeting(g.id, 'shown').catch(() => {});
      showToast('💌 Поздравление показано на 2-м экране', 'success');
      renderRequestsView();
    });
  });

  el.contentArea.querySelectorAll('[data-greet-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const g = state.guestGreetings[Number(btn.dataset.greetDel)];
      if (!g) return;
      g.status = 'dismissed';
      await api.updateGuestGreeting(g.id, 'dismissed').catch(() => {});
      renderRequestsView();
    });
  });

  document.getElementById('guest-ip-select')?.addEventListener('change', (e) => {
    state.selectedGuestHost = e.target.value;
    state.settings.selectedGuestHost = state.selectedGuestHost;
    saveSettings(state.settings);
    if (state.showQr) sendVizShowSync();
    renderRequestsView();
  });

  document.getElementById('btn-toggle-stage-qr')?.addEventListener('click', () => {
    state.showQr = !state.showQr;
    state.settings.showQr = state.showQr;
    saveSettings(state.settings);
    const chk = document.getElementById('show-opt-qr');
    if (chk) chk.checked = state.showQr;
    sendVizShowSync();
    renderRequestsView();
  });

  document.getElementById('btn-clear-requests')?.addEventListener('click', async () => {
    await api.clearGuestRequests();
    state.guestRequests = [];
    updateRequestsBadge();
    renderRequestsView();
  });

  el.contentArea.querySelectorAll('[data-req-cue]').forEach((b) => {
    b.addEventListener('click', () => cueTrackInHeadphones(state.guestRequests[Number(b.dataset.reqCue)]?.track));
  });
  el.contentArea.querySelectorAll('[data-req-set]').forEach((b) => {
    b.addEventListener('click', () => toggleTrackInActiveSet(state.guestRequests[Number(b.dataset.reqSet)]?.track));
  });
  el.contentArea.querySelectorAll('[data-req-accept]').forEach((b) => {
    b.addEventListener('click', async () => {
      const r = state.guestRequests[Number(b.dataset.reqAccept)];
      if (!r) return;
      const orderTrack = r.karaoke
        ? prepareKaraokeOrder(r.track, r.guestName, r.tableNumber)
        : r.track;
      queueTrackNext(orderTrack);
      r.status = 'accepted';
      await api.updateGuestRequest(r.id, 'accepted');
      updateRequestsBadge();
      const tbl = r.tableNumber ? ` (столик ${r.tableNumber})` : '';
      vizChannel?.postMessage({
        type: 'viz-show',
        action: 'banner',
        text: `${r.karaoke ? '🎤 Караоке' : '🎵 Заказ'}: ${r.track.title} — ${r.guestName}${tbl}`,
        durationMs: 7000,
      });
      if (r.karaoke) {
        showToast(
          state.aiKaraokeAvailable
            ? '🎤 Караоке в очереди! Нейросеть заранее готовит студийный минус...'
            : '🎤 Караоке в очереди! Включится текст и фильтр вокала.',
          'success'
        );
      }
      renderRequestsView();
    });
  });
  el.contentArea.querySelectorAll('[data-req-dismiss]').forEach((b) => {
    b.addEventListener('click', async () => {
      const r = state.guestRequests[Number(b.dataset.reqDismiss)];
      if (!r) return;
      r.status = 'dismissed';
      await api.updateGuestRequest(r.id, 'dismissed');
      updateRequestsBadge();
      renderRequestsView();
    });
  });
}

// --- Stage 4: Sber GigaChat AI-DJ View ---
async function loadAndRenderAiView() {
  try {
    const cfg = await api.getAiConfig();
    if (cfg) state.aiConfig = cfg;
  } catch {
    // Keep cached config
  }
  renderAiView();
}

function renderAiView() {
  const cfg = state.aiConfig || {
    provider: 'gigachat-oauth',
    scope: 'GIGACHAT_API_PERS',
    configured: false,
    maskedKey: '',
    model: 'GigaChat-2',
  };
  const isOAuth = cfg.provider !== 'aistudio';
  const modelOptions = isOAuth
    ? [
        ['GigaChat-2', 'GigaChat 2 (быстрая)'],
        ['GigaChat-2-Pro', 'GigaChat 2 Pro'],
        ['GigaChat-2-Max', 'GigaChat 2 Max'],
        ['GigaChat-3-Ultra', 'GigaChat 3.5 Ultra (freemium)'],
        ['GigaChat', 'GigaChat (базовая)'],
      ]
    : [
        ['GigaChat-4-37B-A4B', 'GigaChat-4 (быстрая)'],
        ['GigaChat-4-708B-A41B', 'GigaChat-4 Pro (708B)'],
        ['GigaChat-3.5-Omni-435B-A28B', 'GigaChat-3.5 Omni'],
      ];
  const presets = [
    'Танцы 90-х и 2000-х на русском для свадьбы',
    'Караоке-хиты которые поёт весь зал хором',
    'Велком и лёгкий лаундж для встречи гостей',
    'Новогодняя вечеринка — самые весёлые хиты',
  ];

  el.contentArea.innerHTML = `
    <div class="ai-card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
        <h3 style="margin-bottom:0;">🔑 Подключение Сбер GigaChat</h3>
        <span class="val-badge">${cfg.configured ? `✓ Подключён (${escapeHtml(cfg.maskedKey)})` : 'Ключ не задан'}</span>
      </div>
      <div class="ai-config-row" style="margin-bottom:8px;">
        <select id="ai-provider-select" class="select-input">
          <option value="gigachat-oauth" ${isOAuth ? 'selected' : ''}>GigaChat API (developers.sber.ru — Authorization key)</option>
          <option value="aistudio" ${!isOAuth ? 'selected' : ''}>GigaPlatform AI Studio (aistudio.giga.chat — Bearer ключ)</option>
        </select>
        ${
          isOAuth
            ? `<select id="ai-scope-select" class="select-input">
                ${['GIGACHAT_API_PERS', 'GIGACHAT_API_B2B', 'GIGACHAT_API_CORP']
                  .map((s) => `<option value="${s}" ${cfg.scope === s ? 'selected' : ''}>${s}</option>`)
                  .join('')}
              </select>`
            : ''
        }
      </div>
      <div class="ai-config-row">
        <input id="ai-key-input" type="password" class="text-input" placeholder="${
          cfg.configured
            ? 'Оставьте пустым, чтобы сохранить текущий ключ, или вставьте новый...'
            : isOAuth
              ? 'Вставьте Authorization key (из «Получить новый ключ»)...'
              : 'Вставьте Bearer API-ключ Сбер GigaPlatform...'
        }" />
        <select id="ai-model-select" class="select-input">
          ${modelOptions
            .map(([id, label]) => `<option value="${id}" ${cfg.model === id ? 'selected' : ''}>${label}</option>`)
            .join('')}
        </select>
        <button id="btn-save-ai-cfg" class="btn-gold" type="button">Сохранить</button>
        ${cfg.configured ? '<button id="btn-clear-ai-cfg" class="btn-ghost-sm" type="button">Сбросить</button>' : ''}
      </div>
      <div class="muted-sm" style="margin-top:6px;font-size:11.5px;">
        ${
          isOAuth
            ? 'Вставьте <b>Authorization key</b> со страницы developers.sber.ru — 30-минутный Access token плеер получает и обновляет сам автоматически.'
            : 'Прямой Bearer-ключ из GigaPlatform AI Studio (aistudio.giga.chat).'
        }
        Хранится только локально в <code>data/ai-config.json</code>.
      </div>
    </div>

    <div class="ai-grid">
      <div class="ai-card">
        <h3>🎵 ИИ-подбор плейлиста в Яндекс Музыке</h3>
        <input id="ai-prompt-input" type="text" class="text-input" placeholder="Например: энергичные русские хиты для танцпола 35+..." value="${escapeHtml(state.aiPrompt)}" />
        <div class="pill-group" style="margin:8px 0;">
          ${presets.map((p) => `<button class="pill ai-preset-chip" type="button" data-ai-preset="${escapeHtml(p)}">${escapeHtml(p)}</button>`).join('')}
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px;">
          <select id="ai-count-select" class="select-input">
            ${[10, 15, 20].map((n) => `<option value="${n}" ${Number(state.aiCount) === n ? 'selected' : ''}>${n} треков</option>`).join('')}
          </select>
          <label class="toggle-label">
            <input type="checkbox" id="ai-karaoke-only" ${state.aiKaraokeOnly ? 'checked' : ''} />
            <span>🎤 Для караоке (с текстом)</span>
          </label>
          <button id="btn-ai-gen-pl" class="btn-gold" type="button" ${state.aiBusy ? 'disabled' : ''}>
            ${state.aiBusy ? 'Подбираю...' : '✨ Подобрать треки'}
          </button>
        </div>
      </div>

      <div class="ai-card">
        <h3>🥂 Генератор тостов и баннеров для ведущего</h3>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">
          <input id="ai-toast-occasion" type="text" class="text-input" placeholder="Повод (Юбилей, Свадьба, НГ...)" value="${escapeHtml(state.aiToastOccasion)}" />
          <input id="ai-toast-recipient" type="text" class="text-input" placeholder="Для кого (имя / коллектив)" value="${escapeHtml(state.aiToastRecipient)}" />
        </div>
        <div class="pill-group" style="margin-bottom:10px;">
          ${['Весёлый', 'Душевный', 'Торжественный', 'Короткий']
            .map((s) => `<button class="pill ai-style-pill ${state.aiToastStyle === s ? 'active' : ''}" type="button" data-ai-style="${s}">${s}</button>`)
            .join('')}
          <button id="btn-ai-gen-toast" class="btn-gold" type="button" ${state.aiBusy ? 'disabled' : ''}>✨ Придумать тост</button>
        </div>
        ${
          state.aiToastResult
            ? `
          <div class="ai-toast-result">
            <div class="ai-banner-preview">${escapeHtml(state.aiToastResult.banner || '')}</div>
            <div>${escapeHtml(state.aiToastResult.toast || '')}</div>
            <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">
              <button id="btn-ai-send-banner" class="btn-gold" type="button" style="padding:6px 12px;font-size:12px;">📺 Баннер на 2-й экран</button>
              <button id="btn-ai-copy-toast" class="btn-ghost-sm" type="button">Копировать текст</button>
            </div>
          </div>`
            : ''
        }
      </div>
    </div>

    ${
      state.aiTracks.length
        ? `
      <div class="section-heading">
        <h3>✨ Подобранные треки (${state.aiTracks.length})</h3>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="btn-ai-add-set" class="btn-ghost-sm" type="button">+ В «Мой сет»</button>
          <button id="btn-ai-play-all" class="btn-gold" type="button">▶ Слушать всё</button>
        </div>
      </div>
      ${renderTrackListHtml(state.aiTracks)}`
        : ''
    }
  `;

  document.getElementById('ai-provider-select')?.addEventListener('change', (e) => {
    const prov = e.target.value;
    state.aiConfig = {
      ...state.aiConfig,
      provider: prov,
      model: prov === 'aistudio' ? 'GigaChat-4-37B-A4B' : 'GigaChat-2',
    };
    renderAiView();
  });

  document.getElementById('btn-save-ai-cfg')?.addEventListener('click', async () => {
    const providerVal = document.getElementById('ai-provider-select')?.value || 'gigachat-oauth';
    const scopeVal = document.getElementById('ai-scope-select')?.value || 'GIGACHAT_API_PERS';
    const keyVal = document.getElementById('ai-key-input')?.value.trim() || '';
    const modelVal = document.getElementById('ai-model-select')?.value || (providerVal === 'aistudio' ? 'GigaChat-4-37B-A4B' : 'GigaChat-2');
    try {
      const saved = await api.saveAiConfig({
        provider: providerVal,
        scope: scopeVal,
        apiKey: keyVal || undefined,
        model: modelVal,
      });
      state.aiConfig = saved;
      showToast(saved.configured ? 'Ключ Сбер GigaChat сохранён!' : 'Настройки сохранены', 'success');
      renderAiView();
    } catch (err) {
      showToast(err.message || 'Ошибка сохранения настроек AI', 'error');
    }
  });
  document.getElementById('btn-clear-ai-cfg')?.addEventListener('click', async () => {
    const saved = await api.saveAiConfig({ clearKey: true });
    state.aiConfig = saved;
    showToast('Ключ Сбер GigaChat удалён');
    renderAiView();
  });

  el.contentArea.querySelectorAll('.ai-preset-chip').forEach((b) => {
    b.addEventListener('click', () => {
      state.aiPrompt = b.dataset.aiPreset;
      const inp = document.getElementById('ai-prompt-input');
      if (inp) inp.value = state.aiPrompt;
    });
  });

  document.getElementById('btn-ai-gen-pl')?.addEventListener('click', async () => {
    const prompt = document.getElementById('ai-prompt-input')?.value.trim() || '';
    state.aiPrompt = prompt;
    state.aiCount = Number(document.getElementById('ai-count-select')?.value) || 12;
    state.aiKaraokeOnly = Boolean(document.getElementById('ai-karaoke-only')?.checked);
    if (!prompt) return showToast('Опишите, какие песни подобрать');
    state.aiBusy = true;
    renderAiView();
    try {
      const res = await api.generateAiPlaylist({
        prompt: state.aiPrompt,
        count: state.aiCount,
        karaokeOnly: state.aiKaraokeOnly,
      });
      state.aiTracks = res.tracks || [];
      showToast(`✨ Найдено в Яндекс Музыке: ${res.foundCount} из ${res.requestedCount}`, 'success');
    } catch (err) {
      showToast(err.message || 'Ошибка генерации подборки', 'error');
    } finally {
      state.aiBusy = false;
      renderAiView();
    }
  });

  el.contentArea.querySelectorAll('.ai-style-pill').forEach((b) => {
    b.addEventListener('click', () => {
      state.aiToastStyle = b.dataset.aiStyle;
      el.contentArea.querySelectorAll('.ai-style-pill').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
    });
  });
  document.getElementById('btn-ai-gen-toast')?.addEventListener('click', async () => {
    state.aiToastOccasion = document.getElementById('ai-toast-occasion')?.value.trim() || 'Праздничный банкет';
    state.aiToastRecipient = document.getElementById('ai-toast-recipient')?.value.trim() || '';
    state.aiBusy = true;
    renderAiView();
    try {
      const res = await api.generateAiToast({
        occasion: state.aiToastOccasion,
        recipient: state.aiToastRecipient,
        style: state.aiToastStyle,
      });
      state.aiToastResult = { banner: res.banner, toast: res.toast };
      showToast('✨ Тост готов!', 'success');
    } catch (err) {
      showToast(err.message || 'Ошибка генерации тоста', 'error');
    } finally {
      state.aiBusy = false;
      renderAiView();
    }
  });

  document.getElementById('btn-ai-send-banner')?.addEventListener('click', () => {
    if (!state.aiToastResult?.banner) return;
    vizChannel?.postMessage({
      type: 'viz-show',
      action: 'banner',
      text: state.aiToastResult.banner,
      durationMs: 10000,
    });
    showToast('📺 Баннер выведен на 2-й экран!', 'success');
  });
  document.getElementById('btn-ai-copy-toast')?.addEventListener('click', () => {
    if (!state.aiToastResult?.toast) return;
    navigator.clipboard?.writeText(state.aiToastResult.toast).catch(() => {});
    showToast('Текст тоста скопирован', 'success');
  });

  if (state.aiTracks.length) {
    bindTrackListEvents(state.aiTracks);
    document.getElementById('btn-ai-play-all')?.addEventListener('click', async () => {
      engine.ensureContext();
      replaceQueue(state.aiTracks, `ИИ: ${state.aiPrompt.slice(0, 26)}`, null);
      await playFromQueue(0, { crossfade: state.settings.nextCrossfadeEnabled });
    });
    document.getElementById('btn-ai-add-set')?.addEventListener('click', () => {
      const set = getActiveSet();
      if (!set) return;
      const existing = new Set(set.tracks.map((t) => t.id));
      let added = 0;
      for (const t of state.aiTracks) {
        if (!existing.has(t.id)) {
          set.tracks.push({ ...t });
          existing.add(t.id);
          added++;
        }
      }
      persistSets();
      showToast(`Добавлено в «${set.name}»: ${added} тр.`, 'success');
    });
  }
}

// --- Auth Modal ---
function openAuthModal() {
  el.authError.classList.add('hidden');
  el.authModal.classList.remove('hidden');
}

function closeAuthModal() {
  el.authModal.classList.add('hidden');
  if (state.devicePollTimer) {
    clearInterval(state.devicePollTimer);
    state.devicePollTimer = null;
  }
}

function showAuthError(msg) {
  el.authError.textContent = msg;
  el.authError.classList.remove('hidden');
}

function bindAuthModal() {
  el.authModalClose.addEventListener('click', closeAuthModal);

  el.authModal.querySelectorAll('.auth-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      el.authModal.querySelectorAll('.auth-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const isToken = tab.dataset.authTab === 'token';
      document.getElementById('auth-pane-token').classList.toggle('hidden', !isToken);
      document.getElementById('auth-pane-device').classList.toggle('hidden', isToken);
      el.authError.classList.add('hidden');
    });
  });

  el.tokenSubmitBtn.addEventListener('click', async () => {
    const raw = el.tokenInput.value.trim();
    if (!raw) {
      showAuthError('Вставьте OAuth-токен или URL после авторизации.');
      return;
    }
    el.authError.classList.add('hidden');
    el.tokenSubmitBtn.disabled = true;
    el.tokenSubmitBtn.textContent = 'Проверка...';
    try {
      const res = await api.loginWithToken(raw);
      state.authenticated = true;
      state.account = res.account;
      el.tokenInput.value = '';
      updateAccountUI();
      closeAuthModal();
      showToast(`Добро пожаловать, ${res.account.fullName}!`, 'success');
      switchView('wave');
    } catch (err) {
      showAuthError(err.message || 'Не удалось войти по токену.');
    } finally {
      el.tokenSubmitBtn.disabled = false;
      el.tokenSubmitBtn.textContent = 'Подключить аккаунт';
    }
  });

  el.deviceStartBtn.addEventListener('click', async () => {
    el.authError.classList.add('hidden');
    el.deviceStartBtn.disabled = true;
    try {
      const data = await api.startDeviceAuth();
      state.deviceSessionId = data.sessionId;
      el.deviceUrl.href = data.verificationUrl;
      el.deviceUrl.textContent = data.verificationUrl;
      el.deviceUserCode.textContent = data.userCode;
      el.deviceStatus.textContent = 'Ожидание подтверждения в браузере...';
      el.deviceCodeBox.classList.remove('hidden');

      if (state.devicePollTimer) clearInterval(state.devicePollTimer);
      state.devicePollTimer = setInterval(async () => {
        try {
          const poll = await api.pollDeviceAuth(state.deviceSessionId);
          if (poll.status === 'ok' && poll.account) {
            clearInterval(state.devicePollTimer);
            state.devicePollTimer = null;
            state.authenticated = true;
            state.account = poll.account;
            updateAccountUI();
            closeAuthModal();
            showToast(`Вход выполнен: ${poll.account.fullName}`, 'success');
            switchView('wave');
          } else if (poll.status === 'expired' || poll.status === 'error') {
            clearInterval(state.devicePollTimer);
            state.devicePollTimer = null;
            el.deviceStatus.textContent = poll.error || 'Код истёк.';
            showAuthError(poll.error || 'Ошибка входа по коду.');
          }
        } catch {
          // Wait for next poll tick
        }
      }, (data.interval || 5) * 1000);
    } catch (err) {
      showAuthError(err.message || 'Device Flow недоступен.');
    } finally {
      el.deviceStartBtn.disabled = false;
    }
  });
}

// --- Bind Controls ---
function bindControls() {
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  el.studioTabs.querySelectorAll('.studio-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchStudioTab(btn.dataset.studioTab));
  });

  el.authActionBtn.addEventListener('click', async () => {
    if (state.authenticated) {
      await api.logout();
      state.authenticated = false;
      state.account = null;
      state.waveSessionId = null;
      state.waveTracks = [];
      updateAccountUI();
      showToast('Вы вышли из аккаунта Яндекс Музыки');
      switchView('wave');
      openAuthModal();
    } else {
      openAuthModal();
    }
  });

  el.openVisualizerBtn?.addEventListener('click', () => {
    const features = 'width=1280,height=720,menubar=no,toolbar=no,location=no,status=no';
    vizPopupRef = window.open('/visualizer.html', 'yaCrossfadeStage', features);
    if (vizPopupRef) {
      vizPopupRef.focus();
      showToast('Перетащите окно на второй монитор и нажмите F', 'success');
    } else {
      showToast('Разрешите всплывающие окна или откройте /visualizer.html вручную', 'error');
    }
  });

  el.toggleStudioBtn.addEventListener('click', toggleStudioDrawer);
  el.closeStudioBtn.addEventListener('click', closeStudioDrawer);

  // Permanent right-hand Queue panel toggle
  el.toggleQueueBtn?.addEventListener('click', () => {
    state.settings.queueDockCollapsed = !state.settings.queueDockCollapsed;
    saveSettings(state.settings);
    applyQueueDockState();
  });
  el.closeQueueBtn?.addEventListener('click', () => {
    state.settings.queueDockCollapsed = true;
    saveSettings(state.settings);
    applyQueueDockState();
  });

  // Continuous playback source selector (including "none")
  el.selectAutoplaySource?.addEventListener('change', (e) => {
    const val = e.target.value;
    state.settings.autoplaySource = val;
    state.settings.continuousPlay = val !== 'none';
    state.autoplaySessionId = null;
    state.autoplaySeedTrackId = null;
    saveSettings(state.settings);
    const label = e.target.options[e.target.selectedIndex]?.text || '';
    showToast(val === 'none' ? 'Автопродолжение очереди выключено' : `Далее: ${label}`);
    if (val !== 'none') maybeExtendContinuousQueue(false);
  });

  // Close floating "Шоу" popover and Studio drawer on outside click
  document.addEventListener('click', (e) => {
    const path = e.composedPath ? e.composedPath() : [];
    const target = e.target;

    if (el.showPopover && !el.showPopover.classList.contains('hidden')) {
      const inShow = path.includes(el.showPopover) || Boolean(target.closest?.('#show-popover'));
      const onShowBtn = path.includes(el.toggleShowBtn) || Boolean(target.closest?.('#toggle-show-btn'));
      if (!inShow && !onShowBtn) closeShowPopover();
    }

    if (el.studioPanel && el.studioPanel.classList.contains('open')) {
      const inStudio = path.includes(el.studioPanel) || Boolean(target.closest?.('#studio-panel'));
      const onStudioBtn = path.includes(el.toggleStudioBtn) || Boolean(target.closest?.('#toggle-studio-btn'));
      const onCueTrigger = Boolean(target.closest?.('.cue-btn') || target.closest?.('#np-cue-pill'));
      const isPadFile = target === el.padFileInput;
      if (!inStudio && !onStudioBtn && !onCueTrigger && !isPadFile) {
        closeStudioDrawer();
      }
    }
  });

  // Playlist picker modal bindings
  el.playlistPickerClose?.addEventListener('click', closePlaylistPicker);
  el.playlistPicker?.addEventListener('click', (e) => {
    if (e.target === el.playlistPicker) closePlaylistPicker();
  });
  const createAndAddPl = async () => {
    const title = el.pickerNewPlInput?.value.trim();
    const track = state.pickerTrack;
    if (!title || !track) return;
    el.pickerNewPlBtn.disabled = true;
    try {
      const res = await api.createPlaylist(title);
      const created = res.playlist;
      if (created) {
        await api.addTrackToPlaylist(created.kind, track.id, track.albumId);
        created.trackCount = 1;
        state.playlists.unshift(created);
        el.pickerNewPlInput.value = '';
        showToast(`Создан плейлист «${created.title}» и добавлен трек`, 'success');
        closePlaylistPicker();
      }
    } catch (err) {
      showToast(err.message || 'Не удалось создать плейлист', 'error');
    } finally {
      el.pickerNewPlBtn.disabled = false;
    }
  };
  el.pickerNewPlBtn?.addEventListener('click', createAndAddPl);
  el.pickerNewPlInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') createAndAddPl();
  });

  // --- Transition Controls ---
  el.optNextCf.checked = state.settings.nextCrossfadeEnabled;
  el.rangeNextCf.value = state.settings.nextCrossfadeDuration;
  el.valNextCf.textContent = `${Number(state.settings.nextCrossfadeDuration).toFixed(1)} с`;

  el.optAutoCf.checked = state.settings.autoCrossfadeEnabled;
  el.rangeAutoCf.value = state.settings.autoCrossfadeDuration;
  el.valAutoCf.textContent = `${Number(state.settings.autoCrossfadeDuration).toFixed(1)} с`;

  el.optApiFade.checked = state.settings.useApiFade;
  el.optR128.checked = state.settings.normalizeR128;
  el.optMicroFade.checked = state.settings.microFade;
  if (el.optAutoIntro) el.optAutoIntro.checked = Boolean(state.settings.autoIntro);
  el.selectQuality.value = state.settings.quality;
  el.volumeRange.value = state.settings.volume;
  el.cueVolume.value = state.settings.cueVolume;
  el.optDuckMaster.checked = state.settings.duckMaster;

  const updateFxPills = () => {
    el.fxPills.querySelectorAll('.pill').forEach((p) => {
      p.classList.toggle('active', p.dataset.fx === state.settings.transitionFx);
    });
  };
  updateFxPills();
  el.fxPills.querySelectorAll('.pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      state.settings.transitionFx = pill.dataset.fx;
      saveSettings(state.settings);
      updateFxPills();
      syncEngineSettings();
      if (state.settings.transitionFx === 'auto-smart') {
        if (el.smartMixInfo) {
          el.smartMixInfo.textContent = '⚡ Авто-микс активен: анализирую BPM, ритм и эпоху для следующего перехода';
          el.smartMixInfo.classList.remove('hidden');
        }
        if (engine.currentTrack) ensureTrackProfile(engine.currentTrack);
        const nextIdx = getNextQueueIndex();
        if (nextIdx >= 0 && state.queue[nextIdx]) ensureTrackProfile(state.queue[nextIdx]);
      } else if (el.smartMixInfo) {
        el.smartMixInfo.classList.add('hidden');
      }
    });
  });

  const updateCurvePills = () => {
    el.curvePills.querySelectorAll('.pill').forEach((p) => {
      p.classList.toggle('active', p.dataset.curve === state.settings.curveType);
    });
  };
  updateCurvePills();
  el.curvePills.querySelectorAll('.pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      state.settings.curveType = pill.dataset.curve;
      saveSettings(state.settings);
      updateCurvePills();
      syncEngineSettings();
    });
  });

  el.optNextCf.addEventListener('change', () => {
    state.settings.nextCrossfadeEnabled = el.optNextCf.checked;
    saveSettings(state.settings);
    syncEngineSettings();
  });
  el.rangeNextCf.addEventListener('input', () => {
    const v = Number(el.rangeNextCf.value);
    state.settings.nextCrossfadeDuration = v;
    el.valNextCf.textContent = `${v.toFixed(1)} с`;
    saveSettings(state.settings);
    syncEngineSettings();
  });

  el.optAutoCf.addEventListener('change', () => {
    state.settings.autoCrossfadeEnabled = el.optAutoCf.checked;
    saveSettings(state.settings);
    syncEngineSettings();
  });
  el.rangeAutoCf.addEventListener('input', () => {
    const v = Number(el.rangeAutoCf.value);
    state.settings.autoCrossfadeDuration = v;
    el.valAutoCf.textContent = `${v.toFixed(1)} с`;
    saveSettings(state.settings);
    syncEngineSettings();
  });

  el.optApiFade.addEventListener('change', () => {
    state.settings.useApiFade = el.optApiFade.checked;
    saveSettings(state.settings);
    syncEngineSettings();
  });
  el.optR128.addEventListener('change', () => {
    state.settings.normalizeR128 = el.optR128.checked;
    saveSettings(state.settings);
    syncEngineSettings();
  });
  el.optMicroFade.addEventListener('change', () => {
    state.settings.microFade = el.optMicroFade.checked;
    saveSettings(state.settings);
    syncEngineSettings();
  });
  el.optAutoIntro?.addEventListener('change', () => {
    state.settings.autoIntro = el.optAutoIntro.checked;
    saveSettings(state.settings);
    showToast(
      state.settings.autoIntro
        ? 'Авто-поиск старта музыки включён'
        : 'Авто-поиск старта музыки выключен'
    );
  });

  el.selectQuality.addEventListener('change', () => {
    state.settings.quality = el.selectQuality.value;
    saveSettings(state.settings);
    engine.clearQualityCache();
    triggerPreloadUpcoming();
    showToast(`Качество потока: ${el.selectQuality.options[el.selectQuality.selectedIndex].text}`);
  });

  // --- DJ Controls ---
  const updateFilterLabel = (v) => {
    if (Math.abs(v) < 0.03) el.djFilterVal.textContent = 'OFF';
    else if (v < 0) el.djFilterVal.textContent = `LPF ${Math.round(Math.abs(v) * 100)}%`;
    else el.djFilterVal.textContent = `HPF ${Math.round(v * 100)}%`;
  };
  el.djFilterRange.addEventListener('input', () => {
    const v = Number(el.djFilterRange.value);
    engine.ensureContext();
    engine.setDjFilter(v);
    updateFilterLabel(v);
  });
  el.djFilterReset.addEventListener('click', () => {
    el.djFilterRange.value = 0;
    engine.setDjFilter(0);
    updateFilterLabel(0);
  });

  document.querySelectorAll('.eq-slider').forEach((slider) => {
    slider.addEventListener('input', () => {
      const band = slider.dataset.eq;
      const db = Number(slider.value);
      engine.ensureContext();
      engine.setEqBand(band, db);
      document.getElementById(`eq-val-${band}`).textContent = db > 0 ? `+${db}` : `${db}`;
    });
  });

  document.querySelectorAll('.eq-kill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const band = btn.dataset.kill;
      engine.ensureContext();
      const killed = engine.toggleEqKill(band);
      btn.classList.toggle('killed', killed);
    });
  });

  el.djEqReset.addEventListener('click', () => {
    engine.resetEq();
    el.djFilterRange.value = 0;
    updateFilterLabel(0);
    document.querySelectorAll('.eq-slider').forEach((s) => {
      s.value = 0;
      document.getElementById(`eq-val-${s.dataset.eq}`).textContent = '0';
    });
    document.querySelectorAll('.eq-kill-btn').forEach((b) => b.classList.remove('killed'));
  });

  el.djRateRange.addEventListener('input', () => {
    const r = Number(el.djRateRange.value);
    el.djRateVal.textContent = `${r.toFixed(2)}×`;
    engine.setPlaybackRate(r, el.djPreservePitch.checked);
  });
  el.djPreservePitch.addEventListener('change', () => {
    engine.setPlaybackRate(Number(el.djRateRange.value), el.djPreservePitch.checked);
  });

  el.macroSlowed.addEventListener('click', () => {
    engine.ensureContext();
    const next = !engine.djState.slowedReverb;
    const dj = engine.setSlowedReverb(next);
    el.macroSlowed.classList.toggle('active', dj.slowedReverb);
    el.djRateRange.value = dj.playbackRate;
    el.djRateVal.textContent = `${dj.playbackRate.toFixed(2)}×`;
    el.djPreservePitch.checked = dj.preservesPitch;
  });

  el.macroBass.addEventListener('click', () => {
    engine.ensureContext();
    const next = !engine.djState.bassBoost;
    engine.setBassBoost(next);
    el.macroBass.classList.toggle('active', next);
  });

  el.macroLimiter.addEventListener('click', () => {
    engine.ensureContext();
    const next = !engine.djState.limiter;
    engine.setLimiter(next);
    el.macroLimiter.classList.toggle('active', next);
  });

  el.btnHotCue.addEventListener('click', () => engine.triggerHotCue());
  el.btnClearCue.addEventListener('click', () => engine.clearHotCue());

  // --- Banquet Host Console (Talk-Over, Auto-Mic Sidechain, Vocal Remover, Night Mode, Standby, Lock) ---
  const applyVocalRemoverUI = (pctVal) => {
    const pct = Math.max(0, Math.min(100, Math.round(Number(pctVal) || 0)));
    state.settings.vocalRemover = pct;
    engine.setVocalRemover(pct / 100);
    const active = pct > 0;
    if (el.btnVocalRemover) {
      el.btnVocalRemover.classList.toggle('active', active);
      el.btnVocalRemover.textContent = active ? `🎤 Караоке-минус: ${pct}%` : '🎤 Караоке-минус: ВЫКЛ';
    }
    if (el.banquetVocalRange) el.banquetVocalRange.value = String(pct);
    if (el.banquetVocalVal) el.banquetVocalVal.textContent = `${pct}%`;
    if (el.showOptVocalRemover) el.showOptVocalRemover.checked = active;
    if (el.showVocalRange) el.showVocalRange.value = String(pct);
    if (el.showVocalVal) el.showVocalVal.textContent = `${pct}%`;
  };

  const applyNightModeUI = (enabled) => {
    const on = Boolean(enabled);
    state.settings.nightMode = on;
    engine.setNightMode(on);
    if (el.optNightMode) el.optNightMode.checked = on;
  };

  const setStageStandby = (enabled) => {
    const on = Boolean(enabled);
    state.showStandby = on;
    el.btnStageStandby?.classList.toggle('active', on);
    if (el.btnStageStandby) {
      el.btnStageStandby.textContent = on
        ? '▶ Снять заглушку со 2-го экрана'
        : '⏸ Пауза-фейд + Лого на 2-й экран';
    }
    if (el.showOptStandby) el.showOptStandby.checked = on;
    vizChannel?.postMessage({ type: 'viz-show', action: 'standby', enabled: on });
    if (on) {
      if (engine.isPlaying) {
        engine.fadeOutAndPause(1.2);
      }
      showToast(`⏸ Плавный фейд + логотип «${state.branding.clubName || 'YaCrossfade'}» на 2-м экране`, 'success');
    } else {
      showToast('Заглушка снята со 2-го экрана');
    }
  };

  const stopAutoTalkover = () => {
    if (state.autoTalkoverTimer) {
      clearInterval(state.autoTalkoverTimer);
      state.autoTalkoverTimer = null;
    }
    if (state.autoTalkoverStream) {
      state.autoTalkoverStream.getTracks().forEach((t) => t.stop());
      state.autoTalkoverStream = null;
    }
    state.autoTalkoverActive = false;
    el.autoTalkoverRow?.classList.add('hidden');
    if (el.micActivityBadge) {
      el.micActivityBadge.textContent = 'Тихо';
      el.micActivityBadge.classList.remove('speaking');
    }
    if (!state.manualTalkover && engine.talkoverEnabled) {
      engine.setTalkover(false);
      el.btnTalkover?.classList.remove('active');
    }
  };

  const startAutoTalkover = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      showToast('Микрофон недоступен в этом браузере', 'error');
      if (el.optAutoTalkover) el.optAutoTalkover.checked = false;
      return;
    }
    try {
      const ctx = engine.ensureContext();
      await engine.resumeContext();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      // IMPORTANT: NEVER connect micSource to ctx.destination (prevents feedback howl!)
      const micSource = ctx.createMediaStreamSource(stream);
      const micAnalyser = ctx.createAnalyser();
      micAnalyser.fftSize = 256;
      micSource.connect(micAnalyser);
      const buf = new Uint8Array(micAnalyser.fftSize);
      state.autoTalkoverStream = stream;
      state.autoTalkoverActive = true;
      el.autoTalkoverRow?.classList.remove('hidden');

      let lastVoiceAt = 0;
      state.autoTalkoverTimer = setInterval(() => {
        if (!state.autoTalkoverActive) return;
        micAnalyser.getByteTimeDomainData(buf);
        let sumSq = 0;
        for (let i = 0; i < buf.length; i++) {
          const norm = (buf[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / buf.length);
        const thresh = Number(state.settings.autoTalkoverThresh) || 0.06;
        const now = Date.now();
        if (rms >= thresh) {
          lastVoiceAt = now;
          if (!engine.talkoverEnabled) {
            engine.setTalkover(true);
            el.btnTalkover?.classList.add('active');
          }
          if (el.micActivityBadge) {
            el.micActivityBadge.textContent = 'Голос!';
            el.micActivityBadge.classList.add('speaking');
          }
        } else if (now - lastVoiceAt > 1400) {
          if (el.micActivityBadge) {
            el.micActivityBadge.textContent = 'Тихо';
            el.micActivityBadge.classList.remove('speaking');
          }
          if (!state.manualTalkover && engine.talkoverEnabled) {
            engine.setTalkover(false);
            el.btnTalkover?.classList.remove('active');
          }
        }
      }, 60);
      showToast('🎙 Авто-Talk-Over от микрофона включён', 'success');
    } catch {
      if (el.optAutoTalkover) el.optAutoTalkover.checked = false;
      showToast('Доступ к микрофону отклонён или вход не найден', 'error');
    }
  };

  // Init Stage 1 controls from persisted settings
  applyVocalRemoverUI(state.settings.vocalRemover || 0);
  applyNightModeUI(Boolean(state.settings.nightMode));
  if (el.autoTalkoverThresh) {
    el.autoTalkoverThresh.value = String(state.settings.autoTalkoverThresh ?? 0.06);
  }

  el.btnTalkover?.addEventListener('click', () => {
    engine.ensureContext();
    const on = engine.setTalkover(!engine.talkoverEnabled);
    state.manualTalkover = on;
    el.btnTalkover.classList.toggle('active', on);
    showToast(on ? '🎤 Talk-Over ВКЛ — музыка приглушена' : '🎤 Talk-Over ВЫКЛ', on ? 'success' : 'info');
  });

  el.optAutoTalkover?.addEventListener('change', () => {
    if (el.optAutoTalkover.checked) startAutoTalkover();
    else stopAutoTalkover();
  });
  el.autoTalkoverThresh?.addEventListener('input', () => {
    state.settings.autoTalkoverThresh = Number(el.autoTalkoverThresh.value) || 0.06;
    saveSettings(state.settings);
  });

  el.btnVocalRemover?.addEventListener('click', () => {
    engine.ensureContext();
    const next = (Number(state.settings.vocalRemover) || 0) > 0 ? 0 : 85;
    applyVocalRemoverUI(next);
    saveSettings(state.settings);
    showToast(
      next > 0 ? `🎤 Караоке-минус включён (${next}%) — центральный голос приглушён` : 'Караоке-минус выключен',
      next > 0 ? 'success' : 'info'
    );
  });

  // Local MDX-Net ONNX Studio Vocal Remover
  const sanitizeLocalKaraokeKey = (id) =>
    String(id || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);

  function refreshAiMinusUI() {
    const cur = engine.currentTrack;
    const key = cur?.id ? sanitizeLocalKaraokeKey(cur.id) : '';
    const isCached = Boolean(key && state.aiKaraokeCachedIds.has(key));
    const isActive = Boolean(cur?.id && state.aiMinusActiveTrackId === cur.id);
    const isBusy = Boolean(cur?.id && state.aiMinusBusyTrackId === cur.id);

    for (const btn of [el.btnAiMinus, el.showBtnAiMinus]) {
      if (!btn) continue;
      btn.disabled = !state.aiKaraokeAvailable || isBusy;
      btn.classList.toggle('active', isActive);
      if (isActive) btn.textContent = '✓ ИИ-минус (нажмите для оригинала)';
      else if (isBusy) btn.textContent = btn.dataset.busyText || '🤖 Обработка ИИ...';
      else if (isCached) btn.textContent = '🤖 Включить ИИ-минус (из кэша)';
      else btn.textContent = '🤖 ИИ-минус (студийный)';
    }

    if (el.aiMinusStatus) {
      if (!state.aiKaraokeAvailable) {
        el.aiMinusStatus.textContent = 'Локальная модель MDX-Net не найдена';
      } else if (isActive) {
        el.aiMinusStatus.textContent = '✓ Играет студийный ИИ-минус (MDX-Net)';
      } else if (isBusy) {
        el.aiMinusStatus.textContent = 'Нейросеть отделяет голос — сохранится в кэш';
      } else if (isCached) {
        el.aiMinusStatus.textContent = '✓ Готово в кэше — переключение мгновенно';
      } else {
        el.aiMinusStatus.textContent = `MDX-Net готов · в кэше треков: ${state.aiKaraokeCachedIds.size}`;
      }
    }
  }

  async function toggleAiMinusForCurrentTrack() {
    const cur = engine.currentTrack;
    if (!cur || cur.isDemo) {
      showToast('Включите трек для создания ИИ-минуса');
      return;
    }
    if (!state.aiKaraokeAvailable) {
      showToast('Локальная нейросеть MDX-Net недоступна', 'error');
      return;
    }

    const key = sanitizeLocalKaraokeKey(cur.id);
    if (state.aiMinusActiveTrackId === cur.id) {
      const origUrl = cur.audioUrl ? cur.audioUrl : api.getStreamUrl(cur.id, state.settings.quality);
      await engine.swapActiveTrackUrl(origUrl, cur.qualityLabel || '');
      state.aiMinusActiveTrackId = null;
      refreshAiMinusUI();
      showToast('Возвращён оригинал с голосом');
      return;
    }

    if (state.aiKaraokeCachedIds.has(key)) {
      applyVocalRemoverUI(0);
      saveSettings(state.settings);
      await engine.swapActiveTrackUrl(api.getKaraokeStreamUrl(cur.id), 'AI MINUS');
      state.aiMinusActiveTrackId = cur.id;
      refreshAiMinusUI();
      showToast('🤖 Студийный ИИ-минус включён (из кэша)!', 'success');
      return;
    }

    if (state.aiMinusBusyTrackId) {
      showToast('Нейросеть уже обрабатывает другой трек — подождите');
      return;
    }

    state.aiMinusBusyTrackId = cur.id;
    const setBusyText = (txt) => {
      for (const btn of [el.btnAiMinus, el.showBtnAiMinus]) {
        if (!btn) continue;
        btn.dataset.busyText = txt;
        btn.textContent = txt;
      }
    };
    setBusyText('🤖 ИИ-минус: запуск...');
    refreshAiMinusUI();
    showToast(`Запустил студийное удаление голоса для «${cur.title}»...`);

    try {
      const startRes = await api.startKaraokeSeparate(cur.id, {
        audioUrl: cur.audioUrl || null,
      });
      if (startRes.status === 'ready') {
        state.aiKaraokeCachedIds.add(key);
        state.aiMinusBusyTrackId = null;
        if (engine.currentTrack?.id === cur.id) {
          applyVocalRemoverUI(0);
          saveSettings(state.settings);
          await engine.swapActiveTrackUrl(api.getKaraokeStreamUrl(cur.id), 'AI MINUS');
          state.aiMinusActiveTrackId = cur.id;
        }
        refreshAiMinusUI();
        showToast('✨ Студийный ИИ-минус включён!', 'success');
        return;
      }

      clearInterval(state.aiMinusPollTimer);
      state.aiMinusPollTimer = setInterval(async () => {
        try {
          const job = await api.getKaraokeJob(cur.id);
          if (job.status === 'ready') {
            clearInterval(state.aiMinusPollTimer);
            state.aiMinusPollTimer = null;
            state.aiKaraokeCachedIds.add(key);
            state.aiMinusBusyTrackId = null;
            if (engine.currentTrack?.id === cur.id) {
              applyVocalRemoverUI(0);
              saveSettings(state.settings);
              await engine.swapActiveTrackUrl(api.getKaraokeStreamUrl(cur.id), 'AI MINUS');
              state.aiMinusActiveTrackId = cur.id;
              showToast(`✨ ИИ-минус готов и включён: «${cur.title}»!`, 'success');
            } else {
              showToast(`✨ ИИ-минус готов в кэше: «${cur.title}»`, 'success');
            }
            refreshAiMinusUI();
          } else if (job.status === 'error') {
            clearInterval(state.aiMinusPollTimer);
            state.aiMinusPollTimer = null;
            state.aiMinusBusyTrackId = null;
            refreshAiMinusUI();
            showToast(job.error || 'Ошибка создания ИИ-минуса', 'error');
          } else {
            setBusyText(`🤖 ИИ-минус: ${job.progress || 0}%`);
          }
        } catch {
          // Wait next poll
        }
      }, 900);
    } catch (err) {
      state.aiMinusBusyTrackId = null;
      refreshAiMinusUI();
      showToast(err.message || 'Не удалось запустить ИИ-минус', 'error');
    }
  }

  el.btnAiMinus?.addEventListener('click', toggleAiMinusForCurrentTrack);
  el.showBtnAiMinus?.addEventListener('click', toggleAiMinusForCurrentTrack);
  window._refreshAiMinusUI = refreshAiMinusUI;
  window._applyVocalRemoverUI = applyVocalRemoverUI;
  window._toggleAiMinusForCurrentTrack = toggleAiMinusForCurrentTrack;
  el.banquetVocalRange?.addEventListener('input', () => {
    engine.ensureContext();
    applyVocalRemoverUI(el.banquetVocalRange.value);
    saveSettings(state.settings);
  });
  el.showOptVocalRemover?.addEventListener('change', () => {
    engine.ensureContext();
    applyVocalRemoverUI(el.showOptVocalRemover.checked ? 85 : 0);
    saveSettings(state.settings);
  });
  el.showVocalRange?.addEventListener('input', () => {
    engine.ensureContext();
    applyVocalRemoverUI(el.showVocalRange.value);
    saveSettings(state.settings);
  });

  el.optNightMode?.addEventListener('change', () => {
    engine.ensureContext();
    applyNightModeUI(el.optNightMode.checked);
    saveSettings(state.settings);
    showToast(
      state.settings.nightMode
        ? '🌙 Ночной режим ВКЛ — срез саб-баса <78 Гц и мягкий потолок громкости'
        : 'Ночной режим ВЫКЛ',
      state.settings.nightMode ? 'success' : 'info'
    );
  });

  el.btnStageStandby?.addEventListener('click', () => setStageStandby(!state.showStandby));
  el.showOptStandby?.addEventListener('change', () => setStageStandby(el.showOptStandby.checked));

  // Host Remote PIN & QR controls
  el.btnSaveHostPin?.addEventListener('click', async () => {
    const val = (el.hostPinInput?.value || '').trim();
    if (val.length < 4) {
      showToast('PIN-код должен быть от 4 до 12 символов', 'error');
      return;
    }
    try {
      const res = await api.setHostPin(val);
      if (el.hostPinInput) el.hostPinInput.value = res.pin;
      showToast(`PIN-код пульта ведущего сохранён: ${res.pin}`, 'success');
    } catch (err) {
      showToast(err.message || 'Не удалось сохранить PIN', 'error');
    }
  });
  el.btnToggleHostQr?.addEventListener('click', () => {
    el.hostQrBox?.classList.toggle('hidden');
  });

  // Venue Branding controls
  const applyBrandingUI = (b, broadcast = false) => {
    if (!b) return;
    state.branding = { ...state.branding, ...b };
    if (el.brandNameInput) el.brandNameInput.value = state.branding.clubName || '';
    if (el.brandSubInput) el.brandSubInput.value = state.branding.clubSubtitle || '';
    if (el.brandFarewellInput) el.brandFarewellInput.value = state.branding.farewellText || '';
    if (el.brandLogoPreview && state.branding.logoUrl) el.brandLogoPreview.src = state.branding.logoUrl;
    if (el.showSceneClubBtn) el.showSceneClubBtn.textContent = state.branding.clubName || 'Бренд зала';
    if (broadcast) {
      vizChannel?.postMessage({ type: 'viz-branding', branding: state.branding });
    }
  };
  window._applyBrandingUI = applyBrandingUI;

  el.btnBrandSave?.addEventListener('click', async () => {
    try {
      const saved = await api.saveBranding({
        clubName: el.brandNameInput?.value || 'YaCrossfade',
        clubSubtitle: el.brandSubInput?.value || '',
        farewellText: el.brandFarewellInput?.value || '',
      });
      applyBrandingUI(saved, true);
      showToast(`Брендинг сохранён: ${saved.clubName}`, 'success');
    } catch (err) {
      showToast(err.message || 'Не удалось сохранить брендинг', 'error');
    }
  });
  el.btnBrandUploadLogo?.addEventListener('click', () => el.brandLogoFile?.click());
  el.brandLogoFile?.addEventListener('change', () => {
    const file = el.brandLogoFile.files?.[0];
    el.brandLogoFile.value = '';
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      showToast('Файл логотипа больше 4 МБ', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const saved = await api.uploadBrandingLogo(String(reader.result || ''));
        applyBrandingUI(saved, true);
        showToast('Логотип заведения обновлён', 'success');
      } catch (err) {
        showToast(err.message || 'Ошибка загрузки логотипа', 'error');
      }
    };
    reader.readAsDataURL(file);
  });
  el.btnBrandResetLogo?.addEventListener('click', async () => {
    try {
      const saved = await api.resetBrandingLogo();
      applyBrandingUI(saved, true);
      showToast('Логотип сброшен на стандартный YaCrossfade', 'info');
    } catch (err) {
      showToast(err.message || 'Не удалось сбросить логотип', 'error');
    }
  });

  // Expose live Stage 2 pollers
  const pushHostStateNow = () => {
    const cur = engine.currentTrack;
    api.pushHostState({
      talkover: Boolean(engine.talkoverEnabled),
      standby: Boolean(state.showStandby),
      playing: Boolean(engine.isPlaying),
      nowPlaying: cur ? { title: cur.title, artist: artistsText(cur) } : null,
    });
  };
  let lastHostPushAt = 0;
  setInterval(async () => {
    try {
      const data = await api.pollHostCommands();
      const cmds = Array.isArray(data?.commands) ? data.commands : [];
      for (const cmd of cmds) {
        if (cmd.type === 'soundpad' && cmd.payload?.padId) {
          engine.ensureContext();
          soundboard.trigger(cmd.payload.padId);
          showToast(`📱 Ведущий: эффект «${cmd.payload.padId}»`);
        } else if (cmd.type === 'talkover') {
          el.btnTalkover?.click();
        } else if (cmd.type === 'next') {
          playNext({ isAuto: false });
        } else if (cmd.type === 'playpause') {
          el.btnPlay?.click();
        } else if (cmd.type === 'standby') {
          setStageStandby(!state.showStandby);
        } else if (cmd.type === 'banner' && cmd.payload?.text) {
          vizChannel?.postMessage({ type: 'viz-show', action: 'banner', text: String(cmd.payload.text).slice(0, 100), durationMs: 8000 });
          showToast(`📱 Ведущий: «${cmd.payload.text}»`);
        } else if (cmd.type === 'hide-banner') {
          vizChannel?.postMessage({ type: 'viz-show', action: 'hide-banner' });
        }
      }
      const now = Date.now();
      if (cmds.length > 0 || now - lastHostPushAt > 1800) {
        lastHostPushAt = now;
        pushHostStateNow();
      }
    } catch {
      // Ignore transient poll error
    }
  }, 700);

  let lastPendingGreetCount = 0;
  setInterval(async () => {
    try {
      const data = await api.getGuestInteractive();
      if (Array.isArray(data?.reactions) && data.reactions.length > 0) {
        vizChannel?.postMessage({ type: 'viz-show', action: 'reactions', items: data.reactions });
      }
      const prevBattleId = state.activeBattle?.id || null;
      const incomingGreetings = Array.isArray(data?.greetings) ? data.greetings : [];
      const pendingGreetCount = incomingGreetings.filter((g) => g.status === 'pending').length;
      if (pendingGreetCount > lastPendingGreetCount) {
        showToast('💌 Новое поздравление от гостей! (см. «Заявки гостей»)', 'success');
      }
      lastPendingGreetCount = pendingGreetCount;
      state.guestGreetings = incomingGreetings;

      const b = data?.battle || null;
      state.activeBattle = b;
      if (b) {
        vizChannel?.postMessage({ type: 'viz-show', action: 'battle', battle: b });
        if (b.remainingSec <= 0 && state.battleFinalizingId !== b.id) {
          state.battleFinalizingId = b.id;
          const sorted = [...(b.options || [])].sort((a, z) => (z.votes || 0) - (a.votes || 0));
          const winner = sorted[0];
          await api.stopBattle().catch(() => {});
          state.activeBattle = null;
          vizChannel?.postMessage({ type: 'viz-show', action: 'battle', battle: null });
          if (winner?.track) {
            queueTrackNext(winner.track);
            vizChannel?.postMessage({
              type: 'viz-show',
              action: 'banner',
              text: `🏆 Победил трек: ${winner.title} (${winner.pct || 0}%)!`,
              durationMs: 9000,
            });
            showToast(`🏆 Баттл завершён! Следующим: «${winner.title}»`, 'success');
          }
          if (state.view === 'requests') renderRequestsView();
        }
      } else if (prevBattleId) {
        vizChannel?.postMessage({ type: 'viz-show', action: 'battle', battle: null });
      }

      if (state.view === 'requests' && (b || prevBattleId)) {
        renderRequestsView();
      }
    } catch {
      // Ignore transient interactive poll error
    }
  }, 1200);

  // Lock Mode (anti-accidental clicks & hotkeys, hold 1.5s to unlock)
  const setLocked = (locked) => {
    state.isLocked = Boolean(locked);
    el.lockOverlay?.classList.toggle('hidden', !state.isLocked);
    el.btnLockMode?.classList.toggle('active', state.isLocked);
    if (state.isLocked) {
      closeShowPopover();
      closeStudioDrawer();
      if (el.lockTrackInfo) {
        const cur = engine.currentTrack;
        el.lockTrackInfo.textContent = cur ? `♪ ${cur.title} — ${artistsText(cur)}` : 'Готов к воспроизведению';
      }
      showToast('🔒 Плеер заблокирован — удерживайте кнопку для входа');
    } else {
      if (el.unlockProgress) el.unlockProgress.style.width = '0%';
      showToast('🔓 Плеер разблокирован', 'success');
    }
  };
  el.btnLockMode?.addEventListener('click', () => setLocked(true));
  if (el.btnUnlockHold) {
    let holdStart = 0;
    let holdRaf = null;
    const HOLD_MS = 1500;
    const cancelHold = () => {
      if (holdRaf !== null) {
        cancelAnimationFrame(holdRaf);
        holdRaf = null;
      }
      holdStart = 0;
      if (el.unlockProgress) el.unlockProgress.style.width = '0%';
    };
    const tickHold = (now) => {
      if (!holdStart) return;
      const pct = Math.min(100, ((now - holdStart) / HOLD_MS) * 100);
      if (el.unlockProgress) el.unlockProgress.style.width = `${pct}%`;
      if (pct >= 100) {
        cancelHold();
        setLocked(false);
        return;
      }
      holdRaf = requestAnimationFrame(tickHold);
    };
    el.btnUnlockHold.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      holdStart = performance.now();
      holdRaf = requestAnimationFrame(tickHold);
    });
    el.btnUnlockHold.addEventListener('pointerup', cancelHold);
    el.btnUnlockHold.addEventListener('pointerleave', cancelHold);
    el.btnUnlockHold.addEventListener('pointercancel', cancelHold);
  }

  if (el.soundpadGrid) {
    let pendingPadId = null;
    const renderPads = () => {
      el.soundpadGrid.innerHTML = SOUNDPAD_PADS.map(
        (p) => `
          <button class="pad-btn ${soundboard.hasCustom(p.id) ? 'custom' : ''}" data-pad="${p.id}" title="${p.label} (${p.key}) · ПКМ — свой файл · двойной ПКМ — сброс">
            <span class="pad-key">${p.key}</span>
            <span class="pad-icon">${p.icon}</span>
            <span>${p.label}</span>
          </button>`
      ).join('');

      el.soundpadGrid.querySelectorAll('.pad-btn').forEach((btn) => {
        let lastCtxAt = 0;
        btn.addEventListener('click', () => {
          soundboard.trigger(btn.dataset.pad);
          btn.classList.add('hit');
          setTimeout(() => btn.classList.remove('hit'), 160);
        });
        btn.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          const now = Date.now();
          if (soundboard.hasCustom(btn.dataset.pad) && now - lastCtxAt < 500) {
            soundboard.clearCustom(btn.dataset.pad);
            renderPads();
            showToast('Сэмпл сброшен на встроенный звук');
            lastCtxAt = 0;
            return;
          }
          lastCtxAt = now;
          pendingPadId = btn.dataset.pad;
          el.padFileInput?.click();
        });
      });
    };
    renderPads();

    if (el.soundpadVolume) {
      const spVol = Number(state.settings.soundpadVolume ?? 0.9);
      el.soundpadVolume.value = spVol;
      soundboard.setVolume(spVol);
      if (el.valSoundpadVol) el.valSoundpadVol.textContent = `${Math.round(spVol * 100)}%`;
      el.soundpadVolume.addEventListener('input', () => {
        const v = Number(el.soundpadVolume.value);
        soundboard.setVolume(v);
        state.settings.soundpadVolume = v;
        if (el.valSoundpadVol) el.valSoundpadVol.textContent = `${Math.round(v * 100)}%`;
        saveSettings(state.settings);
      });
    }

    el.padFileInput?.addEventListener('change', async () => {
      const file = el.padFileInput.files?.[0];
      if (!file || !pendingPadId) return;
      try {
        const name = await soundboard.loadCustomSample(pendingPadId, file);
        renderPads();
        showToast(`Сэмпл загружен: ${name}`, 'success');
      } catch {
        showToast('Не удалось декодировать аудиофайл', 'error');
      }
      el.padFileInput.value = '';
    });
  }

  // 5 Banquet Phase Scenes ("Велком", "Застолье", "Танцпол", "Медляк", "Финал")
  document.querySelectorAll('#preset-pills [data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#preset-pills .pill').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      const preset = btn.dataset.preset;
      engine.ensureContext();
      if (preset === 'welcome') {
        engine.setTalkover(false);
        el.btnTalkover?.classList.remove('active');
        engine.setBassBoost(false);
        el.macroBass?.classList.remove('active');
        applyNightModeUI(false);
        state.settings.volume = 0.55;
        state.settings.curveType = 's-curve';
        state.settings.transitionFx = 'clean';
        state.settings.nextCrossfadeDuration = 3.5;
        state.showStrobe = false;
        state.settings.showStrobe = false;
        vizChannel?.postMessage({ type: 'viz-show', action: 'scene', scene: 'club-brand' });
        showToast(`Сцена: Велком (комфортный фон 55% + ${state.branding.clubName || 'бренд'})`, 'success');
      } else if (preset === 'feast') {
        engine.setTalkover(true);
        state.manualTalkover = true;
        el.btnTalkover?.classList.add('active');
        engine.setBassBoost(false);
        el.macroBass?.classList.remove('active');
        applyNightModeUI(false);
        state.settings.transitionFx = 'clean';
        state.settings.nextCrossfadeDuration = 2.8;
        state.showStrobe = false;
        state.settings.showStrobe = false;
        vizChannel?.postMessage({ type: 'viz-show', action: 'scene', scene: 'club-brand' });
        showToast(`Сцена: Застолье (Talk-Over под тосты + ${state.branding.clubName || 'бренд'})`, 'success');
      } else if (preset === 'party') {
        engine.setTalkover(false);
        state.manualTalkover = false;
        el.btnTalkover?.classList.remove('active');
        engine.setBassBoost(true);
        el.macroBass?.classList.add('active');
        applyNightModeUI(false);
        state.settings.volume = 0.92;
        state.settings.curveType = 'equal-power';
        state.settings.transitionFx = 'bass-swap';
        state.settings.nextCrossfadeDuration = 2.2;
        state.showStrobe = true;
        state.settings.showStrobe = true;
        vizChannel?.postMessage({ type: 'viz-show', action: 'scene', scene: 'newyear' });
        showToast('Сцена: Танцпол (Bass Boost + Bass Swap + Драйв)', 'success');
      } else if (preset === 'slow') {
        engine.setTalkover(false);
        state.manualTalkover = false;
        el.btnTalkover?.classList.remove('active');
        engine.setBassBoost(false);
        el.macroBass?.classList.remove('active');
        state.settings.volume = 0.72;
        state.settings.curveType = 's-curve';
        state.settings.transitionFx = 'filter-sweep';
        state.settings.nextCrossfadeDuration = 4.5;
        state.showStrobe = false;
        state.settings.showStrobe = false;
        vizChannel?.postMessage({ type: 'viz-show', action: 'scene', scene: 'cosmos' });
        showToast('Сцена: Медляк (плавный Filter Sweep + Космос)', 'success');
      } else if (preset === 'finale') {
        engine.setTalkover(false);
        state.manualTalkover = false;
        el.btnTalkover?.classList.remove('active');
        engine.setBassBoost(false);
        el.macroBass?.classList.remove('active');
        applyNightModeUI(true);
        state.settings.volume = 0.65;
        state.settings.curveType = 's-curve';
        state.settings.transitionFx = 'echo-out';
        state.settings.nextCrossfadeDuration = 4.0;
        state.showStrobe = false;
        state.settings.showStrobe = false;
        vizChannel?.postMessage({ type: 'viz-show', action: 'scene', scene: 'club-brand' });
        vizChannel?.postMessage({ type: 'viz-show', action: 'banner', text: state.branding.farewellText || 'Спасибо, что были с нами! До новых встреч ✨', durationMs: 12000 });
        showToast('Сцена: Финал (Ночной режим + прощальный баннер)', 'success');
      }
      if (el.volumeRange) el.volumeRange.value = state.settings.volume;
      const chkStrobe = document.getElementById('show-opt-strobe');
      if (chkStrobe) chkStrobe.checked = Boolean(state.showStrobe);
      saveSettings(state.settings);
      syncEngineSettings();
      sendVizShowSync();
      el.rangeNextCf.value = state.settings.nextCrossfadeDuration;
      el.valNextCf.textContent = `${state.settings.nextCrossfadeDuration.toFixed(1)} с`;
      el.fxPills.querySelectorAll('.pill').forEach((p) => {
        p.classList.toggle('active', p.dataset.fx === state.settings.transitionFx);
      });
    });
  });

  // Beat Roll / Stutter (hold button)
  const startRollUI = () => {
    engine.startBeatRoll(0.25);
    el.btnBeatRoll?.classList.add('active');
  };
  const stopRollUI = () => {
    engine.stopBeatRoll();
    el.btnBeatRoll?.classList.remove('active');
  };
  el.btnBeatRoll?.addEventListener('mousedown', startRollUI);
  el.btnBeatRoll?.addEventListener('mouseup', stopRollUI);
  el.btnBeatRoll?.addEventListener('mouseleave', stopRollUI);
  el.btnBeatRoll?.addEventListener('touchstart', (e) => { e.preventDefault(); startRollUI(); });
  el.btnBeatRoll?.addEventListener('touchend', stopRollUI);

  // --- Stage Director Popover ("Шоу") ---
  el.toggleShowBtn?.addEventListener('click', () => {
    closeStudioDrawer();
    el.showPopover?.classList.toggle('hidden');
  });
  el.closeShowBtn?.addEventListener('click', () => {
    el.showPopover?.classList.add('hidden');
  });

  const sendBanner = (text) => {
    const clean = String(text || '').trim();
    if (!clean) return;
    vizChannel?.postMessage({ type: 'viz-show', action: 'banner', text: clean, durationMs: 8000 });
    showToast(`Баннер отправлен: «${clean}»`, 'success');
  };
  document.getElementById('show-banner-send')?.addEventListener('click', () => {
    sendBanner(document.getElementById('show-banner-input')?.value);
  });
  document.getElementById('show-banner-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendBanner(e.target.value);
  });
  document.getElementById('banquet-banner-send')?.addEventListener('click', () => {
    sendBanner(document.getElementById('banquet-banner-input')?.value);
  });
  document.getElementById('banquet-banner-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendBanner(e.target.value);
  });
  document.querySelectorAll('.quick-banner').forEach((b) => {
    b.addEventListener('click', () => sendBanner(b.dataset.banner));
  });
  document.getElementById('show-banner-hide')?.addEventListener('click', () => {
    vizChannel?.postMessage({ type: 'viz-show', action: 'hide-banner' });
  });
  document.getElementById('banquet-banner-hide')?.addEventListener('click', () => {
    vizChannel?.postMessage({ type: 'viz-show', action: 'hide-banner' });
  });

  document.querySelectorAll('#countdown-pills [data-cd]').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#countdown-pills .pill').forEach((p) => p.classList.remove('active'));
      b.classList.add('active');
      state.showCountdown = b.dataset.cd;
      vizChannel?.postMessage({ type: 'viz-show', action: 'countdown', mode: b.dataset.cd });
    });
  });

  const chkKaraoke = document.getElementById('show-opt-karaoke');
  const chkStrobe = document.getElementById('show-opt-strobe');
  const chkQr = document.getElementById('show-opt-qr');
  if (chkKaraoke) chkKaraoke.checked = state.showKaraoke;
  if (chkStrobe) chkStrobe.checked = state.showStrobe;
  if (chkQr) chkQr.checked = state.showQr;

  chkKaraoke?.addEventListener('change', (e) => {
    state.showKaraoke = e.target.checked;
    state.settings.showKaraoke = state.showKaraoke;
    saveSettings(state.settings);
    sendVizShowSync();
    if (state.showKaraoke && engine.currentTrack) {
      fetchLyricsForTrack(engine.currentTrack);
    }
    sendVizFrameNow();
  });
  chkStrobe?.addEventListener('change', (e) => {
    state.showStrobe = e.target.checked;
    state.settings.showStrobe = state.showStrobe;
    saveSettings(state.settings);
    sendVizShowSync();
  });
  chkQr?.addEventListener('change', (e) => {
    state.showQr = e.target.checked;
    state.settings.showQr = state.showQr;
    saveSettings(state.settings);
    sendVizShowSync();
    if (state.view === 'requests') renderRequestsView();
  });
  document.querySelectorAll('#show-scene-pills [data-show-scene]').forEach((b) => {
    b.addEventListener('click', () => {
      vizChannel?.postMessage({ type: 'viz-show', action: 'scene', scene: b.dataset.showScene });
      showToast(`Экран: ${b.textContent}`);
    });
  });

  el.masterSetIn?.addEventListener('click', () => {
    if (!engine.currentTrack) return;
    const t = Math.round(engine.currentTime * 10) / 10;
    saveTrackCue(engine.currentTrack, { inSec: t });
    showToast(`Старт (In) сохранён: ${formatTime(t)}`, 'success');
  });
  el.masterSetOut?.addEventListener('click', () => {
    if (!engine.currentTrack) return;
    const t = Math.round(engine.currentTime * 10) / 10;
    saveTrackCue(engine.currentTrack, { outSec: t });
    showToast(`Конец (Out) сохранён: ${formatTime(t)}`, 'success');
  });
  el.masterAutoStart?.addEventListener('click', () => {
    if (engine.currentTrack) runAutoMusicStart(engine.currentTrack, 'master', false);
  });
  el.masterResetTrim?.addEventListener('click', () => {
    if (!engine.currentTrack) return;
    saveTrackCue(engine.currentTrack, { inSec: null, outSec: null });
    showToast('Точки In/Out сброшены');
  });

  el.cueSetIn?.addEventListener('click', () => {
    if (!cueMonitor.track) return;
    const t = Math.round(cueMonitor.currentTime * 10) / 10;
    saveTrackCue(cueMonitor.track, { inSec: t });
    showToast(`Старт (In) для трека сохранён: ${formatTime(t)}`, 'success');
  });
  el.cueSetOut?.addEventListener('click', () => {
    if (!cueMonitor.track) return;
    const t = Math.round(cueMonitor.currentTime * 10) / 10;
    saveTrackCue(cueMonitor.track, { outSec: t });
    showToast(`Конец (Out) для трека сохранён: ${formatTime(t)}`, 'success');
  });
  el.cueAutoStart?.addEventListener('click', () => {
    if (cueMonitor.track) runAutoMusicStart(cueMonitor.track, 'cue', false);
  });
  el.cueResetTrim?.addEventListener('click', () => {
    if (!cueMonitor.track) return;
    saveTrackCue(cueMonitor.track, { inSec: null, outSec: null });
    showToast('Точки In/Out сброшены');
  });

  document.querySelectorAll('.loop-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sec = Number(btn.dataset.loop);
      const next = engine.loopSeconds === sec ? 0 : sec;
      engine.setLoopSeconds(next);
    });
  });

  // --- Headphones / Audio Routing Controls ---
  el.selectMasterSink.addEventListener('change', async () => {
    const id = el.selectMasterSink.value;
    state.settings.masterSinkId = id;
    saveSettings(state.settings);
    const res = await engine.setMasterSinkId(id);
    if (!res.ok) showToast(res.error, 'error');
    else showToast('Основной выход переключён', 'success');
  });

  el.selectCueSink.addEventListener('change', async () => {
    const id = el.selectCueSink.value;
    state.settings.cueSinkId = id;
    saveSettings(state.settings);
    const res = await cueMonitor.setSinkId(id);
    if (!res.ok) showToast(res.error, 'error');
    else showToast('Выход наушников переключён', 'success');
  });

  el.btnDiscoverDevices.addEventListener('click', () => refreshAudioOutputs(true));

  el.btnTestAudio?.addEventListener('click', async () => {
    state.settings.masterSinkId = 'default';
    state.settings.volume = Math.max(0.6, Number(state.settings.volume) || 0.8);
    saveSettings(state.settings);
    if (el.selectMasterSink) el.selectMasterSink.value = 'default';
    if (el.volumeRange) el.volumeRange.value = state.settings.volume;
    await engine.setMasterSinkId('default').catch(() => {});
    engine.setVolume(state.settings.volume);
    engine.setTalkover(false);
    el.btnTalkover?.classList.remove('active');
    engine.resetEq();
    document.querySelectorAll('.eq-slider').forEach((s) => {
      s.value = 0;
      const lbl = document.getElementById(`eq-val-${s.dataset.eq}`);
      if (lbl) lbl.textContent = '0';
    });
    document.querySelectorAll('.eq-kill-btn').forEach((b) => b.classList.remove('killed'));
    const ctx = await engine.resumeContext();
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.setValueAtTime(659.25, now + 0.12);
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(0.28, now + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
      osc.connect(g);
      engine.connectExternalNode(g);
      osc.start(now);
      osc.stop(now + 0.36);
    } catch {
      // Ignore chime error
    }
    showToast(
      `Тест звука: AudioContext=${ctx.state}, MP4=${SUPPORTS_MP4_AUDIO ? 'да' : 'нет (авто MP3 320)'}, выход=По умолчанию`,
      ctx.state === 'running' ? 'success' : 'error'
    );
  });

  el.optDuckMaster.addEventListener('change', () => {
    state.settings.duckMaster = el.optDuckMaster.checked;
    saveSettings(state.settings);
    engine.setDuck(state.settings.duckMaster && cueMonitor.isPlaying);
  });

  el.cuePlayBtn.addEventListener('click', () => cueMonitor.togglePlayPause());
  el.cueStopBtn.addEventListener('click', () => cueMonitor.stop());
  el.cueVolume.addEventListener('input', () => {
    state.settings.cueVolume = Number(el.cueVolume.value);
    cueMonitor.setVolume(state.settings.cueVolume);
    saveSettings(state.settings);
  });
  el.cueSeek.addEventListener('input', () => {
    state.isCueSeeking = true;
    const target = (Number(el.cueSeek.value) / 1000) * cueMonitor.duration;
    el.cueTimeCur.textContent = formatTime(target);
  });
  el.cueSeek.addEventListener('change', () => {
    cueMonitor.seek((Number(el.cueSeek.value) / 1000) * cueMonitor.duration);
    state.isCueSeeking = false;
  });

  el.cueQueueNextBtn?.addEventListener('click', () => {
    if (!cueMonitor.track) {
      showToast('Сначала выберите трек для наушников');
      return;
    }
    queueTrackNext(cueMonitor.track);
  });
  el.cueQueueNextBtn?.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!cueMonitor.track) return;
    queueTrackLast(cueMonitor.track);
  });

  el.cueSendLiveBtn.addEventListener('click', async () => {
    const track = cueMonitor.track;
    if (!track) {
      showToast('Сначала выберите трек для наушников');
      return;
    }
    const existingIdx = state.queue.findIndex((t) => t.id === track.id);
    cueMonitor.stop();
    if (existingIdx >= 0) {
      await playFromQueue(existingIdx, { crossfade: state.settings.nextCrossfadeEnabled });
    } else {
      const insertAt = Math.max(0, state.currentIndex + 1);
      state.queue.splice(insertAt, 0, track);
      await playFromQueue(insertAt, { crossfade: state.settings.nextCrossfadeEnabled });
    }
  });

  // Offline emergency fallback & New Evening controls
  el.optOfflineFallback?.addEventListener('change', () => {
    state.settings.offlineFallbackEnabled = el.optOfflineFallback.checked;
    saveSettings(state.settings);
    showToast(
      state.settings.offlineFallbackEnabled
        ? 'Аварийная страховка (авто-подхват) включена'
        : 'Аварийная страховка выключена'
    );
  });
  el.btnPickFallbackFolder?.addEventListener('click', async () => {
    const btn = el.btnPickFallbackFolder;
    const prevLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Открываю...';
    try {
      const res = await api.pickFallbackFolder();
      applyFallbackState(res);
      if (!res.cancelled) {
        showToast(`📁 Подключена папка: ${res.tracks?.length || 0} тр. (напрямую с диска)`, 'success');
      }
    } catch (err) {
      showToast(err.message || 'Не удалось выбрать папку', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prevLabel;
    }
  });
  el.btnRescanFallback?.addEventListener('click', async () => {
    try {
      const res = await api.getFallbackTracks();
      applyFallbackState(res);
      showToast(`Пересканировано: ${res.tracks?.length || 0} тр.`, 'success');
    } catch (err) {
      showToast(err.message || 'Ошибка сканирования', 'error');
    }
  });
  el.btnUnlinkFallbackFolder?.addEventListener('click', async () => {
    try {
      const res = await api.setFallbackFolder('');
      applyFallbackState(res);
      showToast('Папка отключена (файлы на диске не тронуты)');
    } catch (err) {
      showToast(err.message || 'Не удалось отключить папку', 'error');
    }
  });
  el.btnUploadFallback?.addEventListener('click', () => el.fallbackFileInput?.click());
  el.fallbackFileInput?.addEventListener('change', async () => {
    const files = Array.from(el.fallbackFileInput.files || []);
    el.fallbackFileInput.value = '';
    if (!files.length) return;
    let uploaded = 0;
    let lastRes = null;
    for (const file of files) {
      try {
        lastRes = await api.uploadFallbackFile(file);
        uploaded++;
      } catch (err) {
        showToast(`${file.name}: ${err.message || 'ошибка загрузки'}`, 'error');
      }
    }
    if (lastRes) applyFallbackState(lastRes);
    else renderFallbackSection();
    if (uploaded > 0) {
      showToast(`Загружено аварийных треков: ${uploaded}`, 'success');
    }
  });
  el.btnPlayFallback?.addEventListener('click', async () => {
    if (!state.fallbackTracks.length) return;
    engine.ensureContext();
    replaceQueue(state.fallbackTracks, 'Аварийная страховка (офлайн)', 'fallback');
    showToast(`▶ Каталог страховки: ${state.fallbackTracks.length} тр. в очереди`, 'success');
    await playFromQueue(0, { crossfade: state.settings.nextCrossfadeEnabled });
  });
  let lastSummaryTracks = [];
  function openEveningSummary() {
    if (!el.summaryModal) return;
    const reqCounts = new Map();
    for (const r of state.guestRequests || []) {
      const tid = r.track?.id;
      if (tid) reqCounts.set(tid, (reqCounts.get(tid) || 0) + 1);
    }
    const uniqueMap = new Map();
    const addT = (t) => {
      if (!t?.id || uniqueMap.has(t.id)) return;
      uniqueMap.set(t.id, t);
    };
    if (engine.currentTrack) addT(engine.currentTrack);
    for (const t of state.playedHistory || []) addT(t);
    for (const r of state.guestRequests || []) {
      if (r.track) addT(r.track);
    }
    lastSummaryTracks = Array.from(uniqueMap.values());

    if (el.summaryStats) {
      el.summaryStats.innerHTML = `
        <div class="summary-stat-box"><div class="summary-stat-num">${(state.playedHistory?.length || 0) + (engine.currentTrack ? 1 : 0)}</div><div class="summary-stat-lbl">Треков сыграно</div></div>
        <div class="summary-stat-box"><div class="summary-stat-num">${state.guestRequests?.length || 0}</div><div class="summary-stat-lbl">Заявок гостей</div></div>
        <div class="summary-stat-box"><div class="summary-stat-num">${state.guestGreetings?.length || 0}</div><div class="summary-stat-lbl">Поздравлений</div></div>
      `;
    }
    if (el.summaryTracksList) {
      el.summaryTracksList.innerHTML = lastSummaryTracks.length
        ? lastSummaryTracks
            .slice(0, 40)
            .map((t) => {
              const rc = reqCounts.get(t.id) || 0;
              return `<div class="summary-row"><span class="summary-row-meta">♪ ${escapeHtml(t.title)} — <span class="muted-sm">${escapeHtml(artistsText(t))}</span></span>${rc > 0 ? `<span class="val-badge">заказ ×${rc}</span>` : ''}</div>`;
            })
            .join('')
        : '<div class="muted-sm" style="text-align:center;padding:12px 0;">За этот вечер треков ещё не было</div>';
    }
    if (el.summaryPlName) {
      const dt = new Date().toLocaleDateString('ru-RU');
      el.summaryPlName.value = `Хиты вечера — ${dt}`;
    }
    el.summaryModal.classList.remove('hidden');
  }

  el.btnEveningSummary?.addEventListener('click', openEveningSummary);
  el.summaryModalClose?.addEventListener('click', () => el.summaryModal?.classList.add('hidden'));
  el.summaryModal?.addEventListener('click', (e) => {
    if (e.target === el.summaryModal) el.summaryModal.classList.add('hidden');
  });
  el.btnSummaryNewEvening?.addEventListener('click', async () => {
    el.summaryModal?.classList.add('hidden');
    await startNewEvening();
  });
  el.btnSummarySavePl?.addEventListener('click', async () => {
    if (!state.authenticated) {
      showToast('Войдите в Яндекс Музыку, чтобы сохранить плейлист', 'error');
      return;
    }
    const yaTracks = lastSummaryTracks.filter((t) => t && t.id && !t.isLocal && !t.isDemo).slice(0, 40);
    if (!yaTracks.length) {
      showToast('Нет треков Яндекс Музыки для сохранения', 'error');
      return;
    }
    const title = (el.summaryPlName?.value || '').trim() || `Хиты вечера — ${new Date().toLocaleDateString('ru-RU')}`;
    const btn = el.btnSummarySavePl;
    const prevTxt = btn.textContent;
    btn.disabled = true;
    try {
      btn.textContent = 'Создаю...';
      const created = (await api.createPlaylist(title))?.playlist;
      if (!created?.kind) throw new Error('Не удалось создать плейлист');
      let savedCount = 0;
      for (const t of yaTracks) {
        try {
          await api.addTrackToPlaylist(created.kind, t.id, t.albumId);
          savedCount++;
          btn.textContent = `Сохранено ${savedCount}/${yaTracks.length}...`;
        } catch {
          // Skip unavailable track
        }
      }
      state.playlists.unshift({ ...created, trackCount: savedCount });
      showToast(`💾 Плейлист «${title}» создан (${savedCount} тр.)`, 'success');
      el.summaryModal?.classList.add('hidden');
    } catch (err) {
      showToast(err.message || 'Ошибка сохранения плейлиста', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prevTxt;
    }
  });

  el.btnNewEvening?.addEventListener('click', startNewEvening);
  window.addEventListener('beforeunload', persistQueueStateNow);

  el.npCuePill.addEventListener('click', () => {
    openStudioDrawer('cue');
  });

  // Smooth auto-scroll when dragging tracks near the top/bottom edge of Queue or Setlist
  const setupDragAutoScroll = (container, isDraggingFn) => {
    if (!container) return;
    let speed = 0;
    let rafId = null;

    const stop = () => {
      speed = 0;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const step = () => {
      if (!isDraggingFn() || speed === 0) {
        rafId = null;
        return;
      }
      container.scrollTop += speed;
      rafId = requestAnimationFrame(step);
    };

    container.addEventListener('dragover', (e) => {
      if (!isDraggingFn()) {
        stop();
        return;
      }
      e.preventDefault();
      const rect = container.getBoundingClientRect();
      const edge = 46;
      if (e.clientY < rect.top + edge) {
        speed = -Math.max(3, Math.round(((rect.top + edge - e.clientY) / edge) * 14));
      } else if (e.clientY > rect.bottom - edge) {
        speed = Math.max(3, Math.round(((e.clientY - (rect.bottom - edge)) / edge) * 14));
      } else {
        speed = 0;
      }
      if (speed !== 0 && rafId === null) {
        rafId = requestAnimationFrame(step);
      }
    });

    container.addEventListener('dragleave', (e) => {
      if (!container.contains(e.relatedTarget)) stop();
    });
    container.addEventListener('drop', stop);
    window.addEventListener('dragend', stop);
  };
  setupDragAutoScroll(el.queueList, () => queueDragFromIdx !== null);
  setupDragAutoScroll(el.contentArea, () => dragFromIdx !== null);

  // Single compact visualizer mode cycle button
  const VIZ_CYCLE = [
    { id: 'bars', icon: '▆', label: 'Спектр' },
    { id: 'wave', icon: '∿', label: 'Волна' },
    { id: 'mirror', icon: '◈', label: 'Зеркало' },
  ];
  const updateVizBtn = () => {
    if (!el.vizModeCycle) return;
    const cur = VIZ_CYCLE.find((v) => v.id === state.settings.vizMode) || VIZ_CYCLE[0];
    el.vizModeCycle.textContent = cur.icon;
    el.vizModeCycle.title = `Визуализатор: ${cur.label} (нажмите для смены)`;
  };
  updateVizBtn();
  el.vizModeCycle?.addEventListener('click', () => {
    const idx = VIZ_CYCLE.findIndex((v) => v.id === state.settings.vizMode);
    const next = VIZ_CYCLE[(idx + 1) % VIZ_CYCLE.length];
    state.settings.vizMode = next.id;
    saveSettings(state.settings);
    updateVizBtn();
    spectrumViz.setMode(next.id);
    showToast(`Визуализатор: ${next.label}`);
  });

  // Player transport
  el.btnPlay.addEventListener('click', () => {
    engine.ensureContext();
    if (!engine.currentTrack) {
      if (state.queue.length > 0) {
        playFromQueue(Math.max(0, state.currentIndex), { crossfade: false });
      } else {
        state.queue = [...getDemoTracks()];
        playFromQueue(0, { crossfade: false });
      }
      return;
    }
    engine.togglePlayPause();
  });

  el.btnNext.addEventListener('click', () => {
    engine.ensureContext();
    playNext({ isAuto: false });
  });
  el.btnPrev.addEventListener('click', () => {
    engine.ensureContext();
    playPrev();
  });

  // Global gesture unlock so a suspended AudioContext resumes on any click or keypress
  const unlockAudio = () => {
    vizLastUserActionAt = Date.now();
    if (engine.ctx && engine.ctx.state === 'suspended') {
      engine.ctx.resume().catch(() => {});
    }
  };
  document.addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
  document.addEventListener('keydown', unlockAudio, { capture: true, passive: true });

  el.btnShuffle.addEventListener('click', () => {
    state.shuffle = !state.shuffle;
    el.btnShuffle.classList.toggle('active', state.shuffle);
    triggerPreloadUpcoming();
  });

  el.btnRepeat.addEventListener('click', () => {
    state.repeat = !state.repeat;
    el.btnRepeat.classList.toggle('active', state.repeat);
  });

  el.npWaveBtn?.addEventListener('click', () => {
    if (engine.currentTrack) startWaveByTrack(engine.currentTrack);
  });

  el.npPlaylistBtn?.addEventListener('click', () => {
    if (engine.currentTrack) openPlaylistPicker(engine.currentTrack);
  });

  el.npLikeBtn.addEventListener('click', () => {
    if (engine.currentTrack) toggleLikeTrack(engine.currentTrack);
  });

  el.volumeRange.addEventListener('input', () => {
    state.settings.volume = Number(el.volumeRange.value);
    engine.setVolume(state.settings.volume);
    saveSettings(state.settings);
  });

  el.seekRange.addEventListener('input', () => {
    state.isSeeking = true;
    const pct = Number(el.seekRange.value) / 10;
    el.seekFill.style.width = `${pct}%`;
    el.timeCurrent.textContent = formatTime((pct / 100) * engine.duration);
  });
  el.seekRange.addEventListener('change', () => {
    engine.seek((Number(el.seekRange.value) / 1000) * engine.duration);
    state.isSeeking = false;
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (state.isLocked) {
      e.preventDefault();
      return;
    }
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const code = e.code;
    if (code === 'Space') {
      e.preventDefault();
      el.btnPlay.click();
    } else if (code === 'KeyN' || (e.shiftKey && code === 'ArrowRight')) {
      e.preventDefault();
      playNext({ isAuto: false });
    } else if (code === 'KeyP' || (e.shiftKey && code === 'ArrowLeft')) {
      e.preventDefault();
      playPrev();
    } else if (code === 'KeyE') {
      e.preventDefault();
      playNext({ isAuto: false, transitionFx: 'echo-out' });
      showToast('Переход: Echo Out');
    } else if (code === 'KeyB') {
      e.preventDefault();
      playNext({ isAuto: false, transitionFx: 'vinyl-brake' });
      showToast('Переход: Vinyl Brake');
    } else if (code === 'KeyC') {
      e.preventDefault();
      engine.triggerHotCue();
    } else if (code === 'KeyL') {
      e.preventDefault();
      engine.setLoopSeconds(engine.loopSeconds === 4 ? 0 : 4);
    } else if (code === 'KeyH') {
      e.preventDefault();
      cueMonitor.togglePlayPause();
    } else if (code === 'Digit1' || code === 'Numpad1') {
      openStudioDrawer('dj');
    } else if (code === 'Digit2' || code === 'Numpad2') {
      openStudioDrawer('banquet');
    } else if (code === 'Digit3' || code === 'Numpad3') {
      openStudioDrawer('cue');
    } else if (code === 'Escape' || e.key === 'Escape') {
      closeShowPopover();
      closeStudioDrawer();
      closePlaylistPicker();
    } else if (code === 'KeyM') {
      e.preventDefault();
      el.btnTalkover?.click();
    } else if (code === 'KeyR' && !e.repeat) {
      e.preventDefault();
      engine.startBeatRoll(0.25);
      el.btnBeatRoll?.classList.add('active');
    } else if (/^F[1-6]$/.test(code) || /^F[1-6]$/.test(e.key)) {
      e.preventDefault();
      const fk = /^F[1-6]$/.test(code) ? code : e.key;
      const idx = parseInt(fk.slice(1), 10) - 1;
      const pad = SOUNDPAD_PADS[idx];
      if (pad) {
        soundboard.trigger(pad.id);
        const btn = el.soundpadGrid?.querySelector(`[data-pad="${pad.id}"]`);
        if (btn) {
          btn.classList.add('hit');
          setTimeout(() => btn.classList.remove('hit'), 160);
        }
      }
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.code === 'KeyR') {
      engine.stopBeatRoll();
      el.btnBeatRoll?.classList.remove('active');
    }
  });

  if (navigator.mediaDevices?.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => refreshAudioOutputs(false));
  }
}

// --- Boot ---
async function boot() {
  syncEngineSettings();
  bindControls();
  bindAuthModal();
  await refreshAudioOutputs(false);

  if (state.settings.masterSinkId && state.settings.masterSinkId !== 'default') {
    engine.setMasterSinkId(state.settings.masterSinkId).catch(() => {});
  }
  if (state.settings.cueSinkId && state.settings.cueSinkId !== 'default') {
    cueMonitor.setSinkId(state.settings.cueSinkId).catch(() => {});
  }

  // Load persisted custom sets (re-hydrating demo track Blob URLs)
  try {
    const setsData = await api.getSets();
    const demoById = new Map(getDemoTracks().map((d) => [d.id, d]));
    if (setsData?.sets?.length) {
      state.sets = setsData.sets.map((s) => ({
        ...s,
        tracks: (s.tracks || []).map((t) =>
          t.isDemo && demoById.has(t.id) ? { ...demoById.get(t.id) } : t
        ),
      }));
      state.activeSetId = setsData.activeSetId || state.sets[0].id;
    }
  } catch {
    // Keep default empty set
  }
  updateNavSetCount();

  // Load persisted track In/Out cue points
  try {
    const cuesData = await api.getCues();
    if (cuesData?.cues && typeof cuesData.cues === 'object') {
      state.trackCues = cuesData.cues;
      engine.setTrackCuesMap(state.trackCues);
    }
  } catch {
    // Keep empty cue map
  }

  try {
    const health = await api.health();
    state.authenticated = Boolean(health.authenticated);
    state.account = health.account || null;
  } catch {
    state.authenticated = false;
    state.account = null;
  }

  updateAccountUI();
  applyQueueDockState();
  applyAutoplayUI();
  restoreQueueState();
  syncGuestModerationSettings();
  api.getFallbackTracks()
    .then((data) => applyFallbackState(data))
    .catch(() => renderFallbackSection());
  api.getKaraokeStatus()
    .then((st) => {
      state.aiKaraokeAvailable = Boolean(st?.available);
      state.aiKaraokeCachedIds = new Set(Array.isArray(st?.cachedIds) ? st.cachedIds : []);
      if (typeof window._refreshAiMinusUI === 'function') window._refreshAiMinusUI();
    })
    .catch(() => {});
  api.getAiConfig()
    .then((cfg) => {
      if (cfg) state.aiConfig = cfg;
    })
    .catch(() => {});
  api.getBranding()
    .then((b) => {
      if (b && typeof window._applyBrandingUI === 'function') window._applyBrandingUI(b, false);
    })
    .catch(() => {});
  api.getHostConfig()
    .then((cfg) => {
      if (el.hostPinInput && cfg?.pin) el.hostPinInput.value = cfg.pin;
      if (el.hostRemoteUrl && cfg?.hostUrl) el.hostRemoteUrl.href = cfg.hostUrl;
    })
    .catch(() => {});
  api.getGuestInfo(state.selectedGuestHost).then((info) => {
    state.guestInfo = info;
    if (!state.selectedGuestHost && info?.lanIps?.[0]?.address) {
      state.selectedGuestHost = info.lanIps[0].address;
    }
    sendVizShowSync();
  }).catch(() => {});
  pollGuestRequests();
  setInterval(pollGuestRequests, 4000);
  await switchView('wave');

  if (!state.authenticated) {
    openAuthModal();
  }
}

boot();
