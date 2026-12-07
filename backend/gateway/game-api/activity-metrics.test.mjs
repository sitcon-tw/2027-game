import assert from 'node:assert/strict';
import test from 'node:test';
import { freshState } from '../game/state.ts';
import { buildHeat, presentPlayerIds } from './activity-metrics.ts';
import { Store } from './store.ts';

const asOf = '2027-02-20T04:00:00.000Z';
const windowStart = '2027-02-20T03:00:00.000Z';
const justInside = '2027-02-20T03:00:00.000001Z';
const justAfter = '2027-02-20T04:00:00.000001Z';
const at = new Date(asOf);

async function fixture(hands = []) {
  const players = {};
  const accounts = {};
  const playerActivity = {};
  for (const [index, hand] of hands.entries()) {
    const id = `player-${index}`;
    players[id] = { ...freshState(id, 'active'), checkedIn: true, hand };
    accounts[id] = { credentialHash: 'fixture', status: 'active' };
    playerActivity[id] = { lastActionAt: asOf };
  }
  const store = new Store({
    load: () => JSON.stringify({ version: 2, players, accounts, ...(hands.length ? { playerActivity } : {}), phase: 'active',
      audit: [], parameters: {}, stations: {}, bindings: {}, bindingConflicts: [] }),
  });
  await store.load();
  return store;
}

function battle(store, id, a, b, time = asOf) {
  for (const [mine, opponent] of [[a, b], [b, a]]) {
    store.data.players[mine].history.push({
      at: time, points: 1, coins: 10, reward: 0,
      battle: { id, opponent: { id: opponent }, deadline: time, accepted: true, finished: true,
        peekUsed: false, opponentHand: [], rounds: [] },
    });
  }
}

function grant(at, source, facts) {
  return { at, reason: 'award', detail: '', coins: 0, args: { source, ...facts } };
}

test('no qualifying activity yields zero ratios and one recommended pack', async () => {
  const store = await fixture();
  assert.deepEqual(presentPlayerIds(store, at), []);
  assert.deepEqual(buildHeat(store, at), {
    asOf, windowStart, present: 0, completedBattles: 0, participants: 0, lambda: 0, participationRate: 0,
    otherCards: 0, supplyPerPlayer: 0, shortageRate: 0, medianHand: 0, netGap: 0, basePacks: 1,
    adjustment: 0, recommendedPacks: 1,
  });
});

test('presence uses only active accounts with actions in the lower-exclusive, upper-inclusive hour', async () => {
  const store = await fixture(Array.from({ length: 7 }, () => [4, 4, 4, 0]));
  const { accounts, players, playerActivity } = store.data;
  playerActivity['player-0'].lastActionAt = justInside;
  playerActivity['player-1'].lastActionAt = windowStart;
  playerActivity['player-2'].lastActionAt = justAfter;
  playerActivity['player-3'] = { lastAppAt: asOf };
  accounts['player-4'].status = 'disabled';
  accounts['player-5'].status = 'removed';
  players['player-6'].checkedIn = false;
  playerActivity.unregistered = { lastActionAt: asOf };
  assert.deepEqual(presentPlayerIds(store, at).sort(), ['player-0', 'player-6']);
});

test('ten connected matches for ten present players recommend two packs, or three at 10% shortage', async () => {
  const store = await fixture(Array.from({ length: 10 }, () => [1, 1, 0, 1]));
  for (let i = 0; i < 10; i++) battle(store, `live-${i}`, `player-${i}`, `player-${(i + 1) % 10}`);
  battle(store, 'mock-battle-1', 'player-0', 'player-1');
  const balanced = buildHeat(store, at);
  assert.equal(balanced.completedBattles, 10);
  assert.equal(balanced.participants, 10);
  assert.equal(balanced.participationRate, 1);
  assert.equal(balanced.lambda, 2);
  assert.equal(balanced.netGap, 4.3);
  assert.equal(balanced.medianHand, 3);
  assert.equal(balanced.shortageRate, 0);
  assert.equal(balanced.basePacks, 2);
  assert.equal(balanced.recommendedPacks, 2);

  store.data.players['player-0'].hand[3] = 0;
  store.data.players['player-0'].peek = 5;
  const shortage = buildHeat(store, at);
  assert.equal(shortage.shortageRate, 0.1);
  assert.equal(shortage.adjustment, 1);
  assert.equal(shortage.recommendedPacks, 3);
});

test('the even-population median averages the middle hands and high stock reduces the recommendation', async () => {
  const store = await fixture([40, 29, 20, 31].map(size => [size, 0, 0, 0]));
  for (let i = 0; i < 4; i++) battle(store, `live-${i}`, 'player-0', 'player-1');
  const surplus = buildHeat(store, at);
  assert.equal(surplus.medianHand, 30);
  assert.equal(surplus.participants, 2);
  assert.equal(surplus.participationRate, 0.5);
  assert.equal(surplus.basePacks, 2);
  assert.equal(surplus.adjustment, -1);
  assert.equal(surplus.recommendedPacks, 1);

  const quiet = await fixture([[40, 0, 0, 0]]);
  assert.equal(buildHeat(quiet, at).recommendedPacks, 1);
});

test('heat counts only in-window settled matches and checkpoint, station, photo and series supply', async () => {
  const store = await fixture([[12, 0, 0, 0], [12, 0, 0, 0], [12, 0, 0, 0]]);
  store.data.playerActivity['player-2'] = { lastAppAt: asOf };
  battle(store, 'live-window-start', 'player-0', 'player-1', windowStart);
  battle(store, 'live-just-inside', 'player-0', 'player-2', justInside);
  battle(store, 'live-window-end', 'player-0', 'player-2');
  battle(store, 'live-just-after', 'player-0', 'player-1', justAfter);
  store.data.players.demo = freshState('demo', 'active');
  battle(store, 'live-synthetic', 'player-0', 'demo');
  store.data.players.demo.ledger.push(grant(asOf, 'station', { packDelta: 500 }));
  const { ledger } = store.data.players['player-0'];
  ledger.push(
    grant(windowStart, 'station', { packDelta: 50 }),
    grant(justInside, 'station', { packDelta: 2 }),
    grant(justInside, 'checkpoint', { card: 1, cardDelta: 1 }),
    grant(asOf, 'checkpoint', { card: 2, cardDelta: 1 }),
    grant(asOf, 'checkpoint', { card: 3, cardDelta: 1 }),
    grant(asOf, 'checkpoint', { card: 0, cardDelta: -1 }),
    grant(asOf, 'photo', { packDelta: 1 }),
    grant(asOf, 'series', { packDelta: 1, card: 3, cardDelta: 1, peekDelta: 1 }),
    grant(justAfter, 'checkpoint', { card: 0, cardDelta: 1 }),
    grant(asOf, 'pack', { packDelta: -4, cardDeltas: [4, 4, 4, 0] }),
    grant(asOf, 'battle', { card: 2, cardDelta: 1 }),
    grant(asOf, 'checkin', { cardDeltas: [4, 4, 4, 0] }),
    grant(asOf, 'compensation', { card: 2, cardDelta: 6, packDelta: 1 }),
    ...['agenda', 'remote', 'early'].map(source => grant(asOf, source, { packDelta: 5 })),
  );
  const heat = buildHeat(store, at);
  assert.equal(heat.completedBattles, 2);
  assert.equal(heat.participants, 1);
  assert.equal(heat.participationRate, 0.5);
  assert.equal(heat.otherCards, 14);
  assert.equal(heat.supplyPerPlayer, 7);
  assert.equal(heat.basePacks, 1);
  assert.equal(heat.recommendedPacks, 1);
});
