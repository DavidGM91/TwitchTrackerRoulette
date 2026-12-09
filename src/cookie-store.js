import {
  decodeCompactPayload,
  decodeCompactPayloadAsync,
  encodeCompactPayload,
  encodeCompactPayloadAsync,
} from './compression.js';

export const CATEGORY_IDS = ['subs', 'bits', 'chat', 'viewtime', 'command'];

export const CATEGORY_META = Object.freeze({
  subs: {
    id: 'subs',
    label: 'Subs & Gift Subs',
    shortLabel: 'Subs',
    unitSingular: 'sub',
    unitPlural: 'subs',
    description: 'Subscriptions, resubs, and gifted subs',
  },
  bits: {
    id: 'bits',
    label: 'Bits Donated',
    shortLabel: 'Bits',
    unitSingular: 'bit',
    unitPlural: 'bits',
    description: 'Bits cheered in chat messages',
  },
  chat: {
    id: 'chat',
    label: 'Chat Characters',
    shortLabel: 'Chat',
    unitSingular: 'char',
    unitPlural: 'chars',
    description: 'Total characters sent in chat',
  },
  viewtime: {
    id: 'viewtime',
    label: 'Viewer Time',
    shortLabel: 'Time',
    unitSingular: 'sec',
    unitPlural: 'secs',
    description: 'Time spent watching in chat',
  },
  command: {
    id: 'command',
    label: 'Chat Command',
    shortLabel: 'Cmd',
    unitSingular: 'entry',
    unitPlural: 'entries',
    description: 'Users who entered via chat command',
  },
});

export const CHAT_MESSAGE_DEFS = Object.freeze({
  spinStart: {
    id: 'spinStart',
    label: 'Roulette spin started',
    description: 'Posted when ROLL is clicked and the wheel starts spinning.',
    defaultTemplate: 'Spinning the {category} roulette ({count} entries, {mode}).',
  },
  spinWinner: {
    id: 'spinWinner',
    label: 'Roulette winner selected',
    description: 'Posted when the wheel lands on a winner.',
    defaultTemplate: 'Roulette winner for {category}: {winner} ({amount}, {chance} chance).',
  },
  commandJoined: {
    id: 'commandJoined',
    label: 'Eligible command entry (!join)',
    description: 'Posted once when a viewer qualifies and joins the command list.',
    defaultTemplate: '@{user} joined the {command} roulette list!',
  },
  commandAlreadyJoined: {
    id: 'commandAlreadyJoined',
    label: 'Command already on list',
    description: 'Replies when an eligible viewer runs the command after already joining.',
    defaultTemplate: '@{user}, you are already on the {command} roulette list!',
  },
  commandBelowMin: {
    id: 'commandBelowMin',
    label: 'Command below minimum watch time',
    description: 'Replies when a viewer runs the command before reaching minimum watch time.',
    defaultTemplate: '@{user} needs {min_watch}m of watch time to join (currently {watched}m).',
  },
  subThanks: {
    id: 'subThanks',
    label: 'Subscription & gift sub thank-you',
    description: 'Posted when a sub, resub, or gift sub is tracked.',
    defaultTemplate: 'Thank you {user} for the {detail}!',
  },
  bitsThanks: {
    id: 'bitsThanks',
    label: 'Bits cheer thank-you',
    description: 'Posted when a viewer cheers bits.',
    defaultTemplate: 'Thank you {user} for cheering {amount}!',
  },
});

export const CHAT_MESSAGE_IDS = Object.freeze(Object.keys(CHAT_MESSAGE_DEFS));

export function createDefaultChatMessagesConfig() {
  const cfg = {};
  for (const id of CHAT_MESSAGE_IDS) {
    cfg[id] = {
      enabled: false,
      template: CHAT_MESSAGE_DEFS[id].defaultTemplate,
    };
  }
  return cfg;
}

export function normalizeChatMessagesConfig(raw) {
  const out = createDefaultChatMessagesConfig();
  if (!raw || typeof raw !== 'object') return out;
  for (const id of CHAT_MESSAGE_IDS) {
    const item = raw[id];
    if (!item || typeof item !== 'object') continue;
    out[id].enabled = item.enabled === true || item.e === 1;
    if (typeof item.template === 'string' && item.template.trim()) {
      out[id].template = item.template.slice(0, 300);
    } else if (typeof item.t === 'string' && item.t.trim()) {
      out[id].template = item.t.slice(0, 300);
    }
  }
  return out;
}

export const COOKIE_PREFIX = 'ttr_';
export const CONFIG_COOKIE_NAME = 'ttr_cfg';
export const DATA_COOKIE_PREFIX = 'ttr_d';
export const MAX_CHUNK_PAYLOAD_CHARS = 3200;
export const SAFE_COOKIE_BUDGET_BYTES = 6400; // Keeps total Cookie header safely below GitHub Pages/Fastly ~8KB limit
export const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days
export const SYNC_CHANNEL_NAME = 'twitch-tracker-roulette-v1';

const FALLBACK_STORAGE_KEY = 'twitch_tracker_roulette_fallback_v1';
export const LOCAL_STATE_STORAGE_KEY = 'twitch_tracker_roulette_state_v1';

export function normalizeCommandTrigger(raw) {
  if (typeof raw !== 'string') return '!join';
  const token = raw.trim().split(/\s+/)[0]?.toLowerCase() || '';
  if (!token) return '';
  return token.slice(0, 25);
}

export function createDefaultState() {
  return {
    version: 1,
    channel: '',
    theme: 'auto',
    sound: true,
    includeAnonymous: false,
    includeAuthInObsUrl: false,
    ignoredUsers: [],
    commandEnabled: true,
    commandTrigger: '!join',
    commandMinWatchMinutes: 0,
    commandHideIneligible: true,
    chatMessages: createDefaultChatMessagesConfig(),
    weighted: {
      subs: true,
      bits: true,
      chat: true,
      viewtime: true,
      command: false,
    },
    categories: {
      subs: {},
      bits: {},
      chat: {},
      viewtime: {},
      command: {},
    },
    updatedAt: 0,
  };
}

export function normalizeChannelName(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';

  // Support pasting full Twitch channel URLs like https://www.twitch.tv/some_channel
  if (/^https?:\/\//i.test(text) || /^twitch\.tv\//i.test(text)) {
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
      const segments = url.pathname.split('/').filter(Boolean);
      text = segments[0] ?? '';
    } catch {
      // Fall through to plain regex sanitization
    }
  }

  text = text.replace(/^[@#]+/, '').toLowerCase();
  if (!/^[a-z0-9_]{1,25}$/.test(text)) {
    return '';
  }
  return text;
}

export function getDirectoryCookiePath(pathname = typeof location !== 'undefined' ? location.pathname : '/') {
  if (!pathname || typeof pathname !== 'string') return '/';
  if (pathname.endsWith('/')) return pathname;
  const idx = pathname.lastIndexOf('/');
  return idx >= 0 ? pathname.slice(0, idx + 1) : '/';
}

export function parseCookieString(cookieStr) {
  const map = new Map();
  if (!cookieStr || typeof cookieStr !== 'string') return map;

  for (const part of cookieStr.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    map.set(name, rawValue);
  }
  return map;
}

function packCategoryEntries(categoryMap) {
  const rows = [];
  for (const [login, entry] of Object.entries(categoryMap || {})) {
    if (!entry || typeof entry.amount !== 'number' || entry.amount <= 0) continue;
    const displayName = typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : login;
    const amount = Math.round(entry.amount);
    if (amount <= 0) continue;
    if (displayName.toLowerCase() === login) {
      rows.push([displayName, amount]);
    } else {
      rows.push([login, displayName, amount]);
    }
  }
  // Sort descending by amount so the highest-value entries stay first if budget trimming occurs
  rows.sort((a, b) => b[b.length - 1] - a[a.length - 1]);
  return rows;
}

function unpackCategoryEntries(rows) {
  const map = {};
  if (!Array.isArray(rows)) return map;

  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    if (row.length === 2) {
      const [displayName, amount] = row;
      if (typeof displayName === 'string' && displayName && Number.isFinite(amount) && amount > 0) {
        map[displayName.toLowerCase()] = {
          login: displayName.toLowerCase(),
          displayName,
          amount: Math.round(amount),
        };
      }
    } else if (row.length >= 3) {
      const [login, displayName, amount] = row;
      if (typeof login === 'string' && login && Number.isFinite(amount) && amount > 0) {
        map[login.toLowerCase()] = {
          login: login.toLowerCase(),
          displayName: typeof displayName === 'string' && displayName ? displayName : login,
          amount: Math.round(amount),
        };
      }
    }
  }
  return map;
}

function packAllCategoryEntries(categories) {
  return {
    subs: packCategoryEntries(categories?.subs),
    bits: packCategoryEntries(categories?.bits),
    chat: packCategoryEntries(categories?.chat),
    viewtime: packCategoryEntries(categories?.viewtime),
    command: packCategoryEntries(categories?.command),
  };
}

function unpackAllCategoryEntries(parsedData) {
  return {
    subs: unpackCategoryEntries(parsedData?.subs),
    bits: unpackCategoryEntries(parsedData?.bits),
    chat: unpackCategoryEntries(parsedData?.chat),
    viewtime: unpackCategoryEntries(parsedData?.viewtime),
    command: unpackCategoryEntries(parsedData?.command),
  };
}

function packChatMessagesForConfig(chatMessages) {
  const out = {};
  const msgs = chatMessages || {};
  for (const id of CHAT_MESSAGE_IDS) {
    const entry = msgs[id];
    if (!entry) continue;
    const isEnabled = entry.enabled === true;
    const hasCustomTemplate =
      typeof entry.template === 'string' &&
      entry.template.trim() &&
      entry.template !== CHAT_MESSAGE_DEFS[id].defaultTemplate;
    if (isEnabled || hasCustomTemplate) {
      out[id] = {};
      if (isEnabled) out[id].e = 1;
      if (hasCustomTemplate) out[id].t = entry.template.slice(0, 300);
    }
  }
  return out;
}

function buildCookieConfigValue(state, chunkCount) {
  const packedMsgs = packChatMessagesForConfig(state.chatMessages);
  return encodeURIComponent(
    JSON.stringify({
      v: 1,
      ch: state.channel || '',
      th: state.theme || 'auto',
      snd: state.sound !== false ? 1 : 0,
      ia: state.includeAnonymous ? 1 : 0,
      iauth: state.includeAuthInObsUrl ? 1 : 0,
      ig: Array.isArray(state.ignoredUsers) ? state.ignoredUsers.slice(0, 30) : [],
      cmdOn: state.commandEnabled !== false ? 1 : 0,
      cmd: normalizeCommandTrigger(state.commandTrigger ?? '!join'),
      cmdMin: Math.max(0, Math.round(Number(state.commandMinWatchMinutes) || 0)),
      cmdHide: state.commandHideIneligible !== false ? 1 : 0,
      ...(Object.keys(packedMsgs).length > 0 ? { cm: packedMsgs } : {}),
      w: {
        subs: state.weighted?.subs !== false ? 1 : 0,
        bits: state.weighted?.bits !== false ? 1 : 0,
        chat: state.weighted?.chat !== false ? 1 : 0,
        viewtime: state.weighted?.viewtime !== false ? 1 : 0,
        command: state.weighted?.command === true ? 1 : 0,
      },
      n: chunkCount,
      u: state.updatedAt || Date.now(),
    }),
  );
}

function applyParsedConfigToState(cfg) {
  const base = createDefaultState();
  base.channel = typeof cfg.ch === 'string' ? normalizeChannelName(cfg.ch) : '';
  base.theme = cfg.th === 'dark' || cfg.th === 'light' ? cfg.th : 'auto';
  base.sound = cfg.snd !== 0;
  base.includeAnonymous = cfg.ia === 1;
  base.includeAuthInObsUrl = cfg.iauth === 1;
  base.ignoredUsers = Array.isArray(cfg.ig)
    ? cfg.ig.filter((u) => typeof u === 'string' && u.trim()).map((u) => u.trim().toLowerCase())
    : [];
  base.commandEnabled = cfg.cmdOn !== 0;
  base.commandTrigger =
    typeof cfg.cmd === 'string' ? normalizeCommandTrigger(cfg.cmd) || '!join' : '!join';
  base.commandMinWatchMinutes = Math.max(0, Math.round(Number(cfg.cmdMin) || 0));
  base.commandHideIneligible = cfg.cmdHide !== 0;
  base.chatMessages = normalizeChatMessagesConfig(cfg.cm);
  base.weighted = {
    subs: cfg.w?.subs !== 0,
    bits: cfg.w?.bits !== 0,
    chat: cfg.w?.chat !== 0,
    viewtime: cfg.w?.viewtime !== 0,
    command: cfg.w?.command === 1,
  };
  base.updatedAt = typeof cfg.u === 'number' ? cfg.u : 0;
  return base;
}

function measureCookieCandidate(state, compactData) {
  const chunks = [];
  for (let i = 0; i < compactData.length; i += MAX_CHUNK_PAYLOAD_CHARS) {
    chunks.push(compactData.slice(i, i + MAX_CHUNK_PAYLOAD_CHARS));
  }
  const cfgValue = buildCookieConfigValue(state, chunks.length);
  let totalBytes = `${CONFIG_COOKIE_NAME}=${cfgValue}`.length;
  for (let i = 0; i < chunks.length; i += 1) {
    totalBytes += 2 + `${DATA_COOKIE_PREFIX}${i}=${chunks[i]}`.length;
  }
  return { cfgValue, chunks, totalBytes };
}

export function serializeStateToCookieValues(state) {
  const cloned = packAllCategoryEntries(state.categories);
  let trimmedCount = 0;

  const encodeCandidate = (candidate) =>
    measureCookieCandidate(state, encodeCompactPayload(JSON.stringify(candidate)));

  let packed = encodeCandidate(cloned);

  // Keep total cookie header well below ~8KB server/proxy limit using binary search trimming
  // on lowest-score entries (viewtime -> chat -> command -> bits -> subs).
  if (packed.totalBytes > SAFE_COOKIE_BUDGET_BYTES) {
    const trimOrder = ['viewtime', 'chat', 'command', 'bits', 'subs'];
    for (const catId of trimOrder) {
      if (packed.totalBytes <= SAFE_COOKIE_BUDGET_BYTES) break;
      const originalRows = cloned[catId];
      if (originalRows.length === 0) continue;

      const emptyTest = encodeCandidate({ ...cloned, [catId]: [] });
      if (emptyTest.totalBytes > SAFE_COOKIE_BUDGET_BYTES) {
        trimmedCount += originalRows.length;
        cloned[catId] = [];
        packed = emptyTest;
        continue;
      }

      let low = 0;
      let high = originalRows.length;
      let bestKeep = 0;
      let bestPacked = emptyTest;

      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const attempt = encodeCandidate({ ...cloned, [catId]: originalRows.slice(0, mid) });
        if (attempt.totalBytes <= SAFE_COOKIE_BUDGET_BYTES) {
          bestKeep = mid;
          bestPacked = attempt;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }

      trimmedCount += originalRows.length - bestKeep;
      cloned[catId] = originalRows.slice(0, bestKeep);
      packed = bestPacked;
    }
  }

  return {
    ...packed,
    trimmedCount,
  };
}

/**
 * Async variant using gzip (`CompressionStream`) so cookies store significantly more entries
 * inside the same header budget before overflow trimming occurs.
 */
export async function serializeStateToCookieValuesAsync(state) {
  const cloned = packAllCategoryEntries(state.categories);
  let trimmedCount = 0;

  const encodeCandidate = async (candidate) =>
    measureCookieCandidate(state, await encodeCompactPayloadAsync(JSON.stringify(candidate)));

  let packed = await encodeCandidate(cloned);

  if (packed.totalBytes > SAFE_COOKIE_BUDGET_BYTES) {
    const trimOrder = ['viewtime', 'chat', 'command', 'bits', 'subs'];
    for (const catId of trimOrder) {
      if (packed.totalBytes <= SAFE_COOKIE_BUDGET_BYTES) break;
      const originalRows = cloned[catId];
      if (originalRows.length === 0) continue;

      const emptyTest = await encodeCandidate({ ...cloned, [catId]: [] });
      if (emptyTest.totalBytes > SAFE_COOKIE_BUDGET_BYTES) {
        trimmedCount += originalRows.length;
        cloned[catId] = [];
        packed = emptyTest;
        continue;
      }

      let low = 0;
      let high = originalRows.length;
      let bestKeep = 0;
      let bestPacked = emptyTest;

      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const attempt = await encodeCandidate({ ...cloned, [catId]: originalRows.slice(0, mid) });
        if (attempt.totalBytes <= SAFE_COOKIE_BUDGET_BYTES) {
          bestKeep = mid;
          bestPacked = attempt;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }

      trimmedCount += originalRows.length - bestKeep;
      cloned[catId] = originalRows.slice(0, bestKeep);
      packed = bestPacked;
    }
  }

  return {
    ...packed,
    trimmedCount,
  };
}

function readCookieConfigAndJoinedData(cookieMap) {
  const rawCfg = cookieMap.get(CONFIG_COOKIE_NAME);
  if (!rawCfg) return null;

  const cfg = JSON.parse(decodeURIComponent(rawCfg));
  const base = applyParsedConfigToState(cfg);
  const chunkCount = Number.isInteger(cfg.n) && cfg.n >= 0 ? cfg.n : 0;
  let joined = '';
  if (chunkCount > 0) {
    for (let i = 0; i < chunkCount; i += 1) {
      const chunk = cookieMap.get(`${DATA_COOKIE_PREFIX}${i}`);
      if (typeof chunk !== 'string') {
        throw new Error(`Missing cookie chunk ${DATA_COOKIE_PREFIX}${i}`);
      }
      joined += chunk;
    }
  }
  return { base, joined };
}

export function deserializeStateFromCookieMap(cookieMap) {
  try {
    const parsed = readCookieConfigAndJoinedData(cookieMap);
    if (!parsed) return createDefaultState();
    if (parsed.joined) {
      const parsedData = JSON.parse(decodeCompactPayload(parsed.joined));
      parsed.base.categories = unpackAllCategoryEntries(parsedData);
    }
    return parsed.base;
  } catch (err) {
    console.warn('Could not decode tracker cookies; resetting cleanly:', err);
    return createDefaultState();
  }
}

export async function deserializeStateFromCookieMapAsync(cookieMap) {
  try {
    const parsed = readCookieConfigAndJoinedData(cookieMap);
    if (!parsed) return createDefaultState();
    if (parsed.joined) {
      const parsedData = JSON.parse(await decodeCompactPayloadAsync(parsed.joined));
      parsed.base.categories = unpackAllCategoryEntries(parsedData);
    }
    return parsed.base;
  } catch (err) {
    console.warn('Could not decode gzip tracker cookies; resetting cleanly:', err);
    return createDefaultState();
  }
}

/**
 * Runtime hybrid store writing compressed cookies (chunked, capped for CDN headers)
 * alongside full untrimmed gzip state in localStorage so long sessions never lose entries on reload.
 */
export class TrackerCookieStore {
  constructor(options = {}) {
    this.doc = options.document ?? (typeof document !== 'undefined' ? document : null);
    this.loc = options.location ?? (typeof location !== 'undefined' ? location : null);
    this.localStore =
      options.storage !== undefined
        ? options.storage
        : typeof window !== 'undefined' && typeof localStorage !== 'undefined'
          ? localStorage
          : null;
    this.cookiePath = getDirectoryCookiePath(this.loc?.pathname ?? '/');
    this.isSecure = this.loc?.protocol === 'https:';
    this.hasLocalStorage = this.#probeLocalStorage();
    this.storageMode = this.#probeStorageMode();
    this.lastRawSnapshot = '';
    this.lastLocalSnapshot = '';
    this.lastTotalBytes = 0;
    this.lastLocalBytes = 0;
    this.lastTrimmedCount = 0;
    this.lastSavedInLocalStorage = false;
    this.#saveQueue = null;
    this.#queuedSaveArgs = null;
    const enableBroadcast =
      options.broadcast ?? (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined');
    this.channel = enableBroadcast ? new BroadcastChannel(SYNC_CHANNEL_NAME) : null;
    // Allow Node test runners to exit cleanly even if a caller mocks window without calling destroy()
    this.channel?.unref?.();
  }

  #saveQueue;
  #queuedSaveArgs;

  destroy() {
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }

  #cookieFlags(maxAge = COOKIE_MAX_AGE_SECONDS) {
    const secureAttr = this.isSecure ? '; Secure' : '';
    return `; Path=${this.cookiePath}; Max-Age=${maxAge}; SameSite=Lax${secureAttr}`;
  }

  #probeLocalStorage() {
    if (!this.localStore) return false;
    try {
      const key = `${FALLBACK_STORAGE_KEY}_probe`;
      this.localStore.setItem(key, '1');
      this.localStore.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }

  #probeStorageMode() {
    if (this.doc) {
      const probeName = 'ttr_probe';
      try {
        this.doc.cookie = `${probeName}=1${this.#cookieFlags(60)}`;
        const ok = parseCookieString(this.doc.cookie).get(probeName) === '1';
        this.doc.cookie = `${probeName}=${this.#cookieFlags(0)}`;
        if (ok) return 'cookies';
      } catch {
        // Blocked cookie access (e.g. sandboxed or file://)
      }
    }
    if (this.hasLocalStorage) {
      return 'fallback-localstorage';
    }
    return 'memory';
  }

  #readLocalRecordSync() {
    if (!this.hasLocalStorage || !this.localStore) return { state: null, raw: '' };
    try {
      const raw = this.localStore.getItem(LOCAL_STATE_STORAGE_KEY);
      if (raw) {
        const wrapper = JSON.parse(raw);
        if (wrapper && typeof wrapper.d === 'string' && !wrapper.d.startsWith('g:')) {
          const decoded = JSON.parse(decodeCompactPayload(wrapper.d));
          return { state: this.#hydrateLocalPayload(decoded), raw };
        }
        return { state: null, raw };
      }
      const legacyRaw = this.localStore.getItem(FALLBACK_STORAGE_KEY);
      if (legacyRaw) {
        const parsed = JSON.parse(legacyRaw);
        const def = createDefaultState();
        return {
          state: {
            ...def,
            ...parsed,
            weighted: { ...def.weighted, ...parsed.weighted },
            categories: { ...def.categories, ...parsed.categories },
          },
          raw: legacyRaw,
        };
      }
    } catch {
      // Ignore corrupt localStorage entry
    }
    return { state: null, raw: '' };
  }

  async #readLocalRecordAsync() {
    if (!this.hasLocalStorage || !this.localStore) return { state: null, raw: '' };
    try {
      const raw = this.localStore.getItem(LOCAL_STATE_STORAGE_KEY);
      if (raw) {
        const wrapper = JSON.parse(raw);
        if (wrapper && typeof wrapper.d === 'string') {
          const decoded = JSON.parse(await decodeCompactPayloadAsync(wrapper.d));
          return { state: this.#hydrateLocalPayload(decoded), raw };
        }
      }
      return this.#readLocalRecordSync();
    } catch {
      return { state: null, raw: '' };
    }
  }

  #hydrateLocalPayload(decoded) {
    if (!decoded || typeof decoded !== 'object') return null;
    const base = applyParsedConfigToState(decoded.cfg || {});
    base.categories = unpackAllCategoryEntries(decoded.cats || {});
    return base;
  }

  #buildLocalWrapperPayload(state, encodedCompact) {
    return JSON.stringify({
      v: 1,
      u: state.updatedAt || Date.now(),
      d: encodedCompact,
    });
  }

  #buildLocalDecodedObject(state) {
    const cfgJson = JSON.parse(decodeURIComponent(buildCookieConfigValue(state, 0)));
    return JSON.stringify({
      cfg: cfgJson,
      cats: packAllCategoryEntries(state.categories),
    });
  }

  #writeCookies(cfgValue, chunks) {
    const flags = this.#cookieFlags(COOKIE_MAX_AGE_SECONDS);
    const expireFlags = this.#cookieFlags(0);

    this.doc.cookie = `${CONFIG_COOKIE_NAME}=${cfgValue}${flags}`;
    for (let i = 0; i < chunks.length; i += 1) {
      this.doc.cookie = `${DATA_COOKIE_PREFIX}${i}=${chunks[i]}${flags}`;
    }

    const existing = parseCookieString(this.doc.cookie);
    for (const name of existing.keys()) {
      if (name.startsWith(DATA_COOKIE_PREFIX)) {
        const idx = Number.parseInt(name.slice(DATA_COOKIE_PREFIX.length), 10);
        if (Number.isInteger(idx) && idx >= chunks.length) {
          this.doc.cookie = `${name}=${expireFlags}`;
        }
      }
    }
  }

  #pickBestState(cookieState, hasCookies, localState) {
    if (this.storageMode === 'fallback-localstorage') {
      return localState ?? createDefaultState();
    }
    if (hasCookies && localState) {
      return (localState.updatedAt || 0) >= (cookieState.updatedAt || 0)
        ? localState
        : cookieState;
    }
    if (hasCookies) return cookieState;
    if (localState) return localState;
    return createDefaultState();
  }

  load() {
    let cookieState = null;
    let hasCookies = false;
    if (this.storageMode === 'cookies' && this.doc) {
      const rawCookie = this.doc.cookie;
      this.lastRawSnapshot = rawCookie;
      const map = parseCookieString(rawCookie);
      this.lastTotalBytes = this.#measureAppCookieBytes(map);
      hasCookies = map.has(CONFIG_COOKIE_NAME);
      if (hasCookies) {
        cookieState = deserializeStateFromCookieMap(map);
      }
    }

    const { state: localState, raw: localRaw } = this.#readLocalRecordSync();
    this.lastLocalSnapshot = localRaw;
    this.lastLocalBytes = localRaw.length;
    this.lastSavedInLocalStorage = Boolean(localRaw);

    return this.#pickBestState(cookieState, hasCookies, localState);
  }

  async loadAsync() {
    let cookieState = null;
    let hasCookies = false;
    if (this.storageMode === 'cookies' && this.doc) {
      const rawCookie = this.doc.cookie;
      this.lastRawSnapshot = rawCookie;
      const map = parseCookieString(rawCookie);
      this.lastTotalBytes = this.#measureAppCookieBytes(map);
      hasCookies = map.has(CONFIG_COOKIE_NAME);
      if (hasCookies) {
        cookieState = await deserializeStateFromCookieMapAsync(map);
      }
    }

    const { state: localState, raw: localRaw } = await this.#readLocalRecordAsync();
    this.lastLocalSnapshot = localRaw;
    this.lastLocalBytes = localRaw.length;
    this.lastSavedInLocalStorage = Boolean(localRaw);

    return this.#pickBestState(cookieState, hasCookies, localState);
  }

  #commitSaveResult(state, { cfgValue, chunks, totalBytes, trimmedCount }, serializedLocal, broadcast) {
    if (this.storageMode === 'cookies' && this.doc) {
      this.#writeCookies(cfgValue, chunks);
      this.lastRawSnapshot = this.doc.cookie;
      this.lastTotalBytes = totalBytes;
      this.lastTrimmedCount = trimmedCount;
    } else {
      this.lastTotalBytes = 0;
      this.lastTrimmedCount = 0;
    }

    if (this.hasLocalStorage && this.localStore && serializedLocal) {
      try {
        this.localStore.setItem(LOCAL_STATE_STORAGE_KEY, serializedLocal);
        this.lastLocalSnapshot = serializedLocal;
        this.lastLocalBytes = serializedLocal.length;
        this.lastSavedInLocalStorage = true;
      } catch {
        this.lastSavedInLocalStorage = false;
      }
    } else {
      this.lastSavedInLocalStorage = false;
    }

    if (broadcast && this.channel) {
      try {
        this.channel.postMessage({
          type: 'state-update',
          state: structuredClone(state),
        });
      } catch {
        // Ignore postMessage issues if closing
      }
    }

    return {
      totalBytes: this.lastTotalBytes,
      localBytes: this.lastLocalBytes,
      trimmedCount: this.lastTrimmedCount,
      savedInLocalStorage: this.lastSavedInLocalStorage,
      storageMode: this.storageMode,
    };
  }

  save(state, { broadcast = true } = {}) {
    state.updatedAt = Date.now();
    const cookiePacked =
      this.storageMode === 'cookies' && this.doc
        ? serializeStateToCookieValues(state)
        : { cfgValue: '', chunks: [], totalBytes: 0, trimmedCount: 0 };

    const serializedLocal = this.hasLocalStorage
      ? this.#buildLocalWrapperPayload(
          state,
          encodeCompactPayload(this.#buildLocalDecodedObject(state)),
        )
      : '';

    return this.#commitSaveResult(state, cookiePacked, serializedLocal, broadcast);
  }

  async saveAsync(state, { broadcast = true } = {}) {
    if (this.#saveQueue) {
      this.#queuedSaveArgs = { state, broadcast };
      return this.#saveQueue;
    }

    const runOne = async (targetState, targetBroadcast) => {
      targetState.updatedAt = Date.now();
      const [cookiePacked, localCompact] = await Promise.all([
        this.storageMode === 'cookies' && this.doc
          ? serializeStateToCookieValuesAsync(targetState)
          : Promise.resolve({ cfgValue: '', chunks: [], totalBytes: 0, trimmedCount: 0 }),
        this.hasLocalStorage
          ? encodeCompactPayloadAsync(this.#buildLocalDecodedObject(targetState))
          : Promise.resolve(''),
      ]);
      const serializedLocal = localCompact
        ? this.#buildLocalWrapperPayload(targetState, localCompact)
        : '';
      return this.#commitSaveResult(targetState, cookiePacked, serializedLocal, targetBroadcast);
    };

    this.#saveQueue = (async () => {
      try {
        let result = await runOne(state, broadcast);
        while (this.#queuedSaveArgs) {
          const next = this.#queuedSaveArgs;
          this.#queuedSaveArgs = null;
          result = await runOne(next.state, next.broadcast);
        }
        return result;
      } finally {
        this.#saveQueue = null;
      }
    })();

    return this.#saveQueue;
  }

  clearAllCookies() {
    if (this.storageMode === 'cookies' && this.doc) {
      const expireFlags = this.#cookieFlags(0);
      const existing = parseCookieString(this.doc.cookie);
      for (const name of existing.keys()) {
        if (name.startsWith(COOKIE_PREFIX)) {
          this.doc.cookie = `${name}=${expireFlags}`;
        }
      }
      this.lastRawSnapshot = this.doc.cookie;
      this.lastTotalBytes = 0;
      this.lastTrimmedCount = 0;
    }
    if (this.hasLocalStorage && this.localStore) {
      this.localStore.removeItem(LOCAL_STATE_STORAGE_KEY);
      this.localStore.removeItem(FALLBACK_STORAGE_KEY);
      this.lastLocalSnapshot = '';
      this.lastLocalBytes = 0;
      this.lastSavedInLocalStorage = false;
    }
  }

  hasExternalChange() {
    if (this.storageMode === 'cookies' && this.doc) {
      if (this.doc.cookie !== this.lastRawSnapshot) return true;
    }
    if (this.hasLocalStorage && this.localStore) {
      const currentLocal = this.localStore.getItem(LOCAL_STATE_STORAGE_KEY) || '';
      if (currentLocal !== this.lastLocalSnapshot) return true;
    }
    return false;
  }

  #measureAppCookieBytes(cookieMap) {
    let bytes = 0;
    let count = 0;
    for (const [k, v] of cookieMap.entries()) {
      if (k.startsWith(COOKIE_PREFIX)) {
        bytes += (count > 0 ? 2 : 0) + k.length + 1 + v.length;
        count += 1;
      }
    }
    return bytes;
  }
}

export function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (secs < 60) return `${secs}s`;
  const hours = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const remSecs = secs % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
}

export function formatCategoryAmount(categoryId, amount) {
  const val = Math.round(Number(amount) || 0);
  if (categoryId === 'viewtime') {
    return formatDuration(val);
  }
  if (categoryId === 'command') {
    const mins = Math.floor(val / 60);
    return `${mins}m watched`;
  }
  const meta = CATEGORY_META[categoryId];
  const unit = val === 1 ? meta.unitSingular : meta.unitPlural;
  return `${val.toLocaleString('en-US')} ${unit}`;
}

/**
 * Resolve participants for the Chat Command category against Viewer Time eligibility.
 * Each command entrant carries their watched seconds in `watchSeconds` and `amount`,
 * while `eligible` reflects whether they meet `commandMinWatchMinutes`.
 */
export function getCommandParticipants(
  state,
  { weighted = false, includeIneligible = false } = {},
) {
  const commandMap = state?.categories?.command || {};
  const viewtimeMap = state?.categories?.viewtime || {};
  const minMinutes = Math.max(0, Number(state?.commandMinWatchMinutes) || 0);
  const minSeconds = minMinutes * 60;

  const entries = [];
  for (const [login, entry] of Object.entries(commandMap)) {
    if (!entry) continue;
    const cleanLogin = login.toLowerCase();
    const watchSeconds = Math.max(0, Math.round(viewtimeMap[cleanLogin]?.amount || 0));
    const eligible = watchSeconds >= minSeconds;
    if (!includeIneligible && !eligible) continue;

    entries.push({
      login: cleanLogin,
      displayName: entry.displayName || cleanLogin,
      watchSeconds,
      watchMinutes: Math.floor(watchSeconds / 60),
      // Weight uses watchSeconds (minimum 1) when weighted, or 1 when equal
      amount: weighted ? Math.max(1, watchSeconds) : watchSeconds,
      eligible,
    });
  }

  entries.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (b.watchSeconds !== a.watchSeconds) return b.watchSeconds - a.watchSeconds;
    return a.displayName.localeCompare(b.displayName);
  });

  const eligibleEntries = entries.filter((e) => e.eligible);
  const eligibleCount = eligibleEntries.length;
  const totalWeight = eligibleEntries.reduce(
    (sum, item) => sum + (weighted ? Math.max(1, item.watchSeconds) : 1),
    0,
  );

  return entries.map((item) => {
    if (!item.eligible || eligibleCount === 0 || totalWeight <= 0) {
      return { ...item, chance: 0, chancePercent: 0 };
    }
    const weight = weighted ? Math.max(1, item.watchSeconds) : 1;
    const chance = weight / totalWeight;
    return {
      ...item,
      chance,
      chancePercent: chance * 100,
    };
  });
}

export function getSortedParticipants(categoryMap, { weighted = true } = {}) {
  const entries = Object.values(categoryMap || {}).filter(
    (item) => item && typeof item.amount === 'number' && item.amount > 0,
  );

  const sorted = entries.toSorted((a, b) => {
    if (b.amount !== a.amount) return b.amount - a.amount;
    return a.displayName.localeCompare(b.displayName);
  });

  const totalAmount = sorted.reduce((sum, item) => sum + item.amount, 0);
  const count = sorted.length;

  return sorted.map((item) => {
    const chance =
      count === 0
        ? 0
        : weighted
          ? totalAmount > 0
            ? item.amount / totalAmount
            : 0
          : 1 / count;
    return {
      ...item,
      chance,
      chancePercent: chance * 100,
    };
  });
}

function rowsFromParticipants(participants) {
  return (participants || [])
    .filter((p) => p && typeof p.displayName === 'string')
    .map((p) => [p.displayName, Math.max(1, Math.round(Number(p.amount) || 1))]);
}

function rowsFromCategoryMap(categoryMap) {
  return packCategoryEntries(categoryMap).map((row) =>
    row.length === 2 ? row : [row[1], row[2]],
  );
}

function fitSnapshotRows(rows, maxPayloadChars) {
  if (rows.length === 0) return '';
  const encoded = encodeCompactPayload(JSON.stringify(rows));
  if (encoded.length <= maxPayloadChars) return encoded;

  let low = 1;
  let high = rows.length;
  let best = '';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = encodeCompactPayload(JSON.stringify(rows.slice(0, mid)));
    if (candidate.length <= maxPayloadChars) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

async function fitSnapshotRowsAsync(rows, maxPayloadChars) {
  if (rows.length === 0) return '';
  const encoded = await encodeCompactPayloadAsync(JSON.stringify(rows));
  if (encoded.length <= maxPayloadChars) return encoded;

  let low = 1;
  let high = rows.length;
  let best = '';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = await encodeCompactPayloadAsync(JSON.stringify(rows.slice(0, mid)));
    if (candidate.length <= maxPayloadChars) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function buildSnapshotMapFromRows(parsed) {
  if (!Array.isArray(parsed)) return null;
  const map = {};
  for (const row of parsed) {
    if (Array.isArray(row) && typeof row[0] === 'string' && Number.isFinite(row[1]) && row[1] > 0) {
      const displayName = row[0];
      const login = displayName.toLowerCase();
      map[login] = {
        login,
        displayName,
        amount: Math.round(row[1]),
      };
    }
  }
  return map;
}

export function encodeUrlSnapshotFromParticipants(participants, { maxPayloadChars = 4200 } = {}) {
  return fitSnapshotRows(rowsFromParticipants(participants), maxPayloadChars);
}

export function encodeUrlSnapshotFromParticipantsAsync(participants, { maxPayloadChars = 4200 } = {}) {
  return fitSnapshotRowsAsync(rowsFromParticipants(participants), maxPayloadChars);
}

export function encodeUrlSnapshotEntries(categoryMap, { maxPayloadChars = 4200 } = {}) {
  return fitSnapshotRows(rowsFromCategoryMap(categoryMap), maxPayloadChars);
}

export function encodeUrlSnapshotEntriesAsync(categoryMap, { maxPayloadChars = 4200 } = {}) {
  return fitSnapshotRowsAsync(rowsFromCategoryMap(categoryMap), maxPayloadChars);
}

export function decodeUrlSnapshotEntries(encoded) {
  if (!encoded || typeof encoded !== 'string') return null;
  return buildSnapshotMapFromRows(JSON.parse(decodeCompactPayload(encoded)));
}

export async function decodeUrlSnapshotEntriesAsync(encoded) {
  if (!encoded || typeof encoded !== 'string') return null;
  return buildSnapshotMapFromRows(JSON.parse(await decodeCompactPayloadAsync(encoded)));
}

function packUrlChatMessagesObject(chatMessages) {
  if (!chatMessages || typeof chatMessages !== 'object') return null;
  const payload = {};
  for (const id of ['spinStart', 'spinWinner']) {
    const entry = chatMessages[id];
    if (!entry) continue;
    const enabled = entry.enabled === true;
    const defTpl = CHAT_MESSAGE_DEFS[id].defaultTemplate;
    const customTpl =
      typeof entry.template === 'string' && entry.template.trim() && entry.template !== defTpl
        ? entry.template.trim().slice(0, 300)
        : '';
    if (enabled || customTpl) {
      payload[id] = customTpl ? [enabled ? 1 : 0, customTpl] : [enabled ? 1 : 0];
    }
  }
  return Object.keys(payload).length > 0 ? payload : null;
}

function hydrateUrlChatMessagesObject(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const out = createDefaultChatMessagesConfig();
  for (const id of ['spinStart', 'spinWinner']) {
    const tuple = parsed[id];
    if (!Array.isArray(tuple)) continue;
    out[id].enabled = tuple[0] === 1;
    if (typeof tuple[1] === 'string' && tuple[1].trim()) {
      out[id].template = tuple[1].trim().slice(0, 300);
    }
  }
  return out;
}

/**
 * Encode roulette-relevant chat announcer state (spinStart, spinWinner toggles & templates)
 * for safe transfer in OBS overlay URLs (no auth tokens or secrets).
 */
export function encodeChatMessagesUrlParam(chatMessages) {
  const payload = packUrlChatMessagesObject(chatMessages);
  return payload ? encodeCompactPayload(JSON.stringify(payload)) : '';
}

export async function encodeChatMessagesUrlParamAsync(chatMessages) {
  const payload = packUrlChatMessagesObject(chatMessages);
  return payload ? encodeCompactPayloadAsync(JSON.stringify(payload)) : '';
}

export function decodeChatMessagesUrlParam(encoded) {
  if (!encoded || typeof encoded !== 'string') return null;
  return hydrateUrlChatMessagesObject(JSON.parse(decodeCompactPayload(encoded)));
}

export async function decodeChatMessagesUrlParamAsync(encoded) {
  if (!encoded || typeof encoded !== 'string') return null;
  return hydrateUrlChatMessagesObject(JSON.parse(await decodeCompactPayloadAsync(encoded)));
}

export function applyTrackedAmount(state, { category, login, displayName, amount }) {
  if (!state?.categories?.[category] || !login || !Number.isFinite(amount) || amount <= 0) {
    return false;
  }
  const cleanLogin = login.toLowerCase();
  const bucket = state.categories[category];
  const existing = bucket[cleanLogin];
  if (category === 'command') {
    // Chat command registration records once per user without inflating on repeat !join spam
    bucket[cleanLogin] = {
      login: cleanLogin,
      displayName: displayName || existing?.displayName || cleanLogin,
      amount: 1,
    };
    return true;
  }
  if (existing) {
    existing.amount += Math.round(amount);
    if (displayName && displayName !== cleanLogin) {
      existing.displayName = displayName;
    }
  } else {
    bucket[cleanLogin] = {
      login: cleanLogin,
      displayName: displayName || cleanLogin,
      amount: Math.round(amount),
    };
  }
  return true;
}

export function formatCategoryClipboardList(
  categoryId,
  categoryMapOrState,
  { format = 'amounts' } = {},
) {
  const entries =
    categoryId === 'command' && categoryMapOrState?.categories
      ? getCommandParticipants(categoryMapOrState, {
        weighted: categoryMapOrState.weighted?.command === true,
        includeIneligible: false,
      })
      : getSortedParticipants(categoryMapOrState, { weighted: true });

  if (entries.length === 0) return '';

  if (format === 'names') {
    return entries.map((entry) => entry.displayName).join('\n');
  }

  return entries
    .map((entry) => {
      const value = categoryId === 'command' ? entry.watchSeconds : entry.amount;
      return `${entry.displayName}: ${formatCategoryAmount(categoryId, value)}`;
    })
    .join('\n');
}
