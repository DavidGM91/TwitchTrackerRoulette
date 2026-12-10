import { DurableObject } from 'cloudflare:workers';
import { RoomCore, hashSecretToken, sanitizeRollVars } from './room-core.js';

const MAX_WS_MESSAGE_BYTES = 32_768;

/**
 * Stateful per-room SQLite Durable Object handling live WebSocket sync and OBS chat relays.
 */
export class RoomSessionDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new RoomCore(
      this.ctx.storage.sql,
      (fn) => this.ctx.storage.transactionSync(fn),
    );
    this.lastRollAtByMessage = new Map();

    this.ctx.blockConcurrencyWhile(async () => {
      this.core.initSchema();
    });
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  #getPresenceCounts() {
    let readers = 0;
    let writers = 0;
    for (const sock of this.ctx.getWebSockets()) {
      const att = sock.deserializeAttachment();
      if (att?.role === 'writer') writers += 1;
      else if (att?.role === 'reader') readers += 1;
    }
    return { readers, writers };
  }

  #broadcast(payload, { excludeSocket = null, onlyRole = null } = {}) {
    const encoded = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const sock of this.ctx.getWebSockets()) {
      if (sock === excludeSocket) continue;
      if (onlyRole) {
        const att = sock.deserializeAttachment();
        if (att?.role !== onlyRole) continue;
      }
      try {
        sock.send(encoded);
      } catch {
        // Ignore broken sockets; WebSocket close handler cleans up
      }
    }
  }

  #broadcastPresence() {
    this.#broadcast(
      { type: 'presence', ...this.#getPresenceCounts() },
      { onlyRole: 'writer' },
    );
  }

  async initRoom({ roomId, writeKey, readKey, settings }) {
    const [writeKeyHash, readKeyHash] = await Promise.all([
      hashSecretToken(writeKey),
      hashSecretToken(readKey),
    ]);
    return this.core.initRoom({ roomId, writeKeyHash, readKeyHash, settings });
  }

  async getSnapshotForKey(candidateKey) {
    const role = await this.core.authorize(candidateKey);
    if (!role) return { ok: false, status: 401, error: 'Unauthorized' };
    return {
      ok: true,
      role,
      snapshot: this.core.getSnapshot(),
      presence: this.#getPresenceCounts(),
    };
  }

  async importStateForKey(candidateKey, payload) {
    const role = await this.core.authorize(candidateKey);
    if (role !== 'writer') return { ok: false, status: 403, error: 'Writer key required' };
    const snapshot = this.core.importState(payload);
    this.#broadcast({ type: 'sync_state', state: snapshot });
    return { ok: true, snapshot };
  }

  async rotateReadKeyForKey(candidateKey, newReadKey) {
    const role = await this.core.authorize(candidateKey);
    if (role !== 'writer') return { ok: false, status: 403, error: 'Writer key required' };
    const newReadKeyHash = await hashSecretToken(newReadKey);
    const result = this.core.rotateReadKey(newReadKeyHash);

    for (const sock of this.ctx.getWebSockets()) {
      const att = sock.deserializeAttachment();
      if (att?.role === 'reader') {
        try {
          sock.close(4001, 'OBS read key rotated');
        } catch {
          // Ignore close errors
        }
      }
    }
    this.#broadcastPresence();
    return { ok: true, ...result };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const key = url.searchParams.get('key') || '';
    const role = await this.core.authorize(key);
    if (!role) {
      return new Response('Unauthorized', { status: 401 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role, connectedAt: Date.now() });

    const snapshot = this.core.getSnapshot();
    server.send(
      JSON.stringify({
        type: 'sync_state',
        role,
        state: snapshot,
        presence: this.#getPresenceCounts(),
      }),
    );

    this.#broadcastPresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, rawMessage) {
    if (typeof rawMessage !== 'string') return;
    if (rawMessage === 'ping') {
      ws.send('pong');
      return;
    }
    if (rawMessage.length > MAX_WS_MESSAGE_BYTES) {
      ws.send(JSON.stringify({ type: 'error', error: 'Message too large' }));
      return;
    }

    let msg;
    try {
      msg = JSON.parse(rawMessage);
    } catch {
      ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON' }));
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      return;
    }

    const role = ws.deserializeAttachment()?.role;
    if (!role) {
      ws.close(4001, 'Missing role');
      return;
    }

    try {
      if (msg.type === 'apply_deltas') {
        if (role !== 'writer') {
          ws.send(JSON.stringify({ type: 'error', error: 'Writer permission required' }));
          return;
        }
        const result = this.core.applyDeltas(msg.ops, msg.events);
        if (msg.clientSeq !== undefined) {
          ws.send(JSON.stringify({ type: 'ack', clientSeq: msg.clientSeq, version: result.version }));
        }
        if (result.appliedOps.length > 0 || result.appliedEvents.length > 0) {
          this.#broadcast(
            {
              type: 'deltas_applied',
              version: result.version,
              updatedAt: result.updatedAt,
              ops: result.appliedOps,
              events: result.appliedEvents,
            },
            { excludeSocket: ws },
          );
        }
      } else if (msg.type === 'update_settings') {
        if (role !== 'writer') {
          ws.send(JSON.stringify({ type: 'error', error: 'Writer permission required' }));
          return;
        }
        const res = this.core.updateSettings(msg.settings || {});
        if (msg.clientSeq !== undefined) {
          ws.send(JSON.stringify({ type: 'ack', clientSeq: msg.clientSeq, version: res.version }));
        }
        this.#broadcast(
          { type: 'settings_updated', version: res.version, updatedAt: res.updatedAt, settings: res.settings },
          { excludeSocket: ws },
        );
      } else if (msg.type === 'reset') {
        if (role !== 'writer') {
          ws.send(JSON.stringify({ type: 'error', error: 'Writer permission required' }));
          return;
        }
        const snapshot = this.core.resetCategory(msg.target);
        this.#broadcast({ type: 'sync_state', state: snapshot });
      } else if (msg.type === 'roll_announce') {
        if (msg.messageId !== 'spinStart' && msg.messageId !== 'spinWinner') {
          return;
        }
        const now = Date.now();
        const prev = this.lastRollAtByMessage.get(msg.messageId) || 0;
        if (now - prev < 1500) return;
        this.lastRollAtByMessage.set(msg.messageId, now);

        const vars = sanitizeRollVars(msg.vars);
        const category = typeof msg.category === 'string' ? msg.category.slice(0, 30) : '';
        this.#broadcast(
          {
            type: 'chat_announce',
            messageId: msg.messageId,
            category,
            vars,
            spinId: typeof msg.spinId === 'string' ? msg.spinId.slice(0, 64) : '',
          },
          { onlyRole: 'writer' },
        );
      }
    } catch (err) {
      console.error(JSON.stringify({ event: 'ws_message_error', error: err instanceof Error ? err.message : String(err) }));
      ws.send(JSON.stringify({ type: 'error', error: err instanceof Error ? err.message : 'Request failed' }));
    }
  }

  async webSocketClose(ws) {
    try {
      ws.close();
    } catch {
      // Already closed
    }
    this.#broadcastPresence();
  }

  async webSocketError(ws, error) {
    console.error(JSON.stringify({ event: 'ws_error', error: error instanceof Error ? error.message : String(error) }));
    try {
      ws.close(1011, 'WebSocket error');
    } catch {
      // Ignore
    }
    this.#broadcastPresence();
  }
}
