import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  MAX_EVENTS_LOG,
  RoomCore,
  generateSecretToken,
  hashSecretToken,
  resolveCorsOrigin,
  sanitizeRollVars,
} from '../worker/src/room-core.js';

function createSqliteRoomHarness() {
  const db = new DatabaseSync(':memory:');
  const sqlAdapter = {
    exec(query, ...params) {
      const trimmed = query.trim().toUpperCase();
      const stmt = db.prepare(query);
      if (trimmed.startsWith('SELECT') || trimmed.includes('RETURNING')) {
        const rows = stmt.all(...params);
        return {
          toArray: () => rows,
          one: () => rows[0],
        };
      }
      stmt.run(...params);
      return {
        toArray: () => [],
        one: () => undefined,
      };
    },
  };
  const transactionSync = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  const core = new RoomCore(sqlAdapter, transactionSync);
  core.initSchema();
  return { core, db };
}

test('RoomCore handles SQLite auth, delta accumulation, command dedup, key rotation, and resets', async () => {
  const { core, db } = createSqliteRoomHarness();
  try {
    const roomId = '11111111-2222-4333-8444-555555555555';
    const writeKey = generateSecretToken();
    const readKey = generateSecretToken();
    const writeKeyHash = await hashSecretToken(writeKey);
    const readKeyHash = await hashSecretToken(readKey);

    const init = core.initRoom({
      roomId,
      writeKeyHash,
      readKeyHash,
      settings: { channel: 'Selur91', commandTrigger: '!join', commandMinWatchMinutes: 10 },
    });
    assert.equal(init.roomId, roomId);
    assert.equal(init.channel, 'selur91');
    assert.equal(init.version, 1);

    // Role checks
    assert.equal(await core.authorize(writeKey), 'writer');
    assert.equal(await core.authorize(readKey), 'reader');
    assert.equal(await core.authorize('invalid-key'), null);

    // Delta adds, command non-inflation, manual set, and remove
    const deltaRes = core.applyDeltas(
      [
        { category: 'subs', login: 'alice', displayName: 'Alice', mode: 'add', amount: 1 },
        { category: 'subs', login: 'alice', displayName: 'Alice', mode: 'add', amount: 5 },
        { category: 'bits', login: 'bob', displayName: 'Bob', mode: 'add', amount: 500 },
        { category: 'command', login: 'carol', displayName: 'Carol', mode: 'add', amount: 1 },
        { category: 'command', login: 'carol', displayName: 'Carol', mode: 'add', amount: 1 },
        { category: 'viewtime', login: 'carol', displayName: 'Carol', mode: 'add', amount: 600 },
        { category: 'bits', login: 'temp', displayName: 'Temp', mode: 'set', amount: 100 },
        { category: 'bits', login: 'temp', mode: 'remove' },
      ],
      [{ category: 'subs', displayName: 'Alice', detail: 'Gifted 5 community subs' }],
    );
    assert.equal(deltaRes.version, 2);

    const snap = core.getSnapshot();
    assert.equal(snap.categories.subs.alice.amount, 6);
    assert.equal(snap.categories.bits.bob.amount, 500);
    assert.equal(snap.categories.bits.temp, undefined);
    assert.equal(snap.categories.command.carol.amount, 1);
    assert.equal(snap.categories.viewtime.carol.amount, 600);
    assert.equal(snap.events.length, 1);

    // Rotate read key invalidates old key immediately
    const newReadKey = generateSecretToken();
    const rot = core.rotateReadKey(await hashSecretToken(newReadKey));
    assert.equal(rot.version, 3);
    assert.equal(await core.authorize(readKey), null);
    assert.equal(await core.authorize(newReadKey), 'reader');
    assert.equal(await core.authorize(writeKey), 'writer');

    // Settings update & partial category reset
    const upd = core.updateSettings({
      weighted: { subs: false, bits: true, chat: true, viewtime: true, command: true },
      chatMessages: { spinWinner: { enabled: true, template: 'GG {winner}!' } },
    });
    assert.equal(upd.settings.weighted.subs, false);
    assert.equal(upd.settings.weighted.command, true);
    assert.equal(upd.settings.chatMessages.spinWinner.enabled, true);

    const afterBitsReset = core.resetCategory('bits');
    assert.deepEqual(afterBitsReset.categories.bits, {});
    assert.equal(afterBitsReset.categories.subs.alice.amount, 6);

    const afterAllReset = core.resetCategory('all');
    assert.deepEqual(afterAllReset.categories.subs, {});
    assert.deepEqual(afterAllReset.events, []);

    // Verify events_log trimming cap
    const manyEvents = Array.from({ length: MAX_EVENTS_LOG + 20 }, (_, i) => ({
      category: 'chat',
      displayName: `User${i}`,
      detail: `Chatted ${i} chars`,
    }));
    // Apply in chunks respecting MAX_BATCH_DELTAS = 50 (events trimmed at 25 per call across calls)
    for (let i = 0; i < manyEvents.length; i += 25) {
      core.applyDeltas([], manyEvents.slice(i, i + 25));
    }
    const rowCount = db.prepare('SELECT COUNT(*) AS cnt FROM events_log').get().cnt;
    assert.equal(rowCount, MAX_EVENTS_LOG);
  } finally {
    db.close();
  }
});

test('Worker CORS origin guard and roll var sanitizer enforce boundaries', () => {
  const makeReq = (origin) => ({
    headers: new Headers(origin ? { Origin: origin } : {}),
  });

  assert.equal(
    resolveCorsOrigin(makeReq('https://davidgm91.github.io'), { ALLOWED_ORIGIN: 'https://davidgm91.github.io' }),
    'https://davidgm91.github.io',
  );
  assert.equal(
    resolveCorsOrigin(makeReq('https://evil.example'), { ALLOWED_ORIGIN: 'https://davidgm91.github.io' }),
    null,
  );
  assert.equal(
    resolveCorsOrigin(makeReq('http://127.0.0.1:8765'), { ALLOW_LOCAL_ORIGIN: '1' }),
    'http://127.0.0.1:8765',
  );
  assert.equal(
    resolveCorsOrigin(makeReq('http://127.0.0.1:8765'), { ALLOW_LOCAL_ORIGIN: '0' }),
    null,
  );

  const vars = sanitizeRollVars({
    winner: 'Alice\r\nEvil',
    amount: '5 subs',
    injectedSecret: 'should-drop',
  });
  assert.deepEqual(vars, { winner: 'Alice Evil', amount: '5 subs' });
});
