import { normalizeChannelName, normalizeCommandTrigger } from './cookie-store.js';

export const TWITCH_IRC_WS_URL = 'wss://irc-ws.chat.twitch.tv:443';

const ANON_JUSTINFAN_RE = /^justinfan\d+$/i;
const ACTIVITY_EXPIRY_MS = 10 * 60_000;

const TAG_UNESCAPE_MAP = {
  ':': ';',
  s: ' ',
  '\\': '\\',
  r: '\r',
  n: '\n',
};

export function isAnonymousTwitchNick(login) {
  return typeof login === 'string' && ANON_JUSTINFAN_RE.test(login.trim());
}

export function unescapeIrcTagValue(value) {
  if (!value) return '';
  return value.replace(/\\([:s\\rn])/g, (_, ch) => TAG_UNESCAPE_MAP[ch] ?? ch);
}

export function extractLoginFromPrefix(prefix) {
  if (!prefix) return '';
  const bangIdx = prefix.indexOf('!');
  if (bangIdx > 0) {
    return prefix.slice(0, bangIdx).toLowerCase();
  }
  return '';
}

/**
 * Parse a single IRCv3 line into { raw, tags, prefix, prefixLogin, command, params, trailing }.
 */
export function parseIrcLine(rawLine) {
  if (typeof rawLine !== 'string') return null;
  const line = rawLine.replace(/\r?\n$/, '');
  if (!line) return null;

  let idx = 0;
  const tags = {};

  if (line[0] === '@') {
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx === -1) return null;
    const rawTags = line.slice(1, spaceIdx);
    for (const pair of rawTags.split(';')) {
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) {
        tags[pair] = '';
      } else {
        const key = pair.slice(0, eqIdx);
        const val = pair.slice(eqIdx + 1);
        tags[key] = unescapeIrcTagValue(val);
      }
    }
    idx = spaceIdx + 1;
    while (line[idx] === ' ') idx += 1;
  }

  let prefix = '';
  if (line[idx] === ':') {
    const spaceIdx = line.indexOf(' ', idx);
    if (spaceIdx === -1) return null;
    prefix = line.slice(idx + 1, spaceIdx);
    idx = spaceIdx + 1;
    while (line[idx] === ' ') idx += 1;
  }

  let trailing = '';
  const trailingMarker = line.indexOf(' :', idx);
  let mainPart;
  if (trailingMarker !== -1) {
    mainPart = line.slice(idx, trailingMarker);
    trailing = line.slice(trailingMarker + 2);
  } else {
    mainPart = line.slice(idx);
  }

  const parts = mainPart.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;

  const command = parts[0].toUpperCase();
  const params = parts.slice(1);

  return {
    raw: line,
    tags,
    prefix,
    prefixLogin: extractLoginFromPrefix(prefix),
    command,
    params,
    trailing,
  };
}

export function stripCtcpAction(text) {
  if (typeof text !== 'string') return '';
  if (text.startsWith('\x01ACTION ') && text.endsWith('\x01')) {
    return text.slice(8, -1);
  }
  return text;
}

export function parseIrcBadges(badgesTag) {
  const badges = new Map();
  if (typeof badgesTag !== 'string' || !badgesTag) return badges;
  for (const part of badgesTag.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx > 0) {
      badges.set(trimmed.slice(0, slashIdx).toLowerCase(), trimmed.slice(slashIdx + 1));
    } else {
      badges.set(trimmed.toLowerCase(), '1');
    }
  }
  return badges;
}

export function countChatCharacters(text) {
  const cleaned = stripCtcpAction(text).trim();
  if (!cleaned) return 0;
  // Spread iterates Unicode code points so emoji count as 1 character instead of 2 UTF-16 units
  return [...cleaned].length;
}

/**
 * Stateful IRC event extractor that deduplicates community sub-gift bombs
 * and extracts chat, bits, subs, and membership presence signals.
 */
export class TwitchEventTrackerParser {
  constructor() {
    this.pendingOrigins = new Map();
    this.pendingGifterFallbacks = new Map();
  }

  resetDeduplication() {
    this.pendingOrigins.clear();
    this.pendingGifterFallbacks.clear();
  }

  #pruneExpired(now = Date.now()) {
    for (const [key, item] of this.pendingOrigins.entries()) {
      if (item.expiresAt <= now) {
        this.pendingOrigins.delete(key);
      }
    }
    for (const [key, item] of this.pendingGifterFallbacks.entries()) {
      if (item.expiresAt <= now) {
        this.pendingGifterFallbacks.delete(key);
      }
    }
  }

  #consumePendingGift(originId, gifterKey) {
    if (originId && this.pendingOrigins.has(originId)) {
      const entry = this.pendingOrigins.get(originId);
      if (entry.remaining > 0) {
        entry.remaining -= 1;
        if (entry.remaining <= 0) {
          this.pendingOrigins.delete(originId);
        }
        return true;
      }
    }
    if (!originId && gifterKey && this.pendingGifterFallbacks.has(gifterKey)) {
      const entry = this.pendingGifterFallbacks.get(gifterKey);
      if (entry.remaining > 0) {
        entry.remaining -= 1;
        if (entry.remaining <= 0) {
          this.pendingGifterFallbacks.delete(gifterKey);
        }
        return true;
      }
    }
    return false;
  }

  extractPresence(parsed) {
    if (!parsed) return null;
    const { command, prefixLogin, trailing } = parsed;

    if (command === '353') {
      const logins = trailing
        .split(/\s+/)
        .map((token) => token.replace(/^[@+%~&]+/, '').toLowerCase())
        .filter((login) => login && !isAnonymousTwitchNick(login));
      return logins.length > 0 ? { action: 'names', logins } : null;
    }

    if (command === 'JOIN' && prefixLogin && !isAnonymousTwitchNick(prefixLogin)) {
      return { action: 'join', logins: [prefixLogin] };
    }

    if (command === 'PART' && prefixLogin && !isAnonymousTwitchNick(prefixLogin)) {
      return { action: 'part', logins: [prefixLogin] };
    }

    return null;
  }

  extractEvents(parsed, options = {}) {
    const now = typeof options === 'number' ? options : (options.now ?? Date.now());
    const commandEnabled = typeof options === 'object' ? options.commandEnabled !== false : false;
    const commandTrigger =
      typeof options === 'object' ? normalizeCommandTrigger(options.commandTrigger ?? '') : '';
    const includeSubBadges =
      typeof options === 'object' ? options.includeSubBadges !== false : false;

    if (!parsed) return [];
    this.#pruneExpired(now);

    const events = [];
    const { command, tags, prefixLogin, trailing } = parsed;

    if (command === 'PRIVMSG') {
      const login = (tags.login || prefixLogin || '').toLowerCase();
      if (!login) return events;
      const displayName = tags['display-name'] || login;
      const badges = parseIrcBadges(tags.badges);

      // Active Founder ("firsts" emblem) or Subscriber (regular/Prime/gifted) badge detection
      if (includeSubBadges) {
        const isFounder = badges.has('founder');
        const isSubscriber = badges.has('subscriber') || tags.subscriber === '1';
        const hasPrimeBadge = badges.has('premium');
        if (isFounder || isSubscriber) {
          const badgeKind = isFounder
            ? hasPrimeBadge
              ? 'Founder & Prime emblem'
              : 'Founder emblem'
            : hasPrimeBadge
              ? 'Subscriber emblem (Prime)'
              : 'Subscriber emblem';
          events.push({
            category: 'subs',
            login,
            displayName,
            amount: 1,
            isAnonymous: false,
            isBadgeSeed: true,
            detail: badgeKind,
          });
        }
      }

      // Bits / Cheer tracking
      if (tags.bits) {
        const bits = Number.parseInt(tags.bits, 10);
        if (Number.isFinite(bits) && bits > 0) {
          events.push({
            category: 'bits',
            login,
            displayName,
            amount: bits,
            isAnonymous: false,
            detail: `Cheered ${bits.toLocaleString('en-US')} bits`,
          });
        }
      }

      // Chat character count tracking
      const charCount = countChatCharacters(trailing);
      if (charCount > 0) {
        events.push({
          category: 'chat',
          login,
          displayName,
          amount: charCount,
          isAnonymous: false,
          detail: `Chatted ${charCount} ${charCount === 1 ? 'char' : 'chars'}`,
        });
      }

      // Chat command entry tracking (e.g. !join), stripping invisible Twitch/7TV anti-duplicate chars
      if (commandEnabled && commandTrigger) {
        const cleaned = stripCtcpAction(trailing)
          .replace(/[\u200B-\u200D\uFEFF\u034F\u{E0000}-\u{E007F}]/gu, '')
          .trim();
        const firstToken = cleaned.split(/\s+/)[0]?.toLowerCase() || '';
        if (firstToken === commandTrigger) {
          events.push({
            category: 'command',
            login,
            displayName,
            amount: 1,
            isAnonymous: false,
            detail: `Entered via ${commandTrigger}`,
          });
        }
      }

      return events;
    }

    if (command === 'USERNOTICE') {
      const msgId = (tags['msg-id'] || '').toLowerCase();
      const rawLogin = (tags.login || prefixLogin || '').toLowerCase();
      const rawDisplay = tags['display-name'] || rawLogin;

      // Individual subs, resubs, Prime subs, Founder subs, and paid upgrades
      if (
        msgId === 'sub' ||
        msgId === 'resub' ||
        msgId === 'primepaidupgrade' ||
        msgId === 'giftpaidupgrade' ||
        msgId === 'anongiftpaidupgrade'
      ) {
        if (!rawLogin) return events;
        const badges = parseIrcBadges(tags.badges);
        const subPlan = (tags['msg-param-sub-plan'] || '').trim();
        const isPrime = /^prime$/i.test(subPlan) || msgId === 'primepaidupgrade';
        const isFounder = badges.has('founder');
        const qualifiers = [];
        if (isPrime && msgId !== 'primepaidupgrade') qualifiers.push('Prime');
        if (isFounder) qualifiers.push('Founder');
        const suffix = qualifiers.length > 0 ? ` (${qualifiers.join(' · ')})` : '';

        const baseLabel =
          msgId === 'resub'
            ? 'Resubscribed'
            : msgId === 'primepaidupgrade'
              ? 'Upgraded Prime sub'
              : msgId === 'giftpaidupgrade' || msgId === 'anongiftpaidupgrade'
                ? 'Upgraded gift sub'
                : 'Subscribed';
        events.push({
          category: 'subs',
          login: rawLogin,
          displayName: rawDisplay || rawLogin,
          amount: 1,
          isAnonymous: false,
          detail: `${baseLabel}${suffix}`,
        });
        return events;
      }

      // Community mystery gift bomb summary
      if (msgId === 'submysterygift' || msgId === 'anonsubmysterygift') {
        const isAnonymous =
          msgId === 'anonsubmysterygift' || rawLogin === 'ananonymousgifter' || !rawLogin;
        const login = isAnonymous ? 'ananonymousgifter' : rawLogin;
        const displayName = isAnonymous ? 'Anonymous' : rawDisplay || login;
        const count = Math.max(1, Number.parseInt(tags['msg-param-mass-gift-count'] || '1', 10) || 1);
        const originId = tags['msg-param-origin-id'] || '';

        if (originId) {
          this.pendingOrigins.set(originId, {
            remaining: count,
            expiresAt: now + 60_000,
          });
        } else {
          const prev = this.pendingGifterFallbacks.get(login)?.remaining ?? 0;
          this.pendingGifterFallbacks.set(login, {
            remaining: prev + count,
            expiresAt: now + 15_000,
          });
        }

        events.push({
          category: 'subs',
          login,
          displayName,
          amount: count,
          isAnonymous,
          isGift: true,
          detail: `Gifted ${count} community ${count === 1 ? 'sub' : 'subs'}`,
        });
        return events;
      }

      // Single direct gift sub (or child gift notice from a mystery gift bomb)
      if (msgId === 'subgift' || msgId === 'anonsubgift') {
        const isAnonymous =
          msgId === 'anonsubgift' || rawLogin === 'ananonymousgifter' || !rawLogin;
        const login = isAnonymous ? 'ananonymousgifter' : rawLogin;
        const displayName = isAnonymous ? 'Anonymous' : rawDisplay || login;
        const originId = tags['msg-param-origin-id'] || '';

        if (this.#consumePendingGift(originId, login)) {
          return events; // Already credited by parent submysterygift/anonsubmysterygift
        }

        const recipient =
          tags['msg-param-recipient-display-name'] ||
          tags['msg-param-recipient-user-name'] ||
          'viewer';

        events.push({
          category: 'subs',
          login,
          displayName,
          amount: 1,
          isAnonymous,
          isGift: true,
          detail: `Gifted 1 sub to ${recipient}`,
        });
      }
    }

    return events;
  }
}

/**
 * Tracks active viewers in channel chat and accumulates watch time in seconds.
 */
export class ViewerTimeTracker {
  constructor({ onCredit, isIgnored } = {}) {
    this.onCredit = onCredit ?? (() => {});
    this.isIgnored = isIgnored ?? (() => false);
    this.activeViewers = new Map();
    this.hasMembershipFeed = false;
    this.lastTickAt = 0;
  }

  reset() {
    this.activeViewers.clear();
    this.hasMembershipFeed = false;
    this.lastTickAt = 0;
  }

  get activeCount() {
    return this.activeViewers.size;
  }

  applyPresence(presence, now = Date.now()) {
    if (!presence) return;
    if (this.lastTickAt === 0) this.lastTickAt = now;

    if (presence.action === 'names' || presence.action === 'join') {
      this.hasMembershipFeed = true;
      for (const login of presence.logins) {
        if (!login || isAnonymousTwitchNick(login) || this.isIgnored(login)) continue;
        const existing = this.activeViewers.get(login);
        if (existing) {
          existing.source = 'membership';
          existing.lastSeenAt = now;
        } else {
          this.activeViewers.set(login, {
            login,
            displayName: login,
            source: 'membership',
            joinedAt: now,
            lastSeenAt: now,
          });
        }
      }
      return;
    }

    if (presence.action === 'part') {
      this.hasMembershipFeed = true;
      for (const login of presence.logins) {
        const viewer = this.activeViewers.get(login);
        if (!viewer) continue;
        const elapsedSec = Math.max(0, Math.min(120, Math.floor((now - viewer.joinedAt) / 1000)));
        if (elapsedSec > 0 && !this.isIgnored(login)) {
          this.onCredit(viewer.login, viewer.displayName, elapsedSec);
        }
        this.activeViewers.delete(login);
      }
    }
  }

  noteActivity(login, displayName, now = Date.now()) {
    if (!login || isAnonymousTwitchNick(login) || this.isIgnored(login)) return;
    if (this.lastTickAt === 0) this.lastTickAt = now;

    const cleanLogin = login.toLowerCase();
    const existing = this.activeViewers.get(cleanLogin);
    if (existing) {
      if (displayName) existing.displayName = displayName;
      existing.lastSeenAt = now;
    } else {
      this.activeViewers.set(cleanLogin, {
        login: cleanLogin,
        displayName: displayName || cleanLogin,
        source: 'activity',
        joinedAt: now,
        lastSeenAt: now,
      });
    }
  }

  tick(now = Date.now()) {
    if (this.lastTickAt === 0) {
      this.lastTickAt = now;
      return 0;
    }

    const elapsedSec = Math.floor((now - this.lastTickAt) / 1000);
    if (elapsedSec <= 0) return 0;

    // Clamp single tick jump (e.g. tab wake from OS sleep) to 120s
    const creditSec = Math.min(120, elapsedSec);
    this.lastTickAt = now;

    let creditedCount = 0;
    for (const [login, viewer] of this.activeViewers.entries()) {
      if (this.isIgnored(login)) {
        this.activeViewers.delete(login);
        continue;
      }
      if (viewer.source === 'activity' && now - viewer.lastSeenAt > ACTIVITY_EXPIRY_MS) {
        this.activeViewers.delete(login);
        continue;
      }
      viewer.joinedAt = now;
      this.onCredit(viewer.login, viewer.displayName, creditSec);
      creditedCount += 1;
    }

    return creditedCount;
  }
}

/**
 * Anonymous read-only Twitch IRC WebSocket client (wss://irc-ws.chat.twitch.tv:443).
 */
export class TwitchIrcClient {
  constructor({
    onStatus,
    onEvent,
    onPresence,
    onNotice,
    onRoomId,
    getCommandOptions,
    getSubTrackingOptions,
  } = {}) {
    this.onStatus = onStatus ?? (() => {});
    this.onEvent = onEvent ?? (() => {});
    this.onPresence = onPresence ?? (() => {});
    this.onNotice = onNotice ?? (() => {});
    this.onRoomId = onRoomId ?? (() => {});
    this.getCommandOptions =
      getCommandOptions ?? (() => ({ commandEnabled: true, commandTrigger: '!join' }));
    this.getSubTrackingOptions =
      getSubTrackingOptions ?? (() => ({ includeSubBadges: true }));
    this.ws = null;
    this.channel = '';
    this.manualDisconnect = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.joined = false;
    this.parser = new TwitchEventTrackerParser();
  }

  connect(channelName) {
    const clean = normalizeChannelName(channelName);
    if (!clean) {
      this.onStatus({ state: 'error', channel: '', message: 'Enter a valid Twitch channel name.' });
      return false;
    }

    this.#clearReconnectTimer();
    this.manualDisconnect = false;
    this.channel = clean;
    this.joined = false;
    this.parser.resetDeduplication();
    this.#closeSocketOnly();

    this.onStatus({ state: 'connecting', channel: clean, message: `Connecting to #${clean}…` });

    let ws;
    try {
      ws = new WebSocket(TWITCH_IRC_WS_URL);
    } catch (err) {
      this.onStatus({
        state: 'error',
        channel: clean,
        message: `WebSocket unavailable: ${err.message}`,
      });
      return false;
    }

    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      const anonId = 10000 + Math.floor(Math.random() * 89999);
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands twitch.tv/membership');
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK justinfan${anonId}`);
      ws.send(`JOIN #${clean}`);
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      const payload = typeof event.data === 'string' ? event.data : '';
      for (const rawLine of payload.split('\r\n')) {
        if (!rawLine) continue;
        this.#handleLine(rawLine);
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.joined = false;
      if (this.manualDisconnect) {
        this.onStatus({ state: 'disconnected', channel: clean, message: 'Disconnected' });
      } else {
        this.#scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.onNotice({ level: 'error', message: `Connection issue talking to Twitch IRC for #${clean}.` });
    });

    return true;
  }

  disconnect() {
    this.manualDisconnect = true;
    this.#clearReconnectTimer();
    const ch = this.channel;
    this.joined = false;
    this.#closeSocketOnly();
    this.onStatus({ state: 'disconnected', channel: ch, message: 'Disconnected' });
  }

  #closeSocketOnly() {
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client closing');
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  #clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  #scheduleReconnect() {
    this.#clearReconnectTimer();
    const delayMs = Math.min(30_000, 1000 * 2 ** this.reconnectAttempts);
    this.reconnectAttempts += 1;
    const ch = this.channel;
    this.onStatus({
      state: 'reconnecting',
      channel: ch,
      message: `Reconnecting to #${ch} in ${Math.round(delayMs / 1000)}s…`,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualDisconnect && this.channel) {
        this.connect(this.channel);
      }
    }, delayMs);
  }

  #handleLine(rawLine) {
    const parsed = parseIrcLine(rawLine);
    if (!parsed) return;

    if (parsed.command === 'PING') {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(`PONG :${parsed.trailing || 'tmi.twitch.tv'}`);
      }
      return;
    }

    if (parsed.command === 'RECONNECT') {
      this.onNotice({ level: 'info', message: 'Twitch requested a server reconnect; switching servers…' });
      this.#closeSocketOnly();
      return;
    }

    if (parsed.tags?.['room-id']) {
      this.onRoomId(this.channel, parsed.tags['room-id']);
    }

    if (parsed.command === 'ROOMSTATE' || parsed.command === '366') {
      if (!this.joined) {
        this.joined = true;
        this.reconnectAttempts = 0;
        this.onStatus({
          state: 'connected',
          channel: this.channel,
          message: `Live on #${this.channel}`,
        });
      }
      return;
    }

    if (parsed.command === 'NOTICE') {
      const msg = parsed.trailing || 'Twitch notice received';
      this.onNotice({ level: 'warn', message: msg });
      if (/msg_channel_suspended|msg_banned|login authentication failed/i.test(parsed.tags['msg-id'] || msg)) {
        this.manualDisconnect = true;
        this.#closeSocketOnly();
        this.onStatus({ state: 'error', channel: this.channel, message: msg });
      }
      return;
    }

    const presence = this.parser.extractPresence(parsed);
    if (presence) {
      this.onPresence(presence);
      return;
    }

    const cmdOpts = this.getCommandOptions?.() ?? {};
    const subOpts = this.getSubTrackingOptions?.() ?? {};
    const events = this.parser.extractEvents(parsed, {
      commandEnabled: cmdOpts.commandEnabled !== false,
      commandTrigger: cmdOpts.commandTrigger ?? '!join',
      includeSubBadges: subOpts.includeSubBadges !== false,
    });
    for (const evt of events) {
      this.onEvent(evt);
    }
  }
}
