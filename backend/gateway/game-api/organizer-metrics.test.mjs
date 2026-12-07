import assert from 'node:assert/strict';
import test from 'node:test';
import { GameEngine } from '../game/engine.ts';
import { freshState } from '../game/state.ts';
import { adminSnapshot } from './admin-snapshot.ts';
import { buildCloseout } from './closeout.ts';
import { buildOrganizerMetrics } from './organizer-metrics.ts';
import { Store } from './store.ts';

const timestamp = (hour, minute, second = '00.000') =>
  `2027-02-20T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${second}Z`;
const asOf = timestamp(4, 0);
const at = new Date(asOf);

async function fixture(ids) {
  const players = Object.fromEntries(ids.map(id => [id, { ...freshState(id, 'active'), checkedIn: true, contact: 'private@example.test' }]));
  players.demo = freshState('demo', 'active');
  const accounts = Object.fromEntries(ids.map(id => [id, { credentialHash: 'private-fixture-credential', status: 'active' }]));
  const store = new Store({ load: async () => JSON.stringify({
    version: 2, players, accounts, phase: 'active', audit: [], parameters: {}, stations: {}, bindings: {}, bindingConflicts: [],
  }) });
  await store.load();
  return store;
}

const win = [{ mine: 0, opponent: 2, outcome: 1, wild: true }, { mine: 1, opponent: 0, outcome: 1 }];
const draw = [0, 1, 2].map(sign => ({ mine: sign, opponent: sign, outcome: 0 }));

function battle(players, id, a, b, time, rounds = win, finished = true) {
  const record = (opponent, picks) => ({ at: time, points: 0, coins: 0, reward: null, battle: {
    id, opponent: { id: opponent }, deadline: time, accepted: true, finished, peekUsed: false, opponentHand: [], rounds: picks,
  } });
  players[a].history.push(record(b, rounds));
  players[b]?.history.push(record(a, rounds.map(round => ({
    mine: round.opponent, opponent: round.mine, outcome: -round.outcome,
  }))));
}

function fact(at, reason, args, coins = 0) {
  return { at, reason, args, coins, detail: 'Private display string must not be used for metrics.' };
}

function mission(tag, own, completedAt) { return { category: '技術', tag, own, completedAt }; }

test('settled match IDs, both player picks, and ten-minute bins have one consistent cutoff', async () => {
  const store = await fixture(['a', 'b', 'c', 'd']);
  const { players, accounts } = store.data;
  battle(players, 'live-lower-boundary', 'a', 'b', timestamp(3, 0));
  battle(players, 'live-first-bin-end', 'a', 'b', timestamp(3, 10), draw);
  players.a.history.push(players.a.history.at(-1));
  battle(players, 'live-second-bin-start', 'a', 'c', timestamp(3, 10, '00.000001'));
  battle(players, 'live-upper-boundary', 'a', 'b', asOf);
  battle(players, 'live-future', 'a', 'b', timestamp(4, 0, '00.000001'));
  battle(players, 'live-open', 'a', 'b', asOf, win, false);
  battle(players, 'mock-battle', 'a', 'b', asOf);
  battle(players, 'live-orphan', 'a', 'fixture-opponent', asOf);
  battle(players, 'live-demo', 'demo', 'a', asOf);
  store.data.playerActivity = {
    a: { lastActionAt: asOf, lastAppAt: timestamp(3, 59) },
    b: { lastActionAt: timestamp(3, 0), lastAppAt: timestamp(3, 55) },
    c: { lastAppAt: timestamp(4, 0, '00.000001') },
    d: { lastAppAt: asOf },
  };
  accounts.d.status = 'disabled';

  const { heat, insights } = buildOrganizerMetrics(store, at);
  assert.equal(insights.appActive, 1);
  assert.equal(insights.battle.total, 4);
  assert.equal(insights.battle.perPresent, heat.lambda);
  assert.deepEqual(insights.battle.normalCards, [8, 5, 5]);
  assert.deepEqual([insights.battle.wins, insights.battle.draws, insights.battle.losses], [3, 2, 3]);
  assert.deepEqual(insights.battle.perPlayer, [0, 1, 3, 4].map(value => ({ value, players: 1 })));
  const { bins } = insights.battle;
  assert.deepEqual(bins.map(row => [row.battles, row.participants]), [[1, 2], [1, 2], [0, 0], [0, 0], [0, 0], [1, 2]]);
  assert.equal(bins[0].from, heat.windowStart);
  assert.equal(bins.at(-1).to, asOf);
  assert.ok(bins.slice(1).every((bin, index) => bin.from === bins[index].to));
});

test('economy, topic duration, roster and friend distributions use only recorded facts', async () => {
  const store = await fixture(['a', 'b', 'c', 'future']);
  const { players, accounts } = store.data;
  const { a, b, c, future } = players;
  const first = timestamp(3, 0);
  const later = timestamp(3, 10);
  const tooLate = timestamp(4, 0, '00.000001');
  a.tags = ['AI', 'Vim派'];
  b.tags = ['AI', 'AI', 'VSCode派'];
  a.role = 'user';
  b.role = 'staff';
  accounts.a.roleLabels = ['speaker'];
  accounts.c.roleLabels = [];
  a.hand = [1, 2, 3, 8];
  b.hand = [2, 0, 1, 9];
  a.early = a.earlyUnlocked = true;
  future.early = true;
  a.planets = Object.fromEntries(Array.from({ length: 7 }, (_, index) => [index, later]));
  b.planets = { 7: tooLate };
  c.planets = Object.fromEntries(Array.from({ length: 42 }, (_, index) => [index, later]));
  a.checkpoints = { 1: first, 2: later, 3: tooLate };
  a.missions = [mission('AI', true, later)];
  b.missions = [mission('AI', true, later), mission('AI', false, tooLate)];
  c.missions = [mission('AI', true, null)];
  future.missions = [mission('AI', false, null)];
  a.ledger.push(
    fact(first, 'checkin'), fact(first, 'early.claim'), fact(first, 'early.unlock', { source: 'early', packDelta: 2 }),
    fact(later, 'mission.complete', { source: 'mission' }, 12), fact(later, 'hint.redeem'),
    fact(later, 'egg.buy', { source: 'egg', planet: 0, series: null }, -10),
    fact(later, 'egg.buy', { planet: 1, series: 0 }, -40),
    fact(later, 'egg.buy', { planet: 2 }, -10),
    fact(later, 'admin.inventory', { source: 'compensation', resource: 'planet:18', planet: 18, delta: 1 }),
    fact(later, 'admin.inventory', { source: 'compensation', packDelta: -1 }),
    fact(later, 'scan.station', { station: 'station-1', amount: 2 }),
    fact(later, 'mock.remote', { amount: 4 }), fact(later, 'pack.open', { count: 2 }),
    fact(tooLate, 'egg.buy', { source: 'egg', planet: 7, series: null }, -10),
  );
  future.ledger.push(fact(tooLate, 'checkin'), fact(tooLate, 'early.claim'));
  players.demo.ledger.push(fact(later, 'mock.photo', { source: 'photo', packDelta: 80 }));
  a.friends = { b: 'scan', demo: 'battle' };
  a.friendEstablishedAt = { b: first };
  b.friends = { a: 'battle', c: '對戰自動成為好友' };
  b.friendEstablishedAt = { a: later };
  c.friends = { b: '對戰自動成為好友', future: 'scan' };
  c.friendEstablishedAt = { future: tooLate };
  future.friends = { c: 'scan' };
  future.friendEstablishedAt = { c: tooLate };

  const { insights } = buildOrganizerMetrics(store, at);
  assert.deepEqual(insights.economy.coins, [{ source: 'egg', issued: 0, spent: 60 }, { source: 'mission', issued: 12, spent: 0 }]);
  assert.deepEqual(insights.economy.eggs, { random: 1, series: 1 });
  assert.deepEqual(insights.economy.packs, [
    { source: 'early', granted: 2, opened: 0 }, { source: 'pack', granted: 0, opened: 2 },
    { source: 'remote', granted: 4, opened: 0 }, { source: 'station', granted: 2, opened: 0 },
  ]);
  assert.deepEqual(insights.economy.planets, [0, 7, 42].map(value => ({ value, players: 1 })));
  assert.equal(insights.economy.completeSeries, 2);
  assert.equal(insights.economy.completeCollections, 1);
  assert.deepEqual(insights.economy.normalInventory, [3, 2, 4]);
  assert.equal(insights.economy.planetUnlocks.length, 42);
  assert.equal(insights.economy.planetUnlocks[0], 2);
  assert.equal(insights.economy.planetUnlocks[7], 1);
  assert.equal(insights.economy.planetUnlocks[18], 2);
  assert.equal(insights.economy.earlyClaims, 1);
  assert.equal(insights.economy.earlyUnlocked, 1);
  assert.equal(insights.checkpointMean, 2 / 3);
  assert.deepEqual(insights.missions.topics, [
    { category: '技術', tag: 'AI', own: true, assigned: 3, completed: 2, meanSeconds: 600 },
    { category: '技術', tag: 'AI', own: false, assigned: 1, completed: 0, meanSeconds: null },
  ]);
  assert.deepEqual(insights.missions.perPlayer, [{ value: 0, players: 1 }, { value: 1, players: 2 }]);
  assert.equal(insights.missions.fullyCompleted, 1);
  assert.equal(insights.missions.hintsRedeemed, 1);
  assert.deepEqual(insights.friends, {
    pairs: 2, methods: [{ method: 'battle', count: 1 }, { method: 'scan', count: 1 }],
    perPlayer: [{ value: 1, players: 2 }, { value: 2, players: 1 }],
  });
  assert.deepEqual(insights.populations.roles, [{ key: 'attendee', count: 2 }, { key: 'speaker', count: 1 }]);
  assert.deepEqual(insights.populations.opposing[0], { left: 'Vim派', right: 'VSCode派', leftCount: 1, rightCount: 1 });
  assert.equal(insights.populations.hashtags.find(row => row.key === 'AI').count, 2);
});

test('rolling scan anomalies count throttled attempts and distinct accounts, and battle pairs deduplicate', async () => {
  const ids = Array.from({ length: 25 }, (_, i) => `p-${i}`);
  const store = await fixture(ids);
  const hotTag = '04000000000001';
  const quietTag = '04000000000002';
  store.data.scanAttempts = [
    ...ids.map(playerId => ({ at: timestamp(3, 58, '30.000'), playerId, uid: hotTag, throttled: false })),
    ...Array.from({ length: 30 }, (_, i) => ({ at: timestamp(3, 58, `${30 + i % 2}.001`), playerId: ids[0], uid: quietTag, throttled: i > 28 })),
    ...ids.slice(1, 24).map(playerId => ({ at: timestamp(3, 59, '30.001'), playerId, uid: quietTag, throttled: false })),
    { at: timestamp(4, 0, '00.000001'), playerId: ids[24], uid: quietTag, throttled: false },
  ];
  for (let i = 0; i < 6; i++) battle(store.data.players, `live-${i}`, ids[0], ids[1], timestamp(3, 50 + i));
  battle(store.data.players, 'live-old', ids[1], ids[0], timestamp(3, 0));

  const { insights } = buildOrganizerMetrics(store, at);
  assert.deepEqual(insights.anomalies, [
    { kind: 'battle_pair', from: timestamp(3, 0), to: asOf, subjects: ids.slice(0, 2), count: 6 },
    { kind: 'scan_burst', from: timestamp(3, 57, '31.001'), to: timestamp(3, 58, '31.001'), subjects: [ids[0]], count: 31 },
    { kind: 'tag_burst', from: timestamp(3, 57, '30.000'), to: timestamp(3, 58, '30.000'), subjects: [hotTag], count: 25 },
  ]);
});

async function coreFor(state, id) {
  const core = new GameEngine({ storage: { read: async () => JSON.stringify(state), write: async () => {} },
    playerId: id, currentAttendee: () => null, clock: () => at });
  await core.initialize();
  return core;
}

test('live buckets do not cache checkpoint attempts or controls; exact closeout bypasses the bucket and freezes facts', async t => {
  const store = await fixture(['a', 'b']);
  const { players } = store.data;
  const demo = await coreFor(players.demo, 'demo');
  const engines = await Promise.all(['a', 'b'].map(async id => [id, await coreFor(players[id], id)]));
  t.after(() => { demo.dispose(); for (const [, engine] of engines) engine.dispose(); });
  store.data.audit.push({ at: timestamp(3, 0), action: 'phase', detail: '{"phase":"active"}' });
  players.a.tags = ['Vim派'];
  players.a.checkpoints = { 1: timestamp(3, 1) };
  const before = adminSnapshot(store, engines, demo, () => at);
  assert.equal(before.checkpoints[0].scans, 1);
  assert.equal(before.checkpoints[0].firstScan, timestamp(3, 1));
  assert.equal(before.checkpoints[0].unswept, false);
  assert.equal(before.checkpoints[1].unswept, true);
  assert.equal(before.checkpoints[1].firstScan, null);

  const next = timestamp(4, 1);
  store.data.eventControls = { battlesOpen: false, shopOpen: true };
  players.a.tags = ['VSCode派'];
  players.a.scans.first = { kind: 'checkpoint', checkpoint: { number: 1, result: 'collected' }, scannedAt: timestamp(3, 1) };
  players.a.scans.repeat = { kind: 'checkpoint', checkpoint: { number: 1, result: 'already_collected' }, scannedAt: next };
  players.b.scans.closed = { kind: 'checkpoint', checkpoint: { number: 1, result: 'not_open' }, scannedAt: next };
  const live = adminSnapshot(store, engines, demo, () => new Date(next));
  assert.equal(live.eventControls.battlesOpen, false);
  assert.equal(live.insights.asOf, asOf);
  assert.equal(live.checkpoints[0].lastScan, next);
  assert.equal(live.checkpoints[0].scans, 3);
  assert.equal(live.checkpoints[0].uniqueScanners, 2);
  assert.equal(live.checkpoints[0].collectedPlayers, 1);
  assert.equal(live.checkpoints[0].collectionRate, 1);
  assert.equal(adminSnapshot(store, engines, demo, () => new Date(timestamp(4, 5))).insights.asOf, timestamp(4, 5));

  const closeAt = new Date(timestamp(4, 6));
  store.data.phase = 'ended';
  const cachedCloseoutInputs = adminSnapshot(store, engines, demo, () => new Date(timestamp(4, 5, '30.000')));
  assert.equal(cachedCloseoutInputs.insights.battle.total, 0);
  battle(players, 'live-close', 'a', 'b', closeAt.toISOString());
  players.a.history.push(players.a.history.at(-1));
  const { heat, insights, metrics, stations, booths, checkpoints } = adminSnapshot(store, engines, demo, () => closeAt, { fresh: true });
  const frozen = buildCloseout(closeAt, engines, players, () => true, { heat, insights, metrics, stations, booths, checkpoints });
  assert.equal(frozen.report.insights.asOf, frozen.report.closedAt);
  assert.equal(frozen.report.heat.asOf, frozen.report.closedAt);
  assert.equal(frozen.recaps.a.wins, 1);
  assert.equal(frozen.recaps.b.losses, 1);
  assert.deepEqual(frozen.recaps.a.playedCards, [1, 1, 0]);
  assert.deepEqual(frozen.recaps.b.playedCards, [1, 0, 1]);
  assert.equal(frozen.report.checkpoints[1].unswept, false);
  assert.equal(frozen.report.insights.populations.opposing[0].rightCount, 1);
  const serialized = JSON.stringify(frozen);
  assert.doesNotMatch(serialized, /private@example.test|private-fixture-credential/);
  players.a.tags = ['Vim派'];
  players.a.checkpoints[2] = timestamp(4, 7);
  const updated = adminSnapshot(store, engines, demo, () => new Date(timestamp(4, 7)));
  assert.equal(updated.insights.populations.opposing[0].rightCount, 0);
  assert.equal(JSON.stringify(frozen), serialized);
});
