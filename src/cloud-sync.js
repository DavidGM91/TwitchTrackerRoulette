import { CATEGORY_IDS, applyTrackedAmount, normalizeChatMessagesConfig, normalizeChannelName, normalizeCommandTrigger } from './cookie-store.js';

export const DEFAULT_CLOUD_WORKER_URL = 'https://twitch-tracker-sync.davidgm91.workers.dev';
export const CLOUD_ROOM_STORAGE_KEY = 'ttr_cloud_room_v1';

const MAX_BATCH_DELTAS = 50;

export function normalizeWorkerUrl(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return DEFAULT_CLOUD_WORKER_URL;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/i.test(parsed.hostname))
    ) {
      return parsed.origin;
    }
  } catch {
    // Invalid URL falls back below
  }
  return '';
}

export function loadStoredCloudRoom(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(CLOUD_ROOM_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.roomId !== 'string' || !parsed.roomId) return null;
    const workerUrl = normalizeWorkerUrl(parsed.workerUrl) || DEFAULT_CLOUD_WORKER_URL;
    if (typeof parsed.writeKey !== 'string' || !parsed.writeKey || typeof parsed.readKey !== 'string' || !parsed.readKey) {
      return null;
    }
    return {
      workerUrl,
      roomId: parsed.roomId,
      writeKey: parsed.writeKey,
      readKey: parsed.readKey,
      createdAt: Number(parsed.createdAt) || 0,
    };
  } catch {
    return null;
  }
}

export function saveStoredCloudRoom(roomConfig, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return;
  try {
    if (!roomConfig) {
      storage.removeItem(CLOUD_ROOM_STORAGE_KEY);
    } else {
      storage.setItem(CLOUD_ROOM_STORAGE_KEY, JSON.stringify(roomConfig));
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Shared Web Lock manager preventing Chromium Sleeping Tabs / Memory Saver from freezing live tabs.
 */
export class SessionKeepAlive {
  constructor(nav = typeof navigator !== 'undefined' ? navigator : null) {
    this.nav = nav;
    this.active = false;
    this.releaseFn = null;
  }

  setActive(shouldStayAwake) {
    const next = Boolean(shouldStayAwake);
    if (next === this.active) return;
    this.active = next;
    if (!next) {
      this.#release();
      return;
    }
    this.#acquire();
  }

  #acquire() {
    if (this.releaseFn || !this.nav?.locks?.request) return;
    try {
      void this.nav.locks
        .request('ttr_active_session', { mode: 'shared' }, () => {
          if (!this.active) return undefined;
          return new Promise((resolve) => {
            this.releaseFn = resolve;
          });
        })
        .catch(() => {
          this.releaseFn = null;
        });
    } catch {
      this.releaseFn = null;
    }
  }

  #release() {
    const rel = this.releaseFn;
    this.releaseFn = null;
    if (rel) rel();
  }
}

export function applyCloudSnapshotToState(state, snapshot) {
  if (!state || !snapshot || typeof snapshot !== 'object') return state;
  const s = snapshot.settings || {};

  if (typeof s.channel === 'string' && s.channel) {
    state.channel = normalizeChannelName(s.channel);
  }
  if (s.theme === 'dark' || s.theme === 'light' || s.theme === 'auto') {
    state.theme = s.theme;
  }
  if (typeof s.sound === 'boolean') state.sound = s.sound;
  if (typeof s.includeAnonymous === 'boolean') state.includeAnonymous = s.includeAnonymous;
  if (Array.isArray(s.ignoredUsers)) {
    state.ignoredUsers = s.ignoredUsers.map(normalizeChannelName).filter(Boolean);
  }
  if (typeof s.commandEnabled === 'boolean') state.commandEnabled = s.commandEnabled;
  if (typeof s.commandTrigger === 'string' && s.commandTrigger.trim()) {
    state.commandTrigger = normalizeCommandTrigger(s.commandTrigger) || '!join';
  }
  if (Number.isFinite(Number(s.commandMinWatchMinutes))) {
    state.commandMinWatchMinutes = Math.max(0, Math.round(Number(s.commandMinWatchMinutes)));
  }
  if (typeof s.commandHideIneligible === 'boolean') state.commandHideIneligible = s.commandHideIneligible;
  if (s.chatMessages && typeof s.chatMessages === 'object') {
    state.chatMessages = normalizeChatMessagesConfig(s.chatMessages);
  }
  if (s.weighted && typeof s.weighted === 'object') {
    state.weighted = {
      subs: s.weighted.subs !== false,
      bits: s.weighted.bits !== false,
      chat: s.weighted.chat !== false,
      viewtime: s.weighted.viewtime !== false,
      command: s.weighted.command === true,
    };
  }

  if (snapshot.categories && typeof snapshot.categories === 'object') {
    for (const catId of CATEGORY_IDS) {
      const bucket = snapshot.categories[catId];
      const nextBucket = {};
      if (bucket && typeof bucket === 'object') {
        for (const [k, entry] of Object.entries(bucket)) {
          const login = String(entry?.login || k).trim().toLowerCase();
          const amount = Math.round(Number(entry?.amount) || 0);
          if (!login || amount <= 0) continue;
          nextBucket[login] = {
            login,
            displayName: String(entry?.displayName || login),
            amount: catId === 'command' ? 1 : amount,
          };
        }
      }
      state.categories[catId] = nextBucket;
    }
  }
  return state;
}

export function applyCloudDeltasToState(state, ops = []) {
  if (!state || !Array.isArray(ops)) return false;
  let changed = false;
  for (const op of ops) {
    if (!op || !CATEGORY_IDS.includes(op.category) || !op.login) continue;
    const login = String(op.login).trim().toLowerCase();
    if (!login) continue;

    if (op.mode === 'remove') {
      if (state.categories[op.category]?.[login]) {
        delete state.categories[op.category][login];
        changed = true;
      }
      continue;
    }

    const amount = Math.round(Number(op.amount) || 0);
    if (amount <= 0) continue;
    const displayName = String(op.displayName || login);

    if (op.mode === 'set') {
      state.categories[op.category][login] = {
        login,
        displayName,
        amount: op.category === 'command' ? 1 : amount,
      };
      changed = true;
    } else if (applyTrackedAmount(state, { category: op.category, login, displayName, amount })) {
      changed = true;
    }
  }
  return changed;
}

export function buildRoomSettingsPayload(state) {
  return {
    channel: state.channel || '',
    theme: state.theme || 'auto',
    sound: state.sound !== false,
    includeAnonymous: Boolean(state.includeAnonymous),
    ignoredUsers: Array.isArray(state.ignoredUsers) ? state.ignoredUsers.slice(0, 50) : [],
    commandEnabled: state.commandEnabled !== false,
    commandTrigger: state.commandTrigger || '!join',
    commandMinWatchMinutes: Math.max(0, Math.round(Number(state.commandMinWatchMinutes) || 0)),
    commandHideIneligible: state.commandHideIneligible !== false,
    chatMessages: state.chatMessages || {},
    weighted: state.weighted || {},
  };
}

export async function createCloudRoom({
  workerUrl = DEFAULT_CLOUD_WORKER_URL,
  state = null,
  importExisting = false,
  fetchFn = fetch,
} = {}) {
  const base = normalizeWorkerUrl(workerUrl);
  if (!base) throw new Error('Enter a valid HTTPS Worker URL.');
  const settings = state ? buildRoomSettingsPayload(state) : {};
  const createResp = await fetchFn(`${base}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings }),
  });
  const created = await createResp.json().catch(() => ({}));
  if (!createResp.ok || !created.roomId) {
    throw new Error(created.error || `Failed to create cloud room (${createResp.status})`);
  }

  if (importExisting && state?.categories) {
    const hasEntries = CATEGORY_IDS.some((c) => Object.keys(state.categories[c] || {}).length > 0);
    if (hasEntries) {
      await importCloudRoomState({
        workerUrl: base,
        roomId: created.roomId,
        writeKey: created.writeKey,
        state,
        fetchFn,
      });
    }
  }

  return {
    workerUrl: base,
    roomId: created.roomId,
    writeKey: created.writeKey,
    readKey: created.readKey,
    createdAt: Date.now(),
  };
}

export async function importCloudRoomState({
  workerUrl = DEFAULT_CLOUD_WORKER_URL,
  roomId,
  writeKey,
  state,
  fetchFn = fetch,
}) {
  const base = normalizeWorkerUrl(workerUrl);
  if (!base || !roomId || !writeKey) throw new Error('Cloud room credentials missing.');
  const resp = await fetchFn(`${base}/api/rooms/${encodeURIComponent(roomId)}/import`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${writeKey}`,
    },
    body: JSON.stringify({
      settings: buildRoomSettingsPayload(state),
      categories: state.categories || {},
    }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json.error || `Import failed (${resp.status})`);
  }
  return json.snapshot;
}

export async function rotateCloudRoomReadKey({
  workerUrl = DEFAULT_CLOUD_WORKER_URL,
  roomId,
  writeKey,
  fetchFn = fetch,
}) {
  const base = normalizeWorkerUrl(workerUrl);
  if (!base || !roomId || !writeKey) throw new Error('Cloud room credentials missing.');
  const resp = await fetchFn(`${base}/api/rooms/${encodeURIComponent(roomId)}/rotate-read-key`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${writeKey}` },
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.readKey) {
    throw new Error(json.error || `Key rotation failed (${resp.status})`);
  }
  return json.readKey;
}

export async function fetchCloudRoomSnapshot({
  workerUrl = DEFAULT_CLOUD_WORKER_URL,
  roomId,
  key,
  fetchFn = fetch,
}) {
  const base = normalizeWorkerUrl(workerUrl);
  if (!base || !roomId || !key) throw new Error('Missing cloud room parameters.');
  const resp = await fetchFn(`${base}/api/rooms/${encodeURIComponent(roomId)}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json.error || `Failed to load room (${resp.status})`);
  }
  return json;
}

/**
 * Bidirectional WebSocket sync client with delta batching for desktop dashboard and OBS overlay.
 */
export class CloudSyncClient {
  constructor({
    fetchFn = typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null,
    WebSocketCtor = typeof WebSocket !== 'undefined' ? WebSocket : null,
    onStatus = () => {},
    onSyncState = () => {},
    onDeltas = () => {},
    onSettings = () => {},
    onPresence = () => {},
    onChatAnnounce = () => {},
    batchWindowMs = 1500,
    pingIntervalMs = 25_000,
  } = {}) {
    this.fetchFn = fetchFn;
    this.WebSocketCtor = WebSocketCtor;
    this.onStatus = onStatus;
    this.onSyncState = onSyncState;
    this.onDeltas = onDeltas;
    this.onSettings = onSettings;
    this.onPresence = onPresence;
    this.onChatAnnounce = onChatAnnounce;
    this.batchWindowMs = batchWindowMs;
    this.pingIntervalMs = pingIntervalMs;

    this.workerUrl = DEFAULT_CLOUD_WORKER_URL;
    this.roomId = '';
    this.key = '';
    this.role = 'writer';
    this.ws = null;
    this.closedManually = false;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.flushTimer = null;
    this.reconnectAttempts = 0;
    this.version = 0;
    this.clientSeq = 0;
    this.pendingOps = new Map();
    this.pendingEvents = [];
  }

  get isConfigured() {
    return Boolean(this.workerUrl && this.roomId && this.key);
  }

  get isConnected() {
    return Boolean(this.ws && this.ws.readyState === 1);
  }

  connect({ workerUrl = DEFAULT_CLOUD_WORKER_URL, roomId, key, role = 'writer' }) {
    const cleanBase = normalizeWorkerUrl(workerUrl);
    if (!cleanBase || !roomId || !key) return false;
    this.disconnect({ emitStatus: false });
    this.workerUrl = cleanBase;
    this.roomId = roomId;
    this.key = key;
    this.role = role;
    this.closedManually = false;
    this.reconnectAttempts = 0;
    this.#openSocket();
    return true;
  }

  disconnect({ emitStatus = true } = {}) {
    this.closedManually = true;
    this.#clearTimers();
    this.pendingOps.clear();
    this.pendingEvents.length = 0;
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disconnect');
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    if (emitStatus) {
      this.onStatus({ state: 'disconnected', message: 'Local-Only (Browser Storage)' });
    }
  }

  #clearTimers() {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  #openSocket() {
    if (this.closedManually || !this.WebSocketCtor || !this.isConfigured) return;
    this.onStatus({ state: 'connecting', message: 'Connecting to Cloud Room…' });

    const wsBase = this.workerUrl.replace(/^http/i, 'ws');
    const url = `${wsBase}/api/ws?room=${encodeURIComponent(this.roomId)}&key=${encodeURIComponent(this.key)}`;
    const ws = new this.WebSocketCtor(url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.reconnectAttempts = 0;
      this.onStatus({ state: 'connected', message: 'Cloud Synced' });
      this.pingTimer = setInterval(() => {
        if (this.ws === ws && ws.readyState === 1) {
          ws.send('ping');
        }
      }, this.pingIntervalMs);
      this.flushNow();
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      if (event.data === 'pong') return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'sync_state' && msg.state) {
        this.version = Number(msg.state.version) || this.version;
        this.onSyncState(msg.state);
        if (msg.presence) this.onPresence(msg.presence);
      } else if (msg.type === 'deltas_applied') {
        this.version = Number(msg.version) || this.version;
        this.onDeltas({ ops: msg.ops || [], events: msg.events || [], version: this.version });
      } else if (msg.type === 'settings_updated' && msg.settings) {
        this.version = Number(msg.version) || this.version;
        this.onSettings(msg.settings);
      } else if (msg.type === 'presence') {
        this.onPresence({ readers: Number(msg.readers) || 0, writers: Number(msg.writers) || 0 });
      } else if (msg.type === 'chat_announce') {
        this.onChatAnnounce(msg);
      } else if (msg.type === 'ack') {
        this.version = Number(msg.version) || this.version;
      } else if (msg.type === 'error') {
        this.onStatus({ state: 'error', message: msg.error || 'Cloud sync error' });
      }
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer !== null) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.closedManually) return;
      if (ev?.code === 4001) {
        this.closedManually = true;
        this.onStatus({ state: 'revoked', message: 'OBS link was rotated or revoked' });
        return;
      }
      this.#scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.onStatus({ state: 'error', message: 'Cloud WebSocket connection issue' });
    });
  }

  #scheduleReconnect() {
    if (this.reconnectTimer !== null || this.closedManually) return;
    const delayMs = Math.min(30_000, 1000 * 2 ** this.reconnectAttempts + Math.round(Math.random() * 400));
    this.reconnectAttempts += 1;
    this.onStatus({
      state: 'reconnecting',
      message: `Reconnecting Cloud Sync in ${Math.round(delayMs / 1000)}s…`,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedManually) {
        this.#openSocket();
      }
    }, delayMs);
  }

  async syncNow() {
    if (!this.isConfigured || this.closedManually) return;
    if (!this.isConnected) {
      if (this.reconnectTimer !== null) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.#openSocket();
      return;
    }
    if (!this.fetchFn) return;
    try {
      const data = await fetchCloudRoomSnapshot({
        workerUrl: this.workerUrl,
        roomId: this.roomId,
        key: this.key,
        fetchFn: this.fetchFn,
      });
      if (data?.snapshot) {
        if ((Number(data.snapshot.version) || 0) > this.version) {
          this.version = Number(data.snapshot.version) || this.version;
          this.onSyncState(data.snapshot);
        }
        if (data.presence) this.onPresence(data.presence);
      }
    } catch {
      // Next reconnect/ws message will recover
    }
  }

  enqueueDelta(op, feedEvent = null, { immediate = false } = {}) {
    if (this.role !== 'writer' || !this.isConfigured || !op || !op.category || !op.login) return;
    const key = `${op.category}:${String(op.login).toLowerCase()}`;
    const prev = this.pendingOps.get(key);

    if (op.mode === 'remove' || op.mode === 'set' || !prev) {
      this.pendingOps.set(key, {
        category: op.category,
        login: String(op.login).toLowerCase(),
        displayName: op.displayName || op.login,
        mode: op.mode || 'add',
        amount: op.mode === 'remove' ? 0 : Math.round(Number(op.amount) || 0),
      });
    } else if (prev.mode === 'remove') {
      this.pendingOps.set(key, {
        category: op.category,
        login: String(op.login).toLowerCase(),
        displayName: op.displayName || op.login,
        mode: 'set',
        amount: Math.round(Number(op.amount) || 0),
      });
    } else {
      const added = Math.round(Number(op.amount) || 0);
      prev.amount = op.category === 'command' ? 1 : prev.amount + added;
      if (op.displayName && op.displayName.toLowerCase() === prev.login) {
        prev.displayName = op.displayName;
      } else if (op.displayName) {
        prev.displayName = op.displayName;
      }
    }

    if (feedEvent && feedEvent.displayName && feedEvent.detail) {
      this.pendingEvents.push({
        category: feedEvent.category,
        displayName: feedEvent.displayName,
        detail: feedEvent.detail,
        at: Date.now(),
      });
      if (this.pendingEvents.length > 25) {
        this.pendingEvents.shift();
      }
    }

    if (immediate) {
      if (this.flushTimer !== null) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      this.flushNow();
      return;
    }

    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushNow();
      }, this.batchWindowMs);
    }
  }

  flushNow() {
    if (this.role !== 'writer' || !this.isConnected) return false;
    if (this.pendingOps.size === 0 && this.pendingEvents.length === 0) return false;

    const allOps = [...this.pendingOps.values()];
    this.pendingOps.clear();
    const events = this.pendingEvents.splice(0, 25);

    for (let i = 0; i < Math.max(1, allOps.length); i += MAX_BATCH_DELTAS) {
      const opsChunk = allOps.slice(i, i + MAX_BATCH_DELTAS);
      const evtChunk = i === 0 ? events : [];
      this.clientSeq += 1;
      this.ws.send(
        JSON.stringify({
          type: 'apply_deltas',
          clientSeq: this.clientSeq,
          ops: opsChunk,
          events: evtChunk,
        }),
      );
    }
    return true;
  }

  sendSettings(settings) {
    if (this.role !== 'writer' || !this.isConnected) return false;
    this.clientSeq += 1;
    this.ws.send(
      JSON.stringify({
        type: 'update_settings',
        clientSeq: this.clientSeq,
        settings,
      }),
    );
    return true;
  }

  sendReset(target) {
    if (this.role !== 'writer' || !this.isConnected) return false;
    this.pendingOps.clear();
    this.pendingEvents.length = 0;
    this.ws.send(JSON.stringify({ type: 'reset', target }));
    return true;
  }

  announceRoll({ messageId, category, vars, spinId }) {
    if (!this.isConnected) return false;
    this.ws.send(
      JSON.stringify({
        type: 'roll_announce',
        messageId,
        category,
        vars,
        spinId,
      }),
    );
    return true;
  }
}
