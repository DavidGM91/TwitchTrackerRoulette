import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CloudSyncClient,
  DEFAULT_CLOUD_WORKER_URL,
  SessionKeepAlive,
  applyCloudDeltasToState,
  applyCloudSnapshotToState,
  normalizeWorkerUrl,
} from '../src/cloud-sync.js';
import {
  decodeCompactPayload,
  decodeCompactPayloadAsync,
  encodeCompactPayload,
  encodeCompactPayloadAsync,
} from '../src/compression.js';
import {
  LOCAL_STATE_STORAGE_KEY,
  SAFE_COOKIE_BUDGET_BYTES,
  TrackerCookieStore,
  applyTrackedAmount,
  createDefaultState,
  decodeChatMessagesUrlParam,
  decodeUrlSnapshotEntries,
  decodeUrlSnapshotEntriesAsync,
  deserializeStateFromCookieMap,
  deserializeStateFromCookieMapAsync,
  encodeChatMessagesUrlParam,
  encodeUrlSnapshotEntries,
  encodeUrlSnapshotEntriesAsync,
  formatCategoryAmount,
  formatCategoryClipboardList,
  formatDuration,
  getCommandParticipants,
  getDirectoryCookiePath,
  getSortedParticipants,
  normalizeChannelName,
  normalizeCommandTrigger,
  parseCookieString,
  serializeStateToCookieValues,
} from '../src/cookie-store.js';
import {
  DEFAULT_SPIN_DURATION_MS,
  computeWheelSlices,
  pickWeightedParticipant,
} from '../src/roulette-wheel.js';
import {
  CHAT_MESSAGE_IDS,
  DEFAULT_TWITCH_CLIENT_ID,
  TwitchChatAnnouncer,
  createPkceChallenge,
  decodeAuthHashParam,
  encodeAuthHashParam,
  formatChatTemplate,
  generatePkceVerifier,
  getCleanRedirectUri,
  getEffectiveClientId,
  resolveCommandChatReply,
  signOutTwitchAuth,
} from '../src/twitch-chat.js';
import { parseUrlOptions } from '../src/ui-helpers.js';
import {
  TwitchEventTrackerParser,
  ViewerTimeTracker,
  countChatCharacters,
  isAnonymousTwitchNick,
  parseIrcLine,
  unescapeIrcTagValue,
} from '../src/twitch-irc.js';

function createMockCookieDocument() {
  const jar = new Map();
  return {
    jar,
    get cookie() {
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    set cookie(assignment) {
      const [pair, ...attrs] = assignment.split(';').map((s) => s.trim());
      const eq = pair.indexOf('=');
      if (eq <= 0) return;
      const name = pair.slice(0, eq);
      const val = pair.slice(eq + 1);
      const maxAgeAttr = attrs.find((a) => a.toLowerCase().startsWith('max-age='));
      if (maxAgeAttr && Number.parseInt(maxAgeAttr.split('=')[1], 10) <= 0) {
        jar.delete(name);
      } else {
        jar.set(name, val);
      }
    },
  };
}

test('compression round-trips ASCII, JSON, and multi-byte emoji/CJK strings', async () => {
  const samples = [
    '',
    'hi',
    '{"subs":[["Alice",5],["Bob",2]],"bits":[],"chat":[]}',
    JSON.stringify({
      subs: Array.from({ length: 120 }, (_, i) => [`Viewer_${i}`, (i % 10) + 1]),
      chat: [['EmojiFan🔥🎉', 420], ['日本語ユーザー', 95]],
    }),
  ];

  for (const sample of samples) {
    const encoded = encodeCompactPayload(sample);
    const decoded = decodeCompactPayload(encoded);
    assert.equal(decoded, sample);

    const gzEncoded = await encodeCompactPayloadAsync(sample);
    const gzDecoded = await decodeCompactPayloadAsync(gzEncoded);
    assert.equal(gzDecoded, sample);
  }

  const bigSample = samples[3];
  const lzwBig = encodeCompactPayload(bigSample);
  const gzBig = await encodeCompactPayloadAsync(bigSample);
  assert.ok(gzBig.startsWith('g:'), `Expected g: prefix, got ${gzBig.slice(0, 4)}`);
  assert.ok(gzBig.length < lzwBig.length, `Expected gzip (${gzBig.length}) < LZW (${lzwBig.length})`);
});

test('channel normalization accepts handles, URLs, and rejects invalid usernames', () => {
  assert.equal(normalizeChannelName('NateAcuiki'), 'nateacuiki');
  assert.equal(normalizeChannelName('  @Ninja '), 'ninja');
  assert.equal(normalizeChannelName('#pokimane'), 'pokimane');
  assert.equal(normalizeChannelName('https://www.twitch.tv/HasanAbi/videos'), 'hasanabi');
  assert.equal(normalizeChannelName('twitch.tv/caedrel'), 'caedrel');
  assert.equal(normalizeChannelName('bad user!'), '');
  assert.equal(normalizeChannelName(''), '');
});

test('cookie store round-trips state, cleans stale chunks, and enforces safe header budget', async () => {
  const mockDoc = createMockCookieDocument();
  const store = new TrackerCookieStore({
    document: mockDoc,
    location: { pathname: '/TwitchTrackerRoulette/index.html', protocol: 'https:' },
    broadcast: false,
  });

  try {
    assert.equal(store.storageMode, 'cookies');
    assert.equal(getDirectoryCookiePath('/TwitchTrackerRoulette/index.html'), '/TwitchTrackerRoulette/');

    const state = createDefaultState();
    assert.equal(state.channel, '');
    state.channel = 'nateacuiki';
    state.weighted.bits = false;
    state.categories.subs.alice = { login: 'alice', displayName: 'Alice', amount: 4 };
    state.categories.bits.bob = { login: 'bob', displayName: 'Bob', amount: 1500 };
    state.categories.chat.charlie = { login: 'charlie', displayName: 'Charlie', amount: 88 };
    state.categories.viewtime.dana = { login: 'dana', displayName: 'Dana', amount: 420 };
    state.commandTrigger = '!raffle';
    state.commandMinWatchMinutes = 5;
    state.commandHideIneligible = false;
    state.categories.command.dana = { login: 'dana', displayName: 'Dana', amount: 1 };
    state.chatMessages.spinWinner.enabled = true;
    state.chatMessages.spinWinner.template = 'GG {winner}!';

    const metrics = store.save(state, { broadcast: false });
    assert.ok(metrics.totalBytes > 0 && metrics.totalBytes <= SAFE_COOKIE_BUDGET_BYTES);

    const loaded = store.load();
    assert.equal(loaded.channel, 'nateacuiki');
    assert.equal(loaded.weighted.bits, false);
    assert.equal(loaded.weighted.subs, true);
    assert.equal(loaded.categories.subs.alice.amount, 4);
    assert.equal(loaded.categories.bits.bob.amount, 1500);
    assert.equal(loaded.categories.chat.charlie.amount, 88);
    assert.equal(loaded.categories.viewtime.dana.amount, 420);
    assert.equal(loaded.commandTrigger, '!raffle');
    assert.equal(loaded.commandMinWatchMinutes, 5);
    assert.equal(loaded.commandHideIneligible, false);
    assert.equal(loaded.categories.command.dana.amount, 1);
    assert.equal(loaded.chatMessages.spinWinner.enabled, true);
    assert.equal(loaded.chatMessages.spinWinner.template, 'GG {winner}!');
    assert.equal(loaded.chatMessages.spinStart.enabled, false);

    // Simulate massive chat flood exceeding safe cookie budget
    const hugeState = createDefaultState();
    hugeState.channel = 'huge_stream';
    hugeState.categories.subs.vip = { login: 'vip', displayName: 'VIPSubber', amount: 25 };
    for (let i = 0; i < 1500; i += 1) {
      const login = `chatter_user_${String(i).padStart(4, '0')}`;
      hugeState.categories.chat[login] = {
        login,
        displayName: login,
        amount: i + 1,
      };
    }
    const packedHuge = serializeStateToCookieValues(hugeState);
    assert.ok(packedHuge.totalBytes <= SAFE_COOKIE_BUDGET_BYTES);
    assert.ok(packedHuge.trimmedCount > 0);

    // Verify high-value sub and top chatters survived trimming
    store.save(hugeState, { broadcast: false });
    const reloadedHuge = store.load();
    assert.equal(reloadedHuge.categories.subs.vip.amount, 25);
    assert.equal(reloadedHuge.categories.chat.chatter_user_1499.amount, 1500);

    // Verify URL snapshot encoding/decoding preserves entries and stays within URL size budget
    const encodedSnapshot = encodeUrlSnapshotEntries(hugeState.categories.chat, {
      maxPayloadChars: 2400,
    });
    assert.ok(encodedSnapshot.length > 0 && encodedSnapshot.length <= 2400);
    const decodedSnapshot = decodeUrlSnapshotEntries(encodedSnapshot);
    assert.equal(decodedSnapshot.chatter_user_1499.amount, 1500);

    // Verify shrinking/clearing removes stale chunk cookies
    store.clearAllCookies();
    assert.equal(mockDoc.jar.size, 0);
    const emptyCookieMap = parseCookieString(mockDoc.cookie);
    assert.deepEqual(deserializeStateFromCookieMap(emptyCookieMap).categories, {
      subs: {},
      bits: {},
      chat: {},
      viewtime: {},
      command: {},
    });

    // Verify hybrid gzip cookie + localStorage store keeps ALL 1500 entries on reload
    const memMap = new Map();
    const localStorageMock = {
      getItem: (k) => memMap.get(k) ?? null,
      setItem: (k, v) => memMap.set(k, String(v)),
      removeItem: (k) => memMap.delete(k),
    };
    const hybridStore = new TrackerCookieStore({
      document: mockDoc,
      storage: localStorageMock,
      location: { pathname: '/TwitchTrackerRoulette/index.html', protocol: 'https:' },
      broadcast: false,
    });
    try {
      const hybridMetrics = await hybridStore.saveAsync(hugeState, { broadcast: false });
      assert.ok(hybridMetrics.totalBytes <= SAFE_COOKIE_BUDGET_BYTES);
      assert.ok(hybridMetrics.trimmedCount > 0, 'Cookies should still cap at 6.3 KB');
      assert.equal(hybridMetrics.savedInLocalStorage, true);
      assert.ok(memMap.get(LOCAL_STATE_STORAGE_KEY).includes('"g:'), 'localStorage should store gzip');

      // Cookie-only decode still decodes g: cookies cleanly with top entries
      const cookieOnlyAsync = await deserializeStateFromCookieMapAsync(parseCookieString(mockDoc.cookie));
      assert.equal(cookieOnlyAsync.categories.subs.vip.amount, 25);
      assert.equal(cookieOnlyAsync.categories.chat.chatter_user_1499.amount, 1500);
      assert.ok(Object.keys(cookieOnlyAsync.categories.chat).length < 1500);

      // Full reload via hybridStore.loadAsync restores ALL 1500 chatters from gzip localStorage
      const reloadedHybrid = await hybridStore.loadAsync();
      assert.equal(Object.keys(reloadedHybrid.categories.chat).length, 1500);
      assert.equal(reloadedHybrid.categories.chat.chatter_user_0000.amount, 1);

      // Async URL snapshot with gzip fits more & decodes cleanly
      const gzSnap = await encodeUrlSnapshotEntriesAsync(hugeState.categories.chat, { maxPayloadChars: 2400 });
      assert.ok(gzSnap.startsWith('g:') && gzSnap.length <= 2400);
      const gzSnapDecoded = await decodeUrlSnapshotEntriesAsync(gzSnap);
      assert.equal(gzSnapDecoded.chatter_user_1499.amount, 1500);

      hybridStore.clearAllCookies();
      assert.equal(memMap.has(LOCAL_STATE_STORAGE_KEY), false);
    } finally {
      hybridStore.destroy();
    }
  } finally {
    store.destroy();
  }
});

test('Twitch IRC parser tracks subs, gift bombs without double counting, bits, and chat characters', () => {
  assert.equal(unescapeIrcTagValue('Hello\\sworld\\:\\s\\n\\\\test'), 'Hello world; \n\\test');
  assert.equal(countChatCharacters('\x01ACTION waves 👋!\x01'), 8);

  const parser = new TwitchEventTrackerParser();

  // Regular chat message
  const chatLine = parseIrcLine(
    '@badge-info=;badges=;color=#FF0000;display-name=CoolUser :cooluser!cooluser@cooluser.tmi.twitch.tv PRIVMSG #test :Hello chat!',
  );
  const chatEvents = parser.extractEvents(chatLine);
  assert.equal(chatEvents.length, 1);
  assert.deepEqual(
    { category: chatEvents[0].category, login: chatEvents[0].login, amount: chatEvents[0].amount },
    { category: 'chat', login: 'cooluser', amount: 11 },
  );

  // Bits cheer message (tracks both bits and chat chars)
  const bitsLine = parseIrcLine(
    '@bits=250;display-name=CheerLeader :cheerleader!cheerleader@cheerleader.tmi.twitch.tv PRIVMSG #test :Cheer250 hype',
  );
  const bitsEvents = parser.extractEvents(bitsLine);
  assert.equal(bitsEvents.length, 2);
  assert.equal(bitsEvents[0].category, 'bits');
  assert.equal(bitsEvents[0].amount, 250);
  assert.equal(bitsEvents[1].category, 'chat');
  assert.equal(bitsEvents[1].amount, 13);

  // Resubscription
  const resubLine = parseIrcLine(
    '@display-name=LoyalFan;login=loyalfan;msg-id=resub;msg-param-cumulative-months=12 :tmi.twitch.tv USERNOTICE #test :One year!',
  );
  const resubEvents = parser.extractEvents(resubLine);
  assert.equal(resubEvents.length, 1);
  assert.equal(resubEvents[0].category, 'subs');
  assert.equal(resubEvents[0].amount, 1);

  // Mystery gift bomb (3 subs) followed by 3 child subgift messages sharing msg-param-origin-id
  const bombLine = parseIrcLine(
    '@display-name=MegaGifter;login=megagifter;msg-id=submysterygift;msg-param-mass-gift-count=3;msg-param-origin-id=uuid-bomb-1 :tmi.twitch.tv USERNOTICE #test',
  );
  const bombEvents = parser.extractEvents(bombLine);
  assert.equal(bombEvents.length, 1);
  assert.equal(bombEvents[0].amount, 3);

  for (let i = 1; i <= 3; i += 1) {
    const childGift = parseIrcLine(
      `@display-name=MegaGifter;login=megagifter;msg-id=subgift;msg-param-origin-id=uuid-bomb-1;msg-param-recipient-display-name=Lucky${i} :tmi.twitch.tv USERNOTICE #test`,
    );
    assert.equal(parser.extractEvents(childGift).length, 0, 'Child gift must not double-count');
  }

  // Standalone single direct gift sub (no pending origin) MUST count +1
  const singleGift = parseIrcLine(
    '@display-name=MegaGifter;login=megagifter;msg-id=subgift;msg-param-origin-id=uuid-single-99;msg-param-recipient-display-name=Friend :tmi.twitch.tv USERNOTICE #test',
  );
  const singleEvents = parser.extractEvents(singleGift);
  assert.equal(singleEvents.length, 1);
  assert.equal(singleEvents[0].amount, 1);

  // Prime subscription USERNOTICE
  const primeSub = parseIrcLine(
    '@badges=subscriber/0,premium/1;display-name=PrimeFan;login=primefan;msg-id=sub;msg-param-sub-plan=Prime :tmi.twitch.tv USERNOTICE #test',
  );
  const primeEvents = parser.extractEvents(primeSub);
  assert.equal(primeEvents.length, 1);
  assert.equal(primeEvents[0].detail, 'Subscribed (Prime)');

  // Founder emblem + Prime resub USERNOTICE
  const founderSub = parseIrcLine(
    '@badges=founder/0,premium/1;display-name=EarlySupporter;login=earlysupporter;msg-id=resub;msg-param-sub-plan=Prime :tmi.twitch.tv USERNOTICE #test :Founder month 12!',
  );
  const founderEvents = parser.extractEvents(founderSub);
  assert.equal(founderEvents.length, 1);
  assert.equal(founderEvents[0].detail, 'Resubscribed (Prime · Founder)');

  // Founder identified via badge-info=founder/... without founder badge in badges=
  const founderBadgeInfoSub = parseIrcLine(
    '@badge-info=founder/3;badges=subscriber/12;display-name=FirstSupporter;login=firstsupporter;msg-id=sub;msg-param-sub-plan=1000 :tmi.twitch.tv USERNOTICE #test',
  );
  const founderBadgeInfoEvents = parser.extractEvents(founderBadgeInfoSub);
  assert.equal(founderBadgeInfoEvents.length, 1);
  assert.equal(founderBadgeInfoEvents[0].detail, 'Subscribed (Founder)');

  // Extended sub & Prime paid upgrade USERNOTICE
  const extendSub = parseIrcLine(
    '@badges=founder/0;display-name=ExtendUser;login=extenduser;msg-id=extendsub;msg-param-sub-plan=1000 :tmi.twitch.tv USERNOTICE #test',
  );
  assert.equal(parser.extractEvents(extendSub)[0]?.detail, 'Extended sub (Founder)');

  const primeUpgrade = parseIrcLine(
    '@badges=subscriber/3,premium/1;display-name=UpgradePrime;login=upgradeprime;msg-id=primepaidupgrade;msg-param-sub-plan=1000 :tmi.twitch.tv USERNOTICE #test',
  );
  assert.equal(parser.extractEvents(primeUpgrade)[0]?.detail, 'Upgraded Prime sub');

  // Chatters speaking in PRIVMSG with Founder/Sub/Prime badges MUST NOT be added to Subs
  const founderChat = parseIrcLine(
    '@badges=founder/0,subscriber/12,premium/1;subscriber=1;display-name=FounderUser :founderuser!founderuser@founderuser.tmi.twitch.tv PRIVMSG #test :hello!',
  );
  const founderChatEvts = parser.extractEvents(founderChat);
  assert.equal(founderChatEvts.some((e) => e.category === 'subs'), false);
  assert.equal(founderChatEvts.some((e) => e.category === 'chat'), true);
});

test('roulette weighted vs equal selection and slice layout behave deterministically', () => {
  assert.equal(DEFAULT_SPIN_DURATION_MS, 16800);
  const entries = [
    { login: 'whale', displayName: 'Whale', amount: 90 },
    { login: 'minnow', displayName: 'Minnow', amount: 10 },
  ];

  // Weighted: threshold 0.85 -> 85 < 90 -> Whale; threshold 0.95 -> 95 >= 90 -> Minnow
  assert.equal(
    pickWeightedParticipant(entries, { weighted: true, rng: () => 0.85 }).winner.login,
    'whale',
  );
  assert.equal(
    pickWeightedParticipant(entries, { weighted: true, rng: () => 0.95 }).winner.login,
    'minnow',
  );

  // Equal: threshold 0.6 -> 1.2 -> Minnow (50/50)
  const equalPick = pickWeightedParticipant(entries, { weighted: false, rng: () => 0.6 });
  assert.equal(equalPick.winner.login, 'minnow');
  assert.equal(equalPick.probability, 0.5);

  // Wheel slices sum cleanly to 2π and include a pre-selected tail winner when >64 entries
  const many = Array.from({ length: 80 }, (_, i) => ({
    login: `user${i}`,
    displayName: `User${i}`,
    amount: 80 - i,
  }));
  const slices = computeWheelSlices(many, { weighted: true, ensureLogin: 'user79' });
  const totalSpan = slices.reduce((sum, s) => sum + s.span, 0);
  assert.ok(Math.abs(totalSpan - Math.PI * 2) < 1e-6);
  assert.ok(slices.some((s) => !s.isOtherBucket && s.entry.login === 'user79'));
});

test('clipboard formatter and participant sorting output accurate lists', () => {
  const map = {
    bob: { login: 'bob', displayName: 'Bob', amount: 2 },
    alice: { login: 'alice', displayName: 'Alice', amount: 10 },
  };
  const sortedEqual = getSortedParticipants(map, { weighted: false });
  assert.equal(sortedEqual[0].login, 'alice');
  assert.equal(sortedEqual[0].chancePercent, 50);

  assert.equal(
    formatCategoryClipboardList('subs', map, { format: 'amounts' }),
    'Alice: 10 subs\nBob: 2 subs',
  );
  assert.equal(
    formatCategoryClipboardList('subs', map, { format: 'names' }),
    'Alice\nBob',
  );
  assert.equal(formatDuration(45), '45s');
  assert.equal(formatDuration(125), '2m 5s');
  assert.equal(formatDuration(3720), '1h 2m');
  assert.equal(formatCategoryAmount('viewtime', 125), '2m 5s');
});

test('viewer time tracks 353 NAMES, JOIN, PART, filters justinfan, and expires idle activity viewers', () => {
  const parser = new TwitchEventTrackerParser();
  assert.equal(isAnonymousTwitchNick('justinfan12345'), true);
  assert.equal(isAnonymousTwitchNick('alice'), false);

  const namesLine = parseIrcLine(
    ':justinfan12345.tmi.twitch.tv 353 justinfan12345 = #test :justinfan12345 alice @bob',
  );
  const namesPresence = parser.extractPresence(namesLine);
  assert.deepEqual(namesPresence, { action: 'names', logins: ['alice', 'bob'] });

  const joinLine = parseIrcLine(':charlie!charlie@charlie.tmi.twitch.tv JOIN #test');
  assert.deepEqual(parser.extractPresence(joinLine), { action: 'join', logins: ['charlie'] });

  const partLine = parseIrcLine(':bob!bob@bob.tmi.twitch.tv PART #test');
  assert.deepEqual(parser.extractPresence(partLine), { action: 'part', logins: ['bob'] });

  const credits = {};
  const tracker = new ViewerTimeTracker({
    onCredit: (login, displayName, seconds) => {
      credits[login] = (credits[login] || 0) + seconds;
    },
  });

  tracker.applyPresence(namesPresence, 1_000);
  tracker.applyPresence(parser.extractPresence(joinLine), 1_000);
  assert.equal(tracker.activeCount, 3);

  // Tick 30 seconds later -> alice, bob, charlie each get 30s
  tracker.tick(31_000);
  assert.equal(credits.alice, 30);
  assert.equal(credits.bob, 30);
  assert.equal(credits.charlie, 30);

  // Bob leaves 15 seconds later -> flushed 15s and removed
  tracker.applyPresence(parser.extractPresence(partLine), 46_000);
  assert.equal(credits.bob, 45);
  assert.equal(tracker.activeCount, 2);

  // Activity-only viewer expires after 10 minutes of silence
  tracker.noteActivity('lurker', 'Lurker', 46_000);
  assert.equal(tracker.activeCount, 3);
  tracker.tick(46_000 + 11 * 60_000);
  assert.equal(tracker.activeCount, 2);
});

test('chat command (!join) parsing, deduplication, and minimum watch time filtering', () => {
  assert.equal(normalizeCommandTrigger('  !JOIN  '), '!join');

  const parser = new TwitchEventTrackerParser();
  const joinMsg = parseIrcLine(
    '@display-name=Alice :alice!alice@alice.tmi.twitch.tv PRIVMSG #test :!JOIN raffle please',
  );
  const joinEvents = parser.extractEvents(joinMsg, {
    commandEnabled: true,
    commandTrigger: '!join',
  });
  assert.ok(joinEvents.some((e) => e.category === 'command' && e.login === 'alice'));

  // Must match even with Twitch/7TV anti-duplicate invisible characters appended
  const hiddenCharMsg = parseIrcLine(
    '@display-name=Alice :alice!alice@alice.tmi.twitch.tv PRIVMSG #test :!join\u{E0000}',
  );
  const hiddenCharEvents = parser.extractEvents(hiddenCharMsg, {
    commandEnabled: true,
    commandTrigger: '!join',
  });
  assert.ok(hiddenCharEvents.some((e) => e.category === 'command' && e.login === 'alice'));

  // Must not match unrelated prefix commands like !joinery
  const nonMatchMsg = parseIrcLine(
    '@display-name=Bob :bob!bob@bob.tmi.twitch.tv PRIVMSG #test :!joinery rocks',
  );
  const nonMatchEvents = parser.extractEvents(nonMatchMsg, {
    commandEnabled: true,
    commandTrigger: '!join',
  });
  assert.equal(nonMatchEvents.some((e) => e.category === 'command'), false);

  const state = createDefaultState();
  state.commandMinWatchMinutes = 5; // 300s required
  applyTrackedAmount(state, { category: 'command', login: 'alice', displayName: 'Alice', amount: 1 });
  applyTrackedAmount(state, { category: 'command', login: 'alice', displayName: 'Alice', amount: 1 });
  applyTrackedAmount(state, { category: 'command', login: 'bob', displayName: 'Bob', amount: 1 });
  assert.equal(state.categories.command.alice.amount, 1);

  state.categories.viewtime.alice = { login: 'alice', displayName: 'Alice', amount: 600 }; // 10m
  state.categories.viewtime.bob = { login: 'bob', displayName: 'Bob', amount: 120 }; // 2m (below 5m)

  const eligibleOnly = getCommandParticipants(state, { weighted: false, includeIneligible: false });
  assert.equal(eligibleOnly.length, 1);
  assert.equal(eligibleOnly[0].login, 'alice');
  assert.equal(eligibleOnly[0].chancePercent, 100);

  const withIneligible = getCommandParticipants(state, { weighted: true, includeIneligible: true });
  assert.equal(withIneligible.length, 2);
  assert.equal(withIneligible[0].eligible, true);
  assert.equal(withIneligible[1].eligible, false);
  assert.equal(withIneligible[1].chancePercent, 0);

  assert.equal(
    formatCategoryClipboardList('command', state, { format: 'amounts' }),
    'Alice: 10m watched',
  );
});

test('optional chat message announcer respects toggles, templates, cooldowns, and Helix payload', async () => {
  assert.equal(DEFAULT_TWITCH_CLIENT_ID, '4jx9orp98xetjschf3s9gumy4e415f');
  assert.equal(
    getCleanRedirectUri({ href: 'https://davidgm91.github.io/TwitchTrackerRoulette/index.html?code=abc#x' }),
    'https://davidgm91.github.io/TwitchTrackerRoulette/',
  );
  const emptyStorage = { getItem: () => null };
  assert.equal(getEffectiveClientId('', emptyStorage), DEFAULT_TWITCH_CLIENT_ID);
  assert.equal(getEffectiveClientId('custom-id-1', emptyStorage), 'custom-id-1');

  const verifier = generatePkceVerifier();
  const challenge = await createPkceChallenge(verifier);
  assert.ok(verifier.length >= 43 && challenge.length >= 43 && verifier !== challenge);

  // Clean sanitization & 500-char truncation
  const formatted = formatChatTemplate('Winner: {winner}\n({chance})', {
    winner: 'Alice\r\nEvil',
    chance: '50.0%',
  });
  assert.equal(formatted, 'Winner: Alice Evil (50.0%)');
  assert.equal(formatChatTemplate('{msg}', { msg: 'a'.repeat(650) }).length, 500);

  const calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/helix/users')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: '999001' }] }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [{ message_id: 'msg-1', is_sent: true }] }),
    };
  };

  const memoryStorage = new Map();
  const storageAdapter = {
    getItem: (k) => memoryStorage.get(k) ?? null,
    setItem: (k, v) => memoryStorage.set(k, String(v)),
    removeItem: (k) => memoryStorage.delete(k),
  };

  const announcer = new TwitchChatAnnouncer({
    fetchFn: mockFetch,
    storage: storageAdapter,
    minIntervalMs: 0,
  });
  announcer.setAuth({
    clientId: 'pub-client-123',
    accessToken: 'tok-abc',
    userId: '777001',
    login: 'streamerbot',
    expiresAt: Date.now() + 3600_000,
  });

  const state = createDefaultState();
  // All messages default to disabled
  for (const id of CHAT_MESSAGE_IDS) {
    assert.equal(state.chatMessages[id].enabled, false);
  }

  // Disabled message MUST NOT send
  const skipped = announcer.enqueueOptional({
    channel: 'mychannel',
    messageId: 'spinWinner',
    chatMessagesConfig: state.chatMessages,
    vars: { category: 'Subs', winner: 'Alice', amount: '5 subs', chance: '50%' },
  });
  assert.equal(skipped, false);
  assert.equal(calls.length, 0);

  // Enable only spinWinner and verify Helix POST payload
  state.chatMessages.spinWinner.enabled = true;
  const queued = announcer.enqueueOptional({
    channel: 'mychannel',
    messageId: 'spinWinner',
    chatMessagesConfig: state.chatMessages,
    vars: { category: 'Subs', winner: 'Alice', amount: '5 subs', chance: '50%' },
  });
  assert.equal(queued, true);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls.length, 2); // 1 users lookup + 1 chat/messages POST
  assert.ok(calls[0].url.includes('helix/users?login=mychannel'));
  assert.equal(calls[1].url, 'https://api.twitch.tv/helix/chat/messages');
  const body = JSON.parse(calls[1].init.body);
  assert.deepEqual(body, {
    broadcaster_id: '999001',
    sender_id: '777001',
    message: 'Roulette winner for Subs: Alice (5 subs, 50% chance).',
  });

  // Cooldown prevents duplicate rapid below-min replies for same user
  state.chatMessages.commandBelowMin.enabled = true;
  const firstReply = announcer.enqueueOptional({
    channel: 'mychannel',
    messageId: 'commandBelowMin',
    chatMessagesConfig: state.chatMessages,
    cooldownKey: 'below:bob',
    cooldownMs: 60_000,
    vars: { user: 'Bob', min_watch: 5, watched: 1 },
  });
  const secondReply = announcer.enqueueOptional({
    channel: 'mychannel',
    messageId: 'commandBelowMin',
    chatMessagesConfig: state.chatMessages,
    cooldownKey: 'below:bob',
    cooldownMs: 60_000,
    vars: { user: 'Bob', min_watch: 5, watched: 1 },
  });
  assert.equal(firstReply, true);
  assert.equal(secondReply, false);
  await new Promise((r) => setTimeout(r, 30));

  // Verify failed send does NOT lock cooldown, succeeding unlocks cooldown, and clearCooldowns resets it
  let failNext = true;
  const retryAnnouncer = new TwitchChatAnnouncer({
    fetchFn: async (url, init) => {
      if (String(url).includes('/helix/users')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: '999001' }] }) };
      }
      calls.push({ url: String(url), init });
      if (failNext) {
        return { ok: false, status: 500, json: async () => ({ message: 'Temporary error' }) };
      }
      return { ok: true, status: 200, json: async () => ({ data: [{ message_id: 'msg-retry', is_sent: true }] }) };
    },
    storage: storageAdapter,
    minIntervalMs: 0,
  });
  retryAnnouncer.setAuth({
    clientId: 'pub-client-123',
    accessToken: 'tok-abc',
    userId: '777001',
    login: 'streamerbot',
    expiresAt: Date.now() + 3600_000,
  });

  const failedFirst = retryAnnouncer.enqueueOptional({
    channel: 'mychannel',
    messageId: 'commandBelowMin',
    chatMessagesConfig: state.chatMessages,
    cooldownKey: 'below:carol',
    cooldownMs: 60_000,
    vars: { user: 'Carol', min_watch: 5, watched: 1 },
  });
  assert.equal(failedFirst, true);
  // Synchronous duplicate while first send is still in flight must be deduplicated
  const dupWhileInFlight = retryAnnouncer.enqueueOptional({
    channel: 'mychannel',
    messageId: 'commandBelowMin',
    chatMessagesConfig: state.chatMessages,
    cooldownKey: 'below:carol',
    cooldownMs: 60_000,
    vars: { user: 'Carol', min_watch: 5, watched: 1 },
  });
  assert.equal(dupWhileInFlight, false);

  await new Promise((r) => setTimeout(r, 30));
  failNext = false;
  // Since the first attempt failed, retrying immediately must be allowed
  const retryAfterFail = retryAnnouncer.enqueueOptional({
    channel: 'mychannel',
    messageId: 'commandBelowMin',
    chatMessagesConfig: state.chatMessages,
    cooldownKey: 'below:carol',
    cooldownMs: 60_000,
    vars: { user: 'Carol', min_watch: 5, watched: 1 },
  });
  assert.equal(retryAfterFail, true);
  await new Promise((r) => setTimeout(r, 30));

  // Now that send succeeded, cooldown blocks duplicates until clearCooldowns('below:')
  const blockedByCooldown = retryAnnouncer.enqueueOptional({
    channel: 'mychannel',
    messageId: 'commandBelowMin',
    chatMessagesConfig: state.chatMessages,
    cooldownKey: 'below:carol',
    cooldownMs: 60_000,
    vars: { user: 'Carol', min_watch: 5, watched: 1 },
  });
  assert.equal(blockedByCooldown, false);

  retryAnnouncer.clearCooldowns('below:');
  const allowedAfterClear = retryAnnouncer.enqueueOptional({
    channel: 'mychannel',
    messageId: 'commandBelowMin',
    chatMessagesConfig: state.chatMessages,
    cooldownKey: 'below:carol',
    cooldownMs: 60_000,
    vars: { user: 'Carol', min_watch: 5, watched: 1 },
  });
  assert.equal(allowedAfterClear, true);
  await new Promise((r) => setTimeout(r, 30));

  // Verify URL chat announcer parameter round-trip without exposing tokens
  state.chatMessages.spinStart.enabled = true;
  state.chatMessages.spinStart.template = 'Rolling {category}!';
  const encodedCm = encodeChatMessagesUrlParam(state.chatMessages);
  assert.ok(encodedCm.length > 0);
  const decodedCm = decodeChatMessagesUrlParam(encodedCm);
  assert.equal(decodedCm.spinStart.enabled, true);
  assert.equal(decodedCm.spinStart.template, 'Rolling {category}!');
  assert.equal(decodedCm.spinWinner.enabled, true);
  assert.equal(decodedCm.subThanks.enabled, false);

  // Verify resolveCommandChatReply selects below-min, first join, or already-on-list
  const replyBelow = resolveCommandChatReply({
    login: 'Alice',
    displayName: 'Alice',
    commandTrigger: '!join',
    watchSeconds: 120,
    minWatchMinutes: 5,
    alreadyOnList: false,
  });
  assert.equal(replyBelow.eligible, false);
  assert.equal(replyBelow.markJoined, false);
  assert.equal(replyBelow.messageId, 'commandBelowMin');
  assert.equal(replyBelow.cooldownKey, 'below:alice');

  const replyJoin = resolveCommandChatReply({
    login: 'Alice',
    displayName: 'Alice',
    commandTrigger: '!join',
    watchSeconds: 300,
    minWatchMinutes: 5,
    alreadyOnList: false,
  });
  assert.equal(replyJoin.eligible, true);
  assert.equal(replyJoin.markJoined, true);
  assert.equal(replyJoin.messageId, 'commandJoined');

  const replyAlready = resolveCommandChatReply({
    login: 'Alice',
    displayName: 'Alice',
    commandTrigger: '!join',
    watchSeconds: 360,
    minWatchMinutes: 5,
    alreadyOnList: true,
  });
  assert.equal(replyAlready.eligible, true);
  assert.equal(replyAlready.markJoined, false);
  assert.equal(replyAlready.messageId, 'commandAlreadyJoined');
  assert.equal(replyAlready.cooldownKey, 'already:alice');

  // Verify commandAlreadyJoined payload + cooldown + cookie round-trip
  state.chatMessages.commandAlreadyJoined.enabled = true;
  state.chatMessages.commandAlreadyJoined.template = '@{user} already entered {command}!';
  const sentAlready = retryAnnouncer.enqueueOptional({
    channel: 'mychannel',
    messageId: replyAlready.messageId,
    chatMessagesConfig: state.chatMessages,
    cooldownKey: replyAlready.cooldownKey,
    cooldownMs: replyAlready.cooldownMs,
    vars: replyAlready.vars,
  });
  assert.equal(sentAlready, true);
  await new Promise((r) => setTimeout(r, 30));
  const lastCallBody = JSON.parse(calls[calls.length - 1].init.body);
  assert.equal(lastCallBody.message, '@Alice already entered !join!');

  const dupAlready = retryAnnouncer.enqueueOptional({
    channel: 'mychannel',
    messageId: replyAlready.messageId,
    chatMessagesConfig: state.chatMessages,
    cooldownKey: replyAlready.cooldownKey,
    cooldownMs: replyAlready.cooldownMs,
    vars: replyAlready.vars,
  });
  assert.equal(dupAlready, false);

  const mockDoc = createMockCookieDocument();
  const cmdStore = new TrackerCookieStore({
    document: mockDoc,
    location: { pathname: '/TwitchTrackerRoulette/index.html', protocol: 'https:' },
    broadcast: false,
  });
  try {
    assert.equal(state.includeAuthInObsUrl, false);
    state.includeAuthInObsUrl = true;
    cmdStore.save(state, { broadcast: false });
    const restoredState = cmdStore.load();
    assert.equal(restoredState.includeAuthInObsUrl, true);
    assert.equal(restoredState.chatMessages.commandAlreadyJoined.enabled, true);
    assert.equal(
      restoredState.chatMessages.commandAlreadyJoined.template,
      '@{user} already entered {command}!',
    );
  } finally {
    cmdStore.destroy();
  }

  // Verify opt-in #ta auth hash round-trip & parseUrlOptions hash extraction
  const sampleAuth = {
    clientId: 'pub-client-123',
    accessToken: 'acc-tok-999',
    refreshToken: 'ref-tok-888',
    userId: '53492671',
    login: 'Selur91',
    expiresAt: Date.now() + 14_400_000,
  };
  const encodedAuth = encodeAuthHashParam(sampleAuth);
  assert.ok(encodedAuth.length > 0);
  const decodedAuth = decodeAuthHashParam(encodedAuth);
  assert.equal(decodedAuth.clientId, 'pub-client-123');
  assert.equal(decodedAuth.accessToken, 'acc-tok-999');
  assert.equal(decodedAuth.refreshToken, 'ref-tok-888');
  assert.equal(decodedAuth.userId, '53492671');
  assert.equal(decodedAuth.login, 'selur91');
  assert.equal(decodeAuthHashParam('invalid-payload'), null);

  const parsedHashOpts = parseUrlOptions('?overlay=1&cm=abc', `#ta=${encodedAuth}`);
  assert.equal(parsedHashOpts.overlay, true);
  assert.equal(parsedHashOpts.authHashParam, encodedAuth);

  // Verify signOutTwitchAuth revokes BOTH refresh_token and access_token
  const revokeCalls = [];
  await signOutTwitchAuth({
    storage: {
      getItem: () => JSON.stringify(sampleAuth),
      removeItem: () => {},
    },
    fetchFn: async (url, init) => {
      revokeCalls.push({ url: String(url), body: init.body.toString() });
      return { ok: true, status: 200 };
    },
  });
  assert.equal(revokeCalls.length, 2);
  assert.ok(revokeCalls.some((c) => c.body.includes('token=ref-tok-888')));
  assert.ok(revokeCalls.some((c) => c.body.includes('token=acc-tok-999')));
});

test('CloudSyncClient coalesces deltas, applies live updates, manages Web Lock keep-alive, and parses room URLs', async () => {
  assert.equal(normalizeWorkerUrl(''), DEFAULT_CLOUD_WORKER_URL);
  assert.equal(normalizeWorkerUrl('https://my-worker.example.workers.dev/'), 'https://my-worker.example.workers.dev');
  assert.equal(normalizeWorkerUrl('ftp://bad.example'), '');

  const cloudUrlOpts = parseUrlOptions('?overlay=1&room=abc-123&k=read-secret&w=https%3A%2F%2Fcustom.workers.dev');
  assert.equal(cloudUrlOpts.cloudRoom, 'abc-123');
  assert.equal(cloudUrlOpts.cloudKey, 'read-secret');
  assert.equal(cloudUrlOpts.cloudWorkerUrl, 'https://custom.workers.dev');

  // Verify Web Lock keep-alive acquisition and release
  let releaseCalled = false;
  const mockNav = {
    locks: {
      request(_name, _opts, cb) {
        const lockPromise = cb({});
        assert.ok(lockPromise instanceof Promise);
        return lockPromise.then(() => {
          releaseCalled = true;
        });
      },
    },
  };
  const ka = new SessionKeepAlive(mockNav);
  ka.setActive(true);
  assert.equal(ka.active, true);
  ka.setActive(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(releaseCalled, true);

  // Verify snapshot & delta application helpers
  const targetState = createDefaultState();
  applyCloudSnapshotToState(targetState, {
    settings: { channel: 'Selur91', weighted: { subs: false, command: true } },
    categories: {
      subs: { alice: { login: 'alice', displayName: 'Alice', amount: 3 } },
      command: { alice: { login: 'alice', displayName: 'Alice', amount: 5 } },
    },
  });
  assert.equal(targetState.channel, 'selur91');
  assert.equal(targetState.weighted.subs, false);
  assert.equal(targetState.weighted.command, true);
  assert.equal(targetState.categories.subs.alice.amount, 3);
  assert.equal(targetState.categories.command.alice.amount, 1);

  applyCloudDeltasToState(targetState, [
    { category: 'subs', login: 'alice', displayName: 'Alice', mode: 'add', amount: 2 },
    { category: 'bits', login: 'bob', displayName: 'Bob', mode: 'set', amount: 250 },
    { category: 'subs', login: 'alice', mode: 'remove' },
  ]);
  assert.equal(targetState.categories.subs.alice, undefined);
  assert.equal(targetState.categories.bits.bob.amount, 250);

  // Verify WebSocket batch coalescing inside CloudSyncClient
  const sentFrames = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.listeners = new Map();
      queueMicrotask(() => {
        for (const fn of this.listeners.get('open') || []) fn({});
      });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(data) {
      sentFrames.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }

  const client = new CloudSyncClient({
    WebSocketCtor: MockWebSocket,
    batchWindowMs: 25,
    pingIntervalMs: 60_000,
  });
  client.connect({ roomId: 'room-1', key: 'write-1', role: 'writer' });
  await new Promise((r) => setTimeout(r, 20));

  client.enqueueDelta({ category: 'viewtime', login: 'viewer1', displayName: 'Viewer1', mode: 'add', amount: 10 });
  client.enqueueDelta({ category: 'viewtime', login: 'viewer1', displayName: 'Viewer1', mode: 'add', amount: 15 });
  await new Promise((r) => setTimeout(r, 60));

  const deltaMsg = sentFrames
    .filter((f) => f !== 'ping')
    .map((f) => JSON.parse(f))
    .find((m) => m.type === 'apply_deltas');
  assert.ok(deltaMsg);
  assert.equal(deltaMsg.ops.length, 1);
  assert.equal(deltaMsg.ops[0].amount, 25);
  client.disconnect({ emitStatus: false });
});
