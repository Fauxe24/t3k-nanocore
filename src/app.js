import { NanoCoreMidi, AMP_SLOT_COUNT, IR_SLOT_COUNT } from './nanocore-midi.js';
import { encodeNamToNa2l, validateNa2lBytes } from './na2l.js';
import { convertWavToNanoCoreIr } from './ir.js';
import {
  T3KClient,
  ApiError,
  getSavedPublishableKey,
  savePublishableKey,
  getRedirectUri,
  startAuthFlow,
  startSelectFlow,
  handleOAuthCallback,
} from './t3k-client.js';

// ─── DOM helpers ──────────────────────────────────────────────────────────────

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
  const line = `[${ts}] ${msg}`;
  const body = $('logBody');
  body.textContent += (body.textContent ? '\n' : '') + line;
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
  activeTab: 'search',
  bankView: 'amp', // 'amp' | 'ir'
  targetAmpSlot: 0,
  targetIrSlot: 0,
  ampSlots: Array.from({ length: AMP_SLOT_COUNT }, (_, i) => ({
    slot: i, valid: false, active: false, size: 0, name: `AMP ${String(i + 1).padStart(2, '0')} (not synced)`,
  })),
  irSlots: Array.from({ length: IR_SLOT_COUNT }, (_, i) => ({
    slot: i, valid: false, active: false, size: 0, name: `IR ${String(i + 1).padStart(2, '0')} (not synced)`,
  })),
  searchPage: 1,
  searchTotalPages: 1,
  selectedTone: null,
  selectedModels: [],
  staged: null, // { kind: 'amp'|'ir', title, defaultName, bytes, infoText, ext }
  user: null,
  busyUpload: false,
  minPhaseIr: localStorage.getItem('t3k_nc_minphase') !== '0',
};

const midi = new NanoCoreMidi(logLine);
midi.onDisconnect = () => {
  updateMidiUi();
  showNotice('NanoCore USB MIDI disconnected.', 'error');
};

const t3k = new T3KClient(getSavedPublishableKey, () => {
  state.user = null;
  updateT3kUi();
});

// ─── UI Updaters ──────────────────────────────────────────────────────────────

function updateMidiUi() {
  const connected = midi.isConnected;
  const pill = $('midiStatusPill');
  pill.className = connected ? 'pill ok' : 'pill';
  $('midiStatusText').textContent = connected
    ? `${midi.transportLabel} · ${midi.deviceName}`
    : 'Disconnected';
  $('btnConnectMidi').classList.toggle('hidden', connected);
  $('btnConnectBle').classList.toggle('hidden', connected);
  $('btnDisconnect').classList.toggle('hidden', !connected);
  $('btnRefreshBank').disabled = !connected;
  updateUploadButtonState();
}

function updateT3kUi() {
  const signedIn = t3k.isConnected();
  const pill = $('t3kStatusPill');
  pill.className = signedIn ? 'pill ok' : (getSavedPublishableKey() ? 'pill warn' : 'pill');
  $('t3kStatusText').textContent = signedIn
    ? (state.user?.username ? `@${state.user.username}` : 'Connected')
    : (getSavedPublishableKey() ? 'Signed Out' : 'API Key Needed');
  $('btnT3kAuth').textContent = signedIn ? 'Account' : 'Sign In';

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

function updateUploadButtonState() {
  const btn = $('btnUploadSlot');
  if (!state.staged) return;
  btn.disabled = state.busyUpload || !midi.isConnected;
  btn.title = midi.isConnected ? '' : 'Connect your NanoCore via USB-C first';
}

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
  const sel = $('targetSlotSelect');
  sel.innerHTML = slots
    .map((s) => {
      const n = String(s.slot + 1).padStart(2, '0');
      const label = `${isAmp ? 'AMP' : 'IR'} ${n} — ${s.name}`;
      return `<option value="${s.slot}" ${s.slot === target ? 'selected' : ''}>${esc(label)}</option>`;
    })
    .join('');
}

function renderStagedPanel() {
  const panel = $('uploadPanel');
  if (!state.staged) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');
  const isAmp = state.staged.kind === 'amp';
  $('stagedKindBadge').className = `tag ${isAmp ? 'amp' : 'ir'}`;
  $('stagedKindBadge').textContent = isAmp ? 'AMP / NA2L' : 'CABINET IR';
  $('stagedTitle').textContent = state.staged.title;
  $('stagedInfo').textContent = state.staged.infoText;
  $('slotNameInput').value = state.staged.defaultName.slice(0, 15);

  const thumb = $('stagedThumb');
  if (state.staged.imageUrl) {
    thumb.src = state.staged.imageUrl;
    thumb.classList.remove('hidden');
  } else {
    thumb.classList.add('hidden');
    thumb.removeAttribute('src');
  }

  // Switch bank view to match staged kind
  if (state.bankView !== state.staged.kind) {
    state.bankView = state.staged.kind;
    renderSlotBank();
  }
  syncTargetSlotSelect();
  updateUploadButtonState();
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ─── NanoCore Actions ─────────────────────────────────────────────────────────

async function refreshNanoCoreSlots() {
  if (!midi.isConnected) return;
  $('btnRefreshBank').disabled = true;
  $('btnRefreshBank').textContent = 'Syncing...';
  try {
    logLine('Reading 30 AMP slots and 30 IR slots from NanoCore...');
    state.ampSlots = await midi.listAllAmpSlots();
    state.irSlots = await midi.listAllIrSlots();
    logLine('Synced all 30 AMP slots and 30 IR slots.');
    renderSlotBank();
    syncTargetSlotSelect();
  } catch (err) {
    logLine(`Slot sync error: ${err.message}`);
    showNotice(`Failed to read NanoCore slots: ${err.message}`, 'error');
  } finally {
    $('btnRefreshBank').disabled = !midi.isConnected;
    $('btnRefreshBank').textContent = '↻ Refresh';
  }
}

async function handleConnect(mode) {
  try {
    showNotice('');
    if (mode === 'ble') {
      await midi.connectBle();
    } else {
      await midi.connectUsb();
    }
    updateMidiUi();
    await refreshNanoCoreSlots();
    showNotice(
      `Connected to ${midi.deviceName} via ${midi.transportLabel}. Select a model and target slot to upload.`,
      'ok'
    );
  } catch (err) {
    if (err?.name === 'NotFoundError') {
      // User canceled the Bluetooth device picker
      logLine('Bluetooth picker canceled.');
      return;
    }
    logLine(`${mode.toUpperCase()} connect failed: ${err.message}`);
    showNotice(err.message, 'error');
  }
}

function handleDisconnect() {
  midi.disconnect();
  updateMidiUi();
  renderSlotBank();
}

async function handleUploadStaged() {
  if (!state.staged || !midi.isConnected || state.busyUpload) return;
  const isAmp = state.staged.kind === 'amp';
  const slot = Number($('targetSlotSelect').value);
  const name = $('slotNameInput').value.trim() || state.staged.defaultName;

  state.busyUpload = true;
  updateUploadButtonState();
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

    $('uploadProgressLabel').textContent = `Done! Loaded into ${isAmp ? 'AMP' : 'IR'} slot ${slot + 1}.`;
    renderSlotBank();
    syncTargetSlotSelect();
    showNotice(
      `Loaded "${name}" into NanoCore ${isAmp ? 'AMP' : 'IR'} slot ${slot + 1}.`,
      'ok'
    );
  } catch (err) {
    logLine(`Upload error: ${err.message}`);
    $('uploadProgressLabel').textContent = `Failed: ${err.message}`;
    showNotice(`Upload failed: ${err.message}`, 'error');
  } finally {
    state.busyUpload = false;
    updateUploadButtonState();
  }
}

// ─── TONE3000 Rendering & Loading ─────────────────────────────────────────────

function ensureT3kReady() {
  const key = getSavedPublishableKey();
  if (!key) {
    openSettingsModal();
    showNotice('Please enter your free TONE3000 Publishable Key in Settings first.', 'info');
    return false;
  }
  if (!t3k.isConnected()) {
    showNotice('Please click "Sign In" (top right) to connect your TONE3000 account.', 'info');
    return false;
  }
  return true;
}

function renderToneGrid(container, tones, preferredKind) {
  container.innerHTML = '';
  if (!tones || tones.length === 0) {
    container.innerHTML = `<p class="muted" style="grid-column:1/-1;">No tones found. Try another search or use the T3K Picker tab.</p>`;
    return;
  }

  for (const tone of tones) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'tone-card' + (state.selectedTone?.id === tone.id ? ' selected' : '');
    const isIr = tone.format === 'ir' || tone.gear === 'ir' || (tone.gear === 'cab' && preferredKind === 'ir');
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
        <span class="tone-thumb-badge ${isIr ? 'ir' : 'amp'}">${esc(tone.gear || tone.format || 'tone')}</span>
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

    card.addEventListener('click', () => {
      for (const c of container.querySelectorAll('.tone-card')) c.classList.remove('selected');
      card.classList.add('selected');
      openToneDrawer(tone, preferredKind);
    });
    container.appendChild(card);
  }
}

async function openToneDrawer(tone, preferredKind) {
  state.selectedTone = tone;
  const drawer = $('modelDrawer');
  drawer.classList.remove('hidden');
  $('drawerToneTitle').textContent = tone.title || `Tone #${tone.id}`;
  $('drawerToneMeta').textContent = 'Loading models...';
  $('drawerModelList').innerHTML = '';

  const thumb = $('drawerToneThumb');
  const imgUrl = Array.isArray(tone.images) && tone.images.length > 0 ? tone.images[0] : '';
  if (imgUrl) {
    thumb.src = imgUrl;
    thumb.classList.remove('hidden');
  } else {
    thumb.classList.add('hidden');
    thumb.removeAttribute('src');
  }

  drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  try {
    // Request architecture=2 for NAM tones (so A2 / A2-Lite models are returned),
    // and omit architecture for IR tones.
    const wantIr = preferredKind === 'ir' || tone.format === 'ir' || tone.gear === 'ir';
    let res = await t3k.listModels(tone.id, wantIr ? undefined : 2);
    let models = res.data || [];
    // If no A2 models came back (e.g. tone is an IR cab pack), retry without architecture filter
    if (models.length === 0 && !wantIr) {
      res = await t3k.listModels(tone.id);
      models = res.data || [];
    }

    state.selectedModels = models;
    $('drawerToneMeta').textContent = `${models.length} file${models.length === 1 ? '' : 's'} available`;

    const list = $('drawerModelList');
    if (models.length === 0) {
      list.innerHTML = `<p class="muted" style="margin:6px 0;">No compatible A2-Lite (.nam) or IR (.wav) models found in this tone.</p>`;
      return;
    }

    for (const m of models) {
      const url = m.model_url || '';
      const isWav = /\.wav(\?|$)/i.test(url) || wantIr;
      const row = document.createElement('div');
      row.className = 'model-row';
      row.innerHTML = `
        <div style="min-width:0;">
          <div class="model-name">${esc(m.name || `Model #${m.id}`)}</div>
          <div class="slot-sub">${isWav ? 'WAV Cabinet IR → 1024-tap 48kHz' : 'NAM A2 → Extract A2-Lite NA2L (7,516 B)'}</div>
        </div>
        <button class="btn sm primary">Download &amp; Stage</button>
      `;

      const btn = row.querySelector('button');
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Downloading...';
        try {
          await downloadAndStageModel(tone, m, isWav);
          for (const r of list.querySelectorAll('.model-row')) r.classList.remove('staged');
          row.classList.add('staged');
        } catch (err) {
          logLine(`Model load error: ${err.message}`);
          showNotice(err.message, 'error');
        } finally {
          btn.disabled = false;
          btn.textContent = 'Download & Stage';
        }
      });

      list.appendChild(row);
    }
  } catch (err) {
    $('drawerToneMeta').textContent = 'Error loading models';
    showNotice(err.message, 'error');
  }
}

async function downloadAndStageModel(tone, model, isWav) {
  showNotice('');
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
      infoText: `${ir.taps} taps @ 48 kHz (${ir.bytes.length} bytes${state.minPhaseIr ? ', min-phase' : ''})`,
      ext: '.ir.bin',
      imageUrl,
    };
    logLine(`Converted IR: ${ir.taps} taps (${ir.bytes.length} bytes).`);
  } else {
    const text = new TextDecoder().decode(buf);
    const json = JSON.parse(text);
    const na2l = encodeNamToNa2l(json);
    state.staged = {
      kind: 'amp',
      title: `${tone.title} — ${model.name}`,
      defaultName: shortName,
      bytes: na2l.bytes,
      infoText: `A2-Lite NA2L · 1,871 weights · 48 kHz · 7,516 B · CRC 0x${na2l.crc.toString(16).padStart(8, '0')}`,
      ext: '.na2l',
      imageUrl,
    };
    logLine(`Encoded NA2L (7,516 bytes, CRC 0x${na2l.crc.toString(16).padStart(8, '0')}).`);
  }

  renderStagedPanel();
}

async function runSearch(page = 1) {
  if (!ensureT3kReady()) return;
  showNotice('');
  const kind = $('searchKind').value;
  const query = $('searchQuery').value.trim();
  const gear = $('searchGear').value;
  $('searchResults').innerHTML = `<p class="muted">Searching TONE3000...</p>`;

  try {
    const params = {
      query: query || undefined,
      gear: gear || (kind === 'ir' ? 'ir' : undefined),
      format: kind === 'ir' ? 'ir' : 'nam',
      architecture: kind === 'amp' ? 2 : undefined,
      page,
      page_size: 12,
    };
    const res = await t3k.searchTones(params);
    state.searchPage = res.page || page;
    state.searchTotalPages = res.total_pages || 1;
    renderToneGrid($('searchResults'), res.data || [], kind);
    $('searchPager').classList.toggle('hidden', state.searchTotalPages <= 1);
    $('pageLabel').textContent = `Page ${state.searchPage} / ${state.searchTotalPages}`;
    $('btnPrevPage').disabled = state.searchPage <= 1;
    $('btnNextPage').disabled = state.searchPage >= state.searchTotalPages;
  } catch (err) {
    $('searchResults').innerHTML = '';
    if (err instanceof ApiError && (err.isForbidden || err.isRateLimit)) {
      showNotice(
        `TONE3000 Search returned HTTP ${err.status} (free API keys restrict /tones/search). Use the <strong>TONE3000 Picker</strong> or <strong>Feeds &amp; Library</strong> tab instead!`,
        'info'
      );
    } else {
      showNotice(err.message, 'error');
    }
  }
}

async function loadFeed() {
  if (!ensureT3kReady()) return;
  showNotice('');
  const feed = $('feedSelect').value;
  const gear = $('feedGear').value;
  $('feedResults').innerHTML = `<p class="muted">Loading ${feed}...</p>`;
  try {
    const res = await t3k.listFeed(feed, { gear: gear || undefined, page_size: 12 });
    const tones = Array.isArray(res.data) ? res.data : (Array.isArray(res.tones) ? res.tones : []);
    renderToneGrid($('feedResults'), tones, gear === 'cab' ? 'ir' : 'amp');
  } catch (err) {
    $('feedResults').innerHTML = '';
    showNotice(err.message, 'error');
  }
}

// ─── Local File Handling ──────────────────────────────────────────────────────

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
        infoText: `A2-Lite NA2L · 1,871 weights · 48 kHz · 7,516 B · CRC 0x${na2l.crc.toString(16).padStart(8, '0')}`,
        ext: '.na2l',
      };
      logLine(`Converted local .nam -> NA2L (7,516 B)`);
    } else if (lower.endsWith('.na2l')) {
      const v = validateNa2lBytes(new Uint8Array(buf));
      state.staged = {
        kind: 'amp',
        title: file.name,
        defaultName: shortName,
        bytes: v.bytes,
        infoText: `Verified NA2L · 1,871 weights · 48 kHz · 7,516 B · CRC 0x${v.crc.toString(16).padStart(8, '0')}`,
        ext: '.na2l',
      };
      logLine(`Validated local .na2l (7,516 B)`);
    } else if (lower.endsWith('.wav')) {
      const ir = await convertWavToNanoCoreIr(buf, { minimumPhase: state.minPhaseIr });
      state.staged = {
        kind: 'ir',
        title: file.name,
        defaultName: shortName,
        bytes: ir.bytes,
        infoText: `${ir.taps} taps @ 48 kHz (${ir.bytes.length} bytes${state.minPhaseIr ? ', min-phase' : ''})`,
        ext: '.ir.bin',
      };
      logLine(`Converted local WAV -> NanoCore IR (${ir.taps} taps, ${ir.bytes.length} B)`);
    } else {
      throw new Error('Unsupported file type. Please choose a .nam, .na2l, or .wav file.');
    }
    renderStagedPanel();
  } catch (err) {
    logLine(`Local file error: ${err.message}`);
    showNotice(err.message, 'error');
  }
}

// ─── Settings Modal ───────────────────────────────────────────────────────────

function openSettingsModal() {
  $('pubKeyInput').value = getSavedPublishableKey();
  $('redirectUriDisplay').textContent = getRedirectUri();
  $('chkMinPhase').checked = state.minPhaseIr;
  $('settingsModal').classList.remove('hidden');
}

function closeSettingsModal() {
  $('settingsModal').classList.add('hidden');
}

// ─── Wire Events & Init ───────────────────────────────────────────────────────

function setupTabs() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      state.activeTab = tab;
      document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
      ['search', 'feeds', 'select', 'local'].forEach((t) => {
        $(`tab-${t}`).classList.toggle('hidden', t !== tab);
      });
    });
  });
}

async function init() {
  setupTabs();
  renderSlotBank();
  updateMidiUi();
  updateT3kUi();

  // Header buttons
  $('btnConnectMidi').addEventListener('click', () => handleConnect('usb'));
  $('btnConnectBle').addEventListener('click', () => handleConnect('ble'));
  $('btnDisconnect').addEventListener('click', handleDisconnect);
  $('btnRefreshBank').addEventListener('click', refreshNanoCoreSlots);
  $('btnSettings').addEventListener('click', openSettingsModal);
  $('btnCloseSettings').addEventListener('click', closeSettingsModal);
  $('btnT3kAuth').addEventListener('click', () => {
    const key = getSavedPublishableKey();
    if (!key) return openSettingsModal();
    if (t3k.isConnected()) return openSettingsModal();
    startAuthFlow(key);
  });

  $('btnSaveSettings').addEventListener('click', () => {
    savePublishableKey($('pubKeyInput').value);
    state.minPhaseIr = $('chkMinPhase').checked;
    localStorage.setItem('t3k_nc_minphase', state.minPhaseIr ? '1' : '0');
    closeSettingsModal();
    updateT3kUi();
    showNotice('Settings saved.', 'ok');
  });

  $('btnSignOut').addEventListener('click', () => {
    t3k.clearTokens();
    state.user = null;
    closeSettingsModal();
    updateT3kUi();
    showNotice('Signed out of TONE3000.', 'info');
  });

  $('btnCopyRedirectUri').addEventListener('click', async () => {
    const uri = getRedirectUri();
    try {
      await navigator.clipboard.writeText(uri);
      $('btnCopyRedirectUri').textContent = 'Copied!';
      setTimeout(() => { $('btnCopyRedirectUri').textContent = 'Copy'; }, 1500);
    } catch {
      prompt('Copy this Redirect URI:', uri);
    }
  });

  // Search & Feeds
  $('btnSearch').addEventListener('click', () => runSearch(1));
  $('searchQuery').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runSearch(1);
  });
  $('btnPrevPage').addEventListener('click', () => runSearch(Math.max(1, state.searchPage - 1)));
  $('btnNextPage').addEventListener('click', () => runSearch(state.searchPage + 1));
  $('btnLoadFeed').addEventListener('click', loadFeed);

  // Official TONE3000 Select Flow
  $('btnPickAmp').addEventListener('click', () => {
    const key = getSavedPublishableKey();
    if (!key) return openSettingsModal();
    startSelectFlow(key, {
      format: 'nam',
      architecture: 2,
      preview: true,
      targetKind: 'amp',
    });
  });

  $('btnPickIr').addEventListener('click', () => {
    const key = getSavedPublishableKey();
    if (!key) return openSettingsModal();
    startSelectFlow(key, {
      format: 'ir',
      preview: true,
      targetKind: 'ir',
    });
  });

  // Local file dropzone
  const dz = $('dropzone');
  const fi = $('localFileInput');
  $('btnBrowseFile').addEventListener('click', () => fi.click());
  dz.addEventListener('click', (e) => {
    if (e.target !== $('btnBrowseFile')) fi.click();
  });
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

  // Bank view toggle & target slot select
  $('btnBankAmp').addEventListener('click', () => { state.bankView = 'amp'; renderSlotBank(); });
  $('btnBankIr').addEventListener('click', () => { state.bankView = 'ir'; renderSlotBank(); });
  $('targetSlotSelect').addEventListener('change', (e) => {
    if (!state.staged) return;
    const val = Number(e.target.value);
    if (state.staged.kind === 'amp') state.targetAmpSlot = val;
    else state.targetIrSlot = val;
    renderSlotBank();
  });

  // Drawer & Upload panel
  $('btnCloseDrawer').addEventListener('click', () => {
    state.selectedTone = null;
    $('modelDrawer').classList.add('hidden');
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

  // Mobile bottom nav
  $('navBrowse').addEventListener('click', () => setMobilePane('browse'));
  $('navSlots').addEventListener('click', () => setMobilePane('slots'));

  // Log drawer toggle
  $('logToggle').addEventListener('click', () => {
    const body = $('logBody');
    const collapsed = body.classList.toggle('collapsed');
    $('logToggleIcon').textContent = collapsed ? '▲' : '▼';
  });

  // Handle OAuth callback on load
  const pubKey = getSavedPublishableKey();
  if (pubKey) {
    try {
      const cb = await handleOAuthCallback(pubKey);
      if (cb) {
        if (!cb.ok) {
          showNotice(`TONE3000 sign-in failed: ${cb.error}`, 'error');
        } else {
          if (cb.tokens) t3k.setTokens(cb.tokens);
          if (cb.toneId) {
            logLine(`Returned from TONE3000 Picker with tone #${cb.toneId}`);
            const tone = await t3k.getTone(cb.toneId, cb.targetKind === 'ir' ? undefined : 2);
            await openToneDrawer(tone, cb.targetKind || 'amp');
          }
        }
      }
    } catch (err) {
      showNotice(`OAuth callback error: ${err.message}`, 'error');
    }
  }

  // Fetch user profile if signed in
  if (t3k.isConnected()) {
    try {
      state.user = await t3k.getUser();
      logLine(`Signed in to TONE3000 as @${state.user.username}`);
    } catch {
      // ignore; token refresh or re-auth will handle it on demand
    }
    updateT3kUi();
  }
}

init();
