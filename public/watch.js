const PROGRESS_KEY = 'night_stream.progress.v1';
const LEGACY_PROGRESS_KEY = 'teraflix.progress.v1';
const HLS_CDN = '/vendor/hls.min.js';

// Keep watch progress saved under the old app name.
function migrateProgress() {
  try {
    if (localStorage.getItem(PROGRESS_KEY) === null) {
      const legacy = localStorage.getItem(LEGACY_PROGRESS_KEY);
      if (legacy !== null) localStorage.setItem(PROGRESS_KEY, legacy);
    }
    localStorage.removeItem(LEGACY_PROGRESS_KEY);
  } catch {
    /* ignore */
  }
}
migrateProgress();

const params = new URLSearchParams(location.search);
const fsid = (params.get('fsid') || '').trim();
const name = params.get('name') || `File ${fsid || '?'}`;
const remotePath = params.get('path') || '';
const kindHint = params.get('kind') || '';
const size = Number(params.get('size') || 0);
// Only allow posters served by this app, never an arbitrary remote URL.
const rawThumb = params.get('thumb') || '';
const thumb = /^\/api\/(thumb\?|stream\/)/.test(rawThumb) ? rawThumb : '';

const els = {
  stage: document.getElementById('stage'),
  title: document.getElementById('title'),
  sub: document.getElementById('sub'),
  hint: document.getElementById('hint'),
  quality: document.getElementById('quality'),
  transcodeBtn: document.getElementById('transcodeBtn'),
  downloadBtn: document.getElementById('downloadBtn'),
  backLink: document.getElementById('backLink'),
  cacheBar: document.getElementById('cacheBar'),
  toast: document.getElementById('toast'),
};

const ICONS = {
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/></svg>',
  other:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>',
};

const VIDEO_EXT = new Set(['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'ts', 'm2ts', 'flv', 'wmv', 'mpg', 'mpeg', '3gp', 'ogv']);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus', 'wma']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'heic', 'svg']);

function extOf(filename) {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

function guessKind() {
  if (['video', 'audio', 'image', 'doc', 'other'].includes(kindHint)) return kindHint;
  const ext = extOf(name);
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (['pdf', 'epub', 'mobi', 'txt', 'srt', 'vtt'].includes(ext)) return 'doc';
  return 'other';
}

const kind = guessKind();

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const value = n / 1024 ** idx;
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

function fmtTime(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

let toastTimer;
function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 4200);
}

function showHint(message) {
  els.hint.textContent = message;
  els.hint.classList.remove('hidden');
}

let statusEl = null;
function showStatus(message) {
  hideStatus();
  statusEl = document.createElement('div');
  statusEl.className = 'player-status';
  statusEl.innerHTML = '<div class="spinner"></div>';
  const text = document.createElement('div');
  text.textContent = message;
  statusEl.append(text);
  els.stage.append(statusEl);
}

function hideStatus() {
  statusEl?.remove();
  statusEl = null;
}

function readProgress() {
  try {
    const raw = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function progressFor(id) {
  const entry = readProgress()[id];
  return entry && Number.isFinite(entry.pos) && Number.isFinite(entry.dur) ? entry : null;
}

function writeProgress(pos, duration) {
  if (!fsid || !Number.isFinite(duration) || duration <= 0) return;
  const all = readProgress();
  all[fsid] = {
    fsid,
    name,
    path: remotePath,
    kind,
    size,
    thumb: thumb || null,
    pos: Math.max(0, Math.min(pos, duration)),
    dur: duration,
    updated: Date.now(),
  };
  const trimmed = Object.entries(all)
    .sort((a, b) => (b[1].updated || 0) - (a[1].updated || 0))
    .slice(0, 60);
  try {
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    /* storage full — ignore */
  }
}

function clearProgress() {
  const all = readProgress();
  if (all[fsid]) {
    delete all[fsid];
    try {
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
    } catch {
      /* ignore */
    }
  }
}

function buildUrl(suffix = '') {
  // Pass the file name so the server can pick the right Content-Type when it
  // makes a fast cached copy.
  if (!suffix) return `/api/stream/${encodeURIComponent(fsid)}?name=${encodeURIComponent(name)}`;
  return `/api/stream/${encodeURIComponent(fsid)}${suffix}`;
}

// ------------------------------------------------------------------ metadata
document.title = `${name} · Night_stream`;
els.title.textContent = name;
const parentDir = remotePath.replace(/\/[^/]+$/, '') || '/';
els.backLink.href = `/?dir=${encodeURIComponent(parentDir)}`;
els.downloadBtn.href = buildUrl(`?dl=1&name=${encodeURIComponent(name)}`);
els.quality.classList.toggle('hidden', kind !== 'video');
els.transcodeBtn.classList.toggle('hidden', kind !== 'video');

const metaLine = [kind.toUpperCase(), fmtBytes(size)].filter(Boolean).join(' · ');
els.sub.textContent = metaLine || '';

if (!fsid || !/^\d+$/.test(fsid)) {
  els.stage.innerHTML = '<div class="doc-panel"><strong>Missing file id</strong><span>Open this page from the library.</span></div>';
  els.transcodeBtn.disabled = true;
  els.downloadBtn.classList.add('hidden');
}

// --------------------------------------------------------------------- video
let video = null;
let hls = null;
let hlsModule = null;
let autoTried = false;
let lastSave = 0;

function saveProgressThrottled() {
  if (!video) return;
  const now = Date.now();
  if (now - lastSave < 4000) return;
  lastSave = now;
  writeProgress(video.currentTime, video.duration);
}

function attachResume(target) {
  const saved = progressFor(fsid);
  if (!saved) return;
  const resumeAt = Number(saved.pos) || 0;
  if (resumeAt < 10) return;

  const apply = () => {
    if (!Number.isFinite(target.duration) || target.duration <= 0) return;
    if (resumeAt >= target.duration - 15) return;
    try {
      target.currentTime = resumeAt;
      toast(`Resumed at ${fmtTime(resumeAt)}`);
    } catch {
      /* ignore */
    }
  };

  if (target.readyState >= 1) apply();
  else target.addEventListener('loadedmetadata', apply, { once: true });
}

function getHlsClass() {
  if (hlsModule) return Promise.resolve(hlsModule);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = HLS_CDN;
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      hlsModule = window.Hls || null;
      if (hlsModule) resolve(hlsModule);
      else reject(new Error('hls.js did not load'));
    };
    script.onerror = () => reject(new Error('Could not load the local video player module'));
    document.head.append(script);
  });
}

async function transcode() {
  if (!video || !remotePath) {
    showHint('This file has no remote path, so it cannot be transcoded.');
    return;
  }

  showStatus('Asking TeraBox to transcode this file… the first segments can take a few seconds.');
  els.transcodeBtn.disabled = true;

  try {
    const Hls = await getHlsClass();
    if (hls) {
      hls.destroy();
      hls = null;
    }
    video.removeAttribute('src');
    video.load();

    const playlistUrl = `/api/hls?p=${encodeURIComponent(remotePath)}&q=${encodeURIComponent(els.quality.value)}`;

    if (Hls.isSupported()) {
      // A smaller buffer reaches playable state sooner; the rest fills behind playback.
      hls = new Hls({
        maxBufferLength: 20,
        maxMaxBufferLength: 60,
        enableWorker: true,
        startLevel: -1,
        capLevelToPlayerSize: true,
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        hideStatus();
        video.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        hideStatus();
        els.transcodeBtn.disabled = false;
        if (hls) {
          hls.destroy();
          hls = null;
        }
        showHint(
          data.details === 'manifestLoadError'
            ? 'TeraBox could not start transcoding this file. It may not be a video, the session may have expired, or the file is still being prepared. Free accounts only stream up to 480p.'
            : `Transcode playback failed: ${data.details}`,
        );
      });
      hls.loadSource(playlistUrl);
      hls.attachMedia(video);
      video.play().catch(() => {});
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = playlistUrl;
      video.play().catch(() => {});
      hideStatus();
    } else {
      hideStatus();
      showHint('HLS playback is not supported in this browser.');
    }
  } catch (error) {
    hideStatus();
    showHint(`Transcode failed: ${error.message}`);
  } finally {
    els.transcodeBtn.disabled = false;
  }
}

function mountVideo() {
  video = document.createElement('video');
  video.controls = true;
  video.playsInline = true;
  // Buffer the opening seconds right away instead of waiting for a click.
  video.preload = 'auto';
  video.autoplay = false;
  if (thumb) video.poster = thumb;
  video.src = buildUrl();
  els.stage.append(video);

  attachResume(video);

  video.addEventListener('timeupdate', saveProgressThrottled);
  video.addEventListener('pause', () => video && writeProgress(video.currentTime, video.duration));
  video.addEventListener('ended', clearProgress);
  window.addEventListener('pagehide', () => {
    if (video) writeProgress(video.currentTime, video.duration);
  });

  video.addEventListener('error', () => {
    const code = video?.error?.code;
    if (code === 2) {
      showHint('Network error while loading this file from TeraBox. Try reloading, or use Transcode.');
      return;
    }
    if (code !== 4) return;

    if (!autoTried && remotePath) {
      autoTried = true;
      showHint('Your browser cannot play this format natively. Falling back to TeraBox transcoding…');
      transcode();
    } else {
      showHint('This format is not supported by your browser. Try the Transcode button, or download the file.');
    }
  });

  els.transcodeBtn.addEventListener('click', transcode);

  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: name,
        artist: 'Night_stream',
        artwork: thumb ? [{ src: thumb, sizes: '512x288', type: 'image/jpeg' }] : [],
      });
    } catch {
      /* MediaMetadata is not available everywhere */
    }
  }
}

function mountAudio() {
  video = document.createElement('audio');
  video.controls = true;
  video.preload = 'metadata';
  video.src = buildUrl();
  els.stage.append(video);
  attachResume(video);
  video.addEventListener('timeupdate', saveProgressThrottled);
  video.addEventListener('pause', () => video && writeProgress(video.currentTime, video.duration));
  video.addEventListener('ended', clearProgress);
  window.addEventListener('pagehide', () => {
    if (video) writeProgress(video.currentTime, video.duration);
  });
  video.addEventListener('error', () => showHint('Could not play this audio file. Try downloading it instead.'));
}

function mountImage() {
  showStatus('Loading image…');
  const img = document.createElement('img');
  img.alt = name;
  img.src = buildUrl();
  img.addEventListener('load', hideStatus, { once: true });
  img.addEventListener(
    'error',
    () => {
      hideStatus();
      showHint('Could not load this image from TeraBox.');
    },
    { once: true },
  );
  els.stage.append(img);
  els.downloadBtn.classList.remove('hidden');
}

function mountDocument() {
  const panel = document.createElement('div');
  panel.className = 'doc-panel';
  panel.innerHTML = ICONS[kind] || ICONS.other;
  const label = document.createElement('div');
  label.textContent = 'This file type cannot be previewed in the browser.';
  const link = document.createElement('a');
  link.className = 'primary';
  link.href = buildUrl(`?dl=1&name=${encodeURIComponent(name)}`);
  link.textContent = 'Download file';
  panel.append(label, link);
  els.stage.append(panel);
}

if (fsid && /^\d+$/.test(fsid)) {
  switch (kind) {
    case 'video':
      mountVideo();
      break;
    case 'audio':
      mountAudio();
      break;
    case 'image':
      mountImage();
      break;
    default:
      mountDocument();
  }
}

window.addEventListener('pagehide', () => {
  if (hls) hls.destroy();
});

// ---------------------------------------------------------------- fast cache
let cacheTimer = null;

function renderCache(state) {
  if (!state || state.enabled === false) {
    els.cacheBar.classList.add('hidden');
    return;
  }
  els.cacheBar.classList.remove('hidden');
  els.cacheBar.replaceChildren();

  if (state.status === 'cached') {
    const pill = document.createElement('span');
    pill.className = 'cache-pill';
    pill.textContent = '⚡ Fast copy ready — streaming from cache';
    els.cacheBar.append(pill);
    return;
  }

  if (state.status === 'copying') {
    const label = document.createElement('span');
    label.className = 'cache-label';
    const parts = state.total ? ` · ${fmtBytes(state.bytes)} / ${fmtBytes(state.total)}` : '';
    label.textContent = `Caching for fast playback… ${Math.floor(state.percent || 0)}%${parts}`;
    const track = document.createElement('div');
    track.className = 'cache-progress';
    const fill = document.createElement('span');
    fill.style.width = `${Math.max(2, state.percent || 0)}%`;
    track.append(fill);
    els.cacheBar.append(track, label);
    return;
  }

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ghost small';
  button.textContent =
    state.status === 'paused'
      ? '⚡ Resume fast copy'
      : state.status === 'error'
        ? '⚡ Retry fast copy'
        : '⚡ Cache for fast playback';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const res = await fetch(`/api/cache/${encodeURIComponent(fsid)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      renderCache(await res.json());
      scheduleCachePoll(2000);
    } catch {
      button.disabled = false;
    }
  });
  els.cacheBar.append(button);

  const note = document.createElement('span');
  note.className = state.status === 'error' ? 'cache-err' : 'cache-note';
  if (state.status === 'paused' && state.total) {
    note.textContent = `${Math.floor(state.percent || 0)}% already copied — resume where it left off`;
  } else if (state.status === 'error' && state.error) {
    note.textContent = state.error;
  } else {
    note.textContent = 'One-time copy from TeraBox · plays instantly afterwards';
  }
  els.cacheBar.append(note);
}

function scheduleCachePoll(delay) {
  clearTimeout(cacheTimer);
  cacheTimer = setTimeout(refreshCache, delay);
}

async function refreshCache() {
  try {
    const res = await fetch(`/api/cache/${encodeURIComponent(fsid)}`);
    if (!res.ok) return;
    const state = await res.json();
    renderCache(state);
    if (state.status === 'copying') scheduleCachePoll(3000);
  } catch {
    /* status is optional */
  }
}

if (fsid && /^\d+$/.test(fsid)) refreshCache();
