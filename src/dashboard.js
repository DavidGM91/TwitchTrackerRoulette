import {
  CloudSyncClient,
  DEFAULT_CLOUD_WORKER_URL,
  SessionKeepAlive,
  applyCloudDeltasToState,
  applyCloudSnapshotToState,
  buildRoomSettingsPayload,
  createCloudRoom,
  importCloudRoomState,
  loadStoredCloudRoom,
  normalizeWorkerUrl,
  rotateCloudRoomReadKey,
  saveStoredCloudRoom,
} from './cloud-sync.js';
import { decodeCompactPayloadAsync, encodeCompactPayload, encodeCompactPayloadAsync } from './compression.js';
import {
  CATEGORY_IDS,
  CATEGORY_META,
  CHAT_MESSAGE_DEFS,
  CHAT_MESSAGE_IDS,
  SAFE_COOKIE_BUDGET_BYTES,
  TrackerCookieStore,
  applyTrackedAmount,
  encodeChatMessagesUrlParam,
  encodeChatMessagesUrlParamAsync,
  encodeUrlSnapshotEntries,
  encodeUrlSnapshotEntriesAsync,
  encodeUrlSnapshotFromParticipants,
  encodeUrlSnapshotFromParticipantsAsync,
  formatCategoryAmount,
  formatCategoryClipboardList,
  formatDuration,
  getCommandParticipants,
  getSortedParticipants,
  normalizeChannelName,
  normalizeCommandTrigger,
} from './cookie-store.js';
import {
  TwitchChatAnnouncer,
  beginTwitchPkceLogin,
  completeTwitchAuthRedirect,
  encodeAuthHashParam,
  getCleanRedirectUri,
  loadStoredClientId,
  resolveCommandChatReply,
  saveStoredClientId,
  signOutTwitchAuth,
} from './twitch-chat.js';
import { TwitchIrcClient, ViewerTimeTracker } from './twitch-irc.js';
import {
  announcePolite,
  applyOverlayDocumentState,
  applyTheme,
  formatInteger,
  initCopyButtons,
  parseUrlOptions,
  setupDialogClosedByFallback,
} from './ui-helpers.js';

const THEME_ORDER = ['auto', 'dark', 'light'];
const THEME_LABELS = {
  auto: 'Theme: Auto',
  dark: 'Theme: Dark',
  light: 'Theme: Light',
};

const urlOptions = parseUrlOptions();
const store = new TrackerCookieStore();
let state = await store.loadAsync();

// Apply URL channel override if provided (e.g. standalone OBS tracker overlay)
if (urlOptions.channel) {
  const normalizedUrlChannel = normalizeChannelName(urlOptions.channel);
  if (normalizedUrlChannel && normalizedUrlChannel !== state.channel) {
    state.channel = normalizedUrlChannel;
  }
}

applyTheme(state.theme);
applyOverlayDocumentState(urlOptions);
setupDialogClosedByFallback();
initCopyButtons();

// DOM references
const els = {
  channelForm: document.getElementById('channel-form'),
  channelInput: document.getElementById('channel-input'),
  connectBtn: document.getElementById('connect-btn'),
  disconnectBtn: document.getElementById('disconnect-btn'),
  connectionStatus: document.getElementById('connection-status'),
  connectionStatusText: document.getElementById('connection-status-text'),
  cookieMeter: document.getElementById('cookie-meter'),
  themeToggleBtn: document.getElementById('theme-toggle-btn'),
  resetAllBtn: document.getElementById('reset-all-btn'),
  storageWarning: document.getElementById('storage-warning'),
  trimWarning: document.getElementById('trim-warning'),
  overlayHud: document.getElementById('overlay-hud'),
  overlayHudChannel: document.getElementById('overlay-hud-channel'),
  overlayHudStatus: document.getElementById('overlay-hud-status'),
  eventFeed: document.getElementById('event-feed'),
  includeAnonCheckbox: document.getElementById('include-anon-checkbox'),
  copyFormatSelect: document.getElementById('copy-format-select'),
  ignoredUsersInput: document.getElementById('ignored-users-input'),
  saveIgnoredBtn: document.getElementById('save-ignored-btn'),
  commandEnabledCheckbox: document.getElementById('command-enabled-checkbox'),
  commandTriggerInput: document.getElementById('command-trigger-input'),
  commandMinWatchInput: document.getElementById('command-min-watch-input'),
  commandHideIneligibleCheckbox: document.getElementById('command-hide-ineligible-checkbox'),
  commandChatHint: document.getElementById('command-chat-hint'),
  chatAuthPill: document.getElementById('chat-auth-pill'),
  twitchClientIdInput: document.getElementById('twitch-client-id-input'),
  oauthRedirectUriDisplay: document.getElementById('oauth-redirect-uri-display'),
  twitchSigninBtn: document.getElementById('twitch-signin-btn'),
  twitchSignoutBtn: document.getElementById('twitch-signout-btn'),
  twitchTestMsgBtn: document.getElementById('twitch-test-msg-btn'),
  obsIncludeAuthCheckbox: document.getElementById('obs-include-auth-checkbox'),
  chatAuthStatus: document.getElementById('chat-auth-status'),
  cloudSyncPill: document.getElementById('cloud-sync-pill'),
  cloudConnectBtn: document.getElementById('cloud-connect-btn'),
  cloudSyncImportBtn: document.getElementById('cloud-sync-import-btn'),
  cloudRotateKeyBtn: document.getElementById('cloud-rotate-key-btn'),
  cloudDisconnectBtn: document.getElementById('cloud-disconnect-btn'),
  cloudSyncStatus: document.getElementById('cloud-sync-status'),
  cloudWorkerUrlInput: document.getElementById('cloud-worker-url-input'),
  cloudKeepaliveStatus: document.getElementById('cloud-keepalive-status'),
  chatMessagesList: document.getElementById('chat-messages-list'),
  enableAllMsgsBtn: document.getElementById('enable-all-msgs-btn'),
  disableAllMsgsBtn: document.getElementById('disable-all-msgs-btn'),
  exportJsonBtn: document.getElementById('export-json-btn'),
  importJsonInput: document.getElementById('import-json-input'),
  resetDialog: document.getElementById('reset-dialog'),
  resetDialogTitle: document.getElementById('reset-dialog-title'),
  resetDialogMessage: document.getElementById('reset-dialog-message'),
  overlayDialog: document.getElementById('overlay-dialog'),
  obsModeSelect: document.getElementById('obs-mode-select'),
  obsCategoryWrap: document.getElementById('obs-category-wrap'),
  obsCategorySelect: document.getElementById('obs-category-select'),
  obsTrackerCatsWrap: document.getElementById('obs-tracker-cats-wrap'),
  obsBgSelect: document.getElementById('obs-bg-select'),
  obsChannelInput: document.getElementById('obs-channel-input'),
  obsWeightedWrap: document.getElementById('obs-weighted-wrap'),
  obsWeightSelect: document.getElementById('obs-weight-select'),
  obsSnapshotCheckbox: document.getElementById('obs-snapshot-checkbox'),
  obsModalIncludeAuthCheckbox: document.getElementById('obs-modal-include-auth-checkbox'),
  obsUrlOutput: document.getElementById('obs-url-output'),
  obsPreviewLink: document.getElementById('obs-preview-link'),
  srAnnouncer: document.getElementById('sr-announcer'),
};

const feedItems = [];
const announcedCommandUsers = new Set();
const keepAlive = new SessionKeepAlive();
let cloudRoom = loadStoredCloudRoom();
let cloudPresence = { readers: 0, writers: 0 };
let cloudSyncStatusState = cloudRoom ? 'connecting' : 'disconnected';
let cloudSyncStatusText = cloudRoom ? 'Connecting to Cloud Room…' : 'Local-Only (Browser Storage)';
let saveTimer = null;
let pendingResetTarget = null;
let copyFormat = 'amounts';
let simCounter = 0;
let viewTimeTickTimer = null;
const categoryObsUrlVersions = Object.create(null);
let obsModalUrlVersion = 0;

function syncAnnouncedCommandUsersFromState() {
  for (const login of [...announcedCommandUsers]) {
    if (!state.categories.command?.[login]) {
      announcedCommandUsers.delete(login);
    }
  }
  for (const row of getCommandParticipants(state, { includeIneligible: false })) {
    announcedCommandUsers.add(row.login);
  }
}
syncAnnouncedCommandUsersFromState();

function creditViewerTime(login, displayName, seconds) {
  if (!login || seconds <= 0 || isUserIgnored(login)) return;
  applyTrackedAmount(state, { category: 'viewtime', login, displayName, amount: seconds });
  cloudSync.enqueueDelta(
    { category: 'viewtime', login, displayName, mode: 'add', amount: seconds },
    null,
    { immediate: false },
  );
}

const cloudSync = new CloudSyncClient({
  onStatus: ({ state: nextState, message }) => {
    cloudSyncStatusState = nextState;
    cloudSyncStatusText = message;
    renderCloudSyncUI();
    updateKeepAliveState();
  },
  onPresence: (presence) => {
    cloudPresence = presence || { readers: 0, writers: 0 };
    renderCloudSyncUI();
  },
  onSyncState: (snapshot) => {
    // Only pull from server if local categories are empty or server has data
    const hasServerEntries = CATEGORY_IDS.some((c) => Object.keys(snapshot?.categories?.[c] || {}).length > 0);
    const hasLocalEntries = CATEGORY_IDS.some((c) => Object.keys(state.categories?.[c] || {}).length > 0);
    if (hasServerEntries || !hasLocalEntries) {
      applyCloudSnapshotToState(state, snapshot);
      syncAnnouncedCommandUsersFromState();
      applyTheme(state.theme);
      renderControlState();
      scheduleSave({ immediate: false });
    }
  },
  onDeltas: ({ ops }) => {
    if (applyCloudDeltasToState(state, ops)) {
      syncAnnouncedCommandUsersFromState();
      renderAllCategories();
      scheduleSave({ immediate: false });
    }
  },
  onSettings: (settings) => {
    applyCloudSnapshotToState(state, { settings });
    applyTheme(state.theme);
    renderControlState();
    scheduleSave({ immediate: false });
  },
  onChatAnnounce: ({ messageId, vars }) => {
    if (messageId !== 'spinStart' && messageId !== 'spinWinner') return;
    chatAnnouncer.reloadAuth();
    if (!state.channel || !chatAnnouncer.isSignedIn()) return;
    chatAnnouncer.enqueueOptional({
      channel: state.channel,
      messageId,
      chatMessagesConfig: state.chatMessages,
      vars: vars || {},
    });
  },
});

function updateKeepAliveState() {
  const ircState = els.connectionStatus?.dataset?.state || '';
  const ircActive = ircState === 'connected' || ircState === 'connecting' || ircState === 'reconnecting';
  const active = ircActive || Boolean(cloudRoom && cloudSync.isConfigured);
  keepAlive.setActive(active);
  if (els.cloudKeepaliveStatus) {
    els.cloudKeepaliveStatus.textContent = active
      ? 'Anti-sleep Web Lock active while tracking/syncing. For best background reliability, exempt this site in Chrome/Edge Memory Saver.'
      : 'Idle (anti-sleep Web Lock activates automatically while connected to Twitch or Cloud Sync).';
  }
}

function pushCloudSettings() {
  if (cloudRoom && cloudSync.isConfigured) {
    cloudSync.sendSettings(buildRoomSettingsPayload(state));
  }
}

function applyCloudParamsToObsUrl(url) {
  if (!cloudRoom) return false;
  url.searchParams.set('room', cloudRoom.roomId);
  url.searchParams.set('k', cloudRoom.readKey);
  if (cloudRoom.workerUrl && cloudRoom.workerUrl !== DEFAULT_CLOUD_WORKER_URL) {
    url.searchParams.set('w', cloudRoom.workerUrl);
  }
  return true;
}

function renderCloudSyncUI() {
  const enabled = Boolean(cloudRoom);
  if (els.cloudWorkerUrlInput && !els.cloudWorkerUrlInput.value) {
    els.cloudWorkerUrlInput.value = cloudRoom?.workerUrl || DEFAULT_CLOUD_WORKER_URL;
  }
  if (els.cloudSyncPill) {
    if (!enabled) {
      els.cloudSyncPill.textContent = 'Local-Only';
      els.cloudSyncPill.dataset.state = 'disconnected';
    } else if (cloudSyncStatusState === 'connected') {
      const obsLabel = cloudPresence.readers === 1 ? '1 OBS' : `${cloudPresence.readers} OBS`;
      els.cloudSyncPill.textContent = cloudPresence.readers > 0 ? `Synced · ${obsLabel}` : 'Cloud Synced';
      els.cloudSyncPill.dataset.state = 'connected';
    } else {
      els.cloudSyncPill.textContent = cloudSyncStatusState === 'error' ? 'Sync Error' : 'Connecting…';
      els.cloudSyncPill.dataset.state = cloudSyncStatusState === 'error' ? 'error' : 'reconnecting';
    }
  }
  if (els.cloudConnectBtn) {
    els.cloudConnectBtn.textContent = enabled ? 'Reconnect Sync' : 'Enable Cloud OBS Sync';
  }
  if (els.cloudSyncImportBtn) els.cloudSyncImportBtn.hidden = !enabled;
  if (els.cloudRotateKeyBtn) els.cloudRotateKeyBtn.hidden = !enabled;
  if (els.cloudDisconnectBtn) els.cloudDisconnectBtn.hidden = !enabled;
  if (els.cloudSyncStatus) {
    els.cloudSyncStatus.textContent = enabled
      ? `${cloudSyncStatusText} (Room ${cloudRoom.roomId.slice(0, 8)}… · ${cloudPresence.readers} OBS ${cloudPresence.readers === 1 ? 'viewer' : 'viewers'})`
      : 'Cloud Sync is off (using local cookies/storage + snapshot OBS URLs).';
  }
}

const viewerTracker = new ViewerTimeTracker({
  onCredit: creditViewerTime,
  isIgnored: (login) => isUserIgnored(login),
});

const chatAnnouncer = new TwitchChatAnnouncer({
  onStatus: ({ ok, message }) => {
    if (els.chatAuthStatus) {
      els.chatAuthStatus.textContent = ok ? `Chat message status: ${message}` : `Chat send error: ${message}`;
    }
    if (!ok) {
      pushFeedItem({ category: 'command', displayName: 'Twitch Chat', detail: `Send failed: ${message}` });
    }
  },
});

function startViewTimeTicker() {
  if (viewTimeTickTimer !== null) return;
  viewTimeTickTimer = setInterval(() => {
    const credited = viewerTracker.tick();
    if (credited > 0) {
      renderCategory('viewtime');
      renderCategory('command');
      scheduleSave({ immediate: false });
    }
  }, 10_000);
}

function stopViewTimeTicker({ flush = true } = {}) {
  if (viewTimeTickTimer !== null) {
    clearInterval(viewTimeTickTimer);
    viewTimeTickTimer = null;
  }
  if (flush) {
    const credited = viewerTracker.tick();
    if (credited > 0) {
      renderCategory('viewtime');
      flushSave();
    }
  }
  viewerTracker.reset();
}

function flushSave({ syncOnly = false } = {}) {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const metrics = store.save(state, { broadcast: true });
  updateStorageIndicator(metrics);
  if (!syncOnly) {
    void store.saveAsync(state, { broadcast: false }).then((asyncMetrics) => {
      updateStorageIndicator(asyncMetrics);
    });
  }
}

function scheduleSave({ immediate = false } = {}) {
  if (immediate) {
    flushSave();
    return;
  }
  if (saveTimer !== null) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSave();
  }, 400);
}

function updateStorageIndicator(metrics = null) {
  const bytes = metrics?.totalBytes ?? store.lastTotalBytes ?? 0;
  const localBytes = metrics?.localBytes ?? store.lastLocalBytes ?? 0;
  const savedLocally = metrics?.savedInLocalStorage ?? store.lastSavedInLocalStorage ?? false;
  const trimmed = metrics?.trimmedCount ?? store.lastTrimmedCount ?? 0;
  const kb = (bytes / 1024).toFixed(1);
  const maxKb = (SAFE_COOKIE_BUDGET_BYTES / 1024).toFixed(1);
  const localKb = (localBytes / 1024).toFixed(1);
  const baseMeter =
    store.storageMode === 'cookies'
      ? `Cookies: ${kb} KB / ${maxKb} KB`
      : `Local: ${localKb} KB`;
  els.cookieMeter.textContent =
    store.storageMode === 'cookies' && savedLocally
      ? `${baseMeter} · Local: ${localKb} KB`
      : baseMeter;

  if (trimmed > 0) {
    els.trimWarning.hidden = false;
    els.trimWarning.textContent = savedLocally
      ? `Cookie limit reached (${maxKb} KB gzip): ${trimmed} lowest-score entries overflowed to localStorage (kept across reloads here).`
      : `Cookie budget reached (${maxKb} KB safe limit): ${trimmed} lowest-score entries were trimmed to keep GitHub Pages headers safe.`;
  } else {
    els.trimWarning.hidden = true;
  }
}

function pushFeedItem(evt, { simulated = false, manual = false } = {}) {
  const now = new Date();
  const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  feedItems.unshift({
    id: `${Date.now()}-${Math.random()}`,
    category: evt.category,
    displayName: evt.displayName,
    detail: evt.detail,
    timeStr,
    simulated,
    manual,
  });
  if (feedItems.length > 25) {
    feedItems.length = 25;
  }
  renderEventFeed();
}

function renderEventFeed() {
  if (!els.eventFeed) return;
  if (feedItems.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'feed-empty';
    empty.textContent = 'No events tracked yet. Connect to a live channel or use the simulator.';
    els.eventFeed.replaceChildren(empty);
    return;
  }

  const nodes = feedItems.map((item) => {
    const li = document.createElement('li');
    li.className = 'feed-item';

    const tag = document.createElement('span');
    tag.className = `feed-tag feed-tag-${item.category}`;
    tag.textContent = CATEGORY_META[item.category].shortLabel;

    const text = document.createElement('span');
    text.className = 'feed-text';
    const userStrong = document.createElement('strong');
    userStrong.textContent = item.displayName;
    text.append(userStrong, ` — ${item.detail}`);
    if (item.manual) {
      const manBadge = document.createElement('span');
      manBadge.className = 'sim-pill';
      manBadge.textContent = 'manual';
      text.append(' ', manBadge);
    } else if (item.simulated) {
      const simBadge = document.createElement('span');
      simBadge.className = 'sim-pill';
      simBadge.textContent = 'sim';
      text.append(' ', simBadge);
    }

    const time = document.createElement('time');
    time.className = 'feed-time';
    time.textContent = item.timeStr;

    li.append(tag, text, time);
    return li;
  });

  els.eventFeed.replaceChildren(...nodes);
}

function isUserIgnored(login) {
  if (!login) return false;
  return state.ignoredUsers.includes(login.toLowerCase());
}

function handleTrackedEvent(evt, { simulated = false } = {}) {
  if (!evt || !CATEGORY_IDS.includes(evt.category)) return;
  if (evt.isAnonymous && !state.includeAnonymous) {
    pushFeedItem({ ...evt, detail: `${evt.detail} (ignored anon)` }, { simulated });
    return;
  }
  if (isUserIgnored(evt.login)) {
    return;
  }

  applyTrackedAmount(state, evt);
  cloudSync.enqueueDelta(
    {
      category: evt.category,
      login: evt.login,
      displayName: evt.displayName,
      mode: 'add',
      amount: evt.amount,
    },
    { category: evt.category, displayName: evt.displayName, detail: evt.detail },
    { immediate: evt.category !== 'chat' && evt.category !== 'viewtime' },
  );

  pushFeedItem(evt, { simulated });
  if (!evt.isAnonymous && !simulated) {
    viewerTracker.noteActivity(evt.login, evt.displayName);
  }
  renderCategory(evt.category);
  if (evt.category === 'viewtime') {
    renderCategory('command');
  }
  scheduleSave({ immediate: evt.category !== 'chat' && evt.category !== 'viewtime' });

  // Dispatch optional streamer-selected Twitch chat messages (skip offline simulations)
  if (!simulated) {
    if (evt.category === 'command') {
      const reply = resolveCommandChatReply({
        login: evt.login,
        displayName: evt.displayName,
        commandTrigger: state.commandTrigger || '!join',
        watchSeconds: state.categories.viewtime[evt.login]?.amount || 0,
        minWatchMinutes: state.commandMinWatchMinutes,
        alreadyOnList: announcedCommandUsers.has(evt.login),
      });
      if (reply.markJoined) {
        announcedCommandUsers.add(evt.login);
      }

      if (state.channel && chatAnnouncer.isSignedIn()) {
        const queued = chatAnnouncer.enqueueOptional({
          channel: state.channel,
          messageId: reply.messageId,
          chatMessagesConfig: state.chatMessages,
          cooldownKey: reply.cooldownKey,
          cooldownMs: reply.cooldownMs,
          vars: reply.vars,
        });
        if (
          reply.messageId === 'commandBelowMin' &&
          !queued &&
          state.chatMessages?.commandJoined?.enabled &&
          !state.chatMessages?.commandBelowMin?.enabled
        ) {
          pushFeedItem({
            category: 'command',
            displayName: evt.displayName,
            detail: 'Below min watch time — enable "Command below minimum watch time" in Twitch Chat Messages below to reply in chat',
          });
        }
      }
    } else if (state.channel && chatAnnouncer.isSignedIn()) {
      if (evt.category === 'subs') {
        chatAnnouncer.enqueueOptional({
          channel: state.channel,
          messageId: 'subThanks',
          chatMessagesConfig: state.chatMessages,
          vars: {
            user: evt.displayName,
            amount: formatCategoryAmount('subs', evt.amount),
            detail: evt.detail,
          },
        });
      } else if (evt.category === 'bits') {
        chatAnnouncer.enqueueOptional({
          channel: state.channel,
          messageId: 'bitsThanks',
          chatMessagesConfig: state.chatMessages,
          vars: {
            user: evt.displayName,
            amount: formatCategoryAmount('bits', evt.amount),
            detail: evt.detail,
          },
        });
      }
    }
  }
}

function renderCategory(categoryId) {
  const meta = CATEGORY_META[categoryId];
  const isCommand = categoryId === 'command';
  const weighted = isCommand
    ? state.weighted[categoryId] === true
    : state.weighted[categoryId] !== false;

  const allCommandRows = isCommand
    ? getCommandParticipants(state, { weighted, includeIneligible: true })
    : null;
  const eligibleParticipants = isCommand
    ? allCommandRows.filter((entry) => entry.eligible)
    : getSortedParticipants(state.categories[categoryId], { weighted });
  const displayParticipants = isCommand
    ? state.commandHideIneligible !== false
      ? eligibleParticipants
      : allCommandRows
    : eligibleParticipants;

  const totalAmount = eligibleParticipants.reduce((sum, p) => sum + p.amount, 0);

  const statsEl = document.getElementById(`stats-${categoryId}`);
  const listEl = document.getElementById(`list-${categoryId}`);
  const rollLink = document.getElementById(`roll-link-${categoryId}`);
  const obsRollLink = document.getElementById(`obs-roll-link-${categoryId}`);
  const copyObsUrlEl = document.getElementById(`copy-obs-url-${categoryId}`);
  const copySourceEl = document.getElementById(`copy-source-${categoryId}`);
  const cardEl = document.getElementById(`card-${categoryId}`);

  if (cardEl && urlOptions.overlay) {
    cardEl.hidden = !urlOptions.categories.includes(categoryId);
  }

  if (isCommand) {
    const cmdLabel = state.commandTrigger || '!join';
    const minMin = Math.max(0, Number(state.commandMinWatchMinutes) || 0);
    const pendingCount = allCommandRows.length - eligibleParticipants.length;
    const minSuffix = minMin > 0 ? ` · Min ${minMin}m watch` : '';
    const pendingSuffix = pendingCount > 0 ? ` (${pendingCount} below min)` : '';
    statsEl.textContent = `${formatInteger(eligibleParticipants.length)} eligible${pendingSuffix} · ${cmdLabel}${minSuffix}`;
  } else {
    const countLabel = eligibleParticipants.length === 1 ? 'participant' : 'participants';
    const totalFormatted = formatCategoryAmount(categoryId, totalAmount);
    if (categoryId === 'viewtime' && viewerTracker.activeCount > 0 && !urlOptions.overlay) {
      statsEl.textContent = `${formatInteger(eligibleParticipants.length)} ${countLabel} · ${viewerTracker.activeCount} active · ${totalFormatted}`;
    } else {
      statsEl.textContent = `${formatInteger(eligibleParticipants.length)} ${countLabel} · ${totalFormatted}`;
    }
  }

  // Keep Roll link synced with weighting choice and current channel
  const rollUrl = new URL('./roulette.html', window.location.href);
  rollUrl.searchParams.set('category', categoryId);
  rollUrl.searchParams.set('weighted', weighted ? '1' : '0');
  if (state.channel) {
    rollUrl.searchParams.set('channel', state.channel);
  }
  if (isCommand) {
    if (state.commandTrigger) rollUrl.searchParams.set('cmd', state.commandTrigger);
    if (state.commandMinWatchMinutes > 0) {
      rollUrl.searchParams.set('minWatch', String(state.commandMinWatchMinutes));
    }
  }
  rollLink.href = rollUrl.toString();

  // Keep OBS-only Roulette URL synced (short Cloud Room URL when active, or static snapshot + optional chat config)
  const obsUrl = new URL('./roulette.html', window.location.href);
  obsUrl.searchParams.set('overlay', '1');
  obsUrl.searchParams.set('bg', 'transparent');
  obsUrl.searchParams.set('category', categoryId);
  if (state.channel) {
    obsUrl.searchParams.set('channel', state.channel);
  }
  const usesCloudObs = applyCloudParamsToObsUrl(obsUrl);
  if (!usesCloudObs) {
    obsUrl.searchParams.set('weighted', weighted ? '1' : '0');
    if (state.channel) {
      const knownRoomId = chatAnnouncer.broadcasterIds.get(state.channel);
      if (knownRoomId) obsUrl.searchParams.set('roomId', knownRoomId);
    }
    const encodedChatCfg = encodeChatMessagesUrlParam(state.chatMessages);
    if (encodedChatCfg) {
      obsUrl.searchParams.set('cm', encodedChatCfg);
    }
    if (isCommand) {
      if (state.commandTrigger) obsUrl.searchParams.set('cmd', state.commandTrigger);
      if (state.commandMinWatchMinutes > 0) {
        obsUrl.searchParams.set('minWatch', String(state.commandMinWatchMinutes));
      }
    }
    const encodedSnapshot = isCommand
      ? encodeUrlSnapshotFromParticipants(eligibleParticipants)
      : encodeUrlSnapshotEntries(state.categories[categoryId]);
    if (encodedSnapshot) {
      obsUrl.searchParams.set('data', encodedSnapshot);
    }
    attachObsAuthHashIfEnabled(obsUrl);
  }
  const obsUrlStr = obsUrl.toString();
  if (obsRollLink) obsRollLink.href = obsUrlStr;
  if (copyObsUrlEl) copyObsUrlEl.textContent = obsUrlStr;

  const urlToken = (categoryObsUrlVersions[categoryId] = (categoryObsUrlVersions[categoryId] || 0) + 1);
  if (!usesCloudObs) {
    void Promise.all([
      encodeChatMessagesUrlParamAsync(state.chatMessages),
      isCommand
        ? encodeUrlSnapshotFromParticipantsAsync(eligibleParticipants)
        : encodeUrlSnapshotEntriesAsync(state.categories[categoryId]),
    ]).then(([gzChatCfg, gzSnapshot]) => {
      if (urlToken !== categoryObsUrlVersions[categoryId]) return;
      if (gzChatCfg) obsUrl.searchParams.set('cm', gzChatCfg);
      if (gzSnapshot) obsUrl.searchParams.set('data', gzSnapshot);
      const gzStr = obsUrl.toString();
      if (gzStr !== obsUrlStr) {
        if (obsRollLink) obsRollLink.href = gzStr;
        if (copyObsUrlEl) copyObsUrlEl.textContent = gzStr;
      }
    });
  }

  // Keep hidden copy source synced
  copySourceEl.textContent = formatCategoryClipboardList(
    categoryId,
    isCommand ? state : state.categories[categoryId],
    { format: copyFormat },
  );

  // Sync weighting radio controls
  const radioName = `weight-${categoryId}`;
  const targetVal = weighted ? 'weighted' : 'equal';
  for (const radio of document.querySelectorAll(`input[name="${radioName}"]`)) {
    radio.checked = radio.value === targetVal;
  }

  // Render list
  if (displayParticipants.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'leaderboard-empty';
    empty.textContent = isCommand
      ? `No eligible users for ${state.commandTrigger || '!join'} yet.`
      : `No ${meta.shortLabel.toLowerCase()} tracked yet.`;
    listEl.replaceChildren(empty);
    return;
  }

  const maxVisible = urlOptions.overlay ? urlOptions.maxItems : displayParticipants.length;
  const visible = displayParticipants.slice(0, maxVisible);

  const rowNodes = visible.map((entry, idx) => {
    const li = document.createElement('li');
    li.className = entry.eligible === false ? 'leaderboard-row row-ineligible' : 'leaderboard-row';

    const rank = document.createElement('span');
    rank.className = 'row-rank';
    rank.textContent = String(idx + 1);

    const main = document.createElement('div');
    main.className = 'row-main';

    const topLine = document.createElement('div');
    topLine.className = 'row-top';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'row-name';
    nameSpan.textContent = entry.displayName;

    const metricsSpan = document.createElement('span');
    metricsSpan.className = 'row-metrics';
    if (isCommand) {
      const watchText = `${entry.watchMinutes}m watched`;
      if (!entry.eligible) {
        metricsSpan.textContent = `${watchText} · below ${state.commandMinWatchMinutes}m min`;
      } else {
        const pct = entry.chancePercent >= 10 || entry.chancePercent === 0
          ? entry.chancePercent.toFixed(1)
          : entry.chancePercent.toFixed(2);
        metricsSpan.textContent = `${watchText} (${pct}%)`;
      }
    } else {
      const pct = entry.chancePercent >= 10 || entry.chancePercent === 0
        ? entry.chancePercent.toFixed(1)
        : entry.chancePercent.toFixed(2);
      metricsSpan.textContent = `${formatCategoryAmount(categoryId, entry.amount)} (${pct}%)`;
    }

    topLine.append(nameSpan, metricsSpan);

    const barTrack = document.createElement('div');
    barTrack.className = 'row-bar-track';
    barTrack.setAttribute('aria-hidden', 'true');
    const barFill = document.createElement('div');
    barFill.className = `row-bar-fill row-bar-${categoryId}`;
    barFill.style.setProperty('--fill-pct', `${Math.max(2, Math.min(100, entry.chancePercent))}%`);
    barTrack.append(barFill);

    main.append(topLine, barTrack);

    li.append(rank, main);

    if (!urlOptions.overlay) {
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'row-remove-btn';
      removeBtn.textContent = '×';
      removeBtn.setAttribute('aria-label', `Remove ${entry.displayName} from ${meta.label}`);
      removeBtn.addEventListener('click', () => {
        delete state.categories[categoryId][entry.login];
        if (categoryId === 'command') {
          announcedCommandUsers.delete(entry.login);
          chatAnnouncer.clearCooldowns(`already:${entry.login}`);
          chatAnnouncer.clearCooldowns(`below:${entry.login}`);
        }
        cloudSync.enqueueDelta(
          { category: categoryId, login: entry.login, mode: 'remove' },
          null,
          { immediate: true },
        );
        renderCategory(categoryId);
        scheduleSave({ immediate: true });
        announcePolite(els.srAnnouncer, `Removed ${entry.displayName} from ${meta.label}.`);
      });
      li.append(removeBtn);
    }

    return li;
  });

  listEl.replaceChildren(...rowNodes);
}

function renderAllCategories() {
  for (const catId of CATEGORY_IDS) {
    renderCategory(catId);
  }
}

function renderChatAnnouncementsUI() {
  if (els.oauthRedirectUriDisplay) {
    els.oauthRedirectUriDisplay.textContent = getCleanRedirectUri();
  }
  if (els.twitchClientIdInput && !els.twitchClientIdInput.value) {
    els.twitchClientIdInput.value = loadStoredClientId();
  }

  const signedIn = chatAnnouncer.isSignedIn();
  if (els.chatAuthPill) {
    els.chatAuthPill.textContent = signedIn
      ? `Signed in as @${chatAnnouncer.auth.login || 'twitch_user'}`
      : 'Signed out (read-only)';
    els.chatAuthPill.dataset.state = signedIn ? 'connected' : 'disconnected';
  }
  if (els.twitchSignoutBtn) {
    els.twitchSignoutBtn.hidden = !signedIn;
  }
  if (els.twitchSigninBtn) {
    els.twitchSigninBtn.textContent = signedIn ? 'Reconnect Twitch' : 'Sign In with Twitch';
  }
  const includeObsAuth = Boolean(state.includeAuthInObsUrl);
  if (els.obsIncludeAuthCheckbox) {
    els.obsIncludeAuthCheckbox.checked = includeObsAuth;
  }
  if (els.obsModalIncludeAuthCheckbox) {
    els.obsModalIncludeAuthCheckbox.checked = includeObsAuth;
  }
  if (els.commandChatHint) {
    const joinedOn = Boolean(state.chatMessages?.commandJoined?.enabled);
    const alreadyOn = Boolean(state.chatMessages?.commandAlreadyJoined?.enabled);
    const belowOn = Boolean(state.chatMessages?.commandBelowMin?.enabled);
    if (!joinedOn && !alreadyOn && !belowOn) {
      els.commandChatHint.textContent =
        'Chat replies are off (enable in Twitch Chat Messages below).';
    } else if (!signedIn) {
      els.commandChatHint.textContent =
        'Chat reply enabled — click Sign In with Twitch below to post in chat.';
    } else {
      els.commandChatHint.textContent = `Chat replies active as @${chatAnnouncer.auth.login || 'twitch_user'} (Joined: ${joinedOn ? 'ON' : 'OFF'} · Already: ${alreadyOn ? 'ON' : 'OFF'} · Below min: ${belowOn ? 'ON' : 'OFF'}).`;
    }
  }

  if (!els.chatMessagesList) return;

  const nodes = CHAT_MESSAGE_IDS.map((id) => {
    const def = CHAT_MESSAGE_DEFS[id];
    const current = state.chatMessages?.[id] || {
      enabled: false,
      template: def.defaultTemplate,
    };

    const wrapper = document.createElement('div');
    wrapper.className = 'chat-msg-item';

    const checkRow = document.createElement('label');
    checkRow.className = 'checkbox-row compact-check';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = Boolean(current.enabled);
    check.dataset.msgEnable = id;

    const titleSpan = document.createElement('span');
    const strong = document.createElement('strong');
    strong.textContent = def.label;
    titleSpan.append(strong, ` — ${def.description}`);
    checkRow.append(check, titleSpan);

    const inputRow = document.createElement('div');
    inputRow.className = 'inline-control-row';

    const input = document.createElement('input');
    input.type = 'text';
    input.value = current.template || def.defaultTemplate;
    input.maxLength = 300;
    input.setAttribute('aria-label', `${def.label} message template`);
    input.dataset.msgTemplate = id;

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn btn-ghost';
    resetBtn.textContent = 'Default';
    resetBtn.dataset.msgReset = id;

    inputRow.append(input, resetBtn);
    wrapper.append(checkRow, inputRow);
    return wrapper;
  });

  els.chatMessagesList.replaceChildren(...nodes);
}

function renderControlState() {
  els.channelInput.value = state.channel;
  els.themeToggleBtn.textContent = THEME_LABELS[state.theme] || THEME_LABELS.auto;
  els.includeAnonCheckbox.checked = Boolean(state.includeAnonymous);
  els.ignoredUsersInput.value = state.ignoredUsers.join(', ');
  if (els.commandEnabledCheckbox) {
    els.commandEnabledCheckbox.checked = state.commandEnabled !== false;
  }
  if (els.commandTriggerInput) {
    els.commandTriggerInput.value = state.commandTrigger || '!join';
  }
  if (els.commandMinWatchInput) {
    els.commandMinWatchInput.value = String(Math.max(0, Number(state.commandMinWatchMinutes) || 0));
  }
  if (els.commandHideIneligibleCheckbox) {
    els.commandHideIneligibleCheckbox.checked = state.commandHideIneligible !== false;
  }
  if (els.obsChannelInput && !els.obsChannelInput.value) {
    els.obsChannelInput.value = state.channel;
  }
  updateStorageIndicator();
  renderAllCategories();
  renderEventFeed();
  renderChatAnnouncementsUI();
  renderCloudSyncUI();
  updateObsGeneratedUrl();
  updateKeepAliveState();
}

// Twitch IRC Client wiring
const irc = new TwitchIrcClient({
  getCommandOptions: () => ({
    commandEnabled: state.commandEnabled !== false,
    commandTrigger: state.commandTrigger || '!join',
  }),
  onStatus: ({ state: connState, channel, message }) => {
    els.connectionStatus.dataset.state = connState;
    els.connectionStatusText.textContent = message;
    const isActive = connState === 'connected' || connState === 'connecting' || connState === 'reconnecting';
    els.disconnectBtn.hidden = !isActive;
    els.connectBtn.textContent = isActive ? 'Switch' : 'Connect';

    if (connState === 'connected') {
      startViewTimeTicker();
    } else if (connState === 'disconnected' || connState === 'error') {
      stopViewTimeTicker({ flush: true });
    }
    updateKeepAliveState();

    if (els.overlayHud) {
      els.overlayHud.hidden = !urlOptions.overlay;
      els.overlayHudChannel.textContent = channel ? `#${channel}` : 'No channel';
      els.overlayHudStatus.textContent = message;
    }
  },
  onPresence: (presence) => {
    const beforeCount = viewerTracker.activeCount;
    viewerTracker.applyPresence(presence);
    if (presence.action === 'names') {
      // Seed 1s immediately so newly detected viewers appear in Viewer Time list right away
      for (const login of presence.logins) {
        if (!isUserIgnored(login) && !state.categories.viewtime[login]) {
          creditViewerTime(login, login, 1);
        }
      }
      renderCategory('viewtime');
      scheduleSave({ immediate: false });
      pushFeedItem({
        category: 'viewtime',
        displayName: `${presence.logins.length} viewers`,
        detail: 'Detected in chat room',
      });
    } else if (viewerTracker.activeCount !== beforeCount) {
      renderCategory('viewtime');
    }
  },
  onRoomId: (ch, roomId) => {
    const hadId = chatAnnouncer.broadcasterIds.has(ch);
    chatAnnouncer.rememberRoomId(ch, roomId);
    if (!hadId) {
      syncAnnouncedCommandUsersFromState();
      renderAllCategories();
      updateObsGeneratedUrl();
    }
  },
  onEvent: (evt) => handleTrackedEvent(evt),
  onNotice: ({ message }) => {
    announcePolite(els.srAnnouncer, message);
  },
});

// Event Listeners
els.channelForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const clean = normalizeChannelName(els.channelInput.value);
  if (!clean) {
    els.channelInput.setCustomValidity('Enter a valid Twitch username (letters, numbers, underscores).');
    els.channelInput.reportValidity();
    return;
  }
  els.channelInput.setCustomValidity('');
  state.channel = clean;
  els.channelInput.value = clean;
  if (els.obsChannelInput) {
    els.obsChannelInput.value = clean;
    updateObsGeneratedUrl();
  }
  scheduleSave({ immediate: true });
  pushCloudSettings();
  renderAllCategories();
  stopViewTimeTicker({ flush: true });
  irc.connect(clean);
});

els.channelInput.addEventListener('input', () => {
  els.channelInput.setCustomValidity('');
});

els.disconnectBtn.addEventListener('click', () => {
  irc.disconnect();
});

// Weighting radio toggles per category
for (const catId of CATEGORY_IDS) {
  const radioName = `weight-${catId}`;
  for (const radio of document.querySelectorAll(`input[name="${radioName}"]`)) {
    radio.addEventListener('change', (event) => {
      state.weighted[catId] = event.target.value === 'weighted';
      renderCategory(catId);
      scheduleSave({ immediate: true });
      pushCloudSettings();
      updateObsGeneratedUrl();
    });
  }
}

// Manual entry addition forms for every category
function parseManualUsername(raw) {
  const clean = String(raw || '').trim().replace(/^[@#]+/, '');
  if (!clean) return null;
  const displayName = clean.slice(0, 40);
  return {
    login: displayName.toLowerCase(),
    displayName,
  };
}

for (const form of document.querySelectorAll('.manual-add-form')) {
  const userInput = form.querySelector('input[name="username"]');
  userInput?.addEventListener('input', () => userInput.setCustomValidity(''));

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const catId = form.getAttribute('data-add-category');
    if (!CATEGORY_IDS.includes(catId)) return;

    const parsedUser = parseManualUsername(userInput?.value);
    if (!parsedUser) {
      userInput?.setCustomValidity('Enter a username.');
      userInput?.reportValidity();
      return;
    }

    const { login, displayName } = parsedUser;

    if (catId === 'command') {
      const watchInput = form.querySelector('input[name="watchMinutes"]');
      const rawWatch = watchInput?.value?.trim() || '';
      if (rawWatch !== '') {
        const mins = Math.max(0, Math.round(Number(rawWatch) || 0));
        if (mins > 0) {
          applyTrackedAmount(state, {
            category: 'viewtime',
            login,
            displayName,
            amount: mins * 60,
          });
          cloudSync.enqueueDelta(
            { category: 'viewtime', login, displayName, mode: 'add', amount: mins * 60 },
            null,
            { immediate: true },
          );
          renderCategory('viewtime');
        }
      }
      applyTrackedAmount(state, { category: 'command', login, displayName, amount: 1 });
      cloudSync.enqueueDelta(
        { category: 'command', login, displayName, mode: 'set', amount: 1 },
        {
          category: 'command',
          displayName,
          detail: `Added manually to ${state.commandTrigger || '!join'}`,
        },
        { immediate: true },
      );
      const watchSec = state.categories.viewtime[login]?.amount || 0;
      const minWatch = Math.max(0, Number(state.commandMinWatchMinutes) || 0);
      const eligible = watchSec >= minWatch * 60;
      if (eligible) {
        announcedCommandUsers.add(login);
      }
      pushFeedItem(
        {
          category: 'command',
          displayName,
          detail: eligible
            ? `Added manually to ${state.commandTrigger || '!join'}`
            : `Added manually (below ${minWatch}m min watch)`,
        },
        { manual: true },
      );
      renderCategory('command');
      flushSave();
      announcePolite(
        els.srAnnouncer,
        eligible
          ? `Added ${displayName} to Chat Command.`
          : `Added ${displayName} to Chat Command (currently below ${minWatch}m minimum watch time).`,
      );
      if (userInput) userInput.value = '';
      if (watchInput) watchInput.value = '';
      return;
    }

    const amountInput = form.querySelector('input[name="amount"]');
    const rawAmount = Math.round(Number(amountInput?.value) || 0);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      amountInput?.reportValidity();
      return;
    }

    const amountToStore = catId === 'viewtime' ? rawAmount * 60 : rawAmount;
    applyTrackedAmount(state, {
      category: catId,
      login,
      displayName,
      amount: amountToStore,
    });
    const detail = `Added ${formatCategoryAmount(catId, amountToStore)} manually`;
    cloudSync.enqueueDelta(
      { category: catId, login, displayName, mode: 'add', amount: amountToStore },
      { category: catId, displayName, detail },
      { immediate: true },
    );
    pushFeedItem({ category: catId, displayName, detail }, { manual: true });
    renderCategory(catId);
    if (catId === 'viewtime') {
      renderCategory('command');
    }
    flushSave();
    announcePolite(els.srAnnouncer, `Added ${displayName} (${formatCategoryAmount(catId, amountToStore)}) to ${CATEGORY_META[catId].label}.`);
    if (userInput) userInput.value = '';
  });
}

// Roll Roulette, Open OBS, & Copy OBS URL: ensure latest state (including elapsed viewtime) is flushed first
for (const catId of CATEGORY_IDS) {
  const flushCategoryBeforeOpen = () => {
    if (catId === 'viewtime' && viewerTracker.tick() > 0) {
      renderCategory('viewtime');
    } else if (catId === 'viewtime') {
      renderCategory('viewtime');
    }
    flushSave({ syncOnly: true });
  };
  document.getElementById(`roll-link-${catId}`)?.addEventListener('click', flushCategoryBeforeOpen);
  document.getElementById(`obs-roll-link-${catId}`)?.addEventListener('click', flushCategoryBeforeOpen);
  const copyObsBtn = document.querySelector(`button[commandfor="copy-obs-url-${catId}"]`);
  copyObsBtn?.addEventListener('pointerdown', flushCategoryBeforeOpen);
  copyObsBtn?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') flushCategoryBeforeOpen();
  });
}

// Reset warning dialog logic
function openResetDialog(target) {
  pendingResetTarget = target;
  if (target === 'all') {
    const totalSubs = Object.keys(state.categories.subs).length;
    const totalBits = Object.keys(state.categories.bits).length;
    const totalChat = Object.keys(state.categories.chat).length;
    const totalViewTime = Object.keys(state.categories.viewtime).length;
    const totalCommand = Object.keys(state.categories.command).length;
    els.resetDialogTitle.textContent = 'Reset All Tracked Data?';
    els.resetDialogMessage.textContent = `Warning: This will permanently clear all tracked entries from cookies (${totalSubs} in Subs & Gift Subs, ${totalBits} in Bits Donated, ${totalChat} in Chat Characters, ${totalViewTime} in Viewer Time, and ${totalCommand} in Chat Command). This action cannot be undone.`;
  } else if (target === 'command') {
    const totalCommand = Object.keys(state.categories.command).length;
    els.resetDialogTitle.textContent = 'Reset Chat Command List?';
    els.resetDialogMessage.textContent = `Warning: This will permanently delete ${formatInteger(totalCommand)} tracked ${totalCommand === 1 ? 'entry' : 'entries'} from Chat Command (${state.commandTrigger || '!join'}) and remove them from cookies. This action cannot be undone.`;
  } else {
    const meta = CATEGORY_META[target];
    const entries = Object.values(state.categories[target]);
    const total = entries.reduce((sum, e) => sum + e.amount, 0);
    const totalFormatted = formatCategoryAmount(target, total);
    els.resetDialogTitle.textContent = `Reset ${meta.label}?`;
    els.resetDialogMessage.textContent = `Warning: This will permanently delete ${formatInteger(entries.length)} tracked ${entries.length === 1 ? 'entry' : 'entries'} (${totalFormatted}) from ${meta.label} and remove them from cookies. This action cannot be undone.`;
  }
  els.resetDialog.returnValue = '';
  els.resetDialog.showModal();
}

for (const btn of document.querySelectorAll('[data-reset-category]')) {
  btn.addEventListener('click', () => {
    openResetDialog(btn.getAttribute('data-reset-category'));
  });
}

els.resetAllBtn.addEventListener('click', () => {
  openResetDialog('all');
});

els.resetDialog.addEventListener('close', () => {
  const choice = els.resetDialog.returnValue;
  els.resetDialog.returnValue = '';
  if (choice !== 'confirm' || !pendingResetTarget) {
    pendingResetTarget = null;
    return;
  }

  const resetTarget = pendingResetTarget;
  if (pendingResetTarget === 'all') {
    state.categories = { subs: {}, bits: {}, chat: {}, viewtime: {}, command: {} };
    announcedCommandUsers.clear();
    chatAnnouncer.clearCooldowns('already:');
    chatAnnouncer.clearCooldowns('below:');
    feedItems.length = 0;
    renderEventFeed();
    announcePolite(els.srAnnouncer, 'All tracked categories have been reset.');
  } else if (CATEGORY_IDS.includes(pendingResetTarget)) {
    const label = CATEGORY_META[pendingResetTarget].label;
    state.categories[pendingResetTarget] = {};
    if (pendingResetTarget === 'command') {
      announcedCommandUsers.clear();
      chatAnnouncer.clearCooldowns('already:');
      chatAnnouncer.clearCooldowns('below:');
    }
    announcePolite(els.srAnnouncer, `${label} has been reset.`);
  }

  if (cloudRoom && cloudSync.isConfigured) {
    cloudSync.sendReset(resetTarget);
  }
  pendingResetTarget = null;
  renderAllCategories();
  flushSave();
});

// Theme cycle
els.themeToggleBtn.addEventListener('click', () => {
  const nextIndex = (THEME_ORDER.indexOf(state.theme) + 1) % THEME_ORDER.length;
  state.theme = THEME_ORDER[nextIndex];
  applyTheme(state.theme);
  els.themeToggleBtn.textContent = THEME_LABELS[state.theme];
  scheduleSave({ immediate: true });
  pushCloudSettings();
});

// Options & copy format
els.includeAnonCheckbox.addEventListener('change', (event) => {
  state.includeAnonymous = event.target.checked;
  scheduleSave({ immediate: true });
  pushCloudSettings();
});

els.copyFormatSelect.addEventListener('change', (event) => {
  copyFormat = event.target.value === 'names' ? 'names' : 'amounts';
  renderAllCategories();
});

els.saveIgnoredBtn.addEventListener('click', () => {
  state.ignoredUsers = els.ignoredUsersInput.value
    .split(',')
    .map((name) => normalizeChannelName(name))
    .filter(Boolean);
  els.ignoredUsersInput.value = state.ignoredUsers.join(', ');
  scheduleSave({ immediate: true });
  pushCloudSettings();
  announcePolite(els.srAnnouncer, 'Updated ignored usernames list.');
});

// Chat command card controls
els.commandEnabledCheckbox?.addEventListener('change', (event) => {
  state.commandEnabled = event.target.checked;
  renderCategory('command');
  scheduleSave({ immediate: true });
  pushCloudSettings();
});

els.commandTriggerInput?.addEventListener('change', (event) => {
  const cleanCmd = normalizeCommandTrigger(event.target.value) || '!join';
  state.commandTrigger = cleanCmd;
  event.target.value = cleanCmd;
  announcedCommandUsers.clear();
  chatAnnouncer.clearCooldowns('already:');
  chatAnnouncer.clearCooldowns('below:');
  renderCategory('command');
  scheduleSave({ immediate: true });
  pushCloudSettings();
  updateObsGeneratedUrl();
});

els.commandMinWatchInput?.addEventListener('input', (event) => {
  const mins = Math.max(0, Math.round(Number(event.target.value) || 0));
  state.commandMinWatchMinutes = mins;
  chatAnnouncer.clearCooldowns('below:');
  renderCategory('command');
  scheduleSave({ immediate: true });
  pushCloudSettings();
  updateObsGeneratedUrl();
});

els.commandHideIneligibleCheckbox?.addEventListener('change', (event) => {
  state.commandHideIneligible = event.target.checked;
  renderCategory('command');
  scheduleSave({ immediate: true });
  pushCloudSettings();
});

// Twitch Sign-In (PKCE) & Optional Chat Message controls
els.twitchClientIdInput?.addEventListener('change', (event) => {
  saveStoredClientId(event.target.value);
});

els.twitchSigninBtn?.addEventListener('click', async () => {
  const clientId = els.twitchClientIdInput?.value?.trim() || '';
  try {
    if (chatAnnouncer.isSignedIn()) {
      if (els.chatAuthStatus) {
        els.chatAuthStatus.textContent = 'Revoking previous token and redirecting to Twitch…';
      }
      await signOutTwitchAuth();
      chatAnnouncer.reloadAuth();
    }
    await beginTwitchPkceLogin({ clientId });
  } catch (err) {
    if (els.chatAuthStatus) els.chatAuthStatus.textContent = err.message;
  }
});

els.twitchSignoutBtn?.addEventListener('click', async () => {
  await signOutTwitchAuth();
  chatAnnouncer.reloadAuth();
  renderChatAnnouncementsUI();
  renderAllCategories();
  updateObsGeneratedUrl();
  if (els.chatAuthStatus) els.chatAuthStatus.textContent = 'Signed out from Twitch.';
});

const handleObsIncludeAuthToggle = (event) => {
  state.includeAuthInObsUrl = event.target.checked;
  renderChatAnnouncementsUI();
  renderAllCategories();
  updateObsGeneratedUrl();
  scheduleSave({ immediate: true });
};
els.obsIncludeAuthCheckbox?.addEventListener('change', handleObsIncludeAuthToggle);
els.obsModalIncludeAuthCheckbox?.addEventListener('change', handleObsIncludeAuthToggle);

els.twitchTestMsgBtn?.addEventListener('click', async () => {
  const targetChannel = state.channel || normalizeChannelName(els.channelInput?.value || '');
  if (!targetChannel) {
    if (els.chatAuthStatus) {
      els.chatAuthStatus.textContent = 'Enter and connect to a Twitch channel first.';
    }
    return;
  }
  try {
    await chatAnnouncer.sendImmediate(
      targetChannel,
      'Twitch Tracker Roulette connected for accessible chat announcements!',
    );
  } catch (err) {
    if (els.chatAuthStatus) els.chatAuthStatus.textContent = `Test failed: ${err.message}`;
  }
});

els.chatMessagesList?.addEventListener('change', (event) => {
    const check = event.target.closest?.('input[data-msg-enable]');
  if (check) {
    const id = check.dataset.msgEnable;
    state.chatMessages[id].enabled = check.checked;
    if (id === 'commandBelowMin') {
      chatAnnouncer.clearCooldowns('below:');
    } else if (id === 'commandAlreadyJoined') {
      chatAnnouncer.clearCooldowns('already:');
    }
    renderChatAnnouncementsUI();
    renderAllCategories();
    updateObsGeneratedUrl();
    scheduleSave({ immediate: true });
    pushCloudSettings();
    return;
  }
  const input = event.target.closest?.('input[data-msg-template]');
  if (input) {
    const id = input.dataset.msgTemplate;
    state.chatMessages[id].template = input.value.trim() || CHAT_MESSAGE_DEFS[id].defaultTemplate;
    input.value = state.chatMessages[id].template;
    renderAllCategories();
    updateObsGeneratedUrl();
    scheduleSave({ immediate: true });
    pushCloudSettings();
  }
});

els.chatMessagesList?.addEventListener('click', (event) => {
  const btn = event.target.closest?.('button[data-msg-reset]');
  if (!btn) return;
  const id = btn.dataset.msgReset;
  state.chatMessages[id].template = CHAT_MESSAGE_DEFS[id].defaultTemplate;
  renderChatAnnouncementsUI();
  renderAllCategories();
  updateObsGeneratedUrl();
  scheduleSave({ immediate: true });
  pushCloudSettings();
});

els.enableAllMsgsBtn?.addEventListener('click', () => {
  for (const id of CHAT_MESSAGE_IDS) state.chatMessages[id].enabled = true;
  chatAnnouncer.clearCooldowns('below:');
  chatAnnouncer.clearCooldowns('already:');
  renderChatAnnouncementsUI();
  renderAllCategories();
  updateObsGeneratedUrl();
  scheduleSave({ immediate: true });
  pushCloudSettings();
});

els.disableAllMsgsBtn?.addEventListener('click', () => {
  for (const id of CHAT_MESSAGE_IDS) state.chatMessages[id].enabled = false;
  renderChatAnnouncementsUI();
  renderAllCategories();
  updateObsGeneratedUrl();
  scheduleSave({ immediate: true });
  pushCloudSettings();
});

// Cloud Live OBS Sync controls
els.cloudConnectBtn?.addEventListener('click', async () => {
  const rawWorkerUrl = els.cloudWorkerUrlInput?.value?.trim() || DEFAULT_CLOUD_WORKER_URL;
  const workerUrl = normalizeWorkerUrl(rawWorkerUrl);
  if (!workerUrl) {
    if (els.cloudSyncStatus) els.cloudSyncStatus.textContent = 'Enter a valid HTTPS Worker URL.';
    return;
  }
  if (cloudRoom) {
    cloudRoom = { ...cloudRoom, workerUrl };
    saveStoredCloudRoom(cloudRoom);
    cloudSync.connect({ workerUrl: cloudRoom.workerUrl, roomId: cloudRoom.roomId, key: cloudRoom.writeKey, role: 'writer' });
    renderAllCategories();
    updateObsGeneratedUrl();
    updateKeepAliveState();
    return;
  }
  try {
    cloudSyncStatusState = 'connecting';
    cloudSyncStatusText = 'Creating Cloudflare room…';
    renderCloudSyncUI();
    cloudRoom = await createCloudRoom({ workerUrl, state, importExisting: true });
    saveStoredCloudRoom(cloudRoom);
    cloudSync.connect({ workerUrl: cloudRoom.workerUrl, roomId: cloudRoom.roomId, key: cloudRoom.writeKey, role: 'writer' });
    renderCloudSyncUI();
    renderAllCategories();
    updateObsGeneratedUrl();
    updateKeepAliveState();
  } catch (err) {
    cloudSyncStatusState = 'error';
    cloudSyncStatusText = err.message;
    renderCloudSyncUI();
  }
});

els.cloudSyncImportBtn?.addEventListener('click', async () => {
  if (!cloudRoom) return;
  try {
    await importCloudRoomState({
      workerUrl: cloudRoom.workerUrl,
      roomId: cloudRoom.roomId,
      writeKey: cloudRoom.writeKey,
      state,
    });
    if (els.cloudSyncStatus) {
      els.cloudSyncStatus.textContent = 'Pushed local entries & settings to Cloud Room.';
    }
  } catch (err) {
    if (els.cloudSyncStatus) els.cloudSyncStatus.textContent = `Push failed: ${err.message}`;
  }
});

els.cloudRotateKeyBtn?.addEventListener('click', async () => {
  if (!cloudRoom) return;
  try {
    const newReadKey = await rotateCloudRoomReadKey({
      workerUrl: cloudRoom.workerUrl,
      roomId: cloudRoom.roomId,
      writeKey: cloudRoom.writeKey,
    });
    cloudRoom = { ...cloudRoom, readKey: newReadKey };
    saveStoredCloudRoom(cloudRoom);
    renderAllCategories();
    updateObsGeneratedUrl();
    if (els.cloudSyncStatus) {
      els.cloudSyncStatus.textContent = 'Rotated OBS key — re-copy your OBS Browser Source URL.';
    }
  } catch (err) {
    if (els.cloudSyncStatus) els.cloudSyncStatus.textContent = `Rotate failed: ${err.message}`;
  }
});

els.cloudDisconnectBtn?.addEventListener('click', () => {
  cloudSync.disconnect();
  cloudRoom = null;
  cloudPresence = { readers: 0, writers: 0 };
  saveStoredCloudRoom(null);
  cloudSyncStatusState = 'disconnected';
  cloudSyncStatusText = 'Local-Only (Browser Storage)';
  renderCloudSyncUI();
  renderAllCategories();
  updateObsGeneratedUrl();
  updateKeepAliveState();
});

// Offline simulator controls
const SIM_NAMES = [
  'PixelPanda',
  'NeonKnight',
  'CozyComet',
  'LofiFox',
  'StarlightSam',
  'TurboTaco',
  'GlitchWizard',
  'MapleMage',
];

for (const btn of document.querySelectorAll('[data-sim]')) {
  btn.addEventListener('click', () => {
    simCounter += 1;
    const who = SIM_NAMES[simCounter % SIM_NAMES.length];
    const login = who.toLowerCase();
    const kind = btn.getAttribute('data-sim');

    if (kind === 'sub') {
      handleTrackedEvent(
        { category: 'subs', login, displayName: who, amount: 1, isAnonymous: false, detail: 'Subscribed (Tier 1)' },
        { simulated: true },
      );
    } else if (kind === 'primesub') {
      handleTrackedEvent(
        { category: 'subs', login, displayName: who, amount: 1, isAnonymous: false, detail: 'Subscribed (Prime)' },
        { simulated: true },
      );
    } else if (kind === 'founder') {
      handleTrackedEvent(
        {
          category: 'subs',
          login,
          displayName: who,
          amount: 1,
          isAnonymous: false,
          detail: 'Subscribed (Founder)',
        },
        { simulated: true },
      );
    } else if (kind === 'giftbomb') {
      handleTrackedEvent(
        {
          category: 'subs',
          login,
          displayName: who,
          amount: 5,
          isAnonymous: false,
          detail: 'Gifted 5 community subs',
        },
        { simulated: true },
      );
    } else if (kind === 'bits') {
      handleTrackedEvent(
        { category: 'bits', login, displayName: who, amount: 500, isAnonymous: false, detail: 'Cheered 500 bits' },
        { simulated: true },
      );
    } else if (kind === 'chat') {
      const sample = 'GGs! That play was unreal hype!';
      handleTrackedEvent(
        {
          category: 'chat',
          login,
          displayName: who,
          amount: [...sample].length,
          isAnonymous: false,
          detail: `Chatted ${[...sample].length} chars`,
        },
        { simulated: true },
      );
    } else if (kind === 'viewtime') {
      const seconds = 300;
      handleTrackedEvent(
        {
          category: 'viewtime',
          login,
          displayName: who,
          amount: seconds,
          isAnonymous: false,
          detail: `Watched ${formatDuration(seconds)}`,
        },
        { simulated: true },
      );
    } else if (kind === 'command') {
      handleTrackedEvent(
        {
          category: 'command',
          login,
          displayName: who,
          amount: 1,
          isAnonymous: false,
          detail: `Entered via ${state.commandTrigger || '!join'}`,
        },
        { simulated: true },
      );
    }
  });
}

// JSON Export / Import backup
els.exportJsonBtn.addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `twitch-tracker-${state.channel || 'backup'}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

els.importJsonInput.addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const imported = JSON.parse(text);
    if (!imported || typeof imported !== 'object' || !imported.categories) {
      throw new Error('Invalid backup format');
    }
    for (const catId of CATEGORY_IDS) {
      const incoming = imported.categories[catId];
      if (incoming && typeof incoming === 'object') {
        for (const [k, entry] of Object.entries(incoming)) {
          if (entry && typeof entry.amount === 'number' && entry.amount > 0) {
            state.categories[catId][k.toLowerCase()] = {
              login: k.toLowerCase(),
              displayName: String(entry.displayName || k),
              amount: Math.round(entry.amount),
            };
          }
        }
      }
    }
    if (typeof imported.channel === 'string' && imported.channel) {
      const clean = normalizeChannelName(imported.channel);
      if (clean) state.channel = clean;
    }
    syncAnnouncedCommandUsersFromState();
    renderControlState();
    flushSave();
    if (cloudRoom && cloudSync.isConfigured) {
      void importCloudRoomState({
        workerUrl: cloudRoom.workerUrl,
        roomId: cloudRoom.roomId,
        writeKey: cloudRoom.writeKey,
        state,
      }).catch(() => {});
    }
    announcePolite(els.srAnnouncer, 'Imported tracker data into cookies.');
  } catch (err) {
    announcePolite(els.srAnnouncer, `Import failed: ${err.message}`);
  } finally {
    event.target.value = '';
  }
});

function attachObsAuthHashIfEnabled(url) {
  if (!state.includeAuthInObsUrl || !chatAnnouncer.isSignedIn()) return;
  const encoded = encodeAuthHashParam(chatAnnouncer.auth);
  if (encoded) {
    url.hash = `ta=${encoded}`;
  }
}

// OBS / Streamlabs Overlay URL Generator
function updateObsGeneratedUrl() {
  if (!els.obsUrlOutput) return;
  const mode = els.obsModeSelect.value;
  const isRoulette = mode === 'roulette';

  els.obsCategoryWrap.hidden = !isRoulette;
  els.obsWeightedWrap.hidden = !isRoulette;
  els.obsTrackerCatsWrap.hidden = isRoulette;

  const targetPage = isRoulette ? './roulette.html' : './index.html';
  const url = new URL(targetPage, window.location.href);
  url.searchParams.set('overlay', '1');
  url.searchParams.set('bg', els.obsBgSelect.value);

  const cleanChannel = normalizeChannelName(els.obsChannelInput.value || state.channel);
  if (cleanChannel) {
    url.searchParams.set('channel', cleanChannel);
  }

  const applyModalUrlOutput = (targetUrl) => {
    els.obsUrlOutput.value = targetUrl.toString();
    els.obsPreviewLink.href = targetUrl.toString();
  };

  if (isRoulette) {
    const cat = els.obsCategorySelect.value;
    url.searchParams.set('category', cat);
    const usesCloudObs = applyCloudParamsToObsUrl(url);
    const snapshotParticipants =
      !usesCloudObs && cat === 'command' && els.obsSnapshotCheckbox.checked
        ? getCommandParticipants(state, {
            weighted: els.obsWeightSelect.value === '1',
            includeIneligible: false,
          })
        : null;
    if (!usesCloudObs) {
      if (cleanChannel) {
        const knownRoomId = chatAnnouncer.broadcasterIds.get(cleanChannel);
        if (knownRoomId) url.searchParams.set('roomId', knownRoomId);
      }
      url.searchParams.set('weighted', els.obsWeightSelect.value);
      const encodedChatCfg = encodeChatMessagesUrlParam(state.chatMessages);
      if (encodedChatCfg) {
        url.searchParams.set('cm', encodedChatCfg);
      }
      if (cat === 'command') {
        if (state.commandTrigger) url.searchParams.set('cmd', state.commandTrigger);
        if (state.commandMinWatchMinutes > 0) {
          url.searchParams.set('minWatch', String(state.commandMinWatchMinutes));
        }
      }
      if (els.obsSnapshotCheckbox.checked) {
        const encoded =
          cat === 'command'
            ? encodeUrlSnapshotFromParticipants(snapshotParticipants)
            : encodeUrlSnapshotEntries(state.categories[cat]);
        if (encoded) {
          url.searchParams.set('data', encoded);
        }
      }
      attachObsAuthHashIfEnabled(url);
    }
    applyModalUrlOutput(url);

    const token = ++obsModalUrlVersion;
    if (!usesCloudObs) {
      void Promise.all([
        encodeChatMessagesUrlParamAsync(state.chatMessages),
        els.obsSnapshotCheckbox.checked
          ? cat === 'command'
            ? encodeUrlSnapshotFromParticipantsAsync(snapshotParticipants)
            : encodeUrlSnapshotEntriesAsync(state.categories[cat])
          : Promise.resolve(''),
      ]).then(([gzChatCfg, gzData]) => {
        if (token !== obsModalUrlVersion) return;
        if (gzChatCfg) url.searchParams.set('cm', gzChatCfg);
        if (gzData) url.searchParams.set('data', gzData);
        applyModalUrlOutput(url);
      });
    }
  } else {
    if (cleanChannel) {
      const knownRoomId = chatAnnouncer.broadcasterIds.get(cleanChannel);
      if (knownRoomId) url.searchParams.set('roomId', knownRoomId);
    }
    const checked = [...document.querySelectorAll('.obs-cat-check:checked')].map((el) => el.value);
    if (checked.length > 0 && checked.length < CATEGORY_IDS.length) {
      url.searchParams.set('categories', checked.join(','));
    }
    if (els.obsSnapshotCheckbox.checked) {
      const compact = {};
      for (const cat of CATEGORY_IDS) {
        compact[cat] = Object.values(state.categories[cat] || {}).map((e) => [e.displayName, e.amount]);
      }
      const compactJson = JSON.stringify(compact);
      url.searchParams.set('data', encodeCompactPayload(compactJson));
      applyModalUrlOutput(url);
      const token = ++obsModalUrlVersion;
      void encodeCompactPayloadAsync(compactJson).then((gzData) => {
        if (token !== obsModalUrlVersion) return;
        url.searchParams.set('data', gzData);
        applyModalUrlOutput(url);
      });
      return;
    }
    applyModalUrlOutput(url);
  }
}

for (const ctrl of [
  els.obsModeSelect,
  els.obsCategorySelect,
  els.obsBgSelect,
  els.obsChannelInput,
  els.obsWeightSelect,
  els.obsSnapshotCheckbox,
  ...document.querySelectorAll('.obs-cat-check'),
]) {
  ctrl?.addEventListener('input', updateObsGeneratedUrl);
  ctrl?.addEventListener('change', updateObsGeneratedUrl);
}

// Import optional snapshot data if passed to index.html?overlay=1&data=...
if (urlOptions.dataSnapshot) {
  try {
    const parsed = JSON.parse(await decodeCompactPayloadAsync(urlOptions.dataSnapshot));
    for (const cat of CATEGORY_IDS) {
      if (Array.isArray(parsed?.[cat])) {
        for (const [displayName, amount] of parsed[cat]) {
          if (typeof displayName === 'string' && Number.isFinite(amount) && amount > 0) {
            state.categories[cat][displayName.toLowerCase()] = {
              login: displayName.toLowerCase(),
              displayName,
              amount: Math.round(amount),
            };
          }
        }
      }
    }
    syncAnnouncedCommandUsersFromState();
    renderAllCategories();
  } catch {
    // Ignore malformed snapshot query param
  }
}

// Cross-tab sync (e.g. if roulette page removes a winner)
store.channel?.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg?.type === 'state-update' && msg.state) {
    state = msg.state;
    syncAnnouncedCommandUsersFromState();
    applyTheme(state.theme);
    renderControlState();
  } else if (msg?.type === 'ping-tracker') {
    store.channel.postMessage({ type: 'tracker-alive', channel: state.channel });
  }
});

// Flush cookies before page unload/hide so no events are lost
window.addEventListener('pagehide', () => {
  viewerTracker.tick();
  cloudSync.flushNow();
  flushSave({ syncOnly: true });
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    viewerTracker.tick();
    cloudSync.flushNow();
    flushSave({ syncOnly: true });
  } else if (document.visibilityState === 'visible') {
    void cloudSync.syncNow();
  }
});

// Initial render & storage notice
if (store.storageMode !== 'cookies' && !urlOptions.overlay) {
  els.storageWarning.hidden = false;
}

renderControlState();
if (cloudRoom && !urlOptions.overlay) {
  cloudSync.connect({
    workerUrl: cloudRoom.workerUrl,
    roomId: cloudRoom.roomId,
    key: cloudRoom.writeKey,
    role: 'writer',
  });
}

if (!urlOptions.overlay) {
  completeTwitchAuthRedirect()
    .then((auth) => {
      if (auth) {
        chatAnnouncer.setAuth(auth);
        if (!state.channel && auth.login) {
          const clean = normalizeChannelName(auth.login);
          if (clean) {
            state.channel = clean;
            scheduleSave({ immediate: true });
            irc.connect(clean);
          }
        }
        renderControlState();
        if (els.chatAuthStatus) {
          els.chatAuthStatus.textContent = `Signed in as @${auth.login}.`;
        }
      }
    })
    .catch((err) => {
      if (els.chatAuthStatus) {
        els.chatAuthStatus.textContent = `Twitch sign-in error: ${err.message}`;
      }
    });
}

if (state.channel) {
  irc.connect(state.channel);
}
