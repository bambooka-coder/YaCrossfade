import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@dvxch/yandex-music';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

const DIRECT_URL_TTL_MS = 40_000;
const DECRYPTED_CACHE_MAX = 4;
const LIKED_CACHE_TTL_MS = 60_000;

function formatCoverUrl(uri, size = '400x400') {
  if (!uri) return null;
  const cleaned = uri.startsWith('http') ? uri : `https://${uri}`;
  return cleaned.replace('%%', size);
}

export function extractToken(input) {
  if (!input || typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';

  // Try URL parsing (hash fragment or query string)
  const hashMatch = trimmed.match(/access_token=([^&\s#]+)/i);
  if (hashMatch) {
    return decodeURIComponent(hashMatch[1]).trim();
  }

  // Strip optional "OAuth " or "Bearer " prefix
  return trimmed.replace(/^(OAuth|Bearer)\s+/i, '').trim();
}

function qualityLabelFromCodec(codec, bitrate) {
  const c = (codec || '').toLowerCase();
  if (c.includes('flac')) return 'FLAC Lossless';
  if (c.includes('aac')) {
    return bitrate ? `AAC ${bitrate}` : 'AAC';
  }
  if (c.includes('mp3')) {
    return bitrate ? `MP3 ${bitrate}` : 'MP3';
  }
  return codec ? codec.toUpperCase() : 'AUDIO';
}

function mimeTypeFromCodec(codec) {
  const c = (codec || '').toLowerCase();
  if (c === 'flac') return 'audio/flac';
  if (c.includes('flac') && c.includes('mp4')) return 'audio/mp4';
  if (c.includes('aac') || c.includes('mp4')) return 'audio/mp4';
  return 'audio/mpeg';
}

class YandexMusicService {
  constructor() {
    this.client = null;
    this.account = null;
    this.likedIds = new Set();
    this.likedIdsLoadedAt = 0;

    // Cache of resolved direct stream URLs (expires in ~40s)
    this.directUrlCache = new Map();
    // Bounded LRU cache of decrypted audio Buffers (max 4 tracks)
    this.decryptedCache = new Map();
    // LRU cache of parsed lyrics (max 30 tracks)
    this.lyricsCache = new Map();
    // Active rotor sessions metadata (fallback tracking)
    this.waveSessions = new Map();
    // Pending device auth sessions
    this.deviceAuthPending = new Map();
    // Temporary anonymous client for device auth
    this.anonClient = new Client({ language: 'ru' });
  }

  async init() {
    try {
      const raw = await fs.readFile(CONFIG_PATH, 'utf8');
      const cfg = JSON.parse(raw);
      if (cfg && typeof cfg.token === 'string' && cfg.token.trim()) {
        await this._connectWithToken(cfg.token.trim(), false);
        console.log('[YandexMusic] Восстановлена сохранённая сессия аккаунта.');
      }
    } catch {
      // No saved config or invalid token; stay unauthenticated.
      this.client = null;
      this.account = null;
    }
  }

  isAuthenticated() {
    return Boolean(this.client && this.account);
  }

  getAccountInfo() {
    return this.account ? { ...this.account } : null;
  }

  _requireClient() {
    if (!this.client) {
      const err = new Error('Требуется авторизация в Яндекс Музыке');
      err.status = 401;
      throw err;
    }
    return this.client;
  }

  async _connectWithToken(token, saveToDisk = true) {
    const client = new Client({ token, language: 'ru' });
    const status = await client.accountStatus();
    if (!status || !status.account?.uid) {
      const err = new Error('Не удалось получить данные аккаунта. Проверьте токен.');
      err.status = 401;
      throw err;
    }

    client.me = status;
    client.accountUid = status.account.uid;

    const acc = status.account;
    const hasPlus = Boolean(status.plus?.hasPlus);

    this.client = client;
    this.account = {
      uid: String(acc.uid),
      login: acc.login || '',
      fullName: acc.fullName || acc.displayName || acc.login || 'Пользователь',
      hasPlus,
    };

    // Reset caches on new account
    this.likedIds.clear();
    this.likedIdsLoadedAt = 0;
    this.directUrlCache.clear();
    this.decryptedCache.clear();
    this.waveSessions.clear();

    if (saveToDisk) {
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(
        CONFIG_PATH,
        JSON.stringify({ token, savedAt: new Date().toISOString() }, null, 2),
        'utf8'
      );
    }

    // Warm liked IDs in background (non-blocking)
    this._ensureLikedIds(true).catch(() => {});

    return this.getAccountInfo();
  }

  async setToken(rawInput) {
    const token = extractToken(rawInput);
    if (!token || token.length < 10) {
      const err = new Error('Токен пустой или имеет неверный формат.');
      err.status = 400;
      throw err;
    }
    return this._connectWithToken(token, true);
  }

  async logout() {
    this.client = null;
    this.account = null;
    this.likedIds.clear();
    this.likedIdsLoadedAt = 0;
    this.directUrlCache.clear();
    this.decryptedCache.clear();
    this.waveSessions.clear();
    try {
      await fs.unlink(CONFIG_PATH);
    } catch {
      // Ignore if file didn't exist
    }
    return { ok: true };
  }

  async startDeviceAuth() {
    try {
      const code = await this.anonClient.requestDeviceCode(undefined, 'YaCrossfadePlayer');
      if (!code?.deviceCode || !code?.userCode) {
        throw new Error('Сервер Яндекс OAuth не вернул код авторизации.');
      }
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      this.deviceAuthPending.set(id, {
        deviceCode: code.deviceCode,
        expiresAt: Date.now() + (code.expiresIn || 300) * 1000,
      });
      return {
        sessionId: id,
        userCode: code.userCode,
        verificationUrl: code.verificationUrl || 'https://oauth.yandex.ru/device',
        interval: code.interval || 5,
        expiresIn: code.expiresIn || 300,
      };
    } catch (e) {
      const err = new Error(
        `Не удалось запустить Device Flow (${e?.message || 'ошибка'}). Используйте вход по токену через браузер.`
      );
      err.status = 502;
      throw err;
    }
  }

  async pollDeviceAuth(sessionId) {
    const pending = this.deviceAuthPending.get(sessionId);
    if (!pending) {
      const err = new Error('Сессия входа по коду не найдена или истекла.');
      err.status = 404;
      throw err;
    }
    if (Date.now() > pending.expiresAt) {
      this.deviceAuthPending.delete(sessionId);
      return { status: 'expired', error: 'Срок действия кода истёк. Запросите новый код.' };
    }

    try {
      const outcome = await this.anonClient.pollDeviceTokenOnce(pending.deviceCode);
      if (outcome === 'pending' || outcome === 'slow_down') {
        return { status: outcome };
      }
      if (outcome && outcome.accessToken) {
        this.deviceAuthPending.delete(sessionId);
        const account = await this._connectWithToken(outcome.accessToken, true);
        return { status: 'ok', account };
      }
      return { status: 'pending' };
    } catch (e) {
      this.deviceAuthPending.delete(sessionId);
      return {
        status: 'error',
        error: e?.message || 'Ошибка подтверждения входа по коду.',
      };
    }
  }

  async _ensureLikedIds(force = false) {
    const client = this._requireClient();
    const now = Date.now();
    if (!force && this.likedIdsLoadedAt > 0 && now - this.likedIdsLoadedAt < LIKED_CACHE_TTL_MS) {
      return this.likedIds;
    }
    const list = await client.usersLikesTracks();
    const nextSet = new Set();
    for (const item of list?.tracks || []) {
      if (item?.id != null) {
        nextSet.add(String(item.id));
      }
    }
    this.likedIds = nextSet;
    this.likedIdsLoadedAt = now;
    return this.likedIds;
  }

  normalizeTrack(track, forcedLiked = undefined) {
    if (!track || track.id == null) return null;
    const rawId = String(track.id);
    const id = rawId.includes(':') ? rawId.split(':')[0] : rawId;
    const album = track.albums?.[0] || null;
    const coverRaw = track.coverUri || track.ogImage || album?.coverUri || null;
    const fadeObj = track.fade || track.mixFade || null;

    return {
      id,
      albumId: album?.id != null ? String(album.id) : null,
      title: track.title || 'Без названия',
      version: track.version || '',
      artists: (track.artists || []).map((a) => ({
        id: a?.id != null ? String(a.id) : null,
        name: a?.name || 'Неизвестный исполнитель',
      })),
      albumTitle: album?.title || '',
      coverUri: formatCoverUrl(coverRaw, '400x400'),
      durationMs: Number(track.durationMs) || 0,
      available: track.available !== false,
      hasSyncLyrics: Boolean(track.lyricsInfo?.hasAvailableSyncLyrics),
      hasLyrics: Boolean(
        track.lyricsInfo?.hasAvailableSyncLyrics ||
        track.lyricsInfo?.hasAvailableTextLyrics ||
        track.lyricsAvailable
      ),
      explicit: Boolean(
        track.explicit ||
        String(track.contentWarning || '').toLowerCase() === 'explicit' ||
        (Array.isArray(track.disclaimers) &&
          track.disclaimers.some((d) => String(d).toLowerCase().includes('explicit')))
      ),
      year: typeof album?.year === 'number' ? album.year : null,
      genre: typeof album?.genre === 'string' ? album.genre : '',
      fade: fadeObj
        ? {
            inStart: Number(fadeObj.inStart) || 0,
            inStop: Number(fadeObj.inStop) || 0,
            outStart: Number(fadeObj.outStart) || 0,
            outStop: Number(fadeObj.outStop) || 0,
          }
        : null,
      r128:
        track.r128 && typeof track.r128.i === 'number'
          ? {
              i: Number(track.r128.i),
              tp: typeof track.r128.tp === 'number' ? Number(track.r128.tp) : 0,
            }
          : null,
      liked: typeof forcedLiked === 'boolean' ? forcedLiked : this.likedIds.has(id),
    };
  }

  normalizeAlbum(album) {
    if (!album || album.id == null) return null;
    return {
      id: String(album.id),
      title: album.title || 'Без названия',
      version: album.version || '',
      year: album.year || null,
      type: album.type || 'album',
      trackCount: album.trackCount || 0,
      coverUri: formatCoverUrl(album.coverUri || album.ogImage, '400x400'),
      artists: (album.artists || []).map((a) => ({
        id: a?.id != null ? String(a.id) : null,
        name: a?.name || '',
      })),
    };
  }

  normalizeArtist(artist) {
    if (!artist || artist.id == null) return null;
    const coverUri = artist.cover?.uri || artist.ogImage || null;
    return {
      id: String(artist.id),
      name: artist.name || 'Исполнитель',
      coverUri: formatCoverUrl(coverUri, '400x400'),
      genres: artist.genres || [],
    };
  }

  normalizePlaylist(playlist) {
    if (!playlist || playlist.kind == null) return null;
    const coverUri =
      playlist.cover?.uri ||
      playlist.cover?.itemsUri?.[0] ||
      playlist.ogImage ||
      null;
    return {
      uid: String(playlist.owner?.uid ?? playlist.uid ?? this.account?.uid ?? ''),
      kind: String(playlist.kind),
      title: playlist.title || 'Плейлист',
      description: playlist.description || '',
      trackCount: playlist.trackCount || 0,
      coverUri: formatCoverUrl(coverUri, '400x400'),
    };
  }

  async _fetchTracksInChunks(ids) {
    const client = this._requireClient();
    const result = [];
    const chunkSize = 100;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const tracks = await client.tracks(chunk);
      for (const t of tracks) {
        const norm = this.normalizeTrack(t);
        if (norm) result.push(norm);
      }
    }
    return result;
  }

  async getLikedTracks() {
    const client = this._requireClient();
    const likedList = await client.usersLikesTracks();
    const refs = likedList?.tracks || [];

    const newSet = new Set();
    const ids = [];
    for (const ref of refs) {
      if (ref?.id != null) {
        const idStr = String(ref.id);
        newSet.add(idStr);
        ids.push(ref.albumId ? `${idStr}:${ref.albumId}` : idStr);
      }
    }
    this.likedIds = newSet;
    this.likedIdsLoadedAt = Date.now();

    if (ids.length === 0) return [];
    const tracks = await this._fetchTracksInChunks(ids);
    return tracks.map((t) => ({ ...t, liked: true }));
  }

  async likeTrack(trackId) {
    const client = this._requireClient();
    const cleanId = String(trackId).split(':')[0];
    await client.usersLikesTracksAdd(cleanId);
    this.likedIds.add(cleanId);
    return { ok: true, liked: true };
  }

  async unlikeTrack(trackId) {
    const client = this._requireClient();
    const cleanId = String(trackId).split(':')[0];
    await client.usersLikesTracksRemove(cleanId);
    this.likedIds.delete(cleanId);
    return { ok: true, liked: false };
  }

  async getPlaylists() {
    const client = this._requireClient();
    const list = await client.usersPlaylistsList();
    return (list || []).map((p) => this.normalizePlaylist(p)).filter(Boolean);
  }

  async createPlaylist(title, visibility = 'private') {
    const client = this._requireClient();
    const cleanTitle = String(title || '').trim().slice(0, 80);
    if (!cleanTitle) {
      const err = new Error('Введите название плейлиста');
      err.status = 400;
      throw err;
    }
    const created = await client.usersPlaylistsCreate(cleanTitle, visibility);
    if (!created) {
      const err = new Error('Не удалось создать плейлист');
      err.status = 502;
      throw err;
    }
    return this.normalizePlaylist(created);
  }

  async addTrackToPlaylist(kind, trackId, albumId = null) {
    const client = this._requireClient();
    const cleanKind = String(kind || '').trim();
    const cleanTrackId = String(trackId || '').split(':')[0].trim();
    if (!cleanKind || !cleanTrackId) {
      const err = new Error('Не указан плейлист или трек');
      err.status = 400;
      throw err;
    }

    let resolvedAlbumId = albumId ? String(albumId).trim() : null;
    if (!resolvedAlbumId) {
      const [trackObj] = await client.tracks(cleanTrackId);
      resolvedAlbumId = trackObj?.albums?.[0]?.id != null ? String(trackObj.albums[0].id) : null;
    }
    if (!resolvedAlbumId) {
      const err = new Error('Не удалось определить альбом трека для добавления в плейлист');
      err.status = 400;
      throw err;
    }

    const currentPl = await client.usersPlaylists(cleanKind);
    if (!currentPl || Array.isArray(currentPl)) {
      const err = new Error('Плейлист не найден');
      err.status = 404;
      throw err;
    }

    const updated = await client.usersPlaylistsInsertTrack(
      cleanKind,
      cleanTrackId,
      resolvedAlbumId,
      0,
      currentPl.revision
    );
    return {
      ok: true,
      playlist: this.normalizePlaylist(updated || currentPl),
    };
  }

  async getPlaylistTracks(uid, kind) {
    const client = this._requireClient();
    await this._ensureLikedIds().catch(() => {});
    const playlist = await client.usersPlaylists(kind, uid);
    if (!playlist || Array.isArray(playlist)) {
      const err = new Error('Плейлист не найден');
      err.status = 404;
      throw err;
    }

    const refs = playlist.tracks || [];
    let tracks = [];
    const inlined = refs.map((r) => r?.track).filter(Boolean);
    if (inlined.length === refs.length && inlined.length > 0) {
      tracks = inlined.map((t) => this.normalizeTrack(t)).filter(Boolean);
    } else if (refs.length > 0) {
      const ids = refs
        .filter((r) => r?.id != null)
        .map((r) => (r.albumId ? `${r.id}:${r.albumId}` : String(r.id)));
      tracks = await this._fetchTracksInChunks(ids);
    }

    return {
      playlist: this.normalizePlaylist(playlist),
      tracks,
    };
  }

  async search(query, type = 'all', page = 0) {
    const client = this._requireClient();
    await this._ensureLikedIds().catch(() => {});
    const text = String(query || '').trim();
    if (!text) {
      return { tracks: [], albums: [], artists: [], best: null };
    }
    const res = await client.search(text, false, type, Number(page) || 0);
    return {
      tracks: (res?.tracks?.results || []).map((t) => this.normalizeTrack(t)).filter(Boolean),
      albums: (res?.albums?.results || []).map((a) => this.normalizeAlbum(a)).filter(Boolean),
      artists: (res?.artists?.results || []).map((a) => this.normalizeArtist(a)).filter(Boolean),
      best: res?.best
        ? {
            type: res.best.type,
            text: res.best.text || '',
          }
        : null,
    };
  }

  async getAlbum(albumId) {
    const client = this._requireClient();
    await this._ensureLikedIds().catch(() => {});
    const album = await client.albumsWithTracks(albumId);
    if (!album) {
      const err = new Error('Альбом не найден');
      err.status = 404;
      throw err;
    }
    const tracks = [];
    for (const volume of album.volumes || []) {
      for (const t of volume || []) {
        const norm = this.normalizeTrack({
          ...t,
          albums: t.albums?.length ? t.albums : [album],
        });
        if (norm) tracks.push(norm);
      }
    }
    return {
      album: this.normalizeAlbum(album),
      tracks,
    };
  }

  async getArtist(artistId) {
    const client = this._requireClient();
    await this._ensureLikedIds().catch(() => {});
    const brief = await client.artistsBriefInfo(artistId);
    if (!brief || !brief.artist) {
      const err = new Error('Исполнитель не найден');
      err.status = 404;
      throw err;
    }
    return {
      artist: this.normalizeArtist(brief.artist),
      tracks: (brief.popularTracks || []).map((t) => this.normalizeTrack(t)).filter(Boolean),
      albums: (brief.albums || []).slice(0, 20).map((a) => this.normalizeAlbum(a)).filter(Boolean),
    };
  }

  async getTrackMeta(trackId) {
    const client = this._requireClient();
    await this._ensureLikedIds().catch(() => {});
    const cleanId = String(trackId).split(':')[0];
    const [track] = await client.tracks(cleanId);
    if (!track) {
      const err = new Error('Трек не найден');
      err.status = 404;
      throw err;
    }
    return this.normalizeTrack(track);
  }

  _isRussianTrack(track) {
    if (!track) return false;
    const genre = String(track.genre || '').toLowerCase();
    if (genre.startsWith('foreign')) return false;
    if (/[а-яё]/i.test(track.title || '')) return true;
    if ((track.artists || []).some((a) => /[а-яё]/i.test(a?.name || ''))) return true;
    if (/^(rus|estrada|chanson|shanson|bard)/i.test(genre)) return true;
    return false;
  }

  _filterWaveTracks(tracks, excludeLiked = false, seedTrackId = null, language = 'any') {
    const seen = new Set();
    const deduped = [];
    for (const t of tracks || []) {
      if (!t || !t.id) continue;
      if (seedTrackId && t.id === seedTrackId) continue;
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      deduped.push(t);
    }

    let pool = deduped;
    if (language === 'russian') {
      const ruOnly = deduped.filter((t) => this._isRussianTrack(t));
      if (ruOnly.length > 0) pool = ruOnly;
    }

    if (!excludeLiked) return pool;

    const fresh = pool.filter((t) => !this.likedIds.has(t.id));
    if (fresh.length >= 4) return fresh;
    // Supplement so playback never stalls if pool was small
    const result = [...fresh];
    const used = new Set(result.map((t) => t.id));
    for (const t of pool) {
      if (result.length >= 6) break;
      if (!used.has(t.id)) {
        result.push(t);
        used.add(t.id);
      }
    }
    return result;
  }

  async startWave(seed = 'user:onyourwave', options = {}) {
    const client = this._requireClient();
    await this._ensureLikedIds().catch(() => {});
    const chosenSeed = String(seed || 'user:onyourwave').trim() || 'user:onyourwave';

    const allowedDiversity = new Set(['discover', 'popular', 'default', 'favorite']);
    const allowedMood = new Set(['all', 'fun', 'active', 'calm', 'sad']);
    const allowedLang = new Set(['any', 'russian', 'not-russian']);

    const diversity = allowedDiversity.has(options?.diversity) ? options.diversity : 'discover';
    const moodEnergy = allowedMood.has(options?.moodEnergy) ? options.moodEnergy : 'all';
    const language = allowedLang.has(options?.language) ? options.language : 'any';
    const excludeLiked = Boolean(options?.excludeLiked);

    // Best-effort apply station settings for broader discovery/popularity (parallel with tracksSimilar)
    const isTrackSeed = chosenSeed.startsWith('track:');
    const seedTrackId = isTrackSeed ? chosenSeed.slice(6).split(':')[0] : null;

    const settingsPromise = client
      .rotorStationSettings2(chosenSeed, moodEnergy, diversity, language)
      .catch(() => {});

    const similarPromise =
      isTrackSeed && seedTrackId
        ? client
            .tracksSimilar(seedTrackId)
            .then((simRes) =>
              (simRes?.similarTracks || [])
                .map((t) => this.normalizeTrack(t))
                .filter(Boolean)
            )
            .catch(() => [])
        : Promise.resolve([]);

    const [_, similarTracks] = await Promise.allSettled([settingsPromise, similarPromise]).then(
      (res) => [res[0].value, res[1].status === 'fulfilled' ? res[1].value : []]
    );

    const mergeSeedTracks = (rotorTracks) => {
      if (isTrackSeed && similarTracks.length > 0) {
        if (diversity === 'discover' || diversity === 'popular') {
          const combined = [];
          const maxLen = Math.max(similarTracks.length, rotorTracks.length);
          for (let i = 0; i < maxLen; i++) {
            if (similarTracks[i]) combined.push(similarTracks[i]);
            if (rotorTracks[i]) combined.push(rotorTracks[i]);
          }
          return this._filterWaveTracks(combined, excludeLiked, seedTrackId, language);
        }
        return this._filterWaveTracks([...rotorTracks, ...similarTracks], excludeLiked, seedTrackId, language);
      }
      return this._filterWaveTracks(rotorTracks, excludeLiked, seedTrackId, language);
    };

    try {
      const session = await client.rotorSessionNew(chosenSeed, {
        includeTracksInResponse: true,
        interactive: true,
      });
      const sessionId = session?.radioSessionId || session?.id || `legacy:${chosenSeed}`;
      let batchId = session?.batchId || '';
      const mode = session?.radioSessionId || session?.id ? 'session' : 'legacy';
      let rotorTracks = (session?.sequence || [])
        .map((s) => (s?.track ? this.normalizeTrack(s.track, s.liked) : null))
        .filter(Boolean);

      let tracks = mergeSeedTracks(rotorTracks);

      // If initial batch is small (< 12), do one extra pull so the wave feels full right away
      if (tracks.length < 12 && mode === 'session') {
        try {
          const extra = await client.rotorSessionTracks(sessionId, {
            queue: rotorTracks.map((t) => (t.albumId ? `${t.id}:${t.albumId}` : t.id)).slice(-10),
          });
          const extraTracks = (extra?.sequence || [])
            .map((s) => (s?.track ? this.normalizeTrack(s.track, s.liked) : null))
            .filter(Boolean);
          if (extraTracks.length) {
            batchId = extra?.batchId || batchId;
            rotorTracks = [...rotorTracks, ...extraTracks];
            tracks = mergeSeedTracks(rotorTracks);
          }
        } catch {
          // Non-fatal
        }
      }

      if (tracks.length > 0) {
        const rawRefs = rotorTracks
          .map((t) => (t.albumId ? `${t.id}:${t.albumId}` : t.id))
          .slice(-20);
        this.waveSessions.set(sessionId, {
          mode,
          seed: chosenSeed,
          batchId,
          queue: rawRefs,
          seenIds: new Set(tracks.map((t) => t.id)),
          excludeLiked,
          diversity,
          language,
          seedTrackId,
        });
        return { sessionId, batchId, seed: chosenSeed, diversity, excludeLiked, language, tracks };
      }
    } catch {
      // Fallback to legacy rotorStationTracks
    }

    let legacyTracks = [];
    let batchId = '';
    try {
      const legacy = await client.rotorStationTracks(chosenSeed, true);
      batchId = legacy?.batchId || '';
      legacyTracks = (legacy?.sequence || [])
        .map((s) => (s?.track ? this.normalizeTrack(s.track, s.liked) : null))
        .filter(Boolean);
    } catch {
      legacyTracks = [];
    }

    const sessionId = `legacy:${chosenSeed}`;
    const tracks = mergeSeedTracks(legacyTracks);

    this.waveSessions.set(sessionId, {
      mode: 'legacy',
      seed: chosenSeed,
      batchId,
      queue: tracks.map((t) => t.id).slice(-20),
      seenIds: new Set(tracks.map((t) => t.id)),
      excludeLiked,
      diversity,
      language,
      seedTrackId,
    });

    return { sessionId, batchId, seed: chosenSeed, diversity, excludeLiked, language, tracks };
  }

  async nextWaveTracks(sessionId, lastTrackId, options = {}) {
    const client = this._requireClient();
    await this._ensureLikedIds().catch(() => {});
    const meta = this.waveSessions.get(sessionId);
    const excludeLiked = Boolean(meta?.excludeLiked);
    const language = meta?.language || 'any';
    const seedTrackId = meta?.seedTrackId || null;
    const seed =
      meta?.seed ||
      (String(sessionId).startsWith('legacy:') ? String(sessionId).slice(7) : 'user:onyourwave');

    const seen = new Set(meta?.seenIds || []);
    if (Array.isArray(options?.excludeIds)) {
      for (const raw of options.excludeIds.slice(-200)) {
        const clean = String(raw || '').split(':')[0];
        if (clean) seen.add(clean);
      }
    }
    const cleanLastId = lastTrackId ? String(lastTrackId).split(':')[0] : null;
    if (cleanLastId) seen.add(cleanLastId);

    const collected = [];
    let batchId = meta?.batchId || '';
    const queueHist = Array.isArray(meta?.queue) ? [...meta.queue] : [];
    let cursorTrackId = cleanLastId || (queueHist.length ? String(queueHist[queueHist.length - 1]).split(':')[0] : undefined);

    const collectFresh = (rawTracks) => {
      const filtered = this._filterWaveTracks(rawTracks, excludeLiked, seedTrackId, language);
      let added = 0;
      for (const t of filtered) {
        if (!t?.id || seen.has(t.id)) continue;
        seen.add(t.id);
        collected.push(t);
        added++;
      }
      return added;
    };

    const MAX_PULLS = 3;
    let useLegacy = !(meta && meta.mode === 'session' && !String(sessionId).startsWith('legacy:'));

    for (let pull = 0; pull < MAX_PULLS && collected.length < 10; pull++) {
      if (!useLegacy) {
        try {
          const queueArg = queueHist.slice(-15);
          if (cleanLastId && pull === 0 && !queueArg.some((q) => String(q).split(':')[0] === cleanLastId)) {
            queueArg.push(cleanLastId);
          }
          const res = await client.rotorSessionTracks(sessionId, {
            queue: queueArg.length ? queueArg : cursorTrackId ? [cursorTrackId] : [],
          });
          const rawTracks = (res?.sequence || [])
            .map((s) => (s?.track ? this.normalizeTrack(s.track, s.liked) : null))
            .filter(Boolean);
          if (!rawTracks.length) {
            useLegacy = true;
            continue;
          }
          batchId = res?.batchId || batchId;
          for (const t of rawTracks) {
            queueHist.push(t.albumId ? `${t.id}:${t.albumId}` : t.id);
          }
          cursorTrackId = rawTracks[rawTracks.length - 1].id;
          collectFresh(rawTracks);
        } catch {
          useLegacy = true;
        }
      } else {
        try {
          const legacy = await client.rotorStationTracks(seed, true, cursorTrackId || undefined);
          const rawTracks = (legacy?.sequence || [])
            .map((s) => (s?.track ? this.normalizeTrack(s.track, s.liked) : null))
            .filter(Boolean);
          if (!rawTracks.length) break;
          batchId = legacy?.batchId || batchId;
          for (const t of rawTracks) {
            queueHist.push(t.albumId ? `${t.id}:${t.albumId}` : t.id);
          }
          cursorTrackId = rawTracks[rawTracks.length - 1].id;
          collectFresh(rawTracks);
        } catch {
          break;
        }
      }
    }

    // Fallback pass via legacy station tracks if session mode still came up short
    if (collected.length < 6 && !useLegacy) {
      try {
        const legacy = await client.rotorStationTracks(seed, true, cursorTrackId || undefined);
        const rawTracks = (legacy?.sequence || [])
          .map((s) => (s?.track ? this.normalizeTrack(s.track, s.liked) : null))
          .filter(Boolean);
        batchId = legacy?.batchId || batchId;
        for (const t of rawTracks) {
          queueHist.push(t.albumId ? `${t.id}:${t.albumId}` : t.id);
        }
        collectFresh(rawTracks);
      } catch {
        // Non-fatal
      }
    }

    // Extra fallback via tracksSimilar on a recent anchor track so strict filters never stall
    if (collected.length < 6) {
      const anchorId =
        cursorTrackId ||
        seedTrackId ||
        (queueHist.length ? String(queueHist[queueHist.length - 1]).split(':')[0] : null);
      if (anchorId) {
        try {
          const simRes = await client.tracksSimilar(anchorId);
          const simTracks = (simRes?.similarTracks || [])
            .map((t) => this.normalizeTrack(t))
            .filter(Boolean);
          collectFresh(simTracks);
        } catch {
          // Non-fatal
        }
      }
    }

    if (meta) {
      meta.batchId = batchId;
      meta.queue = queueHist.slice(-25);
      // Cap seenIds to last 400 entries
      const seenArr = Array.from(seen);
      meta.seenIds = new Set(seenArr.length > 400 ? seenArr.slice(-400) : seenArr);
    }

    return { sessionId, batchId, tracks: collected };
  }

  async sendWaveFeedback(sessionId, type, trackId, totalPlayedSeconds = 0) {
    const client = this._requireClient();
    if (!sessionId || !type) return { ok: false };
    const meta = this.waveSessions.get(sessionId);
    const batchId = meta?.batchId || undefined;
    const cleanTrackId = trackId ? String(trackId).split(':')[0] : undefined;

    try {
      if (meta?.mode === 'session' && !String(sessionId).startsWith('legacy:')) {
        if (type === 'radioStarted') {
          await client.rotorSessionFeedbackRadioStarted(sessionId, 'ya-crossfade-player', batchId);
        } else if (type === 'trackStarted' && cleanTrackId) {
          await client.rotorSessionFeedbackTrackStarted(sessionId, cleanTrackId, batchId);
        } else if (type === 'trackFinished' && cleanTrackId) {
          await client.rotorSessionFeedbackTrackFinished(
            sessionId,
            cleanTrackId,
            Number(totalPlayedSeconds) || 0,
            batchId
          );
        } else if (type === 'skip' && cleanTrackId) {
          await client.rotorSessionFeedbackSkip(
            sessionId,
            cleanTrackId,
            Number(totalPlayedSeconds) || 0,
            batchId
          );
        } else if (cleanTrackId) {
          await client.rotorSessionFeedback(
            sessionId,
            {
              type,
              trackId: cleanTrackId,
              totalPlayedSeconds: Number(totalPlayedSeconds) || 0,
            },
            batchId
          );
        }
      } else {
        const seed = meta?.seed || 'user:onyourwave';
        await client.rotorStationFeedback(seed, type, {
          from: 'ya-crossfade-player',
          batchId,
          trackId: cleanTrackId,
          totalPlayedSeconds: Number(totalPlayedSeconds) || 0,
        });
      }
      return { ok: true };
    } catch {
      // Feedback is strictly best-effort
      return { ok: false };
    }
  }

  _setDecryptedCache(cacheKey, entry) {
    if (this.decryptedCache.has(cacheKey)) {
      this.decryptedCache.delete(cacheKey);
    }
    this.decryptedCache.set(cacheKey, entry);
    while (this.decryptedCache.size > DECRYPTED_CACHE_MAX) {
      const oldestKey = this.decryptedCache.keys().next().value;
      this.decryptedCache.delete(oldestKey);
    }
  }

  _getDecryptedCache(cacheKey) {
    if (!this.decryptedCache.has(cacheKey)) return null;
    const entry = this.decryptedCache.get(cacheKey);
    // Refresh LRU order
    this.decryptedCache.delete(cacheKey);
    this.decryptedCache.set(cacheKey, entry);
    return entry;
  }

  async resolveAudioStream(trackId, requestedQuality = 'lossless', options = {}) {
    const client = this._requireClient();
    const cleanId = String(trackId).split(':')[0];
    const quality = ['lossless', 'hq', 'nq', 'lq'].includes(requestedQuality)
      ? requestedQuality
      : 'lossless';
    const allowMp4 = options.allowMp4 !== false;
    const cacheKey = `${cleanId}:${quality}:${allowMp4 ? 'mp4' : 'nomp4'}`;

    // 1. Check decrypted buffer LRU cache
    const cachedBuf = this._getDecryptedCache(cacheKey);
    if (cachedBuf) {
      return { type: 'buffer', ...cachedBuf };
    }

    // 2. Check short-lived direct URL cache
    const cachedUrl = this.directUrlCache.get(cacheKey);
    if (cachedUrl && Date.now() - cachedUrl.resolvedAt < DIRECT_URL_TTL_MS) {
      return { type: 'url', ...cachedUrl };
    }

    // 3. Try lossless / get-file-info when requested
    if (quality === 'lossless') {
      try {
        let info = null;
        // Prefer unencrypted raw stream first
        try {
          const fi = await client.tracksFileInfo(cleanId, {
            quality: 'lossless',
            codecs: allowMp4 ? ['flac', 'flac-mp4', 'aac', 'he-aac', 'mp3'] : ['flac', 'mp3'],
            transport: 'raw',
          });
          info = fi?.downloadInfo || null;
        } catch {
          info = null;
        }

        // If no raw stream returned, try encraw only when MP4 codecs are allowed
        if (allowMp4 && (!info || !info.links().length)) {
          info = await client.tracksLosslessInfo(cleanId, 'lossless');
        }

        // Guard: if client disabled MP4, ignore any mp4/aac codec so we fall through to MP3 320
        const codecLower = (info?.codec || '').toLowerCase();
        if (!allowMp4 && (codecLower.includes('mp4') || codecLower.includes('aac'))) {
          info = null;
        }

        if (info && info.links().length > 0) {
          const mimeType = mimeTypeFromCodec(info.codec);
          const qualityLabel = qualityLabelFromCodec(info.codec, info.bitrate);

          if (!info.isEncrypted) {
            const entry = {
              url: info.getDirectLink(),
              mimeType,
              qualityLabel,
              codec: info.codec || 'flac',
              bitrate: info.bitrate || null,
              resolvedAt: Date.now(),
            };
            this.directUrlCache.set(cacheKey, entry);
            return { type: 'url', ...entry };
          } else {
            const bytes = await info.downloadBytes({ timeout: 60_000 });
            const buffer = Buffer.from(bytes);
            const entry = {
              buffer,
              mimeType,
              qualityLabel,
              codec: info.codec || 'flac',
              bitrate: info.bitrate || null,
            };
            this._setDecryptedCache(cacheKey, entry);
            return { type: 'buffer', ...entry };
          }
        }
      } catch (err) {
        console.warn(`[Audio] Lossless недоступен для ${cleanId}, откат на MP3:`, err?.message || err);
      }
    }

    // 4. Fallback or explicit lossy quality via tracksDownloadInfo
    const variants = await client.tracksDownloadInfo(cleanId, false);
    if (!variants || variants.length === 0) {
      const err = new Error('Аудиопоток недоступен для этого трека');
      err.status = 404;
      throw err;
    }

    const mp3s = variants
      .filter((v) => (v.codec || '').toLowerCase() === 'mp3')
      .sort((a, b) => (b.bitrateInKbps || 0) - (a.bitrateInKbps || 0));

    let chosen = null;
    if (mp3s.length > 0) {
      if (quality === 'lq') {
        chosen = mp3s.find((v) => (v.bitrateInKbps || 0) <= 128) || mp3s[mp3s.length - 1];
      } else if (quality === 'nq') {
        chosen = mp3s.find((v) => (v.bitrateInKbps || 0) <= 192) || mp3s[0];
      } else {
        chosen = mp3s[0]; // highest MP3 (320 or 192)
      }
    } else {
      chosen = [...variants].sort((a, b) => (b.bitrateInKbps || 0) - (a.bitrateInKbps || 0))[0];
    }

    const directUrl = await chosen.getDirectLink();
    const mimeType = mimeTypeFromCodec(chosen.codec);
    const qualityLabel = qualityLabelFromCodec(chosen.codec, chosen.bitrateInKbps);

    const entry = {
      url: directUrl,
      mimeType,
      qualityLabel,
      codec: chosen.codec || 'mp3',
      bitrate: chosen.bitrateInKbps || null,
      resolvedAt: Date.now(),
    };
    this.directUrlCache.set(cacheKey, entry);
    return { type: 'url', ...entry };
  }

  invalidateStreamCache(trackId, quality) {
    const cleanId = String(trackId).split(':')[0];
    this.directUrlCache.delete(`${cleanId}:${quality}:mp4`);
    this.directUrlCache.delete(`${cleanId}:${quality}:nomp4`);
  }

  async getTrackLyrics(trackId) {
    const client = this._requireClient();
    const cleanId = String(trackId || '').split(':')[0];
    if (!cleanId) return { synced: false, lines: [] };

    if (this.lyricsCache.has(cleanId)) {
      const cached = this.lyricsCache.get(cleanId);
      this.lyricsCache.delete(cleanId);
      this.lyricsCache.set(cleanId, cached);
      return cached;
    }

    const parseLrc = (raw) => {
      const lines = [];
      const lineRe = /^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/;
      for (const rawLine of String(raw || '').split(/\r?\n/)) {
        const m = lineRe.exec(rawLine.trim());
        if (!m) continue;
        const min = parseInt(m[1], 10);
        const sec = parseInt(m[2], 10);
        const msStr = (m[3] || '0').padEnd(3, '0').slice(0, 3);
        const ms = parseInt(msStr, 10);
        const text = m[4].trim();
        if (text) {
          lines.push({ timeSec: min * 60 + sec + ms / 1000, text });
        }
      }
      lines.sort((a, b) => a.timeSec - b.timeSec);
      return lines;
    };

    let result = { synced: false, lines: [] };
    try {
      const lrcObj = await client.tracksLyrics(cleanId, 'LRC');
      if (lrcObj?.downloadUrl) {
        const raw = await lrcObj.fetchLyrics();
        const parsed = parseLrc(raw);
        if (parsed.length > 0) {
          result = { synced: true, lines: parsed };
        }
      }
    } catch {
      // Fallback to plain TEXT below
    }

    if (!result.lines.length) {
      try {
        const textObj = await client.tracksLyrics(cleanId, 'TEXT');
        if (textObj?.downloadUrl) {
          const raw = await textObj.fetchLyrics();
          const plainLines = String(raw || '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .map((text) => ({ timeSec: null, text }));
          if (plainLines.length > 0) {
            result = { synced: false, lines: plainLines };
          }
        }
      } catch {
        // Track has no lyrics
      }
    }

    this.lyricsCache.set(cleanId, result);
    while (this.lyricsCache.size > 30) {
      const oldest = this.lyricsCache.keys().next().value;
      this.lyricsCache.delete(oldest);
    }
    return result;
  }
}

export const yandexService = new YandexMusicService();
