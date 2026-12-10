import { generateSecretToken, resolveCorsOrigin } from './room-core.js';

export { RoomSessionDO } from './room-do.js';

const ROOM_ID_RE = /^[a-f0-9-]{16,64}$/i;
const MAX_HTTP_BODY_BYTES = 131_072;

function buildCorsHeaders(allowedOrigin) {
  const headers = {
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
  }
  return headers;
}

function jsonResponse(data, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders,
    },
  });
}

function extractBearerKey(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

async function readBoundedJson(request, maxBytes = MAX_HTTP_BODY_BYTES) {
  const contentLen = Number(request.headers.get('Content-Length') || 0);
  if (contentLen > maxBytes) {
    throw new Error('Payload too large');
  }
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('Payload too large');
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(combined).trim();
  return text ? JSON.parse(text) : {};
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowedOrigin = resolveCorsOrigin(request, env);
    const corsHeaders = buildCorsHeaders(allowedOrigin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: allowedOrigin ? 204 : 403, headers: corsHeaders });
    }

    // Reject browser requests from disallowed origins
    if (request.headers.has('Origin') && !allowedOrigin) {
      return jsonResponse({ error: 'Origin not allowed' }, 403, corsHeaders);
    }

    if (request.method === 'GET' && url.pathname === '/api/health') {
      return jsonResponse({ ok: true, service: 'twitch-tracker-sync' }, 200, corsHeaders);
    }

    // Create a new isolated room with separate writeKey and OBS readKey
    if (request.method === 'POST' && url.pathname === '/api/rooms') {
      try {
        const body = await readBoundedJson(request, 65_536);
        const roomId = crypto.randomUUID();
        const writeKey = generateSecretToken(24);
        const readKey = generateSecretToken(24);
        const stub = env.ROOMS_DO.getByName(roomId);
        const state = await stub.initRoom({
          roomId,
          writeKey,
          readKey,
          settings: body?.settings || body || {},
        });
        console.log(JSON.stringify({ event: 'room_created', roomId }));
        return jsonResponse({ roomId, writeKey, readKey, state }, 201, corsHeaders);
      } catch (err) {
        console.error(JSON.stringify({ event: 'room_create_failed', error: err instanceof Error ? err.message : String(err) }));
        return jsonResponse({ error: err instanceof Error ? err.message : 'Failed to create room' }, 400, corsHeaders);
      }
    }

    // WebSocket room upgrade (/api/ws?room=<id>&key=<key>)
    if (request.method === 'GET' && url.pathname === '/api/ws') {
      const roomId = url.searchParams.get('room') || '';
      if (!ROOM_ID_RE.test(roomId)) {
        return jsonResponse({ error: 'Invalid room ID' }, 400, corsHeaders);
      }
      const stub = env.ROOMS_DO.getByName(roomId);
      return stub.fetch(request);
    }

    // Room REST endpoints: /api/rooms/:roomId[/import|/rotate-read-key]
    const match = url.pathname.match(/^\/api\/rooms\/([a-f0-9-]{16,64})(?:\/(import|rotate-read-key))?$/i);
    if (match) {
      const roomId = match[1];
      const action = match[2] || '';
      const key = extractBearerKey(request);
      if (!key) {
        return jsonResponse({ error: 'Authorization Bearer key required' }, 401, corsHeaders);
      }
      const stub = env.ROOMS_DO.getByName(roomId);

      try {
        if (request.method === 'GET' && !action) {
          const res = await stub.getSnapshotForKey(key);
          if (!res.ok) return jsonResponse({ error: res.error }, res.status, corsHeaders);
          return jsonResponse(res, 200, corsHeaders);
        }
        if (request.method === 'POST' && action === 'import') {
          const body = await readBoundedJson(request, MAX_HTTP_BODY_BYTES);
          const res = await stub.importStateForKey(key, body);
          if (!res.ok) return jsonResponse({ error: res.error }, res.status, corsHeaders);
          return jsonResponse(res, 200, corsHeaders);
        }
        if (request.method === 'POST' && action === 'rotate-read-key') {
          const newReadKey = generateSecretToken(24);
          const res = await stub.rotateReadKeyForKey(key, newReadKey);
          if (!res.ok) return jsonResponse({ error: res.error }, res.status, corsHeaders);
          return jsonResponse({ ...res, readKey: newReadKey }, 200, corsHeaders);
        }
      } catch (err) {
        console.error(JSON.stringify({ event: 'room_action_failed', roomId, action, error: err instanceof Error ? err.message : String(err) }));
        return jsonResponse({ error: err instanceof Error ? err.message : 'Request failed' }, 400, corsHeaders);
      }
    }

    return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
  },
};
