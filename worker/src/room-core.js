export const VALID_CATEGORIES = Object.freeze(['subs', 'bits', 'chat', 'viewtime', 'command']);
export const MAX_BATCH_DELTAS = 50;
export const MAX_EVENTS_LOG = 150;
export const MAX_PARTICIPANTS_PER_CATEGORY = 5000;

const encoder = new TextEncoder();

export function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generateSecretToken(byteLength = 24) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function sha256Bytes(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value || '')));
  return new Uint8Array(digest);
}

export async function hashSecretToken(token) {
  return toBase64Url(await sha256Bytes(token));
}

export async function timingSafeTokenMatchesHash(candidateToken, expectedHashBase64Url) {
  if (typeof candidateToken !== 'string' || !candidateToken || typeof expectedHashBase64Url !== 'string' || !expectedHashBase64Url) {
    return false;
  }
  const actualHash = await hashSecretToken(candidateToken);
  const a = encoder.encode(actualHash);
  const b = encoder.encode(expectedHashBase64Url);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function sanitizeRoomChannel(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/^@/, '').toLowerCase();
  return /^[a-z0-9_]{1,25}$/.test(trimmed) ? trimmed : '';
}

export function sanitizeParticipantLogin(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().slice(0, 64);
}

export function sanitizeRoomSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const defWeighted = { subs: true, bits: true, chat: true, viewtime: true, command: false };
  const rawWeighted = input.weighted && typeof input.weighted === 'object' ? input.weighted : {};
  const rawMsgs = input.chatMessages && typeof input.chatMessages === 'object' ? input.chatMessages : {};
  const cleanMsgs = {};

  for (const [id, entry] of Object.entries(rawMsgs)) {
    if (typeof id !== 'string' || id.length > 40 || !entry || typeof entry !== 'object') continue;
    cleanMsgs[id] = {
      enabled: entry.enabled === true,
      ...(typeof entry.template === 'string' && entry.template.trim()
        ? { template: entry.template.trim().slice(0, 300) }
        : {}),
    };
  }

  return {
    channel: sanitizeRoomChannel(input.channel || ''),
    theme: input.theme === 'dark' || input.theme === 'light' ? input.theme : 'auto',
    sound: input.sound !== false,
    includeAnonymous: input.includeAnonymous === true,
    ignoredUsers: Array.isArray(input.ignoredUsers)
      ? input.ignoredUsers.map(sanitizeRoomChannel).filter(Boolean).slice(0, 50)
      : [],
    commandEnabled: input.commandEnabled !== false,
    commandTrigger:
      typeof input.commandTrigger === 'string' && input.commandTrigger.trim()
        ? input.commandTrigger.trim().slice(0, 25).toLowerCase()
        : '!join',
    commandMinWatchMinutes: Math.max(0, Math.round(Number(input.commandMinWatchMinutes) || 0)),
    commandHideIneligible: input.commandHideIneligible !== false,
    chatMessages: cleanMsgs,
    weighted: {
      subs: rawWeighted.subs !== false,
      bits: rawWeighted.bits !== false,
      chat: rawWeighted.chat !== false,
      viewtime: rawWeighted.viewtime !== false,
      command: rawWeighted.command === true,
    },
  };
}

export function sanitizeRollVars(rawVars) {
  const out = {};
  if (!rawVars || typeof rawVars !== 'object') return out;
  const allowed = ['category', 'winner', 'user', 'amount', 'chance', 'count', 'mode', 'command', 'min_watch', 'watched'];
  for (const key of allowed) {
    if (Object.hasOwn(rawVars, key) && rawVars[key] !== undefined && rawVars[key] !== null) {
      out[key] = String(rawVars[key]).replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
    }
  }
  return out;
}

export function resolveCorsOrigin(request, env = {}) {
  const origin = request.headers.get('Origin') || '';
  if (!origin) return null;
  const primary = (env.ALLOWED_ORIGIN || 'https://davidgm91.github.io').trim();
  if (origin === primary) return origin;
  if (env.ALLOW_LOCAL_ORIGIN === '1') {
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
      return origin;
    }
  }
  return null;
}

/**
 * Pure SQLite-backed room state manager shared by Durable Object runtime and Node tests.
 */
export class RoomCore {
  constructor(sqlStorage, runTransactionSync) {
    this.sql = sqlStorage;
    this.transactionSync = runTransactionSync;
  }

  initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        room_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        write_key_hash TEXT NOT NULL,
        read_key_hash TEXT NOT NULL,
        settings_json TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS participants (
        category TEXT NOT NULL,
        login TEXT NOT NULL,
        display_name TEXT NOT NULL,
        amount INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (category, login)
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS events_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        display_name TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
  }

  getMeta() {
    const rows = this.sql
      .exec('SELECT room_id, channel, write_key_hash, read_key_hash, settings_json, version, updated_at FROM room_meta WHERE id = 1')
      .toArray();
    return rows[0] || null;
  }

  initRoom({ roomId, writeKeyHash, readKeyHash, settings = {}, now = Date.now() }) {
    if (this.getMeta()) {
      throw new Error('Room already initialized');
    }
    const cleanSettings = sanitizeRoomSettings(settings);
    this.sql.exec(
      `INSERT INTO room_meta (id, room_id, channel, write_key_hash, read_key_hash, settings_json, version, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, 1, ?)`,
      roomId,
      cleanSettings.channel,
      writeKeyHash,
      readKeyHash,
      JSON.stringify(cleanSettings),
      now,
    );
    return this.getSnapshot();
  }

  async authorize(candidateKey) {
    const meta = this.getMeta();
    if (!meta) return null;
    if (await timingSafeTokenMatchesHash(candidateKey, meta.write_key_hash)) {
      return 'writer';
    }
    if (await timingSafeTokenMatchesHash(candidateKey, meta.read_key_hash)) {
      return 'reader';
    }
    return null;
  }

  rotateReadKey(newReadKeyHash, now = Date.now()) {
    const meta = this.getMeta();
    if (!meta) throw new Error('Room not initialized');
    const nextVersion = Number(meta.version || 1) + 1;
    this.sql.exec(
      'UPDATE room_meta SET read_key_hash = ?, version = ?, updated_at = ? WHERE id = 1',
      newReadKeyHash,
      nextVersion,
      now,
    );
    return { version: nextVersion, updatedAt: now };
  }

  getSnapshot() {
    const meta = this.getMeta();
    if (!meta) return null;

    const categories = { subs: {}, bits: {}, chat: {}, viewtime: {}, command: {} };
    const rows = this.sql
      .exec('SELECT category, login, display_name, amount FROM participants')
      .toArray();
    for (const row of rows) {
      if (!categories[row.category]) continue;
      categories[row.category][row.login] = {
        login: row.login,
        displayName: row.display_name,
        amount: Number(row.amount) || 0,
      };
    }

    const eventRows = this.sql
      .exec('SELECT category, display_name, detail, created_at FROM events_log ORDER BY id DESC LIMIT 40')
      .toArray();

    return {
      roomId: meta.room_id,
      channel: meta.channel,
      version: Number(meta.version) || 1,
      updatedAt: Number(meta.updated_at) || 0,
      settings: sanitizeRoomSettings(JSON.parse(meta.settings_json || '{}')),
      categories,
      events: eventRows.map((e) => ({
        category: e.category,
        displayName: e.display_name,
        detail: e.detail,
        at: Number(e.created_at) || 0,
      })),
    };
  }

  importState(payload, now = Date.now()) {
    const meta = this.getMeta();
    if (!meta) throw new Error('Room not initialized');

    const cleanSettings = sanitizeRoomSettings(payload?.settings || payload);
    const rawCats = payload?.categories && typeof payload.categories === 'object' ? payload.categories : {};
    const nextVersion = Number(meta.version || 1) + 1;

    this.transactionSync(() => {
      this.sql.exec('DELETE FROM participants');
      for (const catId of VALID_CATEGORIES) {
        const bucket = rawCats[catId];
        if (!bucket || typeof bucket !== 'object') continue;
        let inserted = 0;
        for (const [k, entry] of Object.entries(bucket)) {
          if (inserted >= MAX_PARTICIPANTS_PER_CATEGORY) break;
          const login = sanitizeParticipantLogin(entry?.login || k);
          const rawAmt = Math.round(Number(entry?.amount) || 0);
          const amount = catId === 'command' ? (rawAmt > 0 ? 1 : 0) : rawAmt;
          if (!login || amount <= 0) continue;
          const displayName = String(entry?.displayName || login).trim().slice(0, 64) || login;
          this.sql.exec(
            `INSERT INTO participants (category, login, display_name, amount, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
            catId,
            login,
            displayName,
            amount,
            now,
          );
          inserted += 1;
        }
      }

      this.sql.exec(
        'UPDATE room_meta SET channel = ?, settings_json = ?, version = ?, updated_at = ? WHERE id = 1',
        cleanSettings.channel || meta.channel,
        JSON.stringify({ ...cleanSettings, channel: cleanSettings.channel || meta.channel }),
        nextVersion,
        now,
      );
    });

    return this.getSnapshot();
  }

  applyDeltas(ops = [], events = [], now = Date.now()) {
    const meta = this.getMeta();
    if (!meta) throw new Error('Room not initialized');
    if (!Array.isArray(ops)) throw new Error('ops must be an array');
    if (ops.length > MAX_BATCH_DELTAS) throw new Error('Too many delta operations in batch');

    const appliedOps = [];
    const appliedEvents = [];
    const nextVersion = Number(meta.version || 1) + 1;

    this.transactionSync(() => {
      for (const op of ops) {
        if (!op || typeof op !== 'object' || !VALID_CATEGORIES.includes(op.category)) continue;
        const login = sanitizeParticipantLogin(op.login);
        if (!login) continue;
        const mode = op.mode === 'remove' || op.mode === 'set' ? op.mode : 'add';

        if (mode === 'remove') {
          this.sql.exec('DELETE FROM participants WHERE category = ? AND login = ?', op.category, login);
          appliedOps.push({ category: op.category, login, mode: 'remove' });
          continue;
        }

        const amount = Math.round(Number(op.amount) || 0);
        if (!Number.isFinite(amount) || amount <= 0) continue;
        const displayName = String(op.displayName || login).trim().slice(0, 64) || login;
        const effectiveAmount = op.category === 'command' ? 1 : amount;

        if (mode === 'set' || op.category === 'command') {
          this.sql.exec(
            `INSERT INTO participants (category, login, display_name, amount, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(category, login) DO UPDATE SET
               display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE participants.display_name END,
               amount = excluded.amount,
               updated_at = excluded.updated_at`,
            op.category,
            login,
            displayName,
            effectiveAmount,
            now,
          );
          appliedOps.push({ category: op.category, login, displayName, mode: 'set', amount: effectiveAmount });
        } else {
          this.sql.exec(
            `INSERT INTO participants (category, login, display_name, amount, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(category, login) DO UPDATE SET
               display_name = CASE WHEN excluded.display_name != '' AND excluded.display_name != excluded.login THEN excluded.display_name ELSE participants.display_name END,
               amount = participants.amount + excluded.amount,
               updated_at = excluded.updated_at`,
            op.category,
            login,
            displayName,
            effectiveAmount,
            now,
          );
          appliedOps.push({ category: op.category, login, displayName, mode: 'add', amount: effectiveAmount });
        }
      }

      if (Array.isArray(events)) {
        for (const evt of events.slice(0, 25)) {
          if (!evt || typeof evt !== 'object' || !VALID_CATEGORIES.includes(evt.category)) continue;
          const displayName = String(evt.displayName || '').trim().slice(0, 64);
          const detail = String(evt.detail || '').trim().slice(0, 140);
          if (!displayName || !detail) continue;
          const createdAt = Number.isFinite(Number(evt.at)) ? Math.round(Number(evt.at)) : now;
          this.sql.exec(
            'INSERT INTO events_log (category, display_name, detail, created_at) VALUES (?, ?, ?, ?)',
            evt.category,
            displayName,
            detail,
            createdAt,
          );
          appliedEvents.push({ category: evt.category, displayName, detail, at: createdAt });
        }

        // Trim events_log to bounded history
        this.sql.exec(
          `DELETE FROM events_log WHERE id NOT IN (SELECT id FROM events_log ORDER BY id DESC LIMIT ?)`,
          MAX_EVENTS_LOG,
        );
      }

      this.sql.exec('UPDATE room_meta SET version = ?, updated_at = ? WHERE id = 1', nextVersion, now);
    });

    return { version: nextVersion, updatedAt: now, appliedOps, appliedEvents };
  }

  updateSettings(partialSettings, now = Date.now()) {
    const meta = this.getMeta();
    if (!meta) throw new Error('Room not initialized');
    const prev = sanitizeRoomSettings(JSON.parse(meta.settings_json || '{}'));
    const next = sanitizeRoomSettings({ ...prev, ...partialSettings });
    const nextVersion = Number(meta.version || 1) + 1;
    this.sql.exec(
      'UPDATE room_meta SET channel = ?, settings_json = ?, version = ?, updated_at = ? WHERE id = 1',
      next.channel,
      JSON.stringify(next),
      nextVersion,
      now,
    );
    return { version: nextVersion, updatedAt: now, settings: next };
  }

  resetCategory(target, now = Date.now()) {
    const meta = this.getMeta();
    if (!meta) throw new Error('Room not initialized');
    if (target !== 'all' && !VALID_CATEGORIES.includes(target)) {
      throw new Error('Invalid reset target');
    }
    const nextVersion = Number(meta.version || 1) + 1;
    this.transactionSync(() => {
      if (target === 'all') {
        this.sql.exec('DELETE FROM participants');
        this.sql.exec('DELETE FROM events_log');
      } else {
        this.sql.exec('DELETE FROM participants WHERE category = ?', target);
        this.sql.exec('DELETE FROM events_log WHERE category = ?', target);
      }
      this.sql.exec('UPDATE room_meta SET version = ?, updated_at = ? WHERE id = 1', nextVersion, now);
    });
    return this.getSnapshot();
  }
}
