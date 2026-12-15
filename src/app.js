import { NanoCoreMidi, AMP_SLOT_COUNT, IR_SLOT_COUNT } from './nanocore-midi.js';
import { encodeNamToNa2l, validateNa2lBytes } from './na2l.js';
import { convertWavToNanoCoreIr } from './ir.js';
import {
  T3KClient,
  ApiError,
  getSavedPublishableKey,
  startAuthFlow,
  startSelectFlow,
  handleOAuthCallback,
} from './t3k-client.js';

const LAST_TRANSPORT_KEY = 't3k_nc_last_transport';
const PREF_TRANSPORT_KEY = 't3k_nc_pref_transport';
const MINPHASE_KEY = 't3k_nc_minphase';

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function logLine(msg) {
  const ts = new Date().toLocaleTimeString();
  const body = $('logBody');
  body.textContent += (body.textContent ? '\n' : '') + `[${ts}] ${msg}`;
  body.scrollTop = body.scrollHeight;
  $('logLatest').textContent = msg;
}

function showNotice(msg, type = 'info') {
  const el = $('globalNotice');
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.className = `notice ${type}`;
  el.innerHTML = `<span>${msg}</span><button class="btn sm ghost" id="btnDismissNotice">✕</button>`;
  $('btnDismissNotice').onclick = () => showNotice('');
}

// ─── App State ────────────────────────────────────────────────────────────────

const state = {
  activeTab: 'feeds',
  bankView: 'amp',
  targetAmpSlot: 0,
  targetIrSlot: 0,
  ampSlots: Array.from({ length: AMP_SLOT_COUNT }, (_, i) => ({
    slot: i, valid: false, active: false, size: 0, name: `AMP ${String(i + 1).padStart(2, '0')} (not synced)`,
  })),
  irSlots: Array.from({ length: IR_SLOT_COUNT }, (_, i) => ({
    slot: i, valid: false, active: false, size: 0, name: `IR ${String(i + 1).padStart(2, '0')} (not synced)`,
  })),

  // Feeds & Library state
  feedItems: [],
  feedPage: 1,
  feedHasMore: false,
  feedUsingSearchFallback: false,
  feedLoading: false,

  // Search state
  searchItems: [],
  searchPage: 1,
  searchHasMore: false,
  searchLoading: false,

  // Active Guided Sheet state
  sheetTone: null,
  sheetModels: [],
  staged: null, // { kind, title, defaultName, bytes, infoText, ext, imageUrl }
  busyUpload: false,

  // Auth & Preferences
  user: null,
  minPhaseIr: localStorage.getItem(MINPHASE_KEY) !== '0',
  needsReconnectPrompt: null, // 'usb' | 'ble' | null
};

const midi = new NanoCoreMidi(logLine);
midi.onDisconnect = () => {
  state.needsReconnectPrompt = localStorage.getItem(LAST_TRANSPORT_KEY) || null;
  updateConnectionUi();
  renderSlotBank();
  updateSheetConnectionState();
};

const t3k = new T3KClient(getSavedPublishableKey, () => {
  state.user = null;
  updateT3kUi();
});

// ─── Connection Bar UI & Auto-Reconnect ───────────────────────────────────────

function getTargetTransportPref() {
  return localStorage.getItem(PREF_TRANSPORT_KEY) || localStorage.getItem(LAST_TRANSPORT_KEY) || '';
}

function updateConnectionUi() {
  const connected = midi.isConnected;
  const bar = $('connectBar');
  const led = $('connectLed');
  const title = $('connectTitle');
  const sub = $('connectSub');
  const btnUsb = $('btnConnectUsb');
  const btnBle = $('btnConnectBle');
  const btnQuick = $('btnReconnectQuick');
  const btnDisc = $('btnDisconnect');

  bar.classList.remove('prompt-reconnect');

  if (connected) {
    led.className = 'status-led ok';
    title.textContent = `NanoCore Connected (${midi.transportLabel})`;
    sub.textContent = midi.deviceName || 'Ready to sync & upload';
    btnUsb.classList.add('hidden');
    btnBle.classList.add('hidden');
    btnQuick.classList.add('hidden');
    btnDisc.classList.remove('hidden');
  } else if (state.needsReconnectPrompt) {
    const isBle = state.needsReconnectPrompt === 'ble';
    bar.classList.add('prompt-reconnect');
    led.className = 'status-led warn';
    title.textContent = isBle ? 'Tap to Reconnect NanoCore (Bluetooth)' : 'Reconnect Your NanoCore (USB)';
    sub.textContent = isBle
      ? 'Browser requires one tap to resume your Bluetooth connection'
      : 'Plug in USB-C (with ToneCommand closed) and tap Reconnect';
    btnQuick.textContent = isBle ? 'Reconnect Bluetooth' : 'Reconnect USB';
    btnQuick.classList.remove('hidden');
    btnUsb.classList.toggle('hidden', !isBle);
    btnBle.classList.toggle('hidden', isBle);
    btnDisc.classList.add('hidden');
  } else {
    led.className = 'status-led';
    title.textContent = 'Connect Your NanoCore';
    sub.textContent = 'Choose USB-C or Bluetooth to sync slots & upload tones';
    btnUsb.classList.remove('hidden');
    btnBle.classList.remove('hidden');
    btnQuick.classList.add('hidden');
    btnDisc.classList.add('hidden');
  }

  $('btnRefreshBank').disabled = !connected;
  updateSheetConnectionState();
}

async function handleConnect(mode, { silent = false } = {}) {
  try {
    if (!silent) showNotice('');
    if (mode === 'ble') {
      await midi.connectBle();
    } else {
      await midi.connectUsb();
    }
    localStorage.setItem(LAST_TRANSPORT_KEY, mode);
    state.needsReconnectPrompt = null;
    updateConnectionUi();
    await refreshNanoCoreSlots();
    if (!silent) {
      showNotice(`Connected to ${midi.deviceName} via ${midi.transportLabel}.`, 'ok');
    }
    return true;
  } catch (err) {
    if (err?.name === 'NotFoundError') {
      logLine('Bluetooth picker canceled.');
      return false;
    }
    if (!silent) {
      logLine(`${mode.toUpperCase()} connect failed: ${err.message}`);
      showNotice(err.message, 'error');
    }
    return false;
  }
}

async function attemptAutoReconnect() {
  const pref = getTargetTransportPref();
  if (!pref) return;

  if (pref === 'usb') {
    logLine('Auto-connecting to NanoCore via USB...');
    const ok = await handleConnect('usb', { silent: true });
    if (!ok) {
      state.needsReconnectPrompt = 'usb';
      updateConnectionUi();
    }
  } else if (pref === 'ble') {
    logLine('Checking for saved NanoCore Bluetooth connection...');
    const name = await midi.tryAutoReconnectBle();
    if (name) {
      state.needsReconnectPrompt = null;
      updateConnectionUi();
      await refreshNanoCoreSlots();
    } else {
      // Web Bluetooth normally requires a user gesture after page reload/redirect
      state.needsReconnectPrompt = 'ble';
      updateConnectionUi();
    }
  }
}

function handleDisconnect() {
  midi.disconnect();
  state.needsReconnectPrompt = null;
  updateConnectionUi();
  renderSlotBank();
}

// ─── TONE3000 Account UI ──────────────────────────────────────────────────────

function updateT3kUi() {
  const signedIn = t3k.isConnected();
  const pill = $('t3kStatusPill');
  pill.className = signedIn ? 'pill ok' : 'pill';
  $('t3kStatusText').textContent = signedIn
    ? (state.user?.username ? `@${state.user.username}` : 'Connected')
    : 'Signed Out';

  $('btnT3kAuth').classList.toggle('hidden', signedIn);
  $('feedsSigninHero').classList.toggle('hidden', signedIn);
  $('feedsContent').classList.toggle('hidden', !signedIn);

  const avatar = $('t3kAvatar');
  const dot = $('t3kStatusDot');
  if (signedIn && state.user?.avatar_url) {
    avatar.src = state.user.avatar_url;
    avatar.classList.remove('hidden');
    dot.classList.add('hidden');
  } else {
    avatar.classList.add('hidden');
    dot.classList.remove('hidden');
  }
}

function setMobilePane(pane) {
  const showBrowse = pane === 'browse';
  $('paneBrowse').classList.toggle('mobile-pane-hidden', !showBrowse);
  $('paneSlots').classList.toggle('mobile-pane-hidden', showBrowse);
  $('navBrowse').classList.toggle('active', showBrowse);
  $('navSlots').classList.toggle('active', !showBrowse);
}

// ─── NanoCore Slot Bank ───────────────────────────────────────────────────────

function renderSlotBank() {
  const isAmp = state.bankView === 'amp';
  $('btnBankAmp').className = isAmp ? 'btn sm primary' : 'btn sm';
  $('btnBankIr').className = !isAmp ? 'btn sm primary' : 'btn sm';

  const slots = isAmp ? state.ampSlots : state.irSlots;
  const targetSlot = isAmp ? state.targetAmpSlot : state.targetIrSlot;
  const container = $('slotList');
  container.innerHTML = '';

  for (const s of slots) {
    const row = document.createElement('div');
    row.className = 'slot-row' + (s.slot === targetSlot ? ' target' : '');
    const numStr = String(s.slot + 1).padStart(2, '0');
    const sizeStr = s.valid ? `${(s.size / 1024).toFixed(1)} KB` : 'empty';
    const activeBadge = s.active ? '<span class="tag active-led" style="margin-left:6px;">LIVE</span>' : '';

    row.innerHTML = `
      <span class="slot-num">${isAmp ? 'A' : 'I'}${numStr}</span>
      <div style="min-width:0;">
        <div class="slot-name">${esc(s.name)}${activeBadge}</div>
        <div class="slot-sub">${sizeStr}</div>
      </div>
      <div style="display:flex; gap:4px; align-items:center;">
        ${midi.isConnected ? `<button class="btn sm ghost rename-btn" title="Rename slot">✎</button>` : ''}
        <span class="tag ${s.slot === targetSlot ? (isAmp ? 'amp' : 'ir') : ''}">${s.slot === targetSlot ? 'TARGET' : 'Select'}</span>
      </div>
    `;

    row.addEventListener('click', (e) => {
      if (e.target.closest('.rename-btn')) return;
      if (isAmp) state.targetAmpSlot = s.slot;
      else state.targetIrSlot = s.slot;
      renderSlotBank();
      syncTargetSlotSelect();
    });

    const renameBtn = row.querySelector('.rename-btn');
    if (renameBtn) {
      renameBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const next = prompt(`Rename ${isAmp ? 'AMP' : 'IR'} slot ${s.slot + 1} (max 15 chars):`, s.name);
        if (next === null) return;
        try {
          const applied = isAmp
            ? await midi.renameAmpSlot(s.slot, next)
            : await midi.renameIrSlot(s.slot, next);
          s.name = applied;
          renderSlotBank();
          syncTargetSlotSelect();
        } catch (err) {
          showNotice(err.message, 'error');
        }
      });
    }

    container.appendChild(row);
  }
}

function syncTargetSlotSelect() {
  if (!state.staged) return;
  const isAmp = state.staged.kind === 'amp';
  const slots = isAmp ? state.ampSlots : state.irSlots;
  const target = isAmp ? state.targetAmpSlot : state.targetIrSlot;
  $('targetSlotSelect').innerHTML = slots
    .map((s) => {
      const n = String(s.slot + 1).padStart(2, '0');
      const label = `${isAmp ? 'AMP' : 'IR'} ${n} — ${s.name}`;
      return `<option value="${s.slot}" ${s.slot === target ? 'selected' : ''}>${esc(label)}</option>`;
    })
    .join('');
}

async function refreshNanoCoreSlots() {
  if (!midi.isConnected) return;
  $('btnRefreshBank').disabled = true;
  $('btnRefreshBank').textContent = 'Syncing...';
  try {
    logLine('Syncing 30 AMP slots and 30 IR slots from NanoCore...');
    state.ampSlots = await midi.listAllAmpSlots();
    state.irSlots = await midi.listAllIrSlots();
    logLine('Synced all 30 AMP slots and 30 IR slots.');
    renderSlotBank();
    syncTargetSlotSelect();
  } catch (err) {
    logLine(`Slot sync error: ${err.message}`);
    showNotice(`Failed to sync NanoCore slots: ${err.message}`, 'error');
  } finally {
    $('btnRefreshBank').disabled = !midi.isConnected;
    $('btnRefreshBank').textContent = '↻ Sync';
  }
}

// ─── Filtering, Sorting & Tone Grid Rendering ─────────────────────────────────

function isToneIr(tone) {
  return tone.format === 'ir' || tone.gear === 'ir';
}

function applyClientFilterAndSort(items, { typeFilter, gearFilter, sortBy, queryText }) {
  let list = items.slice();

  if (typeFilter === 'amp') {
    list = list.filter((t) => !isToneIr(t));
  } else if (typeFilter === 'ir') {
    list = list.filter((t) => isToneIr(t) || t.gear === 'cab');
  }

  if (gearFilter) {
    list = list.filter((t) => t.gear === gearFilter);
  }

  const q = (queryText || '').trim().toLowerCase();
  if (q) {
    list = list.filter((t) => {
      const hay = `${t.title || ''} ${t.description || ''} ${t.user?.username || ''} ${t.user?.display_name || ''} ${t.gear || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }

  if (sortBy === 'downloads') {
    list.sort((a, b) => (b.downloads_count || 0) - (a.downloads_count || 0));
  } else if (sortBy === 'favorites') {
    list.sort((a, b) => (b.favorites_count || 0) - (a.favorites_count || 0));
  } else if (sortBy === 'newest') {
    list.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
  } else if (sortBy === 'title') {
    list.sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
  }

  return list;
}

function renderToneGrid(container, tones, preferredKind) {
  container.innerHTML = '';
  if (!tones || tones.length === 0) {
    container.innerHTML = `<p class="muted" style="grid-column:1/-1; padding:12px 0;">No matching tones found. Try clearing a filter or clicking Load More.</p>`;
    return;
  }

  for (const tone of tones) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'tone-card';
    const isIr = isToneIr(tone) || (tone.gear === 'cab' && preferredKind === 'ir');
    const creatorName = tone.user?.display_name || (tone.user?.username ? `@${tone.user.username}` : 'TONE3000');
    const avatarUrl = tone.user?.avatar_url || '';
    const imgUrl = Array.isArray(tone.images) && tone.images.length > 0 ? tone.images[0] : '';
    const count = tone.models_count != null ? `${tone.models_count} models` : '';
    const dl = tone.downloads_count != null ? `↓ ${tone.downloads_count}` : '';

    card.innerHTML = `
      <div class="tone-thumb-wrap">
        ${
          imgUrl
            ? `<img class="tone-thumb" src="${esc(imgUrl)}" alt="${esc(tone.title)}" loading="lazy" crossorigin="anonymous" />`
            : `<div class="tone-thumb-placeholder">${isIr ? 'CAB IR' : 'NAM A2'}</div>`
        }
        <span class="tone-thumb-badge">${esc(tone.gear || tone.format || 'tone')}</span>
      </div>
      <div class="tone-card-body">
        <div class="tone-title" title="${esc(tone.title)}">${esc(tone.title)}</div>
        <div class="tone-creator">
          ${avatarUrl ? `<img class="avatar" src="${esc(avatarUrl)}" alt="" loading="lazy" crossorigin="anonymous" />` : ''}
          <span>${esc(creatorName)}</span>
        </div>
        <div class="tone-stats">
          <span>${esc(count)}</span>
          <span>${esc(dl)}</span>
        </div>
      </div>
    `;

    const imgEl = card.querySelector('.tone-thumb');
    if (imgEl) {
      imgEl.addEventListener('error', () => {
        imgEl.replaceWith(Object.assign(document.createElement('div'), {
          className: 'tone-thumb-placeholder',
          textContent: isIr ? 'CAB IR' : 'NAM A2',
        }));
      });
    }

    card.addEventListener('click', () => openToneSheet(tone, isIr ? 'ir' : 'amp'));
    container.appendChild(card);
  }
}

// ─── Feeds & Library (Default Tab + Load More) ────────────────────────────────

function extractTonesArray(res) {
  if (Array.isArray(res?.data)) return res.data;
  if (Array.isArray(res?.tones)) return res.tones;
  return [];
}

function dedupeAppend(existing, incoming) {
  const seen = new Set(existing.map((t) => t.id));
  const merged = existing.slice();
  for (const t of incoming) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      merged.push(t);
    }
  }
  return merged;
}

function renderFeedsView() {
  const filtered = applyClientFilterAndSort(state.feedItems, {
    typeFilter: $('feedType').value,
    gearFilter: $('feedGear').value,
    sortBy: $('feedSort').value,
    queryText: $('feedFilterInput').value,
  });
  const preferredKind = $('feedType').value === 'ir' ? 'ir' : 'amp';
  renderToneGrid($('feedResults'), filtered, preferredKind);

  $('feedLoadMoreWrap').classList.toggle('hidden', !state.feedHasMore && state.feedItems.length === 0);
  $('btnFeedLoadMore').classList.toggle('hidden', !state.feedHasMore);
  $('btnFeedLoadMore').disabled = state.feedLoading;
  $('btnFeedLoadMore').textContent = state.feedLoading ? 'Loading...' : 'Load More Tones';
  $('feedCountLabel').textContent = `Showing ${filtered.length} of ${state.feedItems.length} loaded`;
}

async function loadFeed({ append = false } = {}) {
  if (!t3k.isConnected() || state.feedLoading) return;
  showNotice('');
  state.feedLoading = true;

  const feed = $('feedSelect').value;
  const gear = $('feedGear').value || undefined;
  const typeFilter = $('feedType').value;
  const isPaginatedLibrary = feed === 'favorited' || feed === 'downloaded' || feed === 'created';

  if (!append) {
    state.feedItems = [];
    state.feedPage = 1;
    state.feedUsingSearchFallback = false;
    state.feedHasMore = false;
    $('feedResults').innerHTML = `<p class="muted" style="padding:12px 0;">Loading ${feed} tones...</p>`;
    $('feedLoadMoreWrap').classList.add('hidden');
  } else {
    $('btnFeedLoadMore').disabled = true;
    $('btnFeedLoadMore').textContent = 'Loading...';
  }

  try {
    if (isPaginatedLibrary) {
      const nextPage = append ? state.feedPage + 1 : 1;
      const res = await t3k.listFeed(feed, { gear, page: nextPage, page_size: 12 });
      const items = extractTonesArray(res);
      state.feedItems = append ? dedupeAppend(state.feedItems, items) : items;
      state.feedPage = res.page || nextPage;
      const totalPages = res.total_pages || 1;
      state.feedHasMore = state.feedPage < totalPages;
    } else if (!append) {
      // Initial Trending / Latest load: try paginated search sorted by trending/newest first
      // so users get full A2-Lite filtering & Load More; fall back to /tones/trending or /latest if restricted.
      try {
        const res = await t3k.searchTones({
          gear,
          format: typeFilter === 'ir' ? 'ir' : (typeFilter === 'amp' ? 'nam' : undefined),
          architecture: typeFilter === 'amp' ? 2 : undefined,
          sort: feed === 'latest' ? 'newest' : 'trending',
          page: 1,
          page_size: 12,
        });
        state.feedItems = extractTonesArray(res);
        state.feedPage = res.page || 1;
        state.feedHasMore = state.feedPage < (res.total_pages || 1);
        state.feedUsingSearchFallback = true;
      } catch (err) {
        if (err instanceof ApiError && (err.isForbidden || err.isRateLimit)) {
          const res = await t3k.listFeed(feed, { gear });
          state.feedItems = extractTonesArray(res);
          state.feedPage = 1;
          state.feedHasMore = false;
          state.feedUsingSearchFallback = false;
        } else {
          throw err;
        }
      }
    } else if (state.feedUsingSearchFallback) {
      const nextPage = state.feedPage + 1;
      const res = await t3k.searchTones({
        gear,
        format: typeFilter === 'ir' ? 'ir' : (typeFilter === 'amp' ? 'nam' : undefined),
        architecture: typeFilter === 'amp' ? 2 : undefined,
        sort: feed === 'latest' ? 'newest' : 'trending',
        page: nextPage,
        page_size: 12,
      });
      const items = extractTonesArray(res);
      state.feedItems = dedupeAppend(state.feedItems, items);
      state.feedPage = res.page || nextPage;
      state.feedHasMore = state.feedPage < (res.total_pages || 1) && items.length > 0;
    }
  } catch (err) {
    if (!append) $('feedResults').innerHTML = '';
    showNotice(err.message, 'error');
  } finally {
    state.feedLoading = false;
    renderFeedsView();
  }
}

// ─── Search (with Sort & Load More) ───────────────────────────────────────────

function renderSearchView() {
  const kind = $('searchKind').value;
  renderToneGrid($('searchResults'), state.searchItems, kind);
  $('searchLoadMoreWrap').classList.toggle('hidden', state.searchItems.length === 0);
  $('btnSearchLoadMore').classList.toggle('hidden', !state.searchHasMore);
  $('btnSearchLoadMore').disabled = state.searchLoading;
  $('btnSearchLoadMore').textContent = state.searchLoading ? 'Loading...' : 'Load More Results';
  $('searchCountLabel').textContent = `Showing ${state.searchItems.length} result${state.searchItems.length === 1 ? '' : 's'}`;
}

async function runSearch({ append = false } = {}) {
  if (!t3k.isConnected()) {
    showNotice('Sign in with TONE3000 first to search.', 'info');
    return;
  }
  if (state.searchLoading) return;
  showNotice('');
  state.searchLoading = true;

  const kind = $('searchKind').value;
  const query = $('searchQuery').value.trim();
  const gear = $('searchGear').value || (kind === 'ir' ? 'ir' : undefined);
  const sort = $('searchSort').value;
  const nextPage = append ? state.searchPage + 1 : 1;

  if (!append) {
    state.searchItems = [];
    state.searchPage = 1;
    state.searchHasMore = false;
    $('searchResults').innerHTML = `<p class="muted" style="padding:12px 0;">Searching TONE3000...</p>`;
    $('searchLoadMoreWrap').classList.add('hidden');
  } else {
    $('btnSearchLoadMore').disabled = true;
    $('btnSearchLoadMore').textContent = 'Loading...';
  }

  try {
    const res = await t3k.searchTones({
      query: query || undefined,
      gear,
      format: kind === 'ir' ? 'ir' : 'nam',
      architecture: kind === 'amp' ? 2 : undefined,
      sort,
      page: nextPage,
      page_size: 12,
    });
    const items = extractTonesArray(res);
    state.searchItems = append ? dedupeAppend(state.searchItems, items) : items;
    state.searchPage = res.page || nextPage;
    state.searchHasMore = state.searchPage < (res.total_pages || 1) && items.length > 0;
  } catch (err) {
    if (!append) $('searchResults').innerHTML = '';
    if (err instanceof ApiError && (err.isForbidden || err.isRateLimit)) {
      showNotice(
        `Search is rate-limited right now (HTTP ${err.status}). Use the <strong>T3K Picker</strong> or <strong>Feeds &amp; Library</strong> tab!`,
        'info'
      );
    } else {
      showNotice(err.message, 'error');
    }
  } finally {
    state.searchLoading = false;
    renderSearchView();
  }
}

// ─── Guided Tone & Upload Sheet (Zero Scroll Hunting) ─────────────────────────

function setSheetError(msg) {
  const el = $('sheetError');
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}

function setSheetSuccess(msg) {
  const el = $('sheetSuccess');
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}

function updateSheetConnectionState() {
  const connected = midi.isConnected;
  $('sheetConnectHint').classList.toggle('hidden', connected);
  $('btnUploadSlot').disabled = state.busyUpload || !connected || !state.staged;
}

function closeToneSheet() {
  if (state.busyUpload) return;
  $('toneSheetBackdrop').classList.add('hidden');
  state.sheetTone = null;
  state.sheetModels = [];
  state.staged = null;
}

function showStagedStep2() {
  if (!state.staged) return;
  const isAmp = state.staged.kind === 'amp';
  $('sheetStep1').classList.remove('active-step');
  $('sheetStep2').classList.remove('hidden');
  $('sheetStep2').classList.add('active-step');

  $('sheetKindBadge').className = `tag ${isAmp ? 'amp' : 'ir'}`;
  $('sheetKindBadge').textContent = isAmp ? 'AMP / NA2L' : 'CABINET IR';
  $('sheetStagedMeta').textContent = state.staged.infoText;
  $('slotNameInput').value = state.staged.defaultName.slice(0, 15);
  $('uploadProgressWrap').classList.add('hidden');

  if (state.bankView !== state.staged.kind) {
    state.bankView = state.staged.kind;
    renderSlotBank();
  }
  syncTargetSlotSelect();
  updateSheetConnectionState();
}

async function openToneSheet(tone, preferredKind) {
  state.sheetTone = tone;
  state.sheetModels = [];
  state.staged = null;

  setSheetError('');
  setSheetSuccess('');
  $('sheetStep1').classList.remove('hidden');
  $('sheetStep1').classList.add('active-step');
  $('sheetStep2').classList.add('hidden');
  $('sheetStep2').classList.remove('active-step');
  $('uploadProgressWrap').classList.add('hidden');

  $('sheetToneTitle').textContent = tone.title || `Tone #${tone.id}`;
  $('sheetToneMeta').textContent = 'Loading models...';
  $('sheetModelList').innerHTML = `<p class="muted" style="margin:6px 0;">Fetching models from TONE3000...</p>`;

  const thumb = $('sheetThumb');
  const imgUrl = Array.isArray(tone.images) && tone.images.length > 0 ? tone.images[0] : '';
  if (imgUrl) {
    thumb.src = imgUrl;
    thumb.classList.remove('hidden');
  } else {
    thumb.classList.add('hidden');
    thumb.removeAttribute('src');
  }

  $('toneSheetBackdrop').classList.remove('hidden');

  try {
    const wantIr = preferredKind === 'ir' || isToneIr(tone);
    let res = await t3k.listModels(tone.id, wantIr ? undefined : 2);
    let models = res.data || [];
    if (models.length === 0 && !wantIr) {
      res = await t3k.listModels(tone.id);
      models = res.data || [];
    }

    state.sheetModels = models;
    $('sheetToneMeta').textContent = `${models.length} model${models.length === 1 ? '' : 's'} · ${tone.gear || tone.format || ''}`;

    const list = $('sheetModelList');
    list.innerHTML = '';

    if (models.length === 0) {
      list.innerHTML = `<p class="muted" style="margin:6px 0;">No compatible A2-Lite (.nam) or IR (.wav) models found in this tone.</p>`;
      return;
    }

    const selectModelRow = async (m, row, btn, isWav) => {
      setSheetError('');
      setSheetSuccess('');
      btn.disabled = true;
      btn.textContent = 'Preparing...';
      try {
        await downloadAndStageModel(tone, m, isWav);
        for (const r of list.querySelectorAll('.model-row')) r.classList.remove('staged');
        row.classList.add('staged');
        btn.textContent = 'Selected ✓';
        showStagedStep2();
      } catch (err) {
        logLine(`Model prepare error: ${err.message}`);
        setSheetError(err.message);
        btn.textContent = 'Select';
      } finally {
        btn.disabled = false;
      }
    };

    const rowEntries = [];
    for (const m of models) {
      const url = m.model_url || '';
      const isWav = /\.wav(\?|$)/i.test(url) || wantIr;
      const row = document.createElement('div');
      row.className = 'model-row';
      row.innerHTML = `
        <div style="min-width:0;">
          <div class="model-name">${esc(m.name || `Model #${m.id}`)}</div>
          <div class="slot-sub">${isWav ? 'WAV Cabinet IR → 1,024-tap 48 kHz' : 'A2-Lite NAM → 7,516 B NA2L'}</div>
        </div>
        <button class="btn sm primary" type="button">Select</button>
      `;
      const btn = row.querySelector('button');
      const handler = () => selectModelRow(m, row, btn, isWav);
      row.addEventListener('click', (e) => { if (e.target !== btn) handler(); });
      btn.addEventListener('click', handler);
      list.appendChild(row);
      rowEntries.push({ handler });
    }

    // If there's only 1 model in the tone, auto-select it so the user goes straight to Slot + Upload!
    if (rowEntries.length === 1) {
      rowEntries[0].handler();
    }
  } catch (err) {
    $('sheetToneMeta').textContent = 'Failed to load models';
    setSheetError(err.message);
  }
}

async function downloadAndStageModel(tone, model, isWav) {
  logLine(`Downloading "${model.name}" from TONE3000...`);
  const buf = await t3k.fetchModelArrayBuffer(model.model_url);
  const shortName = (model.name || tone.title || 'Custom')
    .replace(/\.(nam|wav|na2l)$/i, '')
    .trim()
    .slice(0, 15);
  const imageUrl = Array.isArray(tone.images) && tone.images.length > 0 ? tone.images[0] : '';

  if (isWav) {
    const ir = await convertWavToNanoCoreIr(buf, { minimumPhase: state.minPhaseIr });
    state.staged = {
      kind: 'ir',
      title: `${tone.title} — ${model.name}`,
      defaultName: shortName,
      bytes: ir.bytes,
      infoText: `${ir.taps} taps @ 48 kHz · ${ir.bytes.length} B${state.minPhaseIr ? ' · min-phase' : ''}`,
      ext: '.ir.bin',
      imageUrl,
    };
    logLine(`Converted IR: ${ir.taps} taps (${ir.bytes.length} B).`);
  } else {
    const json = JSON.parse(new TextDecoder().decode(buf));
    const na2l = encodeNamToNa2l(json);
    state.staged = {
      kind: 'amp',
      title: `${tone.title} — ${model.name}`,
      defaultName: shortName,
      bytes: na2l.bytes,
      infoText: `A2-Lite NA2L · 1,871 weights · 48 kHz · 7,516 B`,
      ext: '.na2l',
      imageUrl,
    };
    logLine(`Encoded NA2L (7,516 B, CRC 0x${na2l.crc.toString(16).padStart(8, '0')}).`);
  }
}

async function handleUploadStaged() {
  if (!state.staged || !midi.isConnected || state.busyUpload) return;
  const isAmp = state.staged.kind === 'amp';
  const slot = Number($('targetSlotSelect').value);
  const name = $('slotNameInput').value.trim() || state.staged.defaultName;

  setSheetError('');
  setSheetSuccess('');
  state.busyUpload = true;
  updateSheetConnectionState();
  $('uploadProgressWrap').classList.remove('hidden');
  $('uploadProgressFill').style.width = '0%';
  $('uploadProgressPct').textContent = '0%';
  $('uploadProgressLabel').textContent = `Uploading to ${isAmp ? 'AMP' : 'IR'} slot ${slot + 1}...`;

  try {
    const onProgress = (sent, total) => {
      const pct = Math.round((sent / total) * 100);
      $('uploadProgressFill').style.width = `${pct}%`;
      $('uploadProgressPct').textContent = `${pct}%`;
    };

    if (isAmp) {
      await midi.uploadAmp(slot, state.staged.bytes, name, onProgress);
      state.ampSlots[slot] = await midi.getAmpSlotInfo(slot);
    } else {
      await midi.uploadIr(slot, state.staged.bytes, name, onProgress);
      state.irSlots[slot] = await midi.getIrSlotInfo(slot);
    }

    $('uploadProgressLabel').textContent = 'Upload complete!';
    renderSlotBank();
    syncTargetSlotSelect();
    setSheetSuccess(`✓ Loaded "${name}" into ${isAmp ? 'AMP' : 'IR'} slot ${slot + 1}!`);
  } catch (err) {
    logLine(`Upload error: ${err.message}`);
    $('uploadProgressLabel').textContent = 'Upload failed';
    setSheetError(`Upload failed: ${err.message}`);
  } finally {
    state.busyUpload = false;
    updateSheetConnectionState();
  }
}

// ─── Local File Handling -> Opens Guided Sheet Directly at Step 2 ─────────────

async function handleLocalFile(file) {
  if (!file) return;
  showNotice('');
  const lower = file.name.toLowerCase();
  const shortName = file.name.replace(/\.(nam|na2l|wav)$/i, '').slice(0, 15);
  try {
    const buf = await file.arrayBuffer();
    if (lower.endsWith('.nam')) {
      const json = JSON.parse(new TextDecoder().decode(buf));
      const na2l = encodeNamToNa2l(json);
      state.staged = {
        kind: 'amp',
        title: file.name,
        defaultName: shortName,
        bytes: na2l.bytes,
        infoText: `A2-Lite NA2L · 1,871 weights · 48 kHz · 7,516 B`,
        ext: '.na2l',
        imageUrl: '',
      };
    } else if (lower.endsWith('.na2l')) {
      const v = validateNa2lBytes(new Uint8Array(buf));
      state.staged = {
        kind: 'amp',
        title: file.name,
        defaultName: shortName,
        bytes: v.bytes,
        infoText: `Verified NA2L · 1,871 weights · 48 kHz · 7,516 B`,
        ext: '.na2l',
        imageUrl: '',
      };
    } else if (lower.endsWith('.wav')) {
      const ir = await convertWavToNanoCoreIr(buf, { minimumPhase: state.minPhaseIr });
      state.staged = {
        kind: 'ir',
        title: file.name,
        defaultName: shortName,
        bytes: ir.bytes,
        infoText: `${ir.taps} taps @ 48 kHz · ${ir.bytes.length} B${state.minPhaseIr ? ' · min-phase' : ''}`,
        ext: '.ir.bin',
        imageUrl: '',
      };
    } else {
      throw new Error('Unsupported file type. Choose a .nam, .na2l, or .wav file.');
    }

    setSheetError('');
    setSheetSuccess('');
    $('sheetToneTitle').textContent = file.name;
    $('sheetToneMeta').textContent = 'Local file ready to upload';
    $('sheetThumb').classList.add('hidden');
    $('sheetStep1').classList.add('hidden');
    $('toneSheetBackdrop').classList.remove('hidden');
    showStagedStep2();
  } catch (err) {
    logLine(`Local file error: ${err.message}`);
    showNotice(err.message, 'error');
  }
}

// ─── Settings Modal ───────────────────────────────────────────────────────────

function openSettingsModal() {
  $('chkMinPhase').checked = state.minPhaseIr;
  $('prefTransportSelect').value = localStorage.getItem(PREF_TRANSPORT_KEY) || '';
  $('btnSignOut').classList.toggle('hidden', !t3k.isConnected());
  $('settingsModal').classList.remove('hidden');
}

function closeSettingsModal() {
  $('settingsModal').classList.add('hidden');
}

// ─── Tabs & Event Wiring ──────────────────────────────────────────────────────

function setupTabs() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      state.activeTab = tab;
      document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
      ['feeds', 'search', 'select', 'local'].forEach((t) => {
        $(`tab-${t}`).classList.toggle('hidden', t !== tab);
      });
    });
  });
}

async function init() {
  setupTabs();
  renderSlotBank();
  updateConnectionUi();
  updateT3kUi();

  // Connection Bar buttons
  $('btnConnectUsb').addEventListener('click', () => handleConnect('usb'));
  $('btnConnectBle').addEventListener('click', () => handleConnect('ble'));
  $('btnReconnectQuick').addEventListener('click', () => {
    handleConnect(state.needsReconnectPrompt || getTargetTransportPref() || 'usb');
  });
  $('btnDisconnect').addEventListener('click', handleDisconnect);
  $('btnRefreshBank').addEventListener('click', refreshNanoCoreSlots);

  // Inline connect buttons inside Guided Sheet
  $('btnSheetUsb').addEventListener('click', () => handleConnect('usb'));
  $('btnSheetBle').addEventListener('click', () => handleConnect('ble'));

  // Auth & Settings
  const doSignIn = () => startAuthFlow(getSavedPublishableKey());
  $('btnT3kAuth').addEventListener('click', doSignIn);
  $('btnHeroSignIn').addEventListener('click', doSignIn);
  $('btnSettings').addEventListener('click', openSettingsModal);
  $('btnCloseSettings').addEventListener('click', closeSettingsModal);
  $('settingsModal').addEventListener('click', (e) => {
    if (e.target === $('settingsModal')) closeSettingsModal();
  });

  $('btnSaveSettings').addEventListener('click', () => {
    state.minPhaseIr = $('chkMinPhase').checked;
    localStorage.setItem(MINPHASE_KEY, state.minPhaseIr ? '1' : '0');
    const pref = $('prefTransportSelect').value;
    if (pref) localStorage.setItem(PREF_TRANSPORT_KEY, pref);
    else localStorage.removeItem(PREF_TRANSPORT_KEY);
    closeSettingsModal();
  });

  $('btnSignOut').addEventListener('click', () => {
    t3k.clearTokens();
    state.user = null;
    state.feedItems = [];
    closeSettingsModal();
    updateT3kUi();
    showNotice('Signed out of TONE3000.', 'info');
  });

  // Feeds & Library controls (auto-refresh on change!)
  $('feedSelect').addEventListener('change', () => loadFeed({ append: false }));
  $('feedType').addEventListener('change', () => loadFeed({ append: false }));
  $('feedGear').addEventListener('change', () => loadFeed({ append: false }));
  $('feedSort').addEventListener('change', renderFeedsView);
  $('feedFilterInput').addEventListener('input', renderFeedsView);
  $('btnFeedLoadMore').addEventListener('click', () => loadFeed({ append: true }));

  // Search controls
  $('btnSearch').addEventListener('click', () => runSearch({ append: false }));
  $('searchQuery').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runSearch({ append: false });
  });
  $('searchKind').addEventListener('change', () => { if (state.searchItems.length) runSearch({ append: false }); });
  $('searchGear').addEventListener('change', () => { if (state.searchItems.length) runSearch({ append: false }); });
  $('searchSort').addEventListener('change', () => { if (state.searchItems.length) runSearch({ append: false }); });
  $('btnSearchLoadMore').addEventListener('click', () => runSearch({ append: true }));

  // T3K Picker
  $('btnPickAmp').addEventListener('click', () => {
    startSelectFlow(getSavedPublishableKey(), {
      format: 'nam',
      architecture: 2,
      preview: true,
      targetKind: 'amp',
    });
  });

  $('btnPickIr').addEventListener('click', () => {
    startSelectFlow(getSavedPublishableKey(), {
      format: 'ir',
      preview: true,
      targetKind: 'ir',
    });
  });

  // Local file dropzone
  const dz = $('dropzone');
  const fi = $('localFileInput');
  $('btnBrowseFile').addEventListener('click', () => fi.click());
  dz.addEventListener('click', (e) => { if (e.target !== $('btnBrowseFile')) fi.click(); });
  fi.addEventListener('change', () => {
    if (fi.files?.[0]) handleLocalFile(fi.files[0]);
    fi.value = '';
  });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('drag');
    if (e.dataTransfer?.files?.[0]) handleLocalFile(e.dataTransfer.files[0]);
  });

  // Slot Bank & Sheet controls
  $('btnBankAmp').addEventListener('click', () => { state.bankView = 'amp'; renderSlotBank(); });
  $('btnBankIr').addEventListener('click', () => { state.bankView = 'ir'; renderSlotBank(); });
  $('targetSlotSelect').addEventListener('change', (e) => {
    if (!state.staged) return;
    const val = Number(e.target.value);
    if (state.staged.kind === 'amp') state.targetAmpSlot = val;
    else state.targetIrSlot = val;
    renderSlotBank();
  });

  $('btnCloseSheet').addEventListener('click', closeToneSheet);
  $('toneSheetBackdrop').addEventListener('click', (e) => {
    if (e.target === $('toneSheetBackdrop')) closeToneSheet();
  });
  $('btnUploadSlot').addEventListener('click', handleUploadStaged);
  $('btnDownloadBin').addEventListener('click', () => {
    if (!state.staged) return;
    const blob = new Blob([state.staged.bytes], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = ($('slotNameInput').value.trim() || 'model').replace(/[^a-z0-9_-]+/gi, '_') + state.staged.ext;
    a.click();
    URL.revokeObjectURL(url);
  });

  // Mobile bottom nav & log drawer
  $('navBrowse').addEventListener('click', () => setMobilePane('browse'));
  $('navSlots').addEventListener('click', () => setMobilePane('slots'));
  $('logToggle').addEventListener('click', () => {
    const collapsed = $('logBody').classList.toggle('collapsed');
    $('logToggleIcon').textContent = collapsed ? '▲' : '▼';
  });

  // 1. Handle OAuth callback (including returning from T3K Picker)
  let pickedToneFromCallback = null;
  try {
    const cb = await handleOAuthCallback(getSavedPublishableKey());
    if (cb) {
      if (!cb.ok) {
        showNotice(`TONE3000 sign-in failed: ${cb.error}`, 'error');
      } else {
        if (cb.tokens) t3k.setTokens(cb.tokens);
        if (cb.toneId) {
          pickedToneFromCallback = { id: cb.toneId, kind: cb.targetKind || 'amp' };
        }
      }
    }
  } catch (err) {
    showNotice(`Sign-in error: ${err.message}`, 'error');
  }

  // 2. Auto-reconnect NanoCore in parallel with TONE3000 startup
  attemptAutoReconnect();

  // 3. Load user profile + auto-load Trending feed immediately
  if (t3k.isConnected()) {
    updateT3kUi();
    t3k.getUser()
      .then((u) => {
        state.user = u;
        updateT3kUi();
      })
      .catch(() => {});

    // Auto-load Trending on startup!
    loadFeed({ append: false });

    // If returning from T3K Picker, immediately open the Guided Upload Sheet for that tone!
    if (pickedToneFromCallback) {
      try {
        const tone = await t3k.getTone(
          pickedToneFromCallback.id,
          pickedToneFromCallback.kind === 'ir' ? undefined : 2
        );
        openToneSheet(tone, pickedToneFromCallback.kind);
      } catch (err) {
        showNotice(`Could not open selected tone: ${err.message}`, 'error');
      }
    }
  }
}

init();
