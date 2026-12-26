const PROGRESS_KEY = 'night_stream.progress.v1';
const LEGACY_PROGRESS_KEY = 'teraflix.progress.v1';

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
const state = {
  dir: params.get('dir') || '',
  q: (params.get('q') || '').trim(),
};
let lastLibraryLoad = 0;
let libraryRequests = 0;
let librarySeq = 0;
let quietRefresh = null;

const els = {
  searchForm: document.getElementById('searchForm'),
  searchInput: document.getElementById('searchInput'),
  crumbs: document.getElementById('crumbs'),
  title: document.getElementById('title'),
  count: document.getElementById('count'),
  refreshBtn: document.getElementById('refreshBtn'),
  grid: document.getElementById('grid'),
  empty: document.getElementById('empty'),
  continueRow: document.getElementById('continueRow'),
  continueRail: document.getElementById('continueRail'),
  clearContinue: document.getElementById('clearContinue'),
  acct: document.getElementById('acct'),
  logoutBtn: document.getElementById('logoutBtn'),
  toast: document.getElementById('toast'),
  uploadBtn: document.getElementById('uploadBtn'),
  uploadModal: document.getElementById('uploadModal'),
  uploadClose: document.getElementById('uploadClose'),
  uploaderInput: document.getElementById('uploaderInput'),
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('fileInput'),
  uploadList: document.getElementById('uploadList'),
  uploadStart: document.getElementById('uploadStart'),
  uploadStatus: document.getElementById('uploadStatus'),
  uploadLimit: document.getElementById('uploadLimit'),
  uploadDirLabel: document.getElementById('uploadDirLabel'),
  uploadView: document.getElementById('uploadView'),
  tierGuide: document.getElementById('tierGuide'),
  tierSmall: document.getElementById('tierSmall'),
  tierHot: document.getElementById('tierHot'),
  tierLarge: document.getElementById('tierLarge'),
  uploadModeNote: document.getElementById('uploadModeNote'),
};

const ICONS = {
  folder:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2.5h7A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5Z"/></svg>',
  video:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10 9.5v5l4.5-2.5Z"/></svg>',
  audio:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
  image:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="9.5" r="1.6"/><path d="m4 17 5-5 4 4 3-3 4 4"/></svg>',
  doc:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/></svg>',
  other:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5Z"/></svg>',
  inbox:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 13h4l2 3h4l2-3h4"/><path d="M5.5 5h13l2.5 8v4.5a2 2 0 0 1-2 2h-14a2 2 0 0 1-2-2V13Z"/></svg>',
};

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const value = n / 1024 ** idx;
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

// Tier limits are configured in MiB and should read exactly, e.g. 1.25 GB.
function fmtThreshold(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  const mib = n / (1024 * 1024);
  if (mib >= 1024) return `${Number((mib / 1024).toFixed(2))} GB`;
  if (mib >= 1) return `${Number(mib.toFixed(2))} MB`;
  return fmtBytes(n);
}

function fmtDate(seconds) {
  if (!seconds) return '';
  return new Date(seconds * 1000).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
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

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { accept: 'application/json', ...(options.headers || {}) },
    ...options,
  });
  if (res.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error('Not signed in');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function readProgress() {
  try {
    const raw = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeProgress(all) {
  try {
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
  } catch {
    /* storage full or private mode — ignore */
  }
}

function parentDirOf(p) {
  if (!p || p === '/') return '/';
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '/' : p.slice(0, idx);
}

function safeThumb(value) {
  // Only posters served through this app; localStorage entries should not be
  // able to turn the grid into a beacon to another origin.
  return typeof value === 'string' && /^\/api\/(thumb\?|stream\/)/.test(value) ? value : null;
}

function watchHref(item) {
  const query = new URLSearchParams({
    fsid: item.id,
    path: item.path || '',
    name: item.name || '',
    kind: item.kind || 'other',
    size: String(item.size || 0),
  });
  const thumb = safeThumb(item.thumb);
  if (thumb) query.set('thumb', thumb);
  return `/watch?${query.toString()}`;
}

function buildCard(item, options = {}) {
  const card = document.createElement('a');
  card.className = 'card';
  card.href = item.isDir ? `/?dir=${encodeURIComponent(item.path)}` : watchHref(item);
  card.title = item.name;

  const poster = document.createElement('div');
  poster.className = `poster kind-${item.kind || 'other'}`;

  const thumb = safeThumb(item.thumb);
  if (thumb) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = thumb;
    img.addEventListener('error', () => img.remove(), { once: true });
    poster.append(img);
  }

  const glyph = document.createElement('div');
  glyph.className = 'glyph';
  glyph.innerHTML = ICONS[item.kind] || ICONS.other;
  poster.append(glyph);

  if (!item.isDir && item.kind !== 'folder') {
    const badge = document.createElement('span');
    badge.className = 'kind-badge';
    badge.textContent = item.kind;
    poster.append(badge);
  }

  if (item.size > 0) {
    const size = document.createElement('span');
    size.className = 'size-badge';
    size.textContent = fmtBytes(item.size);
    poster.append(size);
  }

  if (item.kind === 'video' || item.kind === 'audio') {
    const play = document.createElement('div');
    play.className = 'play-badge';
    play.innerHTML = `<span>${ICONS.play}</span>`;
    poster.append(play);
  }

  const fraction = Number(options.progress) || 0;
  if (fraction > 0) {
    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    fill.style.width = `${Math.min(100, Math.max(2, fraction * 100))}%`;
    track.append(fill);
    poster.append(track);
  }

  const meta = document.createElement('div');
  meta.className = 'meta';
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = item.name;
  const sub = document.createElement('div');
  sub.className = 'sub';
  sub.textContent = options.subtitle || (item.isDir ? 'Folder' : fmtBytes(item.size));
  meta.append(name, sub);

  const action = document.createElement('span');
  action.className = 'card-action';
  action.textContent =
    options.action ||
    (item.isDir ? 'Open folder' : item.kind === 'video' || item.kind === 'audio' ? 'Play now' : 'Open file');

  card.append(poster, meta, action);
  return card;
}

function skeletonGrid(count = 12) {
  els.grid.replaceChildren();
  for (let i = 0; i < count; i += 1) {
    const card = document.createElement('div');
    card.className = 'card skeleton';
    card.innerHTML = '<div class="poster"></div><div class="line"></div><div class="line short"></div>';
    els.grid.append(card);
  }
}

function renderCrumbs(crumbs) {
  els.crumbs.replaceChildren();
  crumbs.forEach((crumb, index) => {
    if (index > 0) {
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '/';
      els.crumbs.append(sep);
    }
    const link = document.createElement('a');
    link.href = `/?dir=${encodeURIComponent(crumb.dir)}`;
    link.textContent = crumb.name;
    if (index === crumbs.length - 1) link.classList.add('current');
    els.crumbs.append(link);
  });
}

function renderItems(items, context = {}) {
  els.grid.replaceChildren();
  els.count.textContent = items.length ? `${items.length} item${items.length === 1 ? '' : 's'}` : '';

  if (!items.length) {
    els.empty.classList.remove('hidden');
    els.empty.innerHTML = ICONS.inbox; // fixed markup, never user input
    const strong = document.createElement('strong');
    strong.textContent = 'Nothing here';
    const span = document.createElement('span');
    span.textContent = context.emptyMessage || 'This folder is empty.';
    els.empty.append(strong, span);
    return;
  }

  els.empty.classList.add('hidden');
  const frag = document.createDocumentFragment();
  for (const item of items) {
    const subtitle = context.showPath
      ? item.path.replace(/\/[^/]+$/, '') || '/'
      : undefined;
    frag.append(buildCard(item, { subtitle }));
  }
  els.grid.append(frag);
}

async function renderContinue(current = null, seq = null) {
  const progress = readProgress();
  let entries = Object.values(progress)
    .filter((entry) => entry && entry.fsid && (entry.kind === 'video' || entry.kind === 'audio'))
    .sort((a, b) => (b.updated || 0) - (a.updated || 0))
    .slice(0, 12);

  // Resume entries live in localStorage, so a file deleted in TeraBox would linger
  // here forever. Check each parent folder once and drop entries whose file is gone.
  if (entries.length) {
    const dirs = [...new Set(entries.map((entry) => parentDirOf(entry.path)))];
    const listings = new Map();
    await Promise.all(
      dirs.map(async (dir) => {
        if (current && current.dir === dir) {
          listings.set(dir, new Set(current.items.map((item) => item.id)));
          return;
        }
        try {
          const data = await api(`/api/library?dir=${encodeURIComponent(dir)}`);
          listings.set(dir, new Set(data.items.map((item) => item.id)));
        } catch {
          listings.set(dir, null); // unknown — keep the entry rather than guess
        }
      }),
    );

    // A newer refresh started while this one was checking listings.
    if (seq !== null && seq !== librarySeq) return;

    let pruned = 0;
    for (const entry of entries) {
      const ids = listings.get(parentDirOf(entry.path));
      if (ids && !ids.has(entry.fsid)) {
        delete progress[entry.fsid];
        pruned += 1;
      }
    }
    if (pruned) {
      writeProgress(progress);
      entries = entries.filter((entry) => progress[entry.fsid]);
    }
  }

  els.continueRail.replaceChildren();
  if (!entries.length) {
    els.continueRow.classList.add('hidden');
    return;
  }

  const frag = document.createDocumentFragment();
  for (const entry of entries) {
    const item = {
      id: entry.fsid,
      name: entry.name,
      path: entry.path,
      kind: entry.kind,
      size: entry.size || 0,
      thumb: entry.thumb || null,
      isDir: false,
    };
    const fraction = entry.dur ? entry.pos / entry.dur : 0;
    frag.append(
      buildCard(item, {
        progress: fraction,
        action: 'Resume',
        subtitle: entry.dur ? `${fmtTime(entry.pos)} of ${fmtTime(entry.dur)}` : 'Resume',
      }),
    );
  }
  els.continueRail.append(frag);
  els.continueRow.classList.remove('hidden');
}

function setAccount(account) {
  if (!account || !account.loggedIn) {
    els.acct.textContent = '';
    return;
  }
  const used = Number(account.used) || 0;
  const total = Number(account.total) || 0;
  if (used && total) {
    els.acct.textContent = `${fmtBytes(used)} of ${fmtBytes(total)} used`;
  } else if (used) {
    els.acct.textContent = `${fmtBytes(used)} used`;
  } else {
    els.acct.textContent = 'TeraBox connected';
  }
}

async function loadLibrary({ refresh = false, quiet = false } = {}) {
  const seq = (librarySeq += 1);
  libraryRequests += 1;
  if (!quiet) {
    skeletonGrid();
    els.title.textContent = 'Library';
  }
  try {
    const data = await api(
      `/api/library?dir=${encodeURIComponent(state.dir)}${refresh ? '&refresh=1' : ''}`,
    );
    // A newer load started while this one was in flight; drop the stale result.
    if (seq !== librarySeq) return;
    state.dir = data.dir;
    const atRoot = data.crumbs.length <= 1;
    renderCrumbs(data.crumbs);
    els.title.textContent = atRoot ? 'Library' : data.crumbs[data.crumbs.length - 1].name;
    renderItems(data.items);
    setAccount(data.account);
    lastLibraryLoad = Date.now();
    if (atRoot) await renderContinue(data, seq).catch(() => {});
    else els.continueRow.classList.add('hidden');
  } finally {
    libraryRequests -= 1;
  }
}

function setRefreshBusy(busy) {
  els.refreshBtn.classList.toggle('is-refreshing', busy);
  els.refreshBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
  els.refreshBtn.title = busy
    ? 'Updating library in the background…'
    : 'Reload this folder from TeraBox';
}

// Refresh in place: keep the current grid on screen while TeraBox answers and
// keep the last good view if the request fails. Only fresh data replaces it.
function refreshLibraryInBackground({ force = false } = {}) {
  if (!force && quietRefresh) return quietRefresh;
  if (!force && libraryRequests > 0) return Promise.resolve();

  const request = loadLibrary({ refresh: true, quiet: true });
  quietRefresh = request;
  setRefreshBusy(true);
  request
    .then(
      () => {},
      () => {},
    )
    .finally(() => {
      if (quietRefresh !== request) return;
      quietRefresh = null;
      setRefreshBusy(false);
    });
  return request;
}

async function loadSearch() {
  skeletonGrid(8);
  els.title.textContent = `Results for “${state.q}”`;
  const data = await api(`/api/search?q=${encodeURIComponent(state.q)}`);
  renderCrumbs([{ name: 'Home', dir: '/' }, { name: `Search: ${state.q}`, dir: state.dir || '/' }]);
  renderItems(data.items, {
    showPath: true,
    emptyMessage: `No files matching “${state.q}”. TeraBox search only looks at file names.`,
  });
  els.continueRow.classList.add('hidden');
}

els.searchForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const query = els.searchInput.value.trim();
  if (!query) {
    location.href = '/';
    return;
  }
  location.href = `/?q=${encodeURIComponent(query)}`;
});

els.logoutBtn.addEventListener('click', async () => {
  try {
    await fetch('/api/logout', { method: 'POST' });
  } catch {
    /* ignore */
  }
  location.href = '/login';
});

els.refreshBtn.addEventListener('click', async () => {
  els.refreshBtn.disabled = true;
  try {
    if (quietRefresh) await quietRefresh;
    else await loadLibrary({ refresh: true });
    toast('Library refreshed');
  } catch (error) {
    toast(error.message);
  } finally {
    els.refreshBtn.disabled = false;
  }
});

els.clearContinue.addEventListener('click', () => {
  if (!confirm('Clear all playback history? Resume positions will be removed.')) return;
  writeProgress({});
  els.continueRail.replaceChildren();
  els.continueRow.classList.add('hidden');
  toast('Playback history cleared');
});

// TeraBox can change underneath us (files added or deleted in the app). Re-read
// the folder when the tab comes back into focus instead of trusting the cache.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || state.q) return;
  if (Date.now() - lastLibraryLoad < 5000) return;
  refreshLibraryInBackground();
});

document.addEventListener('keydown', (event) => {
  if (!els.uploadModal.classList.contains('hidden')) {
    if (event.key === 'Escape') closeUpload();
    return;
  }
  if (event.key === '/' && document.activeElement !== els.searchInput) {
    event.preventDefault();
    els.searchInput.focus();
  }
});

if (state.q) {
  els.searchInput.value = state.q;
  loadSearch().catch((error) => {
    toast(error.message);
    els.grid.replaceChildren();
  });
} else {
  loadLibrary().catch((error) => {
    toast(error.message);
    skeletonGrid(0);
    els.empty.classList.remove('hidden');
    els.empty.innerHTML = ICONS.inbox;
    const strong = document.createElement('strong');
    strong.textContent = 'Could not load the library';
    const span = document.createElement('span');
    span.textContent = error.message;
    els.empty.append(strong, span);
  });
}

/* ------------------------------------------------------------------ uploads */
const UPLOADER_KEY = 'night_stream.uploader';
const uploadState = {
  enabled: false,
  managed: false,
  maxBytes: 0,
  smallMaxBytes: 0,
  hotMaxBytes: 0,
  idleMoveDays: 0,
  dir: '',
  files: [],
  busy: false,
};

function setUploadStatus(text) {
  els.uploadStatus.textContent = text || '';
}

function openUpload() {
  if (!uploadState.enabled) return;
  els.uploadModal.classList.remove('hidden');
  document.body.classList.add('modal-open');
  els.uploadView.classList.add('hidden');
  setUploadStatus('');
  els.uploaderInput.focus();
}

function closeUpload() {
  if (uploadState.busy) return;
  els.uploadModal.classList.add('hidden');
  document.body.classList.remove('modal-open');
}

function refreshStartState() {
  const pending = uploadState.files.some(
    (entry) => entry.status === 'queued' || entry.status === 'error',
  );
  els.uploadStart.disabled = uploadState.busy || !pending;
  els.uploadStart.textContent = uploadState.busy ? 'Uploading…' : 'Upload';
}

function makeRow(entry) {
  const row = document.createElement('li');
  row.className = 'upload-item';

  const meta = document.createElement('div');
  meta.className = 'upload-meta';
  const name = document.createElement('span');
  name.className = 'upload-name';
  name.textContent = entry.file.name;
  name.title = entry.file.name;
  const pct = document.createElement('span');
  pct.className = 'upload-pct';
  meta.append(name, pct);

  const bar = document.createElement('div');
  bar.className = 'upload-bar';
  const fill = document.createElement('span');
  bar.append(fill);

  const msg = document.createElement('div');
  msg.className = 'upload-msg';
  msg.textContent = 'Queued';

  row.append(meta, bar, msg);
  els.uploadList.append(row);
  Object.assign(entry, { row, fill, pct, msg });
}

function updateRow(entry) {
  if (!entry.row) return;

  entry.fill.style.width = `${Math.round(entry.progress * 100)}%`;
  entry.row.classList.toggle('done', entry.status === 'done');
  entry.row.classList.toggle('error', entry.status === 'error');

  if (entry.status === 'queued') {
    entry.pct.textContent = fmtBytes(entry.file.size);
    entry.msg.textContent = 'Queued';
  } else if (entry.status === 'uploading') {
    entry.pct.textContent = `${Math.round(entry.progress * 100)}%`;
    entry.msg.textContent = entry.message || 'Uploading…';
  } else if (entry.status === 'done') {
    const storage = doneStorageLabel(entry);
    entry.pct.textContent = 'Done';
    entry.msg.textContent = storage
      ? `${fmtBytes(entry.file.size)} · ${storage}`
      : fmtBytes(entry.file.size);
  } else {
    entry.pct.textContent = 'Failed';
    entry.msg.textContent = entry.message || 'Upload failed';
  }
}

function addFiles(fileList) {
  let added = 0;

  for (const file of Array.from(fileList || [])) {
    if (!file || !file.name) continue;
    if (!file.size) {
      toast(`${file.name} is empty`);
      continue;
    }
    if (uploadState.maxBytes && file.size > uploadState.maxBytes) {
      toast(`${file.name} is larger than ${fmtBytes(uploadState.maxBytes)}`);
      continue;
    }

    const duplicate = uploadState.files.some(
      (entry) =>
        entry.file.name === file.name &&
        entry.file.size === file.size &&
        entry.file.lastModified === file.lastModified,
    );
    if (duplicate) continue;

    const entry = { file, status: 'queued', progress: 0, message: '' };
    uploadState.files.push(entry);
    makeRow(entry);
    updateRow(entry);
    added += 1;
  }

  if (added) refreshStartState();
}

function apiJson(path, payload, extra = {}) {
  return api(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    ...extra,
  });
}

function uploadPart(url, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress(event.loaded);
    });
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        // CompleteMultipartUpload needs the ETag; the bucket CORS config must
        // expose this response header to the app origin.
        const etag = xhr.getResponseHeader('ETag');
        if (!etag) {
          reject(new Error('Storage did not return an ETag (expose ETag in bucket CORS)'));
          return;
        }
        resolve(etag);
      } else {
        reject(new Error(`Storage upload failed (${xhr.status})`));
      }
    });
    xhr.addEventListener('error', () =>
      reject(new Error('Network error uploading to storage (check bucket CORS)')),
    );
    xhr.addEventListener('abort', () => reject(new Error('Upload cancelled')));
    xhr.send(blob);
  });
}

async function directUpload(entry, plan) {
  const { id, partSize } = plan;
  const totalParts = Math.ceil(entry.file.size / partSize);
  const etags = new Array(totalParts);
  const loaded = new Array(totalParts).fill(0);
  const label =
    plan.mode === 's3'
      ? 'S3 staging'
      : uploadState.smallMaxBytes && entry.file.size <= uploadState.smallMaxBytes
        ? 'B2 permanent'
        : uploadState.smallMaxBytes
          ? 'B2 hot'
          : 'B2';
  let nextPart = 0;
  let firstError = null;

  const refreshProgress = () => {
    const bytes = loaded.reduce((sum, value) => sum + value, 0);
    entry.progress = Math.min(0.99, bytes / entry.file.size);
    entry.message = `Uploading to ${label}…`;
    updateRow(entry);
  };

  const worker = async () => {
    while (!firstError) {
      const index = nextPart;
      nextPart += 1;
      if (index >= totalParts) return;

      const partNumber = index + 1;
      const start = index * partSize;
      const end = Math.min(entry.file.size, start + partSize);
      const blob = entry.file.slice(start, end);
      try {
        const part = await apiJson('/api/upload/part-url', { id, partNumber });
        const etag = await uploadPart(part.url, blob, (bytes) => {
          loaded[index] = Math.min(end - start, bytes);
          refreshProgress();
        });
        loaded[index] = end - start;
        etags[index] = { PartNumber: partNumber, ETag: etag };
        refreshProgress();
      } catch (error) {
        firstError = error;
        return;
      }
    }
  };

  try {
    refreshProgress();
    const workers = Array.from({ length: Math.min(3, totalParts) }, () => worker());
    await Promise.all(workers);
    if (firstError) throw firstError;

    entry.progress = 0.99;
    entry.message = 'Finalizing upload…';
    updateRow(entry);
    return await apiJson('/api/upload/complete', { id, parts: etags });
  } catch (error) {
    try {
      await apiJson('/api/upload/abort', { id }, { keepalive: true });
    } catch {
      /* best effort cleanup */
    }
    throw error;
  }
}

function uploadToTeraBox(entry, uploader, name) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    xhr.responseType = 'json';

    xhr.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable) return;
      entry.progress = Math.min(0.99, event.loaded / event.total);
      entry.message = entry.progress >= 0.99 ? 'Saving to TeraBox…' : 'Uploading to TeraBox…';
      updateRow(entry);
    });

    xhr.addEventListener('load', () => {
      if (xhr.status === 401) {
        location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
        reject(new Error('Not signed in'));
        return;
      }
      const data = xhr.response || {};
      if (xhr.status >= 200 && xhr.status < 300) {
        entry.progress = 1;
        resolve(data);
      } else {
        reject(new Error(data.error || `Upload failed (${xhr.status})`));
      }
    });
    xhr.addEventListener('error', () => reject(new Error('Network error while uploading')));
    xhr.addEventListener('abort', () => reject(new Error('Upload cancelled')));

    const form = new FormData();
    form.append('uploader', uploader);
    if (name) form.append('name', name);
    form.append('file', entry.file);
    xhr.send(form);
  });
}

function doneStorageLabel(entry) {
  if (entry.storage === 's3') return 'S3 staging';
  if (entry.storage === 'b2') {
    if (!uploadState.smallMaxBytes) return 'B2';
    return entry.file.size <= uploadState.smallMaxBytes ? 'B2 permanent' : 'B2 hot';
  }
  if (entry.storage === 'terabox') return 'TeraBox';
  return '';
}

async function uploadOne(entry) {
  const uploader = els.uploaderInput.value.trim();
  const plan = await apiJson('/api/upload/plan', {
    name: entry.file.name,
    size: entry.file.size,
    uploader,
  });
  if (plan.mode === 'b2' || plan.mode === 's3') {
    const result = await directUpload(entry, plan);
    entry.storage = result?.storage || plan.tier || plan.mode;
    return result;
  }
  const result = await uploadToTeraBox(entry, uploader, plan.name);
  entry.storage = 'terabox';
  return result;
}

async function startUpload() {
  if (uploadState.busy) return;

  const pending = uploadState.files.filter(
    (entry) => entry.status === 'queued' || entry.status === 'error',
  );
  if (!pending.length) return;

  uploadState.busy = true;
  els.uploadView.classList.add('hidden');
  els.uploaderInput.disabled = true;
  refreshStartState();

  try {
    const uploader = els.uploaderInput.value.trim();
    if (uploader) localStorage.setItem(UPLOADER_KEY, uploader);
    else localStorage.removeItem(UPLOADER_KEY);
  } catch {
    /* private mode */
  }

  let done = 0;
  let failed = 0;
  let lastDir = uploadState.dir;

  for (let index = 0; index < pending.length; index += 1) {
    const entry = pending[index];
    entry.status = 'uploading';
    entry.progress = 0;
    entry.message = 'Uploading…';
    updateRow(entry);
    setUploadStatus(`Uploading ${index + 1} of ${pending.length}…`);

    try {
      const data = await uploadOne(entry);
      if (data && typeof data.dir === 'string') lastDir = data.dir;
      entry.status = 'done';
      done += 1;
    } catch (error) {
      entry.status = 'error';
      entry.message = error.message;
      failed += 1;
    }
    updateRow(entry);
  }

  uploadState.busy = false;
  els.uploaderInput.disabled = false;
  refreshStartState();

  if (done) {
    toast(`Uploaded ${done} file${done === 1 ? '' : 's'} to ${lastDir}`);
    els.uploadView.href = `/?dir=${encodeURIComponent(lastDir)}`;
    els.uploadView.classList.remove('hidden');
    if (!state.q) await refreshLibraryInBackground({ force: true }).catch(() => {});
  }

  setUploadStatus(
    failed
      ? `${done} uploaded, ${failed} failed. Try the failed files again.`
      : done
        ? 'All files uploaded.'
        : '',
  );
}

async function initUpload() {
  try {
    const info = await api('/api/upload/info');
    if (!info.enabled) return;

    uploadState.enabled = true;
    uploadState.managed = Boolean(info.managed);
    uploadState.maxBytes = Number(info.maxBytes) || 0;
    uploadState.smallMaxBytes = Number(info.smallMaxBytes) || 0;
    uploadState.hotMaxBytes = Number(info.hotMaxBytes) || 0;
    uploadState.idleMoveDays = Number(info.idleMoveDays) || 0;
    uploadState.dir = info.dir || '/Community';
    els.uploadLimit.textContent = `up to ${fmtBytes(uploadState.maxBytes)}`;
    els.uploadDirLabel.textContent = uploadState.dir;

    if (uploadState.managed) {
      if (els.tierSmall && uploadState.smallMaxBytes) {
        els.tierSmall.textContent = fmtThreshold(uploadState.smallMaxBytes);
      }
      if (uploadState.hotMaxBytes) {
        if (els.tierHot) els.tierHot.textContent = fmtThreshold(uploadState.hotMaxBytes);
        if (els.tierLarge) els.tierLarge.textContent = fmtThreshold(uploadState.hotMaxBytes);
      }
      if (uploadState.idleMoveDays) {
        for (const node of els.tierGuide?.querySelectorAll('.tier-idle') || []) {
          node.textContent = String(uploadState.idleMoveDays);
        }
      }
      els.uploadModeNote.textContent = 'Direct upload to private storage';
      els.tierGuide.classList.remove('hidden');
    }

    els.uploadBtn.classList.remove('hidden');

    try {
      els.uploaderInput.value = localStorage.getItem(UPLOADER_KEY) || '';
    } catch {
      /* private mode */
    }
  } catch {
    /* uploads unavailable */
  }
}

els.uploadBtn.addEventListener('click', openUpload);
els.uploadClose.addEventListener('click', closeUpload);
els.uploadModal.querySelector('[data-upload-close]').addEventListener('click', closeUpload);
els.uploadStart.addEventListener('click', startUpload);

els.dropzone.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('click', (event) => event.stopPropagation());
els.dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    els.fileInput.click();
  }
});

els.fileInput.addEventListener('change', () => {
  addFiles(els.fileInput.files);
  els.fileInput.value = '';
});

for (const type of ['dragenter', 'dragover']) {
  els.dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    els.dropzone.classList.add('dragging');
  });
}
for (const type of ['dragleave', 'dragend']) {
  els.dropzone.addEventListener(type, () => els.dropzone.classList.remove('dragging'));
}
els.dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  els.dropzone.classList.remove('dragging');
  addFiles(event.dataTransfer?.files);
});

// Dropping files outside the drop zone should not navigate away from the app.
window.addEventListener('dragover', (event) => {
  if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
});

window.addEventListener('beforeunload', (event) => {
  if (!uploadState.busy) return;
  event.preventDefault();
  event.returnValue = '';
});

initUpload();
