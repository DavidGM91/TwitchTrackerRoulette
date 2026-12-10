import {
  CloudSyncClient,
  DEFAULT_CLOUD_WORKER_URL,
  applyCloudDeltasToState,
  applyCloudSnapshotToState,
  normalizeWorkerUrl,
} from './cloud-sync.js';
import {
  CATEGORY_META,
  TrackerCookieStore,
  applyTrackedAmount,
  decodeChatMessagesUrlParamAsync,
  decodeUrlSnapshotEntriesAsync,
  encodeChatMessagesUrlParam,
  encodeChatMessagesUrlParamAsync,
  encodeUrlSnapshotEntries,
  encodeUrlSnapshotEntriesAsync,
  encodeUrlSnapshotFromParticipants,
  encodeUrlSnapshotFromParticipantsAsync,
  formatCategoryAmount,
  getCommandParticipants,
  getSortedParticipants,
  normalizeChannelName,
} from './cookie-store.js';
import { RouletteSoundEffects, RouletteWheelController } from './roulette-wheel.js';
import { TwitchChatAnnouncer, decodeAuthHashParam } from './twitch-chat.js';
import { TwitchIrcClient, ViewerTimeTracker } from './twitch-irc.js';
import {
  announcePolite,
  applyOverlayDocumentState,
  applyTheme,
  formatInteger,
  initCopyButtons,
  parseUrlOptions,
} from './ui-helpers.js';

const urlOptions = parseUrlOptions();
const store = new TrackerCookieStore();
let state = await store.loadAsync();

let activeCategory = urlOptions.category || 'subs';
let weighted =
  urlOptions.weighted !== null
    ? urlOptions.weighted
    : activeCategory === 'command'
      ? state.weighted?.command === true
      : state.weighted?.[activeCategory] !== false;
let removeWinnerAfterRoll = urlOptions.removeWinner;
let lastWinner = null;
let snapshotEntries = null;
let overlayCopyUrlVersion = 0;
let activeSpinId = '';
let pendingCloudRefresh = false;
const isCloudReader = Boolean(urlOptions.cloudRoom && urlOptions.cloudKey);

// Optional ?data=... snapshot import (for cross-browser OBS URL transfer when not using Cloud Sync)
if (!isCloudReader && urlOptions.dataSnapshot) {
  try {
    snapshotEntries = await decodeUrlSnapshotEntriesAsync(urlOptions.dataSnapshot);
  } catch {
    snapshotEntries = null;
  }
}

// Optional ?cm=... chat message settings transfer (spinStart/spinWinner flags & templates)
let urlChatMessagesOverride = null;
if (urlOptions.chatMessagesParam) {
  try {
    urlChatMessagesOverride = await decodeChatMessagesUrlParamAsync(urlOptions.chatMessagesParam);
    if (urlChatMessagesOverride) {
      state.chatMessages = { ...state.chatMessages, ...urlChatMessagesOverride };
    }
  } catch {
    urlChatMessagesOverride = null;
  }
}

applyTheme(state.theme);
applyOverlayDocumentState(urlOptions);
initCopyButtons();

const els = {
  channelBadge: document.getElementById('roulette-channel-badge'),
  categorySelect: document.getElementById('category-select'),
  removeWinnerCheckbox: document.getElementById('remove-winner-checkbox'),
  soundToggleBtn: document.getElementById('sound-toggle-btn'),
  overlayUrlHidden: document.getElementById('overlay-url-hidden'),
  wheelTitle: document.getElementById('wheel-title'),
  wheelSubtitle: document.getElementById('wheel-subtitle'),
  wheelPointer: document.getElementById('wheel-pointer'),
  canvas: document.getElementById('roulette-canvas'),
  centerRollBtn: document.getElementById('center-roll-btn'),
  winnerBanner: document.getElementById('winner-banner'),
  winnerName: document.getElementById('winner-name'),
  winnerMeta: document.getElementById('winner-meta'),
  winnerActions: document.getElementById('winner-actions'),
  removeWinnerBtn: document.getElementById('remove-winner-btn'),
  spinAgainBtn: document.getElementById('spin-again-btn'),
  oddsNote: document.getElementById('odds-note'),
  oddsList: document.getElementById('odds-list'),
  srAnnouncer: document.getElementById('sr-announcer'),
};

const sfx = new RouletteSoundEffects();
sfx.setEnabled(urlOptions.sound !== null ? urlOptions.sound : state.sound !== false);

const chatAnnouncer = new TwitchChatAnnouncer({
  onStatus: ({ ok, message }) => {
    if (!ok) {
      console.warn('[TwitchChat]', message);
      announcePolite(els.srAnnouncer, `Twitch chat error: ${message}`);
    }
  },
});
if (urlOptions.authHashParam) {
  const importedAuth = decodeAuthHashParam(urlOptions.authHashParam);
  if (importedAuth) {
    const existing = chatAnnouncer.auth;
    const shouldImport =
      !existing?.accessToken ||
      (importedAuth.accessToken !== existing.accessToken &&
        importedAuth.expiresAt >= (existing.expiresAt || 0));
    if (shouldImport) {
      chatAnnouncer.setAuth(importedAuth);
    }
  }
  try {
    const cleanedUrl = new URL(window.location.href);
    const hashParams = new URLSearchParams(cleanedUrl.hash.replace(/^#/, ''));
    hashParams.delete('ta');
    cleanedUrl.hash = hashParams.toString() ? `#${hashParams.toString()}` : '';
    history.replaceState(null, '', cleanedUrl.toString());
  } catch {
    // Ignore history API restrictions in embedded contexts
  }
}
if (urlOptions.roomId) {
  chatAnnouncer.rememberRoomId(urlOptions.channel || state.channel, urlOptions.roomId);
}

// React immediately if the user signs in on an OBS Custom Browser Dock sharing localStorage
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (!event.key || event.key.includes('ttr_twitch_auth')) {
      chatAnnouncer.reloadAuth();
    }
  });
}

function getRollTemplateContext() {
  const cmdName = urlOptions.commandTrigger || state.commandTrigger || '!join';
  const minWatch =
    urlOptions.minWatchMinutes > 0
      ? urlOptions.minWatchMinutes
      : Math.max(0, Number(state.commandMinWatchMinutes) || 0);
  const categoryTitle =
    activeCategory === 'command'
      ? `Chat Command (${cmdName})`
      : CATEGORY_META[activeCategory].label;
  const modeLabel =
    activeCategory === 'command'
      ? weighted
        ? 'weighted by watch time'
        : 'equal odds'
      : weighted
        ? 'weighted odds'
        : 'equal odds';
  return { cmdName, minWatch, categoryTitle, modeLabel };
}

function getEffectiveChatMessagesConfig() {
  return urlChatMessagesOverride || state.chatMessages;
}

function emitSpinChatNotice(messageId, categoryTitle, vars) {
  const activeChannel = normalizeChannelName(urlOptions.channel || state.channel);
  chatAnnouncer.reloadAuth();
  if (activeChannel && chatAnnouncer.isSignedIn()) {
    chatAnnouncer.enqueueOptional({
      channel: activeChannel,
      messageId,
      chatMessagesConfig: getEffectiveChatMessagesConfig(),
      vars,
    });
    return;
  }
  if (isCloudReader && cloudSync?.isConnected) {
    cloudSync.announceRoll({
      messageId,
      category: categoryTitle,
      vars,
      spinId: activeSpinId,
    });
  }
}

const cloudSync = isCloudReader
  ? new CloudSyncClient({
      onStatus: ({ state: nextState, message }) => {
        if (nextState === 'revoked' || nextState === 'error') {
          announcePolite(els.srAnnouncer, message);
        }
      },
      onSyncState: (snapshot) => {
        applyCloudSnapshotToState(state, snapshot);
        weighted =
          activeCategory === 'command'
            ? state.weighted?.command === true
            : state.weighted?.[activeCategory] !== false;
        applyTheme(state.theme);
        if (urlOptions.sound === null) {
          sfx.setEnabled(state.sound !== false);
        }
        if (wheel.spinning) {
          pendingCloudRefresh = true;
        } else {
          refreshUI();
        }
      },
      onDeltas: ({ ops }) => {
        if (applyCloudDeltasToState(state, ops)) {
          if (wheel.spinning) {
            pendingCloudRefresh = true;
          } else {
            refreshUI();
          }
        }
      },
      onSettings: (settings) => {
        applyCloudSnapshotToState(state, { settings });
        weighted =
          activeCategory === 'command'
            ? state.weighted?.command === true
            : state.weighted?.[activeCategory] !== false;
        applyTheme(state.theme);
        if (urlOptions.sound === null) {
          sfx.setEnabled(state.sound !== false);
        }
        if (wheel.spinning) {
          pendingCloudRefresh = true;
        } else {
          refreshUI();
        }
      },
    })
  : null;

const wheel = new RouletteWheelController({
  canvas: els.canvas,
  pointerEl: els.wheelPointer,
  onTick: (intensity) => sfx.playTick(intensity),
  onSpinComplete: ({ winner, probability }) => {
    lastWinner = winner;
    sfx.playWinFanfare();
    showWinner(winner, probability);
    updateRollButtonState();

    const { cmdName, minWatch, categoryTitle, modeLabel } = getRollTemplateContext();
    const amountVal =
      activeCategory === 'command' ? (winner.watchSeconds ?? winner.amount) : winner.amount;
    const chanceText = `${(probability * 100).toFixed(probability * 100 >= 10 ? 1 : 2)}%`;
    emitSpinChatNotice('spinWinner', categoryTitle, {
      category: categoryTitle,
      winner: winner.displayName,
      user: winner.displayName,
      amount: formatCategoryAmount(activeCategory, amountVal),
      chance: chanceText,
      mode: modeLabel,
      command: cmdName,
      min_watch: minWatch,
    });

    if (removeWinnerAfterRoll && !snapshotEntries && !isCloudReader) {
      removeParticipantFromState(winner.login);
    }
    if (pendingCloudRefresh) {
      pendingCloudRefresh = false;
      refreshUI();
    }
  },
});

function getActiveParticipants() {
  if (snapshotEntries !== null) {
    return getSortedParticipants(snapshotEntries, { weighted });
  }
  if (activeCategory === 'command') {
    return getCommandParticipants(state, { weighted, includeIneligible: false });
  }
  return getSortedParticipants(state.categories?.[activeCategory] || {}, { weighted });
}

function removeParticipantFromState(login) {
  if (snapshotEntries) {
    delete snapshotEntries[login];
  } else if (state.categories?.[activeCategory]?.[login]) {
    delete state.categories[activeCategory][login];
    store.save(state, { broadcast: true });
    void store.saveAsync(state, { broadcast: true });
  }
  refreshUI();
}

function updateSoundButton() {
  const on = sfx.enabled;
  els.soundToggleBtn.textContent = on ? 'Sound: On' : 'Sound: Off';
  els.soundToggleBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
}

function updateOverlayCopyUrl() {
  const url = new URL('./roulette.html', window.location.href);
  url.searchParams.set('overlay', '1');
  url.searchParams.set('bg', 'transparent');
  url.searchParams.set('category', activeCategory);
  const ch = normalizeChannelName(urlOptions.channel || state.channel);
  if (ch) {
    url.searchParams.set('channel', ch);
  }
  if (isCloudReader) {
    if (!sfx.enabled) url.searchParams.set('sound', '0');
    url.searchParams.set('room', urlOptions.cloudRoom);
    url.searchParams.set('k', urlOptions.cloudKey);
    const workerUrl = normalizeWorkerUrl(urlOptions.cloudWorkerUrl);
    if (workerUrl && workerUrl !== DEFAULT_CLOUD_WORKER_URL) {
      url.searchParams.set('w', workerUrl);
    }
    els.overlayUrlHidden.textContent = url.toString();
    return;
  }
  url.searchParams.set('weighted', weighted ? '1' : '0');
  if (ch) {
    const knownRoomId = chatAnnouncer.broadcasterIds.get(ch);
    if (knownRoomId) url.searchParams.set('roomId', knownRoomId);
  }
  const chatCfg = getEffectiveChatMessagesConfig();
  const participantsSnapshot = snapshotEntries === null ? getActiveParticipants() : null;
  const encodedChatCfg = encodeChatMessagesUrlParam(chatCfg);
  if (encodedChatCfg) {
    url.searchParams.set('cm', encodedChatCfg);
  }
  if (activeCategory === 'command') {
    const cmd = urlOptions.commandTrigger || state.commandTrigger || '!join';
    const minW = urlOptions.minWatchMinutes || state.commandMinWatchMinutes || 0;
    url.searchParams.set('cmd', cmd);
    if (minW > 0) url.searchParams.set('minWatch', String(minW));
  }
  if (!sfx.enabled) url.searchParams.set('sound', '0');
  if (removeWinnerAfterRoll) url.searchParams.set('removeWinner', '1');
  const encoded =
    snapshotEntries !== null
      ? encodeUrlSnapshotEntries(snapshotEntries)
      : encodeUrlSnapshotFromParticipants(participantsSnapshot);
  if (encoded) url.searchParams.set('data', encoded);
  els.overlayUrlHidden.textContent = url.toString();

  const token = ++overlayCopyUrlVersion;
  void Promise.all([
    encodeChatMessagesUrlParamAsync(chatCfg),
    snapshotEntries !== null
      ? encodeUrlSnapshotEntriesAsync(snapshotEntries)
      : encodeUrlSnapshotFromParticipantsAsync(participantsSnapshot),
  ]).then(([gzChatCfg, gzData]) => {
    if (token !== overlayCopyUrlVersion) return;
    if (gzChatCfg) url.searchParams.set('cm', gzChatCfg);
    if (gzData) url.searchParams.set('data', gzData);
    els.overlayUrlHidden.textContent = url.toString();
  });
}

function updateRollButtonState() {
  const entries = getActiveParticipants();
  const empty = entries.length === 0;
  const busy = wheel.spinning;

  els.centerRollBtn.setAttribute('aria-disabled', empty || busy ? 'true' : 'false');
  els.centerRollBtn.dataset.spinning = busy ? 'true' : 'false';
  els.centerRollBtn.dataset.empty = empty ? 'true' : 'false';
  els.centerRollBtn.querySelector('.roll-btn-label').textContent = busy ? '···' : 'ROLL';
}

function showWinner(winner, probability) {
  const amountVal = activeCategory === 'command' ? (winner.watchSeconds ?? winner.amount) : winner.amount;
  const amountText = formatCategoryAmount(activeCategory, amountVal);
  const pct = (probability * 100).toFixed(probability * 100 >= 10 ? 1 : 2);
  const modeLabel =
    activeCategory === 'command'
      ? weighted
        ? 'weighted by watch time'
        : 'equal odds'
      : weighted
        ? 'weighted odds'
        : 'equal odds';

  els.winnerName.textContent = winner.displayName;
  els.winnerMeta.textContent = `${amountText} · ${pct}% (${modeLabel})`;
  els.winnerBanner.hidden = false;
  els.winnerActions.hidden = urlOptions.overlay;

  announcePolite(
    els.srAnnouncer,
    `Winner selected: ${winner.displayName} with ${amountText}.`,
  );
}

function renderOddsList(participants) {
  const meta = CATEGORY_META[activeCategory];
  if (participants.length === 0) {
    const li = document.createElement('li');
    li.className = 'leaderboard-empty';
    li.textContent = `No entries in ${meta.label} yet.`;
    els.oddsList.replaceChildren(li);
    return;
  }

  const nodes = participants.map((entry, idx) => {
    const li = document.createElement('li');
    li.className = 'leaderboard-row';

    const rank = document.createElement('span');
    rank.className = 'row-rank';
    rank.textContent = String(idx + 1);

    const main = document.createElement('div');
    main.className = 'row-main';

    const top = document.createElement('div');
    top.className = 'row-top';

    const name = document.createElement('span');
    name.className = 'row-name';
    name.textContent = entry.displayName;

    const stats = document.createElement('span');
    stats.className = 'row-metrics';
    const pct = entry.chancePercent >= 10 || entry.chancePercent === 0
      ? entry.chancePercent.toFixed(1)
      : entry.chancePercent.toFixed(2);
    const val = activeCategory === 'command' ? (entry.watchSeconds ?? entry.amount) : entry.amount;
    stats.textContent = `${formatCategoryAmount(activeCategory, val)} (${pct}%)`;

    top.append(name, stats);

    const barTrack = document.createElement('div');
    barTrack.className = 'row-bar-track';
    barTrack.setAttribute('aria-hidden', 'true');
    const barFill = document.createElement('div');
    barFill.className = `row-bar-fill row-bar-${activeCategory}`;
    barFill.style.setProperty('--fill-pct', `${Math.max(2, Math.min(100, entry.chancePercent))}%`);
    barTrack.append(barFill);

    main.append(top, barTrack);
    li.append(rank, main);
    return li;
  });

  els.oddsList.replaceChildren(...nodes);
}

function refreshUI() {
  const meta = CATEGORY_META[activeCategory];
  const participants = getActiveParticipants();
  const totalAmount = participants.reduce((sum, p) => sum + p.amount, 0);

  els.categorySelect.value = activeCategory;
  for (const radio of document.querySelectorAll('input[name="roulette-weight"]')) {
    radio.checked = radio.value === (weighted ? 'weighted' : 'equal');
  }
  els.removeWinnerCheckbox.checked = removeWinnerAfterRoll;
  updateSoundButton();
  updateOverlayCopyUrl();

  const ch = normalizeChannelName(urlOptions.channel || state.channel);
  if (ch) {
    els.channelBadge.hidden = false;
    els.channelBadge.textContent = `#${ch}`;
  } else {
    els.channelBadge.hidden = true;
  }

  const cmdName = urlOptions.commandTrigger || state.commandTrigger || '!join';
  const minWatch =
    urlOptions.minWatchMinutes > 0
      ? urlOptions.minWatchMinutes
      : Math.max(0, Number(state.commandMinWatchMinutes) || 0);

  if (activeCategory === 'command') {
    document.title = `Chat Command (${cmdName}) Roulette — Twitch Tracker Roulette`;
    els.wheelTitle.textContent = `Chat Command (${cmdName}) Roulette`;
  } else {
    document.title = `${meta.label} Roulette — Twitch Tracker Roulette`;
    els.wheelTitle.textContent = `${meta.label} Roulette`;
  }

  const modeText =
    activeCategory === 'command'
      ? weighted
        ? 'Weighted by watch time'
        : 'Equal chance'
      : weighted
        ? 'Weighted by amount'
        : 'Equal chance';
  const entryLabel = participants.length === 1 ? 'entry' : 'entries';
  const minWatchLabel = activeCategory === 'command' && minWatch > 0 ? ` · Min ${minWatch}m watch` : '';

  if (activeCategory === 'command') {
    els.wheelSubtitle.textContent =
      participants.length > 0
        ? `${formatInteger(participants.length)} ${entryLabel}${minWatchLabel} · ${modeText}`
        : `0 entries${minWatchLabel} · ${modeText} · Waiting for ${cmdName}`;
  } else {
    const totalFormatted = formatCategoryAmount(activeCategory, totalAmount);
    els.wheelSubtitle.textContent =
      participants.length > 0
        ? `${formatInteger(participants.length)} ${entryLabel} · ${totalFormatted} · ${modeText}`
        : `0 entries · ${modeText} · Waiting for tracked events`;
  }

  if (els.oddsNote) {
    els.oddsNote.textContent = isCloudReader
      ? `Synced live via Cloud Room (${modeText.toLowerCase()}).`
      : snapshotEntries
        ? 'Loaded from URL snapshot.'
        : `Synced via cookies (${modeText.toLowerCase()}).`;
  }

  wheel.setData(participants, { weighted });
  updateRollButtonState();
  if (!urlOptions.overlay) {
    renderOddsList(participants);
  }
}

function triggerRoll() {
  if (wheel.spinning) return;
  const participants = getActiveParticipants();
  if (participants.length === 0) {
    announcePolite(els.srAnnouncer, 'No participants to roll yet.');
    return;
  }

  els.winnerBanner.hidden = true;
  lastWinner = null;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const started = wheel.spin({ reducedMotion });
  if (started) {
    activeSpinId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
    updateRollButtonState();
    const { cmdName, minWatch, categoryTitle, modeLabel } = getRollTemplateContext();
    emitSpinChatNotice('spinStart', categoryTitle, {
      category: categoryTitle,
      count: participants.length,
      mode: modeLabel,
      command: cmdName,
      min_watch: minWatch,
    });
  }
}

// UI Listeners
els.centerRollBtn.addEventListener('click', triggerRoll);
els.spinAgainBtn.addEventListener('click', triggerRoll);

els.removeWinnerBtn.addEventListener('click', () => {
  if (!lastWinner) return;
  const removedName = lastWinner.displayName;
  removeParticipantFromState(lastWinner.login);
  lastWinner = null;
  els.winnerBanner.hidden = true;
  announcePolite(els.srAnnouncer, `Removed ${removedName} from the wheel.`);
});

els.categorySelect.addEventListener('change', (event) => {
  if (wheel.spinning) {
    event.target.value = activeCategory;
    return;
  }
  activeCategory = event.target.value;
  snapshotEntries = null;
  weighted =
    activeCategory === 'command'
      ? state.weighted?.command === true
      : state.weighted?.[activeCategory] !== false;
  els.winnerBanner.hidden = true;
  lastWinner = null;
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set('category', activeCategory);
  nextUrl.searchParams.set('weighted', weighted ? '1' : '0');
  nextUrl.searchParams.delete('data');
  history.replaceState(null, '', nextUrl);
  refreshUI();
});

for (const radio of document.querySelectorAll('input[name="roulette-weight"]')) {
  radio.addEventListener('change', (event) => {
    if (wheel.spinning) return;
    weighted = event.target.value === 'weighted';
    if (!snapshotEntries) {
      state.weighted[activeCategory] = weighted;
      store.save(state, { broadcast: true });
      void store.saveAsync(state, { broadcast: true });
    }
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('weighted', weighted ? '1' : '0');
    history.replaceState(null, '', nextUrl);
    refreshUI();
  });
}

els.removeWinnerCheckbox.addEventListener('change', (event) => {
  removeWinnerAfterRoll = event.target.checked;
  updateOverlayCopyUrl();
});

els.soundToggleBtn.addEventListener('click', () => {
  sfx.setEnabled(!sfx.enabled);
  if (!snapshotEntries) {
    state.sound = sfx.enabled;
    store.save(state, { broadcast: true });
    void store.saveAsync(state, { broadcast: true });
  }
  updateSoundButton();
  updateOverlayCopyUrl();
});

// Live sync via BroadcastChannel & cookie polling (when not driven by Cloud Sync)
if (!isCloudReader) {
  store.channel?.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg?.type === 'state-update' && msg.state && !snapshotEntries) {
      state = msg.state;
      applyTheme(state.theme);
      if (!wheel.spinning) {
        refreshUI();
      }
    }
  });

  setInterval(() => {
    if (wheel.spinning || snapshotEntries) return;
    if (store.hasExternalChange()) {
      void store.loadAsync().then((loaded) => {
        if (wheel.spinning || snapshotEntries) return;
        state = loaded;
        applyTheme(state.theme);
        refreshUI();
      });
    }
  }, 1200);
}

// Standalone OBS Browser Source fallback: if ?overlay=1&channel=... and neither Cloud Sync nor tracker tab replies,
// connect directly to Twitch IRC in this overlay so it updates live on stream.
const standaloneChannel = normalizeChannelName(urlOptions.channel || state.channel);
if (urlOptions.overlay && standaloneChannel && !snapshotEntries && !isCloudReader) {
  let trackerPresent = false;
  const onHeartbeat = (event) => {
    if (event.data?.type === 'tracker-alive') {
      trackerPresent = true;
    }
  };
  store.channel?.addEventListener('message', onHeartbeat);
  store.channel?.postMessage({ type: 'ping-tracker' });

  setTimeout(() => {
    store.channel?.removeEventListener('message', onHeartbeat);
    if (trackerPresent) return;

    let saveTimer = null;
    const scheduleOverlaySave = () => {
      if (saveTimer !== null) return;
      saveTimer = setTimeout(() => {
        saveTimer = null;
        void store.saveAsync(state, { broadcast: false });
      }, 800);
    };
    const viewerTracker = new ViewerTimeTracker({
      onCredit: (login, displayName, seconds) => {
        applyTrackedAmount(state, { category: 'viewtime', login, displayName, amount: seconds });
      },
      isIgnored: (login) => state.ignoredUsers?.includes(login),
    });
    setInterval(() => {
      if (viewerTracker.tick() > 0 && !wheel.spinning) {
        refreshUI();
        scheduleOverlaySave();
      }
    }, 10_000);

    const irc = new TwitchIrcClient({
      getCommandOptions: () => ({
        commandEnabled: state.commandEnabled !== false,
        commandTrigger: urlOptions.commandTrigger || state.commandTrigger || '!join',
      }),
      onRoomId: (ch, roomId) => chatAnnouncer.rememberRoomId(ch, roomId),
      onPresence: (presence) => {
        viewerTracker.applyPresence(presence);
        if (presence.action === 'names') {
          for (const login of presence.logins) {
            if (!state.ignoredUsers?.includes(login) && !state.categories.viewtime[login]) {
              applyTrackedAmount(state, { category: 'viewtime', login, displayName: login, amount: 1 });
            }
          }
          if (!wheel.spinning) refreshUI();
        }
      },
      onEvent: (evt) => {
        if (evt.isAnonymous && !state.includeAnonymous) return;
        if (state.ignoredUsers?.includes(evt.login)) return;
        viewerTracker.noteActivity(evt.login, evt.displayName);
        if (!applyTrackedAmount(state, evt)) {
          return;
        }
        if (!wheel.spinning) {
          refreshUI();
        }
        scheduleOverlaySave();
      },
    });
    irc.connect(standaloneChannel);
  }, 650);
}

refreshUI();

if (isCloudReader && cloudSync) {
  const workerUrl = normalizeWorkerUrl(urlOptions.cloudWorkerUrl) || DEFAULT_CLOUD_WORKER_URL;
  cloudSync.connect({
    workerUrl,
    roomId: urlOptions.cloudRoom,
    key: urlOptions.cloudKey,
    role: 'reader',
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void cloudSync.syncNow();
    }
  });
}
