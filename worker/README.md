# Twitch Tracker Roulette — Cloud Sync Worker

Zero-dependency Cloudflare Worker + SQLite-backed Durable Object (`RoomSessionDO`) powering real-time sync between the desktop tracker dashboard and OBS Browser Sources without storing Twitch OAuth tokens on Cloudflare or in OBS URLs.

## Files

- `src/index.js`: HTTP API router, CORS validation (`ALLOWED_ORIGIN`), and WebSocket upgrade entry (`/api/rooms`, `/api/ws`).
- `src/room-do.js`: Hibernating WebSocket Durable Object (`RoomSessionDO`) managing per-room broadcasts, key rotation, and `spinStart` / `spinWinner` relays.
- `src/room-core.js`: Pure SQLite room state engine (`room_meta`, `participants`, `events_log`) tested directly via Node's built-in `node:sqlite`.
- `metadata.json`: Cloudflare Workers multipart upload metadata (`new_sqlite_classes`, observability logs/traces, and bindings).
