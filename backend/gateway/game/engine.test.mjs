import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountRole, EventPhase, GameEngine, GameSnapshot, HandCard, ScannerMode, Station, gameToWire } from './engine.ts';

class MemoryStorage {
  value = null;
  failWrite = false;
  async read() { return this.value; }
  async write(value) {
    if (this.failWrite) throw new Error('disk unavailable');
    this.value = value;
  }
}

const start = '2026-03-28T09:00:00.000Z';
const tags = ['AI', 'Vim派', '夜貓族'];
const random = { nextInt: () => 0 };
const code = expected => error => error.localizedMessage?.code === expected;

async function checkedIn(options = {}) {
  const game = new GameEngine({ storage: new MemoryStorage(), random, clock: () => new Date(start), initialPhase: EventPhase.active, ...options });
  await game.bindBadge(GameEngine.selfUid);
  await game.saveProfile(tags, '');
  return game;
}

test('removing a built-in station survives reload and reconfiguration preserves prior claims', async () => {
  const storage = new MemoryStorage();
  const game = await checkedIn({ storage });
  const fixtureUid = GameEngine.stationUid(1);
  const localUid = 'AABBCCDDEEFF01';
  const station = game.stations.find(s => s.id === 'station-1');
  await game.configureRole(AccountRole.staff);
  await game.bindStation(localUid, station.id);
  const before = game.packs;
  assert.equal((await game.scan(fixtureUid, 'initial')).message.code, 'stationPacks');

  await game.removeStation(station.id);
  assert.ok(!game.stations.some(s => s.id === station.id));
  const restored = new GameEngine({ storage, random });
  await restored.initialize();
  assert.ok(!restored.stations.some(s => s.id === station.id));
  await assert.rejects(restored.scan(fixtureUid, 'removed'), code('stationNotFound'));
  assert.equal(restored.packs, before + station.packs);

  await restored.configureStation(station);
  assert.equal((await restored.scan(localUid, 'unbound')).kind, 'unknown');
  assert.equal((await restored.scan(fixtureUid, 'restored')).message.code, 'stationLimit');
  assert.equal(restored.packs, before + station.packs);
});

test('checkpoint removal persists without deleting prior claims, earned cards, or hints', async () => {
  const storage = new MemoryStorage();
  const game = await checkedIn({ storage });
  const fixtureUid = GameEngine.checkpointUid(1);
  const customUid = 'AABBCCDDEEFF02';
  await game.adjustInventory({ resource: 'hintCredits', delta: 1, expected: 0, reason: 'Test checkpoint hints' });
  assert.equal((await game.redeemHint()).args.number, 1);
  assert.equal((await game.scan(fixtureUid, 'fixture-claim')).message.code, 'checkpointFound');
  await game.configureCheckpoint(9999, '  Rooftop  ');
  assert.equal(game.checkpoints.at(-1).area, 'Rooftop');
  const saved = JSON.parse(storage.value);
  saved.bindings[customUid] = 'checkpoint-9999';
  storage.value = JSON.stringify(saved);
  const bound = new GameEngine({ storage, random });
  await bound.initialize();
  assert.equal((await bound.scan(customUid, 'custom-claim')).message.code, 'checkpointFound');
  const hand = bound.hand;
  const coins = bound.coins;
  await bound.removeCheckpoint(1);
  await bound.removeCheckpoint(9999);

  const restored = new GameEngine({ storage, random });
  await restored.initialize();
  assert.ok(restored.checkpoints.every(p => p.number !== 1 && p.number !== 9999));
  await assert.rejects(restored.scan(fixtureUid, 'removed-fixture'), code('checkpointNotFound'));
  await restored.configureCheckpoint(1, 'New area');
  await restored.configureCheckpoint(9999, 'Rooftop');
  assert.equal(restored.checkpoints[0].hint.args.area, 'New area');
  assert.equal((await restored.scan(fixtureUid, 'fixture-again')).message.code, 'checkpointRepeat');
  assert.equal((await restored.scan(customUid, 'unbound')).kind, 'unknown');
  restored.useGlobalBindings({ [customUid]: 'checkpoint-9999' });
  assert.equal((await restored.scan(customUid, 'custom-again')).message.code, 'checkpointRepeat');
  assert.deepEqual(restored.hand, hand);
  assert.equal(restored.coins, coins);
});

test('profile edits preserve assigned topics and earned cards but use current tag bounds', async () => {
  const game = await checkedIn();
  await game.scan(GameEngine.checkpointUid(1), 'reward');
  const before = gameToWire(game);
  const updatedTags = ['AI', 'VSCode派', '夜貓族'];
  await game.saveProfile(updatedTags, ' contact ', { nickname: ' New nickname ' });
  const after = gameToWire(game);
  assert.equal(after.me.name, 'New nickname');
  assert.equal(after.me.contact, 'contact');
  assert.deepEqual(after.me.tags, updatedTags);
  assert.deepEqual(after.missions, before.missions);
  assert.deepEqual(after.hand, before.hand);
  assert.deepEqual(after.checkpoints, before.checkpoints);
  await assert.rejects(game.saveProfile(['AI'], '', { nickname: 'Invalid' }), code('categoryTagCount'));
  assert.equal(game.me.name, 'New nickname');
});

test('validated profile can check in after tag bounds change; new missions use the configured pairs', async () => {
  const storage = new MemoryStorage();
  const game = new GameEngine({ storage, random });
  await game.initialize();
  await game.saveProfile(tags, '');
  const previous = game.parameters;
  await assert.rejects(game.configureParameters({ tagMin: 3, tagMax: 2 }), code('tagBoundsInvalid'));
  await assert.rejects(game.configureParameters({ missionCount: 3 }), code('parameterRange'));
  assert.deepEqual(game.parameters, previous);
  await game.configureParameters({ tagMin: 2, tagMax: 2, missionCount: 2, missionTarget: 5 });
  const restored = new GameEngine({ storage, random });
  await restored.setMockPhase(EventPhase.active);
  await restored.bindBadge(GameEngine.selfUid);
  assert.equal(restored.checkedIn, true);
  assert.deepEqual(restored.me.tags, tags);
  assert.equal(restored.missions.length, 2);
  assert.equal(restored.missions[0].category, restored.missions[1].category);
  assert.deepEqual(restored.missions.map(m => [m.own, m.target]), [[true, 5], [false, 5]]);
  await assert.rejects(restored.saveProfile(tags, ''), error =>
    error.localizedMessage?.code === 'categoryTagCount' && error.localizedMessage.args.min === 2);
  const topics = restored.missions.map(m => m.tag);
  await restored.configureParameters({ missionCount: 6, missionTarget: 3 });
  assert.deepEqual(restored.missions.map(m => m.tag), topics);
  assert.ok(restored.missions.every(mission => mission.target === 3));
});

test('Dart v1 receipts migrate without awarding twice or leaking core storage', async () => {
  const game = await checkedIn();
  const checkpoint = GameEngine.checkpointUid(1);
  await game.scan(checkpoint, 'legacy-scan');
  const before = game.hand;
  const save = JSON.parse(game.exportState());
  delete save.role;
  delete save.boothId;
  delete save.recipients;
  delete save.stationConfigs;
  delete save.checkpointConfigs;
  save.staff = true;
  save.checkpoints[1] = '2026-03-28T09:00:00.000456Z';
  const receipt = save.scans['legacy-scan'];
  delete receipt.mode;
  delete receipt.assignedBooth;
  delete receipt.repeated;
  delete receipt.message;
  const storage = new MemoryStorage();
  storage.value = JSON.stringify(save);
  const restored = new GameEngine({ storage, random });
  await restored.initialize();
  assert.equal(restored.role, AccountRole.staff);
  assert.deepEqual(restored.hand, before);
  assert.equal(JSON.parse(storage.value).staff, undefined);
  assert.equal((await restored.scan(checkpoint, 'legacy-scan')).message.code, 'scan.checkpoint');
  assert.deepEqual(restored.hand, before);
  await assert.rejects(restored.scan(checkpoint, 'legacy-scan', { mode: ScannerMode.staff }), code('scanIdConflict'));
  const wire = gameToWire(restored);
  assert.equal(wire.checkpoints[0].collectedAt, save.checkpoints[1]);
  for (const field of ['staff', 'scans', 'bag', 'bindings', 'recipients', 'checkpointConfigs']) assert.ok(!Object.hasOwn(wire, field));
  assert.deepEqual(gameToWire(GameSnapshot.fromJson(JSON.parse(JSON.stringify(wire)))), wire);
});

test('a failed commit rolls back scan intent, receipt, and checkpoint reward without poisoning the mutation queue', async () => {
  const storage = new MemoryStorage();
  const game = await checkedIn({ storage });
  const fixture = GameEngine.playerUid(1);
  const checkpoint = GameEngine.checkpointUid(1);
  const before = storage.value;
  storage.failWrite = true;
  await assert.rejects(game.scan(fixture, '__proto__'), code('storageFailure'));
  await assert.rejects(game.scan(checkpoint, 'checkpoint'), code('storageFailure'));
  assert.equal(game.exportState(), before);
  storage.failWrite = false;
  await assert.rejects(game.requestFriend(fixture), code('scanFirst'));
  await game.scan(fixture, '__proto__');
  await game.requestFriend(fixture);
  await game.simulateReciprocalScan(fixture);
  assert.equal(game.friends[0].id, fixture);
  await game.scan(checkpoint, 'checkpoint');
  const after = game.hand;
  await game.scan(checkpoint, 'checkpoint');
  assert.deepEqual(game.hand, after);
  assert.equal(game.checkpoints[0].collectedAt.toISOString(), start);
});

test('late battle taps catch up from prior deadlines and retain numeric v1/v3 card fields', async () => {
  let time = Date.parse(start);
  const game = await checkedIn({ clock: () => new Date(time) });
  const player = GameEngine.playerUid(1);
  await game.scan(player, 'player');
  await game.inviteBattle(player);
  await game.simulateReciprocalScan(player);
  time += 10_000;
  await game.playCard(HandCard.rock);
  assert.equal(game.battle.rounds.length, 1);
  assert.equal(game.battle.rounds[0].mine, HandCard.scissors);
  assert.equal(game.battle.rounds[0].automatic, true);
  assert.equal(game.hand[1], 4);
  time += 30_000;
  await game.tick();
  assert.equal(game.battle.finished, true);
  assert.equal(game.history[0].at.getTime(), Date.parse(start) + 30_000);
  assert.equal(game.cooldownUntil.getTime(), Date.parse(start) + 90_000);
  assert.equal(game.points, 1);
  assert.equal(game.coins, 10);
  const persisted = JSON.parse(game.exportState());
  const wire = gameToWire(game);
  assert.deepEqual(wire.battle.rounds, persisted.battle.rounds);
  assert.deepEqual(wire.battle.rounds.map(r => r.mine), [0, 0, 0]);
  assert.equal(typeof wire.history[0].reward, 'number');
  assert.ok(wire.battle.rounds.every(round => round.opponentAutomatic && !round.opponentWild));
  assert.equal(wire.history[0].newFriend, true);
  assert.deepEqual(wire.history[0].completedMissions, []);
  assert.equal(wire.friendMethods[player], 'battle');
  assert.deepEqual(wire.battle.opponentHand, [0, 0, 0, 0]);
  assert.ok(!Object.hasOwn(persisted.battle.opponent, 'roles'));
  assert.deepEqual(wire.battle.opponent.roles, ['會眾']);
});

test('legacy battle wire fills missing round, peek and settlement flags without disclosing a hand', async () => {
  const game = await checkedIn();
  const player = GameEngine.playerUid(1);
  await game.scan(player, 'player');
  await game.inviteBattle(player);
  await game.simulateReciprocalScan(player);
  await game.playCard(HandCard.rock);
  await game.playCard(HandCard.rock);
  const legacy = JSON.parse(JSON.stringify(gameToWire(game)));
  for (const battle of [legacy.battle, legacy.history[0].battle]) {
    delete battle.opponentPeekUsed;
    for (const round of battle.rounds) {
      delete round.opponentAutomatic;
      delete round.opponentWild;
    }
    battle.opponentHand = [2, 4, 4, 0];
  }
  delete legacy.history[0].newFriend;
  delete legacy.history[0].completedMissions;
  const restored = gameToWire(GameSnapshot.fromJson(legacy));
  assert.equal(restored.battle.opponentPeekUsed, false);
  assert.deepEqual(restored.battle.opponentHand, [0, 0, 0, 0]);
  assert.ok(restored.battle.rounds.every(round => !round.opponentAutomatic && !round.opponentWild));
  assert.equal(restored.history[0].newFriend, false);
  assert.deepEqual(restored.history[0].completedMissions, []);
});

test('early claim snapshots config and unlocks only unowned planets without spending or duplicate awards', async () => {
  const storage = new MemoryStorage();
  const game = new GameEngine({ storage, random, clock: () => new Date(start) });
  await game.configureParameters({ earlyPlanets: 4, earlyPacks: 2 });
  await game.claimEarly();
  await game.configureParameters({ earlyPlanets: 0, earlyPacks: 7 });
  const seeded = JSON.parse(storage.value);
  for (let planet = 0; planet < 41; planet++) seeded.planets[planet] = start;
  seeded.seriesRewards = [0, 1, 2, 3, 4];
  storage.value = JSON.stringify(seeded);
  const restored = new GameEngine({ storage, random, clock: () => new Date(start) });
  await restored.setMockPhase(EventPhase.active);
  await restored.saveProfile(tags, '');
  await restored.bindBadge(GameEngine.selfUid);
  const unlocked = gameToWire(restored);
  assert.equal(unlocked.planets.length, 42);
  assert.equal(unlocked.earlyUnlocked, true);
  assert.deepEqual(unlocked.earlyReward, { planets: 4, packs: 2 });
  assert.deepEqual(unlocked.ledger.find(e => e.reason === 'early.unlock').args, {
    source: 'early', packDelta: 2, planets: [41],
  });
  assert.equal(unlocked.packs, 3); // The newly completed series also earns an independent pack.
  assert.equal(unlocked.coins, 0);
  await restored.claimEarly();
  assert.equal(restored.packs, unlocked.packs);
  assert.equal(restored.ledger.filter(e => e.reason === 'early.unlock').length, 1);
});

test('egg guards and configured settlement report exact new-series awards without retroactive gains', async () => {
  const storage = new MemoryStorage();
  const game = await checkedIn({ storage });
  await game.configureParameters({ seriesEggPrice: 11, seriesWildCards: 0, seriesPeekCards: 3 });
  await game.adjustInventory({ resource: 'coins', delta: 9, expected: 0, reason: 'Buyer budget' });
  await assert.rejects(game.buyEgg({ series: 0 }), error =>
    error.localizedMessage?.code === 'coinsShort' && error.localizedMessage.args.amount === 2);
  assert.equal(game.coins, 9);
  assert.equal(game.planets.size, 0);
  const data = JSON.parse(storage.value);
  for (let planet = 0; planet < 6; planet++) data.planets[planet] = start;
  data.coins = 15;
  storage.value = JSON.stringify(data);
  const restored = new GameEngine({ storage, random, clock: () => new Date(start) });
  const hatched = await restored.buyEgg({ series: 0 });
  assert.deepEqual({ ...hatched }, { planet: 6, seriesCompleted: true, seriesWildCards: 0, seriesPeekCards: 3, seriesPacks: 1 });
  assert.equal(restored.coins, 4);
  assert.equal(restored.peekCards, 3);
  assert.equal(restored.hand[3], 0);
  const purchase = restored.ledger.find(e => e.reason === 'egg.buy');
  assert.equal(purchase.coins, -11);
  assert.deepEqual(purchase.args, { source: 'egg', planet: 6, series: 0 });
  await assert.rejects(restored.buyEgg({ series: 0 }), code('seriesOwned'));
  assert.equal(restored.coins, 4);
  await restored.configureParameters({ seriesWildCards: 6, seriesPeekCards: 0 });
  assert.equal(restored.peekCards, 3);
  assert.equal(restored.hand[3], 0);
  assert.equal(restored.packs, 1);
});

test('local station window, complete-claim stock requirement and pack receipt also survive reload', async () => {
  let time = Date.parse(start);
  const storage = new MemoryStorage();
  const clock = () => new Date(time);
  const game = await checkedIn({ storage, clock });
  const uid = GameEngine.stationUid(1);
  await game.configureStation(new Station({
    id: 'station-1', name: 'Schedule', packs: 2, limit: 2, remaining: 3,
    opensAt: '2026-03-28T17:00:01+08:00', closesAt: '2026-03-28T17:00:02+08:00',
  }));
  assert.equal((await game.scan(uid, 'closed')).station.result, 'closed');
  time += 1000;
  assert.equal((await game.scan(uid, 'claim')).station.result, 'claimed');
  assert.equal((await game.scan(uid, 'no-partial')).station.result, 'sold_out');
  const before = storage.value;
  storage.failWrite = true;
  await assert.rejects(game.openPacks({ requestId: 'failed', all: true }), code('storageFailure'));
  assert.equal(storage.value, before);
  storage.failWrite = false;
  const cards = await game.openPacks({ requestId: 'failed', all: true });
  const hand = game.hand;
  assert.equal(cards.length, 6);
  time += 1000;
  const restarted = new GameEngine({ storage, random, clock });
  const replay = await restarted.openPacks({ requestId: 'failed', all: true });
  assert.deepEqual(replay, cards);
  assert.deepEqual(restarted.hand, hand);
  assert.equal(restarted.packs, 0);
  await assert.rejects(restarted.openPacks({ requestId: 'failed', all: false }), code('packOpenIdConflict'));
  assert.equal((await restarted.scan(uid, 'closed-again')).station.result, 'closed');
});

test('configured postcard threshold unlocks only once and is not revoked by later settings', async () => {
  const game = await checkedIn();
  await game.configureParameters({ postcardThreshold: 2 });
  const uid = GameEngine.checkpointUid;
  assert.equal((await game.scan(uid(1), 'first')).checkpoint.postcardUnlocked, false);
  assert.equal((await game.scan(uid(2), 'second')).checkpoint.postcardUnlocked, true);
  await game.configureParameters({ postcardThreshold: 10 });
  assert.equal((await game.scan(uid(2), 'repeat')).checkpoint.postcardUnlocked, false);
  assert.equal((await game.scan(uid(3), 'third')).checkpoint.postcardUnlocked, false);
  assert.equal(game.postcardUnlocked, true);
});
