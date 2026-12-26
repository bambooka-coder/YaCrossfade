const _probeAudio = typeof Audio !== 'undefined' ? new Audio() : null;
export const SUPPORTS_MP4_AUDIO = Boolean(
  _probeAudio &&
    (_probeAudio.canPlayType('audio/mp4; codecs="flac"') ||
      _probeAudio.canPlayType('audio/mp4; codecs="mp4a.40.2"'))
);

async function requestJson(url, options = {}) {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  });

  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    data = await res.json();
  }

  if (!res.ok) {
    const err = new Error(data?.error || `Ошибка сервера (${res.status})`);
    err.status = res.status;
    throw err;
  }

  return data;
}

export const api = {
  health: () => requestJson('/api/health'),

  loginWithToken: (token) =>
    requestJson('/api/auth/token', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),

  startDeviceAuth: () =>
    requestJson('/api/auth/device/start', {
      method: 'POST',
    }),

  pollDeviceAuth: (sessionId) =>
    requestJson('/api/auth/device/poll', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    }),

  logout: () =>
    requestJson('/api/auth/logout', {
      method: 'POST',
    }),

  search: (q, type = 'all', page = 0) =>
    requestJson(`/api/search?q=${encodeURIComponent(q)}&type=${encodeURIComponent(type)}&page=${page}`),

  getLikes: () => requestJson('/api/likes'),

  likeTrack: (trackId) =>
    requestJson(`/api/likes/${encodeURIComponent(trackId)}`, { method: 'POST' }),

  unlikeTrack: (trackId) =>
    requestJson(`/api/likes/${encodeURIComponent(trackId)}`, { method: 'DELETE' }),

  getPlaylists: () => requestJson('/api/playlists'),

  createPlaylist: (title) =>
    requestJson('/api/playlists', {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),

  addTrackToPlaylist: (kind, trackId, albumId = null) =>
    requestJson(`/api/playlists/${encodeURIComponent(kind)}/tracks`, {
      method: 'POST',
      body: JSON.stringify({ trackId, albumId }),
    }),

  getPlaylistTracks: (uid, kind) =>
    requestJson(`/api/playlists/${encodeURIComponent(uid)}/${encodeURIComponent(kind)}`),

  getAlbum: (albumId) => requestJson(`/api/albums/${encodeURIComponent(albumId)}`),

  getArtist: (artistId) => requestJson(`/api/artists/${encodeURIComponent(artistId)}`),

  startWave: (seed = 'user:onyourwave', options = {}) =>
    requestJson('/api/wave/start', {
      method: 'POST',
      body: JSON.stringify({ seed, ...options }),
    }),

  nextWaveTracks: (sessionId, lastTrackId, excludeIds = []) =>
    requestJson('/api/wave/next', {
      method: 'POST',
      body: JSON.stringify({ sessionId, lastTrackId, excludeIds }),
    }),

  sendWaveFeedback: (sessionId, type, trackId, totalPlayedSeconds = 0) =>
    requestJson('/api/wave/feedback', {
      method: 'POST',
      body: JSON.stringify({ sessionId, type, trackId, totalPlayedSeconds }),
    }).catch(() => ({ ok: false })),

  getTrackMeta: (trackId) => requestJson(`/api/track/${encodeURIComponent(trackId)}/meta`),

  getSets: () => requestJson('/api/sets'),

  saveSets: (payload) =>
    requestJson('/api/sets', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  getCues: () => requestJson('/api/cues'),

  saveCue: (trackId, cue) =>
    requestJson(`/api/cues/${encodeURIComponent(trackId)}`, {
      method: 'PUT',
      body: JSON.stringify(cue),
    }),

  getLyrics: (trackId) =>
    requestJson(`/api/track/${encodeURIComponent(trackId)}/lyrics`),

  getGuestInfo: (host = '') =>
    requestJson(`/api/guest/info${host ? `?host=${encodeURIComponent(host)}` : ''}`),

  getGuestRequests: () => requestJson('/api/guest/requests'),

  updateGuestRequest: (id, status) =>
    requestJson(`/api/guest/requests/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  clearGuestRequests: () =>
    requestJson('/api/guest/requests', { method: 'DELETE' }),

  updateGuestNowPlaying: (track) =>
    requestJson('/api/guest/now-playing', {
      method: 'POST',
      body: JSON.stringify(track || {}),
    }).catch(() => ({ ok: false })),

  updateGuestSettings: (settings) =>
    requestJson('/api/guest/settings', {
      method: 'POST',
      body: JSON.stringify(settings || {}),
    }).catch(() => ({ ok: false })),

  getFallbackTracks: () => requestJson('/api/fallback'),

  pickFallbackFolder: () =>
    requestJson('/api/fallback/pick-folder', { method: 'POST' }),

  setFallbackFolder: (folderPath) =>
    requestJson('/api/fallback/folder', {
      method: 'PUT',
      body: JSON.stringify({ folderPath }),
    }),

  uploadFallbackFile: async (file) => {
    const res = await fetch('/api/fallback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name),
      },
      body: file,
    });
    let data = null;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      data = await res.json();
    }
    if (!res.ok) {
      const err = new Error(data?.error || `Ошибка загрузки (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  },

  deleteFallbackTrack: (filename) =>
    requestJson(`/api/fallback/${encodeURIComponent(filename)}`, {
      method: 'DELETE',
    }),

  // Venue Branding (configurable per club)
  getBranding: () => requestJson('/api/branding'),

  saveBranding: (payload) =>
    requestJson('/api/branding', {
      method: 'PUT',
      body: JSON.stringify(payload || {}),
    }),

  uploadBrandingLogo: (dataUrl) =>
    requestJson('/api/branding/logo', {
      method: 'POST',
      body: JSON.stringify({ dataUrl }),
    }),

  resetBrandingLogo: () =>
    requestJson('/api/branding/logo', { method: 'DELETE' }),

  // Host remote control & Stage interactive (Stage 2)
  getHostConfig: () => requestJson('/api/host/config'),

  setHostPin: (pin) =>
    requestJson('/api/host/config', {
      method: 'PUT',
      body: JSON.stringify({ pin }),
    }),

  pollHostCommands: () => requestJson('/api/host/commands'),

  pushHostState: (payload) =>
    requestJson('/api/host/state', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }).catch(() => ({ ok: false })),

  getGuestInteractive: () => requestJson('/api/guest/interactive'),

  updateGuestGreeting: (id, status) =>
    requestJson(`/api/guest/greetings/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  clearGuestGreetings: () =>
    requestJson('/api/guest/greetings', { method: 'DELETE' }),

  startBattle: (options, durationSec = 45, title = 'Баттл за следующий трек') =>
    requestJson('/api/battle/start', {
      method: 'POST',
      body: JSON.stringify({ options, durationSec, title }),
    }),

  stopBattle: () =>
    requestJson('/api/battle/stop', { method: 'POST' }),

  // Local MDX-Net ONNX Studio Vocal Remover
  getKaraokeStatus: () => requestJson('/api/karaoke/status'),

  startKaraokeSeparate: (trackId, body = {}) =>
    requestJson(`/api/karaoke/separate/${encodeURIComponent(trackId)}`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  getKaraokeJob: (trackId) =>
    requestJson(`/api/karaoke/job/${encodeURIComponent(trackId)}`),

  getKaraokeStreamUrl: (trackId) =>
    `/api/karaoke/stream/${encodeURIComponent(String(trackId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120))}`,

  // Stage 4: Sber GigaChat AI Studio
  getAiConfig: () => requestJson('/api/ai/config'),

  saveAiConfig: (payload) =>
    requestJson('/api/ai/config', {
      method: 'PUT',
      body: JSON.stringify(payload || {}),
    }),

  generateAiPlaylist: (payload) =>
    requestJson('/api/ai/playlist', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  generateAiToast: (payload) =>
    requestJson('/api/ai/toast', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  getStreamUrl: (trackId, quality = 'lossless') =>
    `/api/stream/${encodeURIComponent(trackId)}?quality=${encodeURIComponent(quality)}${SUPPORTS_MP4_AUDIO ? '' : '&mp4=0'}`,

  getCoverUrl: (uri) => {
    if (!uri) return '';
    if (uri.startsWith('data:')) return uri;
    return `/api/cover?url=${encodeURIComponent(uri)}`;
  },
};
