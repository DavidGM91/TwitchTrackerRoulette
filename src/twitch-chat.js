import { decodeCompactPayload, encodeCompactPayload } from './compression.js';
import {
  CHAT_MESSAGE_DEFS,
  CHAT_MESSAGE_IDS,
  createDefaultChatMessagesConfig,
  normalizeChannelName,
} from './cookie-store.js';

export { CHAT_MESSAGE_DEFS, CHAT_MESSAGE_IDS, createDefaultChatMessagesConfig };

export const DEFAULT_TWITCH_CLIENT_ID = '4jx9orp98xetjschf3s9gumy4e415f';

export const TWITCH_AUTH_STORAGE_KEY = 'ttr_twitch_auth_v1';
export const TWITCH_PKCE_TEMP_KEY = 'ttr_twitch_pkce_pending_v1';
export const TWITCH_CLIENT_ID_STORAGE_KEY = 'ttr_twitch_client_id_v1';

export const TWITCH_AUTHORIZE_URL = 'https://id.twitch.tv/oauth2/authorize';
export const TWITCH_TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
export const TWITCH_VALIDATE_URL = 'https://id.twitch.tv/oauth2/validate';
export const TWITCH_REVOKE_URL = 'https://id.twitch.tv/oauth2/revoke';
export const TWITCH_HELIX_USERS_URL = 'https://api.twitch.tv/helix/users';
export const TWITCH_HELIX_CHAT_URL = 'https://api.twitch.tv/helix/chat/messages';

export function sanitizeChatText(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim();
}

export function formatChatTemplate(template, vars = {}) {
  const base = typeof template === 'string' && template.trim() ? template : '';
  if (!base) return '';
  const replaced = base.replace(/\{([a-z0-9_]+)\}/gi, (match, key) => {
    const lower = key.toLowerCase();
    if (Object.hasOwn(vars, lower) && vars[lower] !== undefined && vars[lower] !== null) {
      return sanitizeChatText(String(vars[lower]));
    }
    return match;
  });
  return sanitizeChatText(replaced).slice(0, 500);
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generatePkceVerifier() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function createPkceChallenge(verifier) {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToBase64Url(new Uint8Array(digest));
}

export function getCleanRedirectUri(loc = typeof location !== 'undefined' ? location : null) {
  if (!loc) return '';
  // Normalize /repo/index.html?foo#bar -> /repo/ so redirect_uri always matches the canonical directory URL
  return new URL('./', loc.href).toString();
}

export function getEffectiveClientId(
  customClientId = '',
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
) {
  const explicit = typeof customClientId === 'string' ? customClientId.trim() : '';
  if (explicit) return explicit;
  return loadStoredClientId(storage) || DEFAULT_TWITCH_CLIENT_ID;
}

export function loadStoredClientId(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return '';
  try {
    return (storage.getItem(TWITCH_CLIENT_ID_STORAGE_KEY) || '').trim();
  } catch {
    return '';
  }
}

export function saveStoredClientId(
  clientId,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
) {
  if (!storage) return;
  try {
    const clean = (clientId || '').trim();
    if (clean) storage.setItem(TWITCH_CLIENT_ID_STORAGE_KEY, clean);
    else storage.removeItem(TWITCH_CLIENT_ID_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function loadStoredAuth(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(TWITCH_AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.accessToken !== 'string' || !parsed.accessToken) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveStoredAuth(
  auth,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
) {
  if (!storage) return;
  try {
    if (!auth) {
      storage.removeItem(TWITCH_AUTH_STORAGE_KEY);
    } else {
      storage.setItem(TWITCH_AUTH_STORAGE_KEY, JSON.stringify(auth));
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Encode/decode Twitch chat auth for opt-in URL #hash transfer (never sent to servers).
 */
export function encodeAuthHashParam(auth) {
  if (!auth?.accessToken || !auth?.clientId || !auth?.userId) return '';
  return encodeCompactPayload(
    JSON.stringify({
      c: auth.clientId,
      a: auth.accessToken,
      ...(auth.refreshToken ? { r: auth.refreshToken } : {}),
      u: String(auth.userId),
      l: String(auth.login || '').toLowerCase(),
      e: Number(auth.expiresAt) || 0,
    }),
  );
}

export function decodeAuthHashParam(encoded) {
  if (!encoded || typeof encoded !== 'string') return null;
  try {
    const parsed = JSON.parse(decodeCompactPayload(encoded));
    if (!parsed || typeof parsed.a !== 'string' || !parsed.a || typeof parsed.c !== 'string' || !parsed.c || !parsed.u) {
      return null;
    }
    return {
      clientId: parsed.c,
      accessToken: parsed.a,
      refreshToken: typeof parsed.r === 'string' ? parsed.r : '',
      userId: String(parsed.u),
      login: typeof parsed.l === 'string' ? parsed.l.toLowerCase() : '',
      scopes: ['user:write:chat'],
      expiresAt: Number(parsed.e) || 0,
    };
  } catch {
    return null;
  }
}

export async function validateTwitchToken(accessToken, fetchFn = fetch) {
  const resp = await fetchFn(TWITCH_VALIDATE_URL, {
    headers: { Authorization: `OAuth ${accessToken}` },
  });
  if (!resp.ok) {
    throw new Error(`Token validation failed (${resp.status})`);
  }
  return resp.json();
}

export async function beginTwitchPkceLogin({
  clientId = '',
  redirectUri = getCleanRedirectUri(),
  session = typeof sessionStorage !== 'undefined' ? sessionStorage : null,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
} = {}) {
  const explicitCustom = typeof clientId === 'string' ? clientId.trim() : '';
  if (explicitCustom) {
    saveStoredClientId(explicitCustom, storage);
  }
  const cleanClientId = getEffectiveClientId(explicitCustom, storage);
  if (!cleanClientId) {
    throw new Error('Twitch Public App Client ID is required.');
  }
  if (!session) {
    throw new Error('sessionStorage is required for OAuth PKCE state.');
  }
  const verifier = generatePkceVerifier();
  const challenge = await createPkceChallenge(verifier);
  const oauthState = generatePkceVerifier();

  session.setItem(
    TWITCH_PKCE_TEMP_KEY,
    JSON.stringify({
      clientId: cleanClientId,
      redirectUri,
      verifier,
      state: oauthState,
      createdAt: Date.now(),
    }),
  );

  const authUrl = new URL(TWITCH_AUTHORIZE_URL);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', cleanClientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', 'user:write:chat');
  authUrl.searchParams.set('state', oauthState);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  window.location.assign(authUrl.toString());
}

/**
 * Complete PKCE authorization code exchange on redirect back from Twitch,
 * or accept an explicit token validation when returning with hash/code.
 */
export async function completeTwitchAuthRedirect({
  loc = typeof location !== 'undefined' ? location : null,
  session = typeof sessionStorage !== 'undefined' ? sessionStorage : null,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  fetchFn = fetch,
} = {}) {
  if (!loc) return null;
  const url = new URL(loc.href);
  const errorParam = url.searchParams.get('error');
  const errorDesc = url.searchParams.get('error_description');
  const code = url.searchParams.get('code');
  const returnedState = url.searchParams.get('state');

  if (errorParam) {
    url.searchParams.delete('error');
    url.searchParams.delete('error_description');
    url.searchParams.delete('state');
    history.replaceState(null, '', url.toString());
    throw new Error(errorDesc || errorParam);
  }

  if (!code) return null;

  let pending = null;
  try {
    pending = JSON.parse(session?.getItem(TWITCH_PKCE_TEMP_KEY) || 'null');
  } catch {
    pending = null;
  }
  session?.removeItem(TWITCH_PKCE_TEMP_KEY);

  url.searchParams.delete('code');
  url.searchParams.delete('scope');
  url.searchParams.delete('state');
  history.replaceState(null, '', url.toString());

  if (!pending || !pending.verifier || !pending.clientId || pending.state !== returnedState) {
    throw new Error('OAuth state mismatch or session expired. Please sign in again.');
  }

  const body = new URLSearchParams({
    client_id: pending.clientId,
    code,
    code_verifier: pending.verifier,
    grant_type: 'authorization_code',
    redirect_uri: pending.redirectUri,
  });

  const tokenResp = await fetchFn(TWITCH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const tokenJson = await tokenResp.json();
  if (!tokenResp.ok || !tokenJson.access_token) {
    throw new Error(tokenJson.message || `Token exchange failed (${tokenResp.status})`);
  }

  const info = await validateTwitchToken(tokenJson.access_token, fetchFn);
  const auth = {
    clientId: pending.clientId,
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token || '',
    userId: String(info.user_id || ''),
    login: String(info.login || '').toLowerCase(),
    scopes: Array.isArray(info.scopes) ? info.scopes : [],
    expiresAt: Date.now() + (Number(tokenJson.expires_in) || Number(info.expires_in) || 3600) * 1000,
  };
  saveStoredAuth(auth, storage);
  return auth;
}

export async function refreshTwitchAuth(
  auth,
  { storage = typeof localStorage !== 'undefined' ? localStorage : null, fetchFn = fetch } = {},
) {
  if (!auth?.refreshToken || !auth?.clientId) {
    throw new Error('No refresh token available; please sign in again.');
  }
  const body = new URLSearchParams({
    client_id: auth.clientId,
    grant_type: 'refresh_token',
    refresh_token: auth.refreshToken,
  });
  const resp = await fetchFn(TWITCH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await resp.json();
  if (!resp.ok || !json.access_token) {
    saveStoredAuth(null, storage);
    throw new Error(json.message || 'Session expired; please sign in again.');
  }
  const info = await validateTwitchToken(json.access_token, fetchFn);
  const next = {
    clientId: auth.clientId,
    accessToken: json.access_token,
    refreshToken: json.refresh_token || auth.refreshToken,
    userId: String(info.user_id || auth.userId || ''),
    login: String(info.login || auth.login || '').toLowerCase(),
    scopes: Array.isArray(info.scopes) ? info.scopes : auth.scopes,
    expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000,
  };
  saveStoredAuth(next, storage);
  return next;
}

export async function signOutTwitchAuth({
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  fetchFn = fetch,
} = {}) {
  const auth = loadStoredAuth(storage);
  saveStoredAuth(null, storage);
  if (!auth?.clientId) return;
  const tokens = [...new Set([auth.refreshToken, auth.accessToken].filter(Boolean))];
  await Promise.allSettled(
    tokens.map((token) =>
      fetchFn(TWITCH_REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: auth.clientId,
          token,
        }),
      }),
    ),
  );
}

/**
 * Rate-limited Helix chat message sender (POST /helix/chat/messages)
 * with broadcaster_id lookup and per-message optional enable checks.
 */
export class TwitchChatAnnouncer {
  constructor({
    fetchFn = typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null,
    storage = typeof localStorage !== 'undefined' ? localStorage : null,
    onStatus = () => {},
    minIntervalMs = 1200,
  } = {}) {
    this.fetchFn = fetchFn;
    this.storage = storage;
    this.onStatus = onStatus;
    this.minIntervalMs = minIntervalMs;

    this.auth = loadStoredAuth(storage);
    this.broadcasterIds = new Map();
    this.queue = [];
    this.draining = false;
    this.lastSentAt = 0;
    this.cooldowns = new Map();
    this.pendingCooldownKeys = new Set();
  }

  reloadAuth() {
    this.auth = loadStoredAuth(this.storage);
    return this.auth;
  }

  setAuth(auth) {
    this.auth = auth;
    saveStoredAuth(auth, this.storage);
  }

  isSignedIn() {
    return Boolean(this.auth?.accessToken && this.auth?.clientId && this.auth?.userId);
  }

  rememberRoomId(channel, roomId) {
    const clean = normalizeChannelName(channel);
    if (clean && roomId) {
      this.broadcasterIds.set(clean, String(roomId));
    }
  }

  async ensureValidAuth() {
    if (!this.auth?.accessToken) {
      this.reloadAuth();
    }
    if (!this.isSignedIn()) {
      return null;
    }
    if (this.auth.expiresAt && Date.now() > this.auth.expiresAt - 60_000) {
      if (this.auth.refreshToken) {
        this.auth = await refreshTwitchAuth(this.auth, {
          storage: this.storage,
          fetchFn: this.fetchFn,
        });
      }
    }
    return this.auth;
  }

  async resolveBroadcasterId(channel) {
    const clean = normalizeChannelName(channel);
    if (!clean) return '';
    if (this.broadcasterIds.has(clean)) {
      return this.broadcasterIds.get(clean);
    }
    const auth = await this.ensureValidAuth();
    if (!auth || !this.fetchFn) return '';

    const url = new URL(TWITCH_HELIX_USERS_URL);
    url.searchParams.set('login', clean);
    const resp = await this.fetchFn(url.toString(), {
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'Client-Id': auth.clientId,
      },
    });
    if (!resp.ok) {
      throw new Error(`Failed to resolve broadcaster ID for #${clean} (${resp.status})`);
    }
    const json = await resp.json();
    const id = json?.data?.[0]?.id ? String(json.data[0].id) : '';
    if (id) {
      this.broadcasterIds.set(clean, id);
    }
    return id;
  }

  /**
   * Queue an optional chat message if that message type is enabled by the streamer.
   */
  enqueueOptional({
    channel,
    messageId,
    chatMessagesConfig,
    vars = {},
    cooldownKey = '',
    cooldownMs = 0,
  }) {
    const rule = chatMessagesConfig?.[messageId];
    if (!rule?.enabled) return false;
    if (!this.isSignedIn()) return false;

    const cleanChannel = normalizeChannelName(channel);
    if (!cleanChannel) return false;

    if (cooldownKey && cooldownMs > 0) {
      if (this.pendingCooldownKeys.has(cooldownKey)) return false;
      const now = Date.now();
      const until = this.cooldowns.get(cooldownKey) || 0;
      if (now < until) return false;
    }

    const template = rule.template || CHAT_MESSAGE_DEFS[messageId]?.defaultTemplate || '';
    const message = formatChatTemplate(template, vars);
    if (!message) return false;

    if (this.queue.length >= 12) {
      const dropped = this.queue.shift();
      if (dropped?.cooldownKey) {
        this.pendingCooldownKeys.delete(dropped.cooldownKey);
      }
    }
    if (cooldownKey && cooldownMs > 0) {
      this.pendingCooldownKeys.add(cooldownKey);
    }
    this.queue.push({ channel: cleanChannel, message, cooldownKey, cooldownMs });
    void this.#drainQueue();
    return true;
  }

  clearCooldowns(prefix = '') {
    if (!prefix) {
      this.cooldowns.clear();
      this.pendingCooldownKeys.clear();
      return;
    }
    for (const key of this.cooldowns.keys()) {
      if (key.startsWith(prefix)) {
        this.cooldowns.delete(key);
      }
    }
    for (const key of this.pendingCooldownKeys) {
      if (key.startsWith(prefix)) {
        this.pendingCooldownKeys.delete(key);
      }
    }
  }

  async sendImmediate(channel, rawMessage) {
    const message = sanitizeChatText(rawMessage).slice(0, 500);
    if (!message) throw new Error('Message cannot be empty.');
    const auth = await this.ensureValidAuth();
    if (!auth) throw new Error('Sign in with Twitch first to send chat messages.');

    const broadcasterId = await this.resolveBroadcasterId(channel);
    if (!broadcasterId) {
      throw new Error('Connect to a Twitch channel first so its broadcaster ID is known.');
    }

    const resp = await this.fetchFn(TWITCH_HELIX_CHAT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'Client-Id': auth.clientId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        broadcaster_id: broadcasterId,
        sender_id: auth.userId,
        message,
      }),
    });

    if (resp.status === 401 && auth.refreshToken) {
      this.auth = await refreshTwitchAuth(auth, {
        storage: this.storage,
        fetchFn: this.fetchFn,
      });
      return this.sendImmediate(channel, rawMessage);
    }

    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(json.message || `Twitch rejected chat message (${resp.status})`);
    }
    const result = json?.data?.[0];
    if (result && result.is_sent === false) {
      throw new Error(result.drop_reason?.message || 'Chat message was dropped by channel rules.');
    }
    this.lastSentAt = Date.now();
    this.onStatus({ ok: true, message: `Sent to #${normalizeChannelName(channel)}` });
    return result;
  }

  async #drainQueue() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const elapsed = Date.now() - this.lastSentAt;
        if (elapsed < this.minIntervalMs) {
          await new Promise((r) => setTimeout(r, this.minIntervalMs - elapsed));
        }
        const item = this.queue.shift();
        if (!item) continue;
        try {
          if (item.cooldownKey && item.cooldownMs > 0) {
            const until = this.cooldowns.get(item.cooldownKey) || 0;
            if (Date.now() < until) continue;
          }
          await this.sendImmediate(item.channel, item.message);
          if (item.cooldownKey && item.cooldownMs > 0) {
            this.cooldowns.set(item.cooldownKey, Date.now() + item.cooldownMs);
          }
        } catch (err) {
          this.onStatus({ ok: false, message: err.message });
        } finally {
          if (item.cooldownKey) {
            this.pendingCooldownKeys.delete(item.cooldownKey);
          }
        }
      }
    } finally {
      this.draining = false;
    }
  }
}

/**
 * Determine which optional Twitch chat reply applies for a tracked chat command event.
 */
export function resolveCommandChatReply({
  login,
  displayName,
  commandTrigger = '!join',
  watchSeconds = 0,
  minWatchMinutes = 0,
  alreadyOnList = false,
}) {
  const cleanLogin = normalizeChannelName(login);
  const numericWatchSec = Math.max(0, Number(watchSeconds) || 0);
  const watchedMin = Math.floor(numericWatchSec / 60);
  const minWatch = Math.max(0, Number(minWatchMinutes) || 0);
  const eligible = numericWatchSec >= minWatch * 60;
  const command = commandTrigger || '!join';
  const vars = {
    user: displayName || cleanLogin,
    command,
    watched: watchedMin,
    min_watch: minWatch,
    category: 'Chat Command',
  };

  if (!eligible) {
    return {
      eligible: false,
      markJoined: false,
      messageId: 'commandBelowMin',
      cooldownKey: `below:${cleanLogin}`,
      cooldownMs: 10_000,
      vars,
    };
  }
  if (alreadyOnList) {
    return {
      eligible: true,
      markJoined: false,
      messageId: 'commandAlreadyJoined',
      cooldownKey: `already:${cleanLogin}`,
      cooldownMs: 10_000,
      vars,
    };
  }
  return {
    eligible: true,
    markJoined: true,
    messageId: 'commandJoined',
    cooldownKey: '',
    cooldownMs: 0,
    vars,
  };
}
