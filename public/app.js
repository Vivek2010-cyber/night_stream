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

const els = {
  searchForm: document.getElementById('searchForm'),
  searchInput: document.getElementById('searchInput'),
  crumbs: document.getElementById('crumbs'),
  title: document.getElementById('title'),
  count: document.getElementById('count'),
  grid: document.getElementById('grid'),
  empty: document.getElementById('empty'),
  continueRow: document.getElementById('continueRow'),
  continueRail: document.getElementById('continueRail'),
  acct: document.getElementById('acct'),
  logoutBtn: document.getElementById('logoutBtn'),
  toast: document.getElementById('toast'),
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

function watchHref(item) {
  const query = new URLSearchParams({
    fsid: item.id,
    path: item.path || '',
    name: item.name || '',
    kind: item.kind || 'other',
    size: String(item.size || 0),
  });
  if (item.thumb) query.set('thumb', item.thumb);
  return `/watch?${query.toString()}`;
}

function buildCard(item, options = {}) {
  const card = document.createElement('a');
  card.className = 'card';
  card.href = item.isDir ? `/?dir=${encodeURIComponent(item.path)}` : watchHref(item);
  card.title = item.name;

  const poster = document.createElement('div');
  poster.className = `poster kind-${item.kind || 'other'}`;

  if (item.thumb) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = item.thumb;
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

  card.append(poster, meta);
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
    els.empty.innerHTML = `${ICONS.inbox}<strong>Nothing here</strong><span>${
      context.emptyMessage || 'This folder is empty.'
    }</span>`;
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

function renderContinue() {
  const entries = Object.values(readProgress())
    .filter((entry) => entry && entry.fsid && (entry.kind === 'video' || entry.kind === 'audio'))
    .sort((a, b) => (b.updated || 0) - (a.updated || 0))
    .slice(0, 12);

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

async function loadLibrary() {
  skeletonGrid();
  els.title.textContent = 'Library';
  const data = await api(`/api/library?dir=${encodeURIComponent(state.dir)}`);
  state.dir = data.dir;
  const atRoot = data.crumbs.length <= 1;
  renderCrumbs(data.crumbs);
  els.title.textContent = atRoot ? 'Library' : data.crumbs[data.crumbs.length - 1].name;
  renderItems(data.items);
  setAccount(data.account);
  if (atRoot) renderContinue();
  else els.continueRow.classList.add('hidden');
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

document.addEventListener('keydown', (event) => {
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
    els.empty.innerHTML = `${ICONS.inbox}<strong>Could not load the library</strong><span>${error.message}</span>`;
  });
}
