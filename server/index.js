import express from 'express';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { yandexService } from './yandexService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const ROOT_DIR = path.resolve(__dirname, '..');
const SETS_PATH = path.join(DATA_DIR, 'sets.json');
const BRANDING_PATH = path.join(DATA_DIR, 'branding.json');
const DEFAULT_LOGO_PATH = path.join(PUBLIC_DIR, 'assets', 'default-logo.png');
const DEFAULT_BRANDING = {
  clubName: 'YaCrossfade',
  clubSubtitle: 'DJ & Karaoke Club',
  farewellText: 'Спасибо, что были с нами! До новых встреч ✨',
};
let brandingCache = null;
let brandingLogoVersion = Date.now();
const CUSTOM_LOGO_EXTS = [
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.webp', 'image/webp'],
];

async function findCustomLogoFile() {
  for (const [ext] of CUSTOM_LOGO_EXTS) {
    const rel = `club-logo${ext}`;
    try {
      await fs.access(path.join(DATA_DIR, rel));
      return rel;
    } catch {
      // Try next extension
    }
  }
  return null;
}

async function loadBranding() {
  if (!brandingCache) {
    try {
      const raw = await fs.readFile(BRANDING_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      brandingCache = {
        clubName: String(parsed?.clubName || DEFAULT_BRANDING.clubName).trim().slice(0, 60) || DEFAULT_BRANDING.clubName,
        clubSubtitle: String(parsed?.clubSubtitle || DEFAULT_BRANDING.clubSubtitle).trim().slice(0, 80),
        farewellText: String(parsed?.farewellText || DEFAULT_BRANDING.farewellText).trim().slice(0, 160),
      };
    } catch {
      brandingCache = { ...DEFAULT_BRANDING };
    }
  }
  const customLogo = await findCustomLogoFile();
  return {
    ...brandingCache,
    hasCustomLogo: Boolean(customLogo),
    logoVersion: brandingLogoVersion,
    logoUrl: `/api/branding/logo?v=${brandingLogoVersion}`,
  };
}

async function saveBranding(next) {
  const prev = await loadBranding();
  brandingCache = {
    clubName: String(next?.clubName ?? prev.clubName).trim().slice(0, 60) || DEFAULT_BRANDING.clubName,
    clubSubtitle: String(next?.clubSubtitle ?? prev.clubSubtitle).trim().slice(0, 80),
    farewellText: String(next?.farewellText ?? prev.farewellText).trim().slice(0, 160),
  };
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(BRANDING_PATH, JSON.stringify(brandingCache, null, 2), 'utf8');
  return loadBranding();
}

const AI_PYTHON = path.join(ROOT_DIR, '.venv-ai', 'Scripts', 'python.exe');
const AI_PYTHON_PORTABLE = path.join(ROOT_DIR, 'ai', 'runtime', 'python.exe');
const AI_SCRIPT = path.join(ROOT_DIR, 'ai', 'separate_vocals.py');
const AI_MODEL = path.join(ROOT_DIR, 'ai', 'models', 'UVR-MDX-NET-Inst_HQ_3.onnx');
const KARAOKE_CACHE_DIR = path.join(DATA_DIR, 'karaoke-cache');
const PORT = Number(process.env.PORT) || 3456;
const HOST = '0.0.0.0';

function getLanIPv4List() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const [name, addrs] of Object.entries(nets)) {
    const lname = name.toLowerCase();
    // Skip VPN/virtual interfaces when ordering
    const isVirtual = /xray|tun|tap|vpn|docker|vbox|vmware|wsl|hyper-v/.test(lname);
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
        ips.push({
          address: a.address,
          name,
          preferred: !isVirtual && (a.address.startsWith('192.168.') || a.address.startsWith('10.')),
        });
      }
    }
  }
  ips.sort((a, b) => Number(b.preferred) - Number(a.preferred));
  return ips;
}

function isLoopbackReq(req) {
  const ip = req.socket?.remoteAddress || req.ip || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function requireLocalhost(req, res, next) {
  if (!isLoopbackReq(req)) {
    return res.status(403).json({ error: 'Доступ разрешён только с компьютера диджея' });
  }
  next();
}

// --- Local MDX-Net ONNX Studio Vocal Remover ---
const karaokeJobs = new Map();
let karaokeWorkerChain = Promise.resolve();

function sanitizeKaraokeKey(trackId) {
  const s = String(trackId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return s || null;
}

async function resolveAiPython() {
  for (const candidate of [AI_PYTHON_PORTABLE, AI_PYTHON]) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function isKaraokeAiAvailable() {
  try {
    const py = await resolveAiPython();
    if (!py) return false;
    await Promise.all([
      fs.access(AI_SCRIPT),
      fs.access(AI_MODEL),
    ]);
    return true;
  } catch {
    return false;
  }
}

// Guest requests state & lightweight rate limit
const guestRequests = [];
let guestNowPlaying = null;
let guestAutoDj = false;
let guestBlockExplicit = false;
let guestStopList = [];
const guestRateMap = new Map();

function normalizeStopList(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,\n;]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = String(item || '').trim().toLowerCase().slice(0, 60);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
      if (out.length >= 80) break;
    }
  }
  return out;
}

function getGuestBlockReason(track) {
  if (!track) return null;
  if (guestBlockExplicit && track.explicit) {
    return 'Трек 18+ (Explicit) скрыт правилами мероприятия';
  }
  if (guestStopList.length) {
    const artists = Array.isArray(track.artists)
      ? track.artists.map((a) => a?.name || '').join(' ')
      : '';
    const haystack = `${track.title || ''} ${artists}`.toLowerCase();
    if (guestStopList.some((term) => haystack.includes(term))) {
      return 'Этот трек находится в стоп-листе мероприятия';
    }
  }
  return null;
}

const FALLBACK_DIR = path.join(DATA_DIR, 'fallback');
const FALLBACK_CONFIG_PATH = path.join(DATA_DIR, 'fallback-config.json');
const FALLBACK_MIME = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.webm': 'audio/webm',
};

async function readFallbackConfig() {
  try {
    const raw = await fs.readFile(FALLBACK_CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      folderPath: typeof parsed?.folderPath === 'string' ? parsed.folderPath.trim() : '',
    };
  } catch {
    return { folderPath: '' };
  }
}

async function writeFallbackConfig(folderPath) {
  const data = { folderPath: String(folderPath || '').trim() };
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(FALLBACK_CONFIG_PATH, JSON.stringify(data, null, 2), 'utf8');
  return data;
}

async function scanAudioFilesRecursive(rootDir, maxFiles = 1500, maxDepth = 5) {
  const results = [];
  const walk = async (dir, depth) => {
    if (results.length >= maxFiles || depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!Object.prototype.hasOwnProperty.call(FALLBACK_MIME, ext)) continue;
        try {
          const st = await fs.stat(fullPath);
          const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
          results.push({ relPath, sizeBytes: st.size });
        } catch {
          // Skip unreadable file
        }
      }
    }
  };
  await walk(rootDir, 0);
  return results;
}

function sanitizeFallbackFilename(rawName) {
  let decoded = String(rawName || '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw value if malformed URI encoding
  }
  const base = path.basename(decoded.trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  const ext = path.extname(base).toLowerCase();
  if (!ext || !Object.prototype.hasOwnProperty.call(FALLBACK_MIME, ext)) {
    return null;
  }
  const maxStem = Math.max(1, 120 - ext.length);
  const stem = base.slice(0, base.length - ext.length).trim().slice(0, maxStem).replace(/^\.+/, '') || 'track';
  return `${stem}${ext}`;
}

function parseFallbackTrackMeta(relPath, sizeBytes = 0, source = 'upload') {
  const normalizedRel = String(relPath || '').replace(/\\/g, '/');
  const filename = path.posix.basename(normalizedRel);
  const ext = path.posix.extname(filename).toLowerCase();
  const clean = filename.slice(0, filename.length - ext.length).trim();
  const dashIdx = clean.indexOf(' - ');
  let artist = source === 'folder' ? 'Папка на ПК' : 'Аварийный офлайн-трек';
  let title = clean || filename;
  if (dashIdx > 0) {
    artist = clean.slice(0, dashIdx).trim() || artist;
    title = clean.slice(dashIdx + 3).trim() || clean;
  }
  const subDir = path.posix.dirname(normalizedRel);
  const albumTitle =
    subDir && subDir !== '.'
      ? subDir
      : source === 'folder'
        ? 'Папка страховки (офлайн)'
        : 'Аварийная страховка (офлайн)';
  return {
    id: `fallback:${source}:${normalizedRel}`,
    source,
    relPath: normalizedRel,
    filename,
    sizeBytes,
    title,
    version: '',
    artists: [{ id: null, name: artist }],
    albumTitle,
    coverUri: null,
    durationMs: 0,
    available: true,
    isLocal: true,
    isFallback: true,
    audioUrl: `/api/fallback/file?src=${source}&path=${encodeURIComponent(normalizedRel)}`,
    qualityLabel: `OFFLINE ${ext.slice(1).toUpperCase()}`,
    fade: null,
    r128: null,
    liked: false,
  };
}

async function listFallbackTracks() {
  let entries;
  try {
    entries = await fs.readdir(FALLBACK_DIR);
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const tracks = [];
  for (const name of entries) {
    const ext = path.extname(name).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(FALLBACK_MIME, ext)) continue;
    try {
      const fullPath = path.join(FALLBACK_DIR, name);
      const st = await fs.stat(fullPath);
      if (st.isFile()) {
        tracks.push(parseFallbackTrackMeta(name, st.size, 'upload'));
      }
    } catch {
      // Skip unreadable file
    }
  }
  tracks.sort((a, b) => a.filename.localeCompare(b.filename, 'ru'));
  return tracks;
}

async function listFallbackState() {
  const cfg = await readFallbackConfig();
  let folderValid = false;
  let folderTracks = [];
  if (cfg.folderPath) {
    try {
      const st = await fs.stat(cfg.folderPath);
      if (st.isDirectory()) {
        folderValid = true;
        const scanned = await scanAudioFilesRecursive(cfg.folderPath);
        folderTracks = scanned.map((f) => parseFallbackTrackMeta(f.relPath, f.sizeBytes, 'folder'));
      }
    } catch {
      folderValid = false;
    }
  }
  const uploadTracks = await listFallbackTracks();
  return {
    folderPath: cfg.folderPath,
    folderValid,
    tracks: [...folderTracks, ...uploadTracks],
  };
}

function openNativeFolderDialog(initialPath = '') {
  return new Promise((resolve, reject) => {
    const escapedInitial = String(initialPath || '').replace(/'/g, "''");
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$dlg.Description = 'Выберите папку с резервной музыкой (YaCrossfade)'",
      '$dlg.ShowNewFolderButton = $false',
      escapedInitial ? `if (Test-Path -LiteralPath '${escapedInitial}') { $dlg.SelectedPath = '${escapedInitial}' }` : '',
      '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Width = 1; Height = 1; StartPosition = "CenterScreen" }',
      '$result = $dlg.ShowDialog($owner)',
      '$owner.Dispose()',
      'if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($dlg.SelectedPath) }',
    ]
      .filter(Boolean)
      .join('; ');

    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      { encoding: 'utf8', timeout: 120_000, windowsHide: true },
      (err, stdout) => {
        if (err) return reject(err);
        resolve(String(stdout || '').trim());
      }
    );
  });
}

function checkGuestRate(req, maxPerMin = 20) {
  const ip = req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const rec = guestRateMap.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (now > rec.resetAt) {
    rec.count = 0;
    rec.resetAt = now + 60_000;
  }
  rec.count++;
  guestRateMap.set(ip, rec);
  return rec.count <= maxPerMin;
}

const DEFAULT_SETS_DATA = {
  activeSetId: 'default',
  sets: [{ id: 'default', name: 'Мой сет', tracks: [] }],
};

async function readSetsFromDisk() {
  try {
    const raw = await fs.readFile(SETS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.sets) || parsed.sets.length === 0) {
      return structuredClone(DEFAULT_SETS_DATA);
    }
    const sets = parsed.sets
      .filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string')
      .map((s) => ({
        id: s.id,
        name: s.name.trim() || 'Сет',
        tracks: Array.isArray(s.tracks) ? s.tracks : [],
      }));
    if (!sets.length) return structuredClone(DEFAULT_SETS_DATA);
    const activeSetId = sets.some((s) => s.id === parsed.activeSetId) ? parsed.activeSetId : sets[0].id;
    return { activeSetId, sets };
  } catch {
    return structuredClone(DEFAULT_SETS_DATA);
  }
}

async function writeSetsToDisk(payload) {
  const incomingSets = Array.isArray(payload?.sets) ? payload.sets : [];
  const cleanedSets = incomingSets
    .filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string')
    .map((s) => ({
      id: s.id,
      name: s.name.trim().slice(0, 60) || 'Сет',
      tracks: (Array.isArray(s.tracks) ? s.tracks : [])
        .filter((t) => t && t.id != null && !t.isLocal)
        .map((t) => {
          const copy = { ...t };
          // Ephemeral blob URLs cannot persist across reloads
          if (typeof copy.audioUrl === 'string' && copy.audioUrl.startsWith('blob:')) {
            delete copy.audioUrl;
          }
          return copy;
        }),
    }));

  const finalSets = cleanedSets.length ? cleanedSets : structuredClone(DEFAULT_SETS_DATA.sets);
  const activeSetId = finalSets.some((s) => s.id === payload?.activeSetId)
    ? payload.activeSetId
    : finalSets[0].id;

  const data = { activeSetId, sets: finalSets };
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(SETS_PATH, JSON.stringify(data, null, 2), 'utf8');
  return data;
}

const CUES_PATH = path.join(DATA_DIR, 'cues.json');

async function readCuesFromDisk() {
  try {
    const raw = await fs.readFile(CUES_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.cues === 'object' && parsed.cues !== null
      ? { cues: parsed.cues }
      : { cues: {} };
  } catch {
    return { cues: {} };
  }
}

async function writeCueToDisk(trackId, input) {
  const id = String(trackId || '').trim();
  if (!id || id.length > 120) {
    const err = new Error('Неверный trackId');
    err.status = 400;
    throw err;
  }
  const data = await readCuesFromDisk();
  const prev = data.cues[id] || { inSec: null, outSec: null, bpm: null, lufs: null, danceability: null };
  const inVal =
    input && 'inSec' in input
      ? typeof input.inSec === 'number' && Number.isFinite(input.inSec) && input.inSec >= 0
        ? Math.round(input.inSec * 10) / 10
        : null
      : prev.inSec ?? null;
  const outVal =
    input && 'outSec' in input
      ? typeof input.outSec === 'number' && Number.isFinite(input.outSec) && input.outSec >= 0
        ? Math.round(input.outSec * 10) / 10
        : null
      : prev.outSec ?? null;
  const bpmVal =
    input && 'bpm' in input
      ? typeof input.bpm === 'number' && Number.isFinite(input.bpm) && input.bpm >= 50 && input.bpm <= 220
        ? Math.round(input.bpm)
        : null
      : prev.bpm ?? null;
  const lufsVal =
    input && 'lufs' in input
      ? typeof input.lufs === 'number' && Number.isFinite(input.lufs) && input.lufs >= -40 && input.lufs <= 0
        ? Math.round(input.lufs * 10) / 10
        : null
      : prev.lufs ?? null;
  const danceVal =
    input && 'danceability' in input
      ? typeof input.danceability === 'number' && Number.isFinite(input.danceability) && input.danceability >= 0 && input.danceability <= 1
        ? Math.round(input.danceability * 100) / 100
        : null
      : prev.danceability ?? null;

  if (inVal === null && outVal === null && bpmVal === null && lufsVal === null && danceVal === null) {
    delete data.cues[id];
  } else {
    data.cues[id] = {
      inSec: inVal,
      outSec: outVal,
      bpm: bpmVal,
      lufs: lufsVal,
      danceability: danceVal,
    };
  }

  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(CUES_PATH, JSON.stringify(data, null, 2), 'utf8');
  return { trackId: id, cue: data.cues[id] || null };
}

const ALLOWED_COVER_HOSTS = new Set([
  'avatars.yandex.net',
  'avatars.mds.yandex.net',
]);

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '6mb' }));

// Static frontend files
app.use(express.static(PUBLIC_DIR));

function requireAuth(req, res, next) {
  if (!isLoopbackReq(req)) {
    return res.status(403).json({ error: 'Доступ разрешён только с компьютера диджея' });
  }
  if (!yandexService.isAuthenticated()) {
    return res.status(401).json({ error: 'Требуется авторизация в Яндекс Музыке' });
  }
  next();
}

// Health & Auth endpoints (localhost-only for security)
app.get('/api/health', requireLocalhost, (req, res) => {
  res.json({
    ok: true,
    authenticated: yandexService.isAuthenticated(),
    account: yandexService.getAccountInfo(),
  });
});

// Venue Branding API (safe for LAN guests to read logo & name)
app.get('/api/branding', async (req, res, next) => {
  try {
    res.json(await loadBranding());
  } catch (err) {
    next(err);
  }
});

app.get('/api/branding/logo', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-cache');
    const customRel = await findCustomLogoFile();
    if (customRel) {
      return res.sendFile(customRel, { root: DATA_DIR, dotfiles: 'allow' });
    }
    try {
      await fs.access(DEFAULT_LOGO_PATH);
      return res.sendFile(path.join('assets', 'default-logo.png'), { root: PUBLIC_DIR, dotfiles: 'allow' });
    } catch {
      return res.status(404).end();
    }
  } catch (err) {
    next(err);
  }
});

app.put('/api/branding', requireLocalhost, async (req, res, next) => {
  try {
    const saved = await saveBranding(req.body || {});
    res.json(saved);
  } catch (err) {
    next(err);
  }
});

app.post('/api/branding/logo', requireLocalhost, async (req, res, next) => {
  try {
    const dataUrl = String(req.body?.dataUrl || '');
    const m = dataUrl.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/);
    if (!m) {
      return res.status(400).json({ error: 'Поддерживаются только изображения PNG, JPEG или WebP' });
    }
    const mimeExt = m[1] === 'jpeg' ? '.jpg' : `.${m[1]}`;
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (!buf.length || buf.length > 4 * 1024 * 1024) {
      return res.status(400).json({ error: 'Размер логотипа должен быть не более 4 МБ' });
    }
    await fs.mkdir(DATA_DIR, { recursive: true });
    for (const [ext] of CUSTOM_LOGO_EXTS) {
      try {
        await fs.unlink(path.join(DATA_DIR, `club-logo${ext}`));
      } catch {
        // Ignore missing old variant
      }
    }
    await fs.writeFile(path.join(DATA_DIR, `club-logo${mimeExt}`), buf);
    brandingLogoVersion = Date.now();
    res.json(await loadBranding());
  } catch (err) {
    next(err);
  }
});

app.delete('/api/branding/logo', requireLocalhost, async (req, res, next) => {
  try {
    for (const [ext] of CUSTOM_LOGO_EXTS) {
      try {
        await fs.unlink(path.join(DATA_DIR, `club-logo${ext}`));
      } catch {
        // Ignore missing file
      }
    }
    brandingLogoVersion = Date.now();
    res.json(await loadBranding());
  } catch (err) {
    next(err);
  }
});

// Guest Wi-Fi QR Ordering API (safe for LAN guests)
app.get('/api/guest/info', async (req, res) => {
  const branding = await loadBranding();
  const lanIps = getLanIPv4List();
  const hostOverride = String(req.query.host || '').trim();
  const allowedHosts = new Set(lanIps.map((x) => x.address));
  const chosenIp = allowedHosts.has(hostOverride)
    ? hostOverride
    : lanIps[0]?.address || '127.0.0.1';
  const guestUrl = `http://${chosenIp}:${PORT}/guest.html`;

  res.json({
    clubName: branding.clubName,
    clubSubtitle: branding.clubSubtitle,
    logoUrl: branding.logoUrl,
    nowPlaying: guestNowPlaying,
    autoDj: guestAutoDj,
    blockExplicit: guestBlockExplicit,
    stopListCount: guestStopList.length,
    activeBattle: serializeBattle(activeBattle),
    guestUrl,
    lanIps,
    recentRequests: guestRequests.slice(0, 12).map((r) => ({
      id: r.id,
      title: r.track?.title || '',
      artist: (r.track?.artists || []).map((a) => a.name).join(', '),
      guestName: r.guestName,
      tableNumber: r.tableNumber,
      karaoke: Boolean(r.karaoke),
      status: r.status,
      createdAt: r.createdAt,
    })),
  });
});

app.get('/api/guest/qr', async (req, res, next) => {
  try {
    const lanIps = getLanIPv4List();
    const hostOverride = String(req.query.host || '').trim();
    const allowedHosts = new Set(lanIps.map((x) => x.address));
    const chosenIp = allowedHosts.has(hostOverride)
      ? hostOverride
      : lanIps[0]?.address || '127.0.0.1';
    const guestUrl = `http://${chosenIp}:${PORT}/guest.html`;
    const svg = await QRCode.toString(guestUrl, {
      type: 'svg',
      margin: 1,
      width: 240,
      color: { dark: '#111216', light: '#ffffff' },
    });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(svg);
  } catch (err) {
    next(err);
  }
});

app.get('/api/guest/search', async (req, res, next) => {
  try {
    if (!checkGuestRate(req, 25)) {
      return res.status(429).json({ error: 'Слишком частые запросы, подождите секунду' });
    }
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (!q) return res.json({ tracks: [] });
    if (!yandexService.isAuthenticated()) {
      return res.json({ tracks: [] });
    }
    const data = await yandexService.search(q, 'track', 0);
    const karaokeOnly = req.query.karaoke === '1';
    res.json({
      tracks: (data.tracks || [])
        .filter((t) => !getGuestBlockReason(t))
        .filter((t) => !karaokeOnly || t.hasLyrics || t.hasSyncLyrics)
        .slice(0, 12)
        .map((t) => ({
          id: t.id,
          albumId: t.albumId,
          title: t.title,
          version: t.version,
          artists: t.artists,
          albumTitle: t.albumTitle,
          coverUri: t.coverUri,
          durationMs: t.durationMs,
          explicit: Boolean(t.explicit),
          hasLyrics: Boolean(t.hasLyrics),
          hasSyncLyrics: Boolean(t.hasSyncLyrics),
          fade: t.fade,
          r128: t.r128,
        })),
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/guest/requests', (req, res) => {
  if (!checkGuestRate(req, 12)) {
    return res.status(429).json({ error: 'Подождите немного перед следующей заявкой' });
  }
  const { track, guestName, tableNumber, message, karaoke } = req.body || {};
  if (!track || !track.id || !track.title) {
    return res.status(400).json({ error: 'Выберите трек из списка' });
  }
  const blockReason = getGuestBlockReason(track);
  if (blockReason) {
    return res.status(400).json({ error: blockReason });
  }
  const item = {
    id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    karaoke: Boolean(karaoke),
    track: {
      id: String(track.id),
      albumId: track.albumId ? String(track.albumId) : null,
      title: String(track.title).slice(0, 120),
      version: String(track.version || '').slice(0, 60),
      artists: Array.isArray(track.artists) ? track.artists.slice(0, 5) : [],
      albumTitle: String(track.albumTitle || '').slice(0, 100),
      coverUri: track.coverUri ? String(track.coverUri) : null,
      durationMs: Number(track.durationMs) || 0,
      explicit: Boolean(track.explicit),
      hasLyrics: Boolean(track.hasLyrics),
      hasSyncLyrics: Boolean(track.hasSyncLyrics),
      fade: track.fade || null,
      r128: track.r128 || null,
      available: true,
    },
    guestName: String(guestName || 'Гость').trim().slice(0, 40) || 'Гость',
    tableNumber: String(tableNumber || '').trim().slice(0, 16),
    message: String(message || '').trim().slice(0, 140),
    createdAt: new Date().toISOString(),
    status: 'pending',
  };
  guestRequests.unshift(item);
  while (guestRequests.length > 50) guestRequests.pop();
  res.json({ ok: true, request: item });
});

// DJ-only guest queue management (localhost-only)
app.get('/api/guest/requests', requireLocalhost, (req, res) => {
  res.json({ requests: guestRequests });
});

app.patch('/api/guest/requests/:id', requireLocalhost, (req, res) => {
  const { status } = req.body || {};
  const allowed = new Set(['pending', 'accepted', 'played', 'dismissed']);
  const item = guestRequests.find((r) => r.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Заявка не найдена' });
  if (allowed.has(status)) item.status = status;
  res.json({ ok: true, request: item });
});

app.delete('/api/guest/requests', requireLocalhost, (req, res) => {
  guestRequests.length = 0;
  guestGreetings.length = 0;
  activeBattle = null;
  res.json({ ok: true });
});

// --- Host Phone Remote (PIN-protected) & Guest Interactive Suite ---
const HOST_CONFIG_PATH = path.join(DATA_DIR, 'host-config.json');
const hostCommandQueue = [];
let hostLiveState = {
  talkover: false,
  standby: false,
  playing: false,
  nowPlaying: null,
};

const ALLOWED_REACTIONS = new Set(['🔥', '👏', '❤️', '🎉']);
const ALLOWED_HOST_CMDS = new Set([
  'soundpad',
  'talkover',
  'next',
  'playpause',
  'standby',
  'banner',
  'hide-banner',
]);

let guestReactionsQueue = [];
const guestGreetings = [];
let activeBattle = null;

async function readHostConfig() {
  try {
    const raw = await fs.readFile(HOST_CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const pin = typeof parsed?.pin === 'string' && parsed.pin.trim().length >= 4 ? parsed.pin.trim() : '2026';
    return { pin };
  } catch {
    return { pin: '2026' };
  }
}

async function writeHostConfig(pin) {
  const clean = String(pin || '').trim().slice(0, 12);
  if (clean.length < 4) {
    const err = new Error('PIN-код должен быть от 4 до 12 символов');
    err.status = 400;
    throw err;
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(HOST_CONFIG_PATH, JSON.stringify({ pin: clean }, null, 2), 'utf8');
  return { pin: clean };
}

function serializeBattle(battle) {
  if (!battle) return null;
  const remainingSec = Math.max(0, Math.ceil((battle.endsAt - Date.now()) / 1000));
  const totalVotes = battle.options.reduce((sum, o) => sum + (o.votes || 0), 0);
  return {
    id: battle.id,
    title: battle.title,
    endsAt: battle.endsAt,
    remainingSec,
    totalVotes,
    options: battle.options.map((o) => ({
      id: o.id,
      title: o.title,
      artist: o.artist,
      coverUri: o.coverUri || null,
      votes: o.votes || 0,
      pct: totalVotes > 0 ? Math.round(((o.votes || 0) / totalVotes) * 100) : 0,
      track: o.track,
    })),
  };
}

app.get('/api/host/config', requireLocalhost, async (req, res, next) => {
  try {
    const cfg = await readHostConfig();
    const lanIps = getLanIPv4List();
    const chosenIp = lanIps[0]?.address || '127.0.0.1';
    res.json({
      pin: cfg.pin,
      hostUrl: `http://${chosenIp}:${PORT}/host.html`,
      lanIps,
    });
  } catch (err) {
    next(err);
  }
});

app.put('/api/host/config', requireLocalhost, async (req, res, next) => {
  try {
    const saved = await writeHostConfig(req.body?.pin);
    res.json({ ok: true, pin: saved.pin });
  } catch (err) {
    next(err);
  }
});

app.get('/api/host/qr', requireLocalhost, async (req, res, next) => {
  try {
    const lanIps = getLanIPv4List();
    const hostOverride = String(req.query.host || '').trim();
    const allowedHosts = new Set(lanIps.map((x) => x.address));
    const chosenIp = allowedHosts.has(hostOverride)
      ? hostOverride
      : lanIps[0]?.address || '127.0.0.1';
    const hostUrl = `http://${chosenIp}:${PORT}/host.html`;
    const svg = await QRCode.toString(hostUrl, {
      type: 'svg',
      margin: 1,
      width: 220,
      color: { dark: '#111216', light: '#ffffff' },
    });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(svg);
  } catch (err) {
    next(err);
  }
});

app.post('/api/host/auth', async (req, res) => {
  if (!checkGuestRate(req, 20)) {
    return res.status(429).json({ error: 'Слишком много попыток, подождите минуту' });
  }
  const cfg = await readHostConfig();
  const given = String(req.body?.pin || '').trim();
  if (!given || given !== cfg.pin) {
    return res.status(401).json({ error: 'Неверный PIN-код' });
  }
  res.json({ ok: true });
});

app.get('/api/host/status', async (req, res) => {
  if (!checkGuestRate(req, 60)) {
    return res.status(429).json({ error: 'Слишком частые запросы' });
  }
  const cfg = await readHostConfig();
  const given = String(req.query.pin || req.headers['x-host-pin'] || '').trim();
  if (!given || given !== cfg.pin) {
    return res.status(401).json({ error: 'Неверный PIN-код' });
  }
  res.json({ ok: true, ...hostLiveState });
});

app.post('/api/host/command', async (req, res) => {
  if (!checkGuestRate(req, 60)) {
    return res.status(429).json({ error: 'Слишком частые команды' });
  }
  const cfg = await readHostConfig();
  const given = String(req.body?.pin || req.headers['x-host-pin'] || '').trim();
  if (!given || given !== cfg.pin) {
    return res.status(401).json({ error: 'Неверный PIN-код' });
  }
  const type = String(req.body?.type || '').trim();
  if (!ALLOWED_HOST_CMDS.has(type)) {
    return res.status(400).json({ error: 'Неизвестная команда' });
  }
  const payload = req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {};
  hostCommandQueue.push({
    id: `hcmd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type,
    payload,
    createdAt: Date.now(),
  });
  while (hostCommandQueue.length > 30) hostCommandQueue.shift();
  res.json({ ok: true });
});

app.get('/api/host/commands', requireLocalhost, (req, res) => {
  const commands = hostCommandQueue.splice(0, hostCommandQueue.length);
  res.json({ commands });
});

app.post('/api/host/state', requireLocalhost, (req, res) => {
  const b = req.body || {};
  hostLiveState = {
    talkover: Boolean(b.talkover),
    standby: Boolean(b.standby),
    playing: Boolean(b.playing),
    nowPlaying: b.nowPlaying && b.nowPlaying.title
      ? {
          title: String(b.nowPlaying.title).slice(0, 120),
          artist: String(b.nowPlaying.artist || '').slice(0, 120),
        }
      : null,
  };
  res.json({ ok: true });
});

// Guest Reactions, Greetings & Live Track Battle
app.post('/api/guest/react', (req, res) => {
  if (!checkGuestRate(req, 45)) {
    return res.status(429).json({ error: 'Слишком часто!' });
  }
  const emoji = String(req.body?.emoji || '').trim();
  if (!ALLOWED_REACTIONS.has(emoji)) {
    return res.status(400).json({ error: 'Недопустимая реакция' });
  }
  guestReactionsQueue.push(emoji);
  while (guestReactionsQueue.length > 40) guestReactionsQueue.shift();
  res.json({ ok: true });
});

app.post('/api/guest/greetings', (req, res) => {
  if (!checkGuestRate(req, 8)) {
    return res.status(429).json({ error: 'Подождите немного перед следующим поздравлением' });
  }
  const text = String(req.body?.text || '').trim().slice(0, 180);
  if (!text) {
    return res.status(400).json({ error: 'Напишите текст поздравления' });
  }
  const item = {
    id: `greet-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    guestName: String(req.body?.guestName || 'Гость').trim().slice(0, 40) || 'Гость',
    tableNumber: String(req.body?.tableNumber || '').trim().slice(0, 16),
    text,
    createdAt: new Date().toISOString(),
    status: 'pending',
  };
  guestGreetings.unshift(item);
  while (guestGreetings.length > 30) guestGreetings.pop();
  res.json({ ok: true, greeting: item });
});

app.patch('/api/guest/greetings/:id', requireLocalhost, (req, res) => {
  const item = guestGreetings.find((g) => g.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Поздравление не найдено' });
  const allowed = new Set(['pending', 'shown', 'dismissed']);
  if (allowed.has(req.body?.status)) item.status = req.body.status;
  res.json({ ok: true, greeting: item });
});

app.delete('/api/guest/greetings', requireLocalhost, (req, res) => {
  guestGreetings.length = 0;
  res.json({ ok: true });
});

app.post('/api/battle/start', requireLocalhost, (req, res) => {
  const rawOptions = Array.isArray(req.body?.options) ? req.body.options.slice(0, 3) : [];
  const validOpts = rawOptions.filter((t) => t && t.id && t.title);
  if (validOpts.length < 2) {
    return res.status(400).json({ error: 'Нужно минимум 2 трека для баттла' });
  }
  const durationSec = Math.max(15, Math.min(180, Number(req.body?.durationSec) || 45));
  activeBattle = {
    id: `battle-${Date.now()}`,
    title: String(req.body?.title || 'Баттл за следующий трек').slice(0, 80),
    endsAt: Date.now() + durationSec * 1000,
    voters: new Set(),
    options: validOpts.map((t, i) => ({
      id: `opt-${i + 1}`,
      title: String(t.title).slice(0, 100),
      artist: Array.isArray(t.artists) ? t.artists.map((a) => a?.name || '').filter(Boolean).join(', ') : '',
      coverUri: t.coverUri || null,
      votes: 0,
      track: t,
    })),
  };
  res.json({ ok: true, battle: serializeBattle(activeBattle) });
});

app.post('/api/battle/stop', requireLocalhost, (req, res) => {
  activeBattle = null;
  res.json({ ok: true });
});

app.post('/api/guest/battle/vote', (req, res) => {
  if (!checkGuestRate(req, 20)) {
    return res.status(429).json({ error: 'Слишком частые запросы' });
  }
  if (!activeBattle || Date.now() >= activeBattle.endsAt) {
    return res.status(400).json({ error: 'Голосование уже завершено' });
  }
  const { battleId, optionId, voterId } = req.body || {};
  if (battleId && battleId !== activeBattle.id) {
    return res.status(400).json({ error: 'Этот баттл уже завершился' });
  }
  const key = String(voterId || req.socket?.remoteAddress || 'anon').slice(0, 64);
  if (activeBattle.voters.has(key)) {
    return res.status(409).json({ error: 'Вы уже проголосовали в этом баттле', battle: serializeBattle(activeBattle) });
  }
  const opt = activeBattle.options.find((o) => o.id === optionId);
  if (!opt) {
    return res.status(400).json({ error: 'Вариант не найден' });
  }
  activeBattle.voters.add(key);
  opt.votes++;
  res.json({ ok: true, battle: serializeBattle(activeBattle) });
});

app.get('/api/guest/interactive', requireLocalhost, (req, res) => {
  const reactions = guestReactionsQueue.splice(0, guestReactionsQueue.length);
  res.json({
    reactions,
    greetings: guestGreetings,
    battle: serializeBattle(activeBattle),
  });
});

// --- Stage 4: Sber GigaChat AI Studio & GigaChat OAuth2 API ---
const AI_CONFIG_PATH = path.join(DATA_DIR, 'ai-config.json');
const OAUTH_MODELS = new Set([
  'GigaChat-2',
  'GigaChat-2-Pro',
  'GigaChat-2-Max',
  'GigaChat-3-Ultra',
  'GigaChat',
]);
const AISTUDIO_MODELS = new Set([
  'GigaChat-4-37B-A4B',
  'GigaChat-4-708B-A41B',
  'GigaChat-3.5-Omni-435B-A28B',
]);
const ALLOWED_SCOPES = new Set(['GIGACHAT_API_PERS', 'GIGACHAT_API_B2B', 'GIGACHAT_API_CORP']);
let gigachatTokenCache = { token: '', expiresAt: 0, keyHash: '' };

function defaultModelForProvider(provider) {
  return provider === 'aistudio' ? 'GigaChat-4-37B-A4B' : 'GigaChat-2';
}

function normalizeModelForProvider(provider, model) {
  if (provider === 'aistudio') {
    return AISTUDIO_MODELS.has(model) ? model : 'GigaChat-4-37B-A4B';
  }
  return OAUTH_MODELS.has(model) ? model : 'GigaChat-2';
}

async function readAiConfig() {
  try {
    const raw = await fs.readFile(AI_CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const provider = parsed?.provider === 'aistudio' ? 'aistudio' : 'gigachat-oauth';
    const scope = ALLOWED_SCOPES.has(parsed?.scope) ? parsed.scope : 'GIGACHAT_API_PERS';
    const apiKey = typeof parsed?.apiKey === 'string' ? parsed.apiKey.trim() : '';
    const model = normalizeModelForProvider(provider, parsed?.model);
    return { provider, scope, apiKey, model };
  } catch {
    return {
      provider: 'gigachat-oauth',
      scope: 'GIGACHAT_API_PERS',
      apiKey: '',
      model: 'GigaChat-2',
    };
  }
}

async function writeAiConfig({ provider, scope, apiKey, model }) {
  const prev = await readAiConfig();
  const nextProvider = provider === 'aistudio' || provider === 'gigachat-oauth' ? provider : prev.provider;
  const nextScope = ALLOWED_SCOPES.has(scope) ? scope : prev.scope;
  const nextKey = apiKey === undefined ? prev.apiKey : String(apiKey || '').trim();
  const nextModel = normalizeModelForProvider(nextProvider, model || prev.model);
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(
    AI_CONFIG_PATH,
    JSON.stringify({ provider: nextProvider, scope: nextScope, apiKey: nextKey, model: nextModel }, null, 2),
    'utf8'
  );
  if (apiKey !== undefined || nextScope !== prev.scope || nextProvider !== prev.provider) {
    gigachatTokenCache = { token: '', expiresAt: 0, keyHash: '' };
  }
  return { provider: nextProvider, scope: nextScope, apiKey: nextKey, model: nextModel };
}

function httpsRequestRaw(url, { method = 'POST', headers = {}, body = '', timeout = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method,
        rejectUnauthorized: false,
        timeout,
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = JSON.parse(raw);
          } catch {
            // Keep null
          }
          resolve({ statusCode: res.statusCode || 500, raw, parsed });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      const err = new Error('Таймаут ответа от сервера Сбер GigaChat');
      err.status = 504;
      reject(err);
    });
    req.on('error', (e) => {
      const err = new Error(`Ошибка соединения со Сбер GigaChat: ${e.message}`);
      err.status = 502;
      reject(err);
    });
    if (body) req.write(body);
    req.end();
  });
}

async function getGigaChatAccessToken(authKey, scope = 'GIGACHAT_API_PERS') {
  const cleanKey = String(authKey || '').replace(/^Basic\s+/i, '').trim();
  const keyHash = crypto.createHash('sha256').update(`${cleanKey}|${scope}`).digest('hex');
  if (
    gigachatTokenCache.token &&
    gigachatTokenCache.keyHash === keyHash &&
    Date.now() < gigachatTokenCache.expiresAt - 60_000
  ) {
    return gigachatTokenCache.token;
  }

  const body = `scope=${encodeURIComponent(scope)}`;
  const res = await httpsRequestRaw('https://ngw.devices.sberbank.ru:9443/api/v2/oauth', {
    method: 'POST',
    timeout: 25_000,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      RqUID: crypto.randomUUID(),
      Authorization: `Basic ${cleanKey}`,
    },
    body,
  });

  if (res.statusCode >= 400 || !res.parsed?.access_token) {
    const msg = res.parsed?.message || res.parsed?.error_description || `HTTP ${res.statusCode}`;
    const err = new Error(`Не удалось получить Access token GigaChat (${msg}). Проверьте Authorization key и Scope.`);
    err.status = 502;
    throw err;
  }

  const expiresAt = Number(res.parsed.expires_at) || Date.now() + 25 * 60_000;
  gigachatTokenCache = {
    token: String(res.parsed.access_token),
    expiresAt,
    keyHash,
  };
  return gigachatTokenCache.token;
}

async function callSberGigaChat(systemPrompt, userPrompt, { maxTokens = 950, temperature = 0.55 } = {}) {
  const cfg = await readAiConfig();
  if (!cfg.apiKey) {
    const err = new Error('Не задан ключ Сбер GigaChat (укажите его во вкладке «ИИ-Диджей»)');
    err.status = 400;
    throw err;
  }

  let endpoint = 'https://api.giga.chat/v1/chat/completions';
  let bearer = cfg.apiKey;
  if (cfg.provider === 'gigachat-oauth') {
    bearer = await getGigaChatAccessToken(cfg.apiKey, cfg.scope);
    endpoint = 'https://api.giga.chat/v1/chat/completions';
  } else {
    endpoint = 'https://api.aistudio.giga.chat/v1/chat/completions';
    bearer = cfg.apiKey.replace(/^Bearer\s+/i, '').trim();
  }

  const payload = JSON.stringify({
    model: normalizeModelForProvider(cfg.provider, cfg.model),
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    max_tokens: maxTokens,
    temperature,
  });

  const res = await httpsRequestRaw(endpoint, {
    method: 'POST',
    timeout: 45_000,
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: payload,
  });

  if (res.statusCode >= 400) {
    const msg = res.parsed?.error?.message || res.parsed?.message || `HTTP ${res.statusCode}`;
    const err = new Error(`Сбер GigaChat не ответил: ${msg}`);
    err.status = 502;
    throw err;
  }
  const content = res.parsed?.choices?.[0]?.message?.content;
  if (!content) {
    const err = new Error('Пустой ответ от Сбер GigaChat');
    err.status = 502;
    throw err;
  }
  return String(content).trim();
}

app.get('/api/ai/config', requireLocalhost, async (req, res) => {
  const cfg = await readAiConfig();
  res.json({
    provider: cfg.provider,
    scope: cfg.scope,
    configured: Boolean(cfg.apiKey),
    maskedKey: cfg.apiKey ? `••••${cfg.apiKey.slice(-4)}` : '',
    model: cfg.model,
  });
});

app.put('/api/ai/config', requireLocalhost, async (req, res, next) => {
  try {
    const clearKey = Boolean(req.body?.clearKey);
    const hasKey = typeof req.body?.apiKey === 'string' && req.body.apiKey.trim().length > 0;
    const saved = await writeAiConfig({
      provider: req.body?.provider,
      scope: req.body?.scope,
      apiKey: clearKey ? '' : hasKey ? req.body.apiKey.trim() : undefined,
      model: req.body?.model,
    });
    res.json({
      ok: true,
      provider: saved.provider,
      scope: saved.scope,
      configured: Boolean(saved.apiKey),
      maskedKey: saved.apiKey ? `••••${saved.apiKey.slice(-4)}` : '',
      model: saved.model,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/ai/playlist', requireAuth, async (req, res, next) => {
  try {
    const prompt = String(req.body?.prompt || '').trim().slice(0, 300);
    if (!prompt) return res.status(400).json({ error: 'Опишите настроение или сценарий подборки' });
    const count = Math.max(5, Math.min(25, Number(req.body?.count) || 12));
    const karaokeOnly = Boolean(req.body?.karaokeOnly);

    const branding = await loadBranding();
    const sys =
      `Ты опытный банкетный диджей клуба «${branding.clubName}». Отвечай СТРОГО чистым JSON-массивом объектов вида [{"artist":"Исполнитель","title":"Название"}] без markdown и пояснений. Предлагай только реальные, популярные, существующие в Яндекс Музыке песни.`;
    const usr = `Подбери ровно ${count} песен для банкета по запросу: «${prompt}».${karaokeOnly ? ' Выбирай известные хиты, которые любят петь хором в караоке.' : ''} Верни только JSON-массив.`;

    const rawText = await callSberGigaChat(sys, usr, { maxTokens: 1200, temperature: 0.65 });
    const jsonMatch = rawText.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
      return res.status(502).json({ error: 'ИИ вернул неожиданный формат. Попробуйте ещё раз.' });
    }
    let items = [];
    try {
      items = JSON.parse(jsonMatch[0]);
    } catch {
      return res.status(502).json({ error: 'Не удалось разобрать список песен от ИИ' });
    }
    const cleanItems = (Array.isArray(items) ? items : [])
      .filter((x) => x && (x.title || x.artist))
      .slice(0, count);

    const foundTracks = [];
    const seenIds = new Set();
    for (let i = 0; i < cleanItems.length; i += 4) {
      const batch = cleanItems.slice(i, i + 4);
      const results = await Promise.all(
        batch.map(async (it) => {
          const q = `${String(it.artist || '').trim()} ${String(it.title || '').trim()}`.trim();
          if (!q) return null;
          try {
            const sr = await yandexService.search(q, 'track', 0);
            const list = sr.tracks || [];
            if (!list.length) return null;
            if (karaokeOnly) {
              const withLyr = list.find((t) => t.hasSyncLyrics) || list.find((t) => t.hasLyrics);
              if (withLyr) return withLyr;
            }
            return list[0];
          } catch {
            return null;
          }
        })
      );
      for (const tr of results) {
        if (tr?.id && !seenIds.has(tr.id)) {
          seenIds.add(tr.id);
          foundTracks.push(tr);
        }
      }
    }

    res.json({
      ok: true,
      tracks: foundTracks,
      requestedCount: cleanItems.length,
      foundCount: foundTracks.length,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/ai/toast', requireLocalhost, async (req, res, next) => {
  try {
    const occasion = String(req.body?.occasion || 'Банкет').trim().slice(0, 100);
    const recipient = String(req.body?.recipient || '').trim().slice(0, 80);
    const style = String(req.body?.style || 'Весёлый').trim().slice(0, 40);

    const branding = await loadBranding();
    const sys =
      `Ты харизматичный ведущий банкетного клуба «${branding.clubName}». Верни СТРОГО валидный JSON-объект {"banner":"короткая фраза до 75 символов с 1 эмодзи для экрана","toast":"красивый тост 3-4 предложения для микрофона"}. Без markdown и лишнего текста.`;
    const usr = `Повод: ${occasion}.${recipient ? ` Для кого: ${recipient}.` : ''} Стиль: ${style}.`;

    const rawText = await callSberGigaChat(sys, usr, { maxTokens: 550, temperature: 0.78 });
    const match = rawText.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        return res.json({
          ok: true,
          banner: String(parsed.banner || occasion).slice(0, 100),
          toast: String(parsed.toast || '').trim(),
        });
      } catch {
        // Fallback below
      }
    }
    res.json({ ok: true, banner: `${occasion} 🎉`.slice(0, 100), toast: rawText });
  } catch (err) {
    next(err);
  }
});

app.post('/api/guest/now-playing', requireLocalhost, (req, res) => {
  const { title, artist, coverUri } = req.body || {};
  guestNowPlaying = title
    ? {
        title: String(title).slice(0, 120),
        artist: String(artist || '').slice(0, 120),
        coverUri: coverUri ? String(coverUri) : null,
      }
    : null;
  res.json({ ok: true });
});

app.post('/api/guest/settings', requireLocalhost, (req, res) => {
  if (req.body && typeof req.body.autoDj === 'boolean') {
    guestAutoDj = req.body.autoDj;
  }
  if (req.body && typeof req.body.blockExplicit === 'boolean') {
    guestBlockExplicit = req.body.blockExplicit;
  }
  if (req.body && ('stopList' in req.body)) {
    guestStopList = normalizeStopList(req.body.stopList);
  }
  res.json({
    ok: true,
    autoDj: guestAutoDj,
    blockExplicit: guestBlockExplicit,
    stopList: guestStopList,
  });
});

// Offline emergency fallback audio storage (localhost-only)
app.get('/api/fallback', requireLocalhost, async (req, res, next) => {
  try {
    res.json(await listFallbackState());
  } catch (err) {
    next(err);
  }
});

app.put('/api/fallback/folder', requireLocalhost, async (req, res, next) => {
  try {
    const rawPath = String(req.body?.folderPath || '').trim();
    if (!rawPath) {
      await writeFallbackConfig('');
      return res.json({ ok: true, ...(await listFallbackState()) });
    }
    const resolved = path.resolve(rawPath);
    let st;
    try {
      st = await fs.stat(resolved);
    } catch {
      return res.status(400).json({ error: 'Указанная папка не найдена' });
    }
    if (!st.isDirectory()) {
      return res.status(400).json({ error: 'Указанный путь не является папкой' });
    }
    await writeFallbackConfig(resolved);
    res.json({ ok: true, ...(await listFallbackState()) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/fallback/pick-folder', requireLocalhost, async (req, res, next) => {
  try {
    const cfg = await readFallbackConfig();
    const picked = await openNativeFolderDialog(cfg.folderPath);
    if (!picked) {
      return res.json({ ok: true, cancelled: true, ...(await listFallbackState()) });
    }
    const resolved = path.resolve(picked);
    const st = await fs.stat(resolved).catch(() => null);
    if (!st || !st.isDirectory()) {
      return res.status(400).json({ error: 'Не удалось открыть выбранную папку' });
    }
    await writeFallbackConfig(resolved);
    res.json({ ok: true, cancelled: false, ...(await listFallbackState()) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/fallback/file', requireLocalhost, async (req, res, next) => {
  try {
    const src = String(req.query.src || 'upload');
    const rawRel = String(req.query.path || '');
    if (!rawRel || rawRel.includes('\0')) {
      return res.status(400).json({ error: 'Неверный путь к файлу' });
    }
    let rootDir;
    if (src === 'folder') {
      const cfg = await readFallbackConfig();
      if (!cfg.folderPath) {
        return res.status(404).json({ error: 'Папка страховки не подключена' });
      }
      rootDir = path.resolve(cfg.folderPath);
    } else if (src === 'upload') {
      rootDir = path.resolve(FALLBACK_DIR);
    } else {
      return res.status(400).json({ error: 'Неверный источник файла' });
    }
    const normalizedRel = rawRel.replace(/\\/g, '/').replace(/^\/+/, '');
    const targetPath = path.resolve(rootDir, normalizedRel);
    if (!targetPath.startsWith(rootDir + path.sep)) {
      return res.status(400).json({ error: 'Недопустимый путь к файлу' });
    }
    const ext = path.extname(targetPath).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(FALLBACK_MIME, ext)) {
      return res.status(400).json({ error: 'Неподдерживаемый формат файла' });
    }
    try {
      const st = await fs.stat(targetPath);
      if (!st.isFile()) return res.status(404).end();
    } catch {
      return res.status(404).json({ error: 'Аварийный файл не найден' });
    }
    const mime = FALLBACK_MIME[ext] || 'audio/mpeg';
    const sendRel = path.relative(rootDir, targetPath);
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Audio-Quality', `OFFLINE ${ext.slice(1).toUpperCase()}`);
    res.setHeader('Access-Control-Expose-Headers', 'X-Audio-Quality');
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(sendRel, { root: rootDir, dotfiles: 'allow' });
  } catch (err) {
    next(err);
  }
});

app.post(
  '/api/fallback',
  requireLocalhost,
  express.raw({ type: '*/*', limit: '45mb' }),
  async (req, res, next) => {
    try {
      const safeName = sanitizeFallbackFilename(req.headers['x-filename']);
      if (!safeName) {
        return res.status(400).json({ error: 'Неподдерживаемый формат файла (нужен MP3, FLAC, WAV, M4A, OGG, AAC)' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'Получен пустой аудиофайл' });
      }
      const rootDir = path.resolve(FALLBACK_DIR);
      const targetPath = path.resolve(rootDir, safeName);
      if (!targetPath.startsWith(rootDir + path.sep)) {
        return res.status(400).json({ error: 'Неверное имя файла' });
      }
      await fs.mkdir(rootDir, { recursive: true });
      await fs.writeFile(targetPath, req.body);
      res.json({ ok: true, filename: safeName, ...(await listFallbackState()) });
    } catch (err) {
      next(err);
    }
  }
);

app.delete('/api/fallback/:filename', requireLocalhost, async (req, res, next) => {
  try {
    const safeName = sanitizeFallbackFilename(req.params.filename);
    if (!safeName) {
      return res.status(400).json({ error: 'Неверное имя файла' });
    }
    const rootDir = path.resolve(FALLBACK_DIR);
    const targetPath = path.resolve(rootDir, safeName);
    if (!targetPath.startsWith(rootDir + path.sep)) {
      return res.status(400).json({ error: 'Неверное имя файла' });
    }
    try {
      await fs.unlink(targetPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    res.json({ ok: true, ...(await listFallbackState()) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/fallback/stream/:filename', requireLocalhost, async (req, res, next) => {
  try {
    const safeName = sanitizeFallbackFilename(req.params.filename);
    if (!safeName) {
      return res.status(400).json({ error: 'Неверное имя файла' });
    }
    const rootDir = path.resolve(FALLBACK_DIR);
    const targetPath = path.resolve(rootDir, safeName);
    if (!targetPath.startsWith(rootDir + path.sep)) {
      return res.status(400).json({ error: 'Неверное имя файла' });
    }
    try {
      const st = await fs.stat(targetPath);
      if (!st.isFile()) return res.status(404).end();
    } catch {
      return res.status(404).json({ error: 'Аварийный файл не найден' });
    }
    const ext = path.extname(safeName).toLowerCase();
    const mime = FALLBACK_MIME[ext] || 'audio/mpeg';
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Audio-Quality', `OFFLINE ${ext.slice(1).toUpperCase()}`);
    res.setHeader('Access-Control-Expose-Headers', 'X-Audio-Quality');
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(safeName, { root: rootDir, dotfiles: 'allow' });
  } catch (err) {
    next(err);
  }
});

// Custom DJ Sets persistence (localhost-only)
app.get('/api/sets', requireLocalhost, async (req, res, next) => {
  try {
    const data = await readSetsFromDisk();
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.put('/api/sets', requireLocalhost, async (req, res, next) => {
  try {
    const saved = await writeSetsToDisk(req.body);
    res.json({ ok: true, ...saved });
  } catch (err) {
    next(err);
  }
});

// Track In / Out / BPM cue points persistence (localhost-only)
app.get('/api/cues', requireLocalhost, async (req, res, next) => {
  try {
    const data = await readCuesFromDisk();
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.put('/api/cues/:trackId', requireLocalhost, async (req, res, next) => {
  try {
    const result = await writeCueToDisk(req.params.trackId, req.body || {});
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

app.post('/api/auth/token', requireLocalhost, async (req, res, next) => {
  try {
    const { token } = req.body || {};
    const account = await yandexService.setToken(token);
    res.json({ ok: true, authenticated: true, account });
  } catch (err) {
    next(err);
  }
});

app.post('/api/auth/device/start', requireLocalhost, async (req, res, next) => {
  try {
    const data = await yandexService.startDeviceAuth();
    res.json({ ok: true, ...data });
  } catch (err) {
    next(err);
  }
});

app.post('/api/auth/device/poll', requireLocalhost, async (req, res, next) => {
  try {
    const { sessionId } = req.body || {};
    const data = await yandexService.pollDeviceAuth(sessionId);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.post('/api/auth/logout', requireLocalhost, async (req, res, next) => {
  try {
    await yandexService.logout();
    res.json({ ok: true, authenticated: false, account: null });
  } catch (err) {
    next(err);
  }
});

// Safe cover art proxy (allowlisted hostnames only)
app.get('/api/cover', async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '');
    if (!rawUrl) return res.status(400).end();
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || !ALLOWED_COVER_HOSTS.has(parsed.hostname)) {
      return res.status(403).json({ error: 'Хост обложки не разрешён' });
    }
    const upstream = await fetch(parsed.toString(), {
      signal: AbortSignal.timeout(8000),
    });
    if (!upstream.ok) {
      return res.status(upstream.status).end();
    }
    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch {
    res.status(502).end();
  }
});

// Music API routes (auth required)
app.get('/api/search', requireAuth, async (req, res, next) => {
  try {
    const q = String(req.query.q || '');
    const type = String(req.query.type || 'all');
    const page = Number(req.query.page || 0);
    const data = await yandexService.search(q, type, page);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.get('/api/likes', requireAuth, async (req, res, next) => {
  try {
    const tracks = await yandexService.getLikedTracks();
    res.json({ tracks });
  } catch (err) {
    next(err);
  }
});

app.post('/api/likes/:trackId', requireAuth, async (req, res, next) => {
  try {
    const data = await yandexService.likeTrack(req.params.trackId);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.delete('/api/likes/:trackId', requireAuth, async (req, res, next) => {
  try {
    const data = await yandexService.unlikeTrack(req.params.trackId);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.get('/api/playlists', requireAuth, async (req, res, next) => {
  try {
    const playlists = await yandexService.getPlaylists();
    res.json({ playlists });
  } catch (err) {
    next(err);
  }
});

app.post('/api/playlists', requireAuth, async (req, res, next) => {
  try {
    const { title } = req.body || {};
    const playlist = await yandexService.createPlaylist(title);
    res.json({ ok: true, playlist });
  } catch (err) {
    next(err);
  }
});

app.post('/api/playlists/:kind/tracks', requireAuth, async (req, res, next) => {
  try {
    const { trackId, albumId } = req.body || {};
    const result = await yandexService.addTrackToPlaylist(req.params.kind, trackId, albumId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.get('/api/playlists/:uid/:kind', requireAuth, async (req, res, next) => {
  try {
    const data = await yandexService.getPlaylistTracks(req.params.uid, req.params.kind);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.get('/api/albums/:albumId', requireAuth, async (req, res, next) => {
  try {
    const data = await yandexService.getAlbum(req.params.albumId);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.get('/api/artists/:artistId', requireAuth, async (req, res, next) => {
  try {
    const data = await yandexService.getArtist(req.params.artistId);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.post('/api/wave/start', requireAuth, async (req, res, next) => {
  try {
    const { seed, diversity, moodEnergy, language, excludeLiked } = req.body || {};
    const data = await yandexService.startWave(seed, {
      diversity,
      moodEnergy,
      language,
      excludeLiked,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.post('/api/wave/next', requireAuth, async (req, res, next) => {
  try {
    const { sessionId, lastTrackId, excludeIds } = req.body || {};
    const data = await yandexService.nextWaveTracks(sessionId, lastTrackId, { excludeIds });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.post('/api/wave/feedback', requireAuth, async (req, res, next) => {
  try {
    const { sessionId, type, trackId, totalPlayedSeconds } = req.body || {};
    const data = await yandexService.sendWaveFeedback(sessionId, type, trackId, totalPlayedSeconds);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

app.get('/api/track/:trackId/meta', requireAuth, async (req, res, next) => {
  try {
    const track = await yandexService.getTrackMeta(req.params.trackId);
    res.json({ track });
  } catch (err) {
    next(err);
  }
});

app.get('/api/karaoke/status', requireLocalhost, async (req, res) => {
  const available = await isKaraokeAiAvailable();
  let cachedIds = [];
  try {
    const files = await fs.readdir(KARAOKE_CACHE_DIR);
    cachedIds = files
      .filter((f) => f.endsWith('.mp3') && !f.endsWith('.tmp.mp3'))
      .map((f) => f.slice(0, -4));
  } catch {
    cachedIds = [];
  }
  const activeJobs = Array.from(karaokeJobs.entries())
    .filter(([, j]) => j.status === 'queued' || j.status === 'running')
    .map(([id, j]) => ({ trackId: id, status: j.status, progress: j.progress }));
  res.json({ available, cachedIds, activeJobs });
});

app.get('/api/karaoke/job/:trackId', requireLocalhost, async (req, res) => {
  const key = sanitizeKaraokeKey(req.params.trackId);
  if (!key) return res.status(400).json({ error: 'Неверный trackId' });
  const finalOutPath = path.join(KARAOKE_CACHE_DIR, `${key}.mp3`);
  try {
    const st = await fs.stat(finalOutPath);
    if (st.isFile() && st.size > 1000) {
      return res.json({
        status: 'ready',
        progress: 100,
        streamUrl: `/api/karaoke/stream/${encodeURIComponent(key)}`,
      });
    }
  } catch {
    // Not cached yet
  }
  const job = karaokeJobs.get(key);
  if (!job) return res.json({ status: 'idle', progress: 0 });
  return res.json({
    status: job.status,
    progress: job.progress,
    error: job.error || null,
    streamUrl: job.status === 'ready' ? `/api/karaoke/stream/${encodeURIComponent(key)}` : null,
  });
});

app.post('/api/karaoke/separate/:trackId', requireLocalhost, async (req, res) => {
  const rawTrackId = String(req.params.trackId || '').trim();
  const key = sanitizeKaraokeKey(rawTrackId);
  if (!key) return res.status(400).json({ error: 'Неверный trackId' });
  if (!(await isKaraokeAiAvailable())) {
    return res.status(503).json({ error: 'Локальная нейросеть MDX-Net не установлена' });
  }

  await fs.mkdir(KARAOKE_CACHE_DIR, { recursive: true });
  const finalOutPath = path.join(KARAOKE_CACHE_DIR, `${key}.mp3`);
  try {
    const st = await fs.stat(finalOutPath);
    if (st.isFile() && st.size > 1000) {
      return res.json({
        ok: true,
        status: 'ready',
        progress: 100,
        streamUrl: `/api/karaoke/stream/${encodeURIComponent(key)}`,
      });
    }
  } catch {
    // Not cached yet
  }

  const existing = karaokeJobs.get(key);
  if (existing && (existing.status === 'queued' || existing.status === 'running')) {
    return res.json({ ok: true, status: existing.status, progress: existing.progress });
  }

  const job = { status: 'queued', progress: 1, error: null };
  karaokeJobs.set(key, job);
  const reqAudioUrl = typeof req.body?.audioUrl === 'string' ? req.body.audioUrl : '';

  karaokeWorkerChain = karaokeWorkerChain.then(async () => {
    job.status = 'running';
    job.progress = 3;
    const tmpInPath = path.join(KARAOKE_CACHE_DIR, `${key}.in.tmp`);
    const tmpOutPath = path.join(KARAOKE_CACHE_DIR, `${key}.out.tmp.mp3`);
    let inputPathToUse = tmpInPath;
    let shouldUnlinkInput = true;

    try {
      // Check if local fallback file URL
      if (reqAudioUrl.startsWith('/api/fallback/file?')) {
        const parsed = new URL(reqAudioUrl, `http://127.0.0.1:${PORT}`);
        const src = parsed.searchParams.get('src') || 'upload';
        const rawRel = parsed.searchParams.get('path') || '';
        const rootDir = src === 'folder' ? path.resolve((await readFallbackConfig()).folderPath || '') : path.resolve(FALLBACK_DIR);
        const target = path.resolve(rootDir, rawRel.replace(/\\/g, '/').replace(/^\/+/, ''));
        if (!rootDir || !target.startsWith(rootDir + path.sep)) {
          throw new Error('Неверный путь к локальному файлу');
        }
        inputPathToUse = target;
        shouldUnlinkInput = false;
      } else {
        const resolved = await yandexService.resolveAudioStream(rawTrackId, 'hq', { allowMp4: false });
        if (resolved.type === 'buffer') {
          await fs.writeFile(tmpInPath, resolved.buffer);
        } else {
          const upstream = await fetch(resolved.url);
          if (!upstream.ok) throw new Error(`Ошибка загрузки аудио (${upstream.status})`);
          const buf = Buffer.from(await upstream.arrayBuffer());
          await fs.writeFile(tmpInPath, buf);
        }
      }

      const aiPy = await resolveAiPython();
      if (!aiPy) throw new Error('Локальный Python runtime для ИИ-минуса не найден');
      await new Promise((resolve, reject) => {
        const proc = spawn(aiPy, [AI_SCRIPT, inputPathToUse, tmpOutPath, AI_MODEL], {
          windowsHide: true,
        });
        let stdoutBuf = '';
        let lastErr = '';
        proc.stdout.on('data', (chunk) => {
          stdoutBuf += chunk.toString('utf8');
          let nl;
          while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
            const line = stdoutBuf.slice(0, nl).trim();
            stdoutBuf = stdoutBuf.slice(nl + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              if (typeof msg.pct === 'number') job.progress = Math.max(job.progress, Math.min(99, msg.pct));
              if (msg.error) lastErr = String(msg.error);
            } catch {
              // Ignore non-JSON log
            }
          }
        });
        proc.stderr.on('data', (chunk) => {
          const s = chunk.toString('utf8').trim();
          if (s) lastErr = s.slice(0, 300);
        });
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(lastErr || `Код завершения ${code}`));
        });
      });

      await fs.rename(tmpOutPath, finalOutPath);
      job.status = 'ready';
      job.progress = 100;
    } catch (err) {
      job.status = 'error';
      job.error = err?.message || 'Ошибка обработки ИИ-минуса';
      try {
        await fs.unlink(tmpOutPath);
      } catch {
        // Ignore
      }
    } finally {
      if (shouldUnlinkInput) {
        try {
          await fs.unlink(tmpInPath);
        } catch {
          // Ignore
        }
      }
    }
  });

  res.json({ ok: true, status: job.status, progress: job.progress });
});

app.get('/api/karaoke/stream/:trackId', requireLocalhost, async (req, res) => {
  const key = sanitizeKaraokeKey(req.params.trackId);
  if (!key) return res.status(400).json({ error: 'Неверный trackId' });
  const rootDir = path.resolve(KARAOKE_CACHE_DIR);
  const fileName = `${key}.mp3`;
  const targetPath = path.resolve(rootDir, fileName);
  if (!targetPath.startsWith(rootDir + path.sep)) {
    return res.status(400).json({ error: 'Неверный путь' });
  }
  try {
    const st = await fs.stat(targetPath);
    if (!st.isFile()) return res.status(404).end();
  } catch {
    return res.status(404).json({ error: 'ИИ-минус не найден в кэше' });
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('X-Audio-Quality', 'AI MINUS');
  res.setHeader('Access-Control-Expose-Headers', 'X-Audio-Quality');
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(fileName, { root: rootDir, dotfiles: 'allow' });
});

app.get('/api/track/:trackId/lyrics', requireAuth, async (req, res, next) => {
  try {
    const data = await yandexService.getTrackLyrics(req.params.trackId);
    res.json({ ok: true, ...data });
  } catch {
    res.json({ ok: true, synced: false, lines: [] });
  }
});

// Audio stream proxy with full Range support + encraw decryption cache
function serveBufferWithRange(req, res, buffer, mimeType, qualityLabel) {
  const total = buffer.length;
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Audio-Quality', qualityLabel);
  res.setHeader('Access-Control-Expose-Headers', 'X-Audio-Quality');
  res.setHeader('Cache-Control', 'no-store');

  const range = req.headers.range;
  if (!range) {
    res.status(200);
    res.setHeader('Content-Length', total);
    if (req.method === 'HEAD') return res.end();
    return res.end(buffer);
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) {
    res.status(416).setHeader('Content-Range', `bytes */${total}`);
    return res.end();
  }

  let start = match[1] ? parseInt(match[1], 10) : 0;
  let end = match[2] ? parseInt(match[2], 10) : total - 1;
  if (!match[1] && match[2]) {
    start = Math.max(0, total - parseInt(match[2], 10));
    end = total - 1;
  }
  if (isNaN(start) || isNaN(end) || start >= total || start > end) {
    res.status(416).setHeader('Content-Range', `bytes */${total}`);
    return res.end();
  }
  end = Math.min(end, total - 1);
  const chunk = buffer.subarray(start, end + 1);

  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  res.setHeader('Content-Length', chunk.length);
  if (req.method === 'HEAD') return res.end();
  return res.end(chunk);
}

app.get('/api/stream/:trackId', requireAuth, async (req, res, next) => {
  try {
    const trackId = req.params.trackId;
    const quality = String(req.query.quality || 'lossless');
    const allowMp4 = req.query.mp4 !== '0';
    let resolved = await yandexService.resolveAudioStream(trackId, quality, { allowMp4 });

    if (resolved.type === 'buffer') {
      return serveBufferWithRange(req, res, resolved.buffer, resolved.mimeType, resolved.qualityLabel);
    }

    const fetchUpstream = async (url) => {
      const headers = {};
      if (req.headers.range) {
        headers.Range = req.headers.range;
      }
      return fetch(url, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
      });
    };

    let upstream = await fetchUpstream(resolved.url);
    // Retry once if cached CDN link expired (403/410)
    if (upstream.status === 403 || upstream.status === 410) {
      yandexService.invalidateStreamCache(trackId, quality);
      resolved = await yandexService.resolveAudioStream(trackId, quality, { allowMp4 });
      if (resolved.type === 'buffer') {
        return serveBufferWithRange(req, res, resolved.buffer, resolved.mimeType, resolved.qualityLabel);
      }
      upstream = await fetchUpstream(resolved.url);
    }

    if (!upstream.ok && upstream.status !== 206) {
      const err = new Error(`CDN вернул ошибку ${upstream.status}`);
      err.status = upstream.status;
      throw err;
    }

    res.status(upstream.status);
    const upCt = (upstream.headers.get('content-type') || '').toLowerCase();
    const safeCt = upCt && !upCt.includes('octet-stream') ? upCt : resolved.mimeType;
    res.setHeader('Content-Type', safeCt);
    res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    res.setHeader('X-Audio-Quality', resolved.qualityLabel);
    res.setHeader('Access-Control-Expose-Headers', 'X-Audio-Quality');
    res.setHeader('Cache-Control', 'no-store');

    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (req.method === 'HEAD' || !upstream.body) {
      return res.end();
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.headersSent) res.status(502);
      try {
        res.end();
      } catch {
        // Ignore
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        try {
          nodeStream.destroy();
        } catch {
          // Ignore
        }
        try {
          upstream.body.cancel?.().catch(() => {});
        } catch {
          // Ignore
        }
      }
    });
    nodeStream.pipe(res);
  } catch (err) {
    next(err);
  }
});

// Unknown /api routes return clean JSON 404
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint не найден' });
});

// Global error handler
app.use((err, req, res, _next) => {
  const status = Number(err?.status) >= 400 && Number(err?.status) < 600 ? Number(err.status) : 500;
  const message = err?.message || 'Внутренняя ошибка сервера';
  if (status >= 500) {
    console.error('[Server Error]', message);
  }
  if (!res.headersSent) {
    res.status(status).json({ error: message });
  }
});

process.on('unhandledRejection', (err) => {
  console.warn('[UnhandledRejection]', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('[UncaughtException]', err?.message || err);
});

await yandexService.init();

app.listen(PORT, HOST, () => {
  const lan = getLanIPv4List();
  const bestIp = lan[0]?.address || '127.0.0.1';
  console.log(`YaCrossfade Player запущен: http://localhost:${PORT}`);
  console.log(`Страница заказа для гостей (Wi-Fi): http://${bestIp}:${PORT}/guest.html`);
});
