import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { decodeJwt, decodeProtectedHeader, SignJWT } from 'jose';
import { createGameWorker } from './worker.ts';
import { GameApi } from './routes.ts';

const tagUri = uid => `https://2027-game.sitcon.party/tag/${uid}`;
const issuedToken = () => randomBytes(24).toString('base64url');
const profileTags = ['AI', 'Vim派', '夜貓族'];

function expectError({ status, payload }, expectedStatus, code, message, args = {}) {
  assert.equal(status, expectedStatus);
  assert.deepEqual(payload.error, { code, message: { code: message, args } });
}

async function fixture(t, {
  remoteStationFixtures = false, savedDocument, jwtKey = randomBytes(32), initialTime, earlyBirdCodeSha256, adminActor,
} = {}) {
  let document = savedDocument ?? JSON.stringify({ version: 2, players: {}, audit: [], phase: 'before',
    parameters: {}, stations: {}, bindings: {}, bindingConflicts: [] });
  let failWrite = false;
  let now = new Date(initialTime ?? '2026-11-22T09:00:00.000Z');
  const worker = createGameWorker({
    jwtKey,
    remoteStationFixtures,
    earlyBirdCodeSha256,
    adminActor,
    clock: () => now,
    persistence: {
      load: async () => document,
      save: async next => {
        if (failWrite) {
          failWrite = false;
          throw new Error('fixture write failed');
        }
        document = next;
      },
      ensureAvailable() {},
    },
  });
  const listening = once(worker, 'listening');
  worker.listen(0, '127.0.0.1');
  await listening;
  t.after(async () => {
    await new Promise(resolve => worker.close(resolve));
    await worker.drain();
  });
  const base = `http://127.0.0.1:${worker.address().port}`;
  async function request(path, { token, post } = {}) {
    const headers = {};
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    if (post !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(base + path, {
      method: post === undefined ? 'GET' : 'POST',
      headers,
      body: typeof post === 'string' ? post : JSON.stringify(post),
    });
    return { status: response.status, payload: await response.json() };
  }
  function success({ status, payload }) {
    assert.equal(status, 200, JSON.stringify(payload));
    return payload.data;
  }
  const admin = (action, args) => request('/api/admin/actions', { post: { action, args } });
  const action = (device, name, args) => request(`/api/players/${device.id}/actions`, {
    token: device.token, post: { action: name, args },
  });
  const state = async device => success(await request(`/api/players/${device.id}/state`, { token: device.token })).state;
  const login = token => request('/api/session/login', { token, post: {} });
  const logout = token => request('/api/session/logout', { token, post: {} });
  const readState = (id, token) => request(`/api/players/${id}/state`, { token });
  async function createPlayer() {
    const credential = issuedToken();
    success(await admin('importUsers', { list: credential }));
    const { playerId, accessToken } = success(await login(credential));
    return { id: playerId, token: accessToken, credential };
  }
  async function registerTags(...uids) {
    return success(await admin('importNfcTags', { list: uids.join('\n') }));
  }
  success(await request('/api/health'));
  return {
    request, success, admin, action, state, createPlayer, registerTags, login, logout, readState, jwtKey,
    nextWriteFails: () => { failWrite = true; },
    advance: ms => { now = new Date(now.getTime() + ms); },
    get document() { return document; },
  };
}

test('request JSON rejects invalid Unicode without changing state and accepts valid Unicode', async t => {
  const api = await fixture(t);
  const player = await api.createPlayer();
  const before = api.document;
  for (const post of [
    { note: ['\ud800'] },
    { note: [{ '\udfff': 1.5 }] },
    { note: 'a\0b' },
  ]) {
    expectError(await api.request('/api/session/login', { post }), 400, 'invalid_json', 'apiInvalidJson');
  }
  assert.equal(api.document, before);
  api.success(await api.request('/api/health'));

  const contact = '聯絡 🪐 \\uD800';
  const profile = JSON.stringify({ action: 'saveProfile', args: { tags: profileTags, contact } })
    .replace('🪐', '\\ud83e\\ude90');
  api.success(await api.request(`/api/players/${player.id}/actions`, { token: player.token, post: profile }));
  assert.equal(JSON.parse(api.document).players[player.id].contact, contact);
});

async function checkedInPlayers(api, count) {
  api.success(await api.admin('phase', { phase: 'active' }));
  const players = await Promise.all(Array.from({ length: count }, () => api.createPlayer()));
  for (const [i, player] of players.entries()) player.uid = `04A701${String(i + 1).padStart(8, '0')}`;
  await api.registerTags(...players.map(player => player.uid));
  for (const player of players) {
    api.success(await api.action(player, 'bindBadge', { uid: player.uid }));
    api.success(await api.action(player, 'saveProfile', { tags: profileTags, contact: `@${player.id}` }));
  }
  return players;
}

const scanPeer = (api, actor, peer, scanId, mode) => api.action(actor, 'scan', { uid: peer.uid, scanId, mode });

test('role roster keeps public labels separate from scanner authorization and audits changes', async t => {
  const api = await fixture(t, { adminActor: 'roster-organizer' });
  const [a, b] = await checkedInPlayers(api, 2);
  const unmatched = `p-${'a'.repeat(32)}`;
  const list = `player_id,privateNotes\n${a.id},private-note\n${a.id},ignored\n${unmatched},not-issued`;
  api.nextWriteFails();
  expectError(await api.admin('importRoleRoster', { role: 'staff', list }), 503, 'storage_unavailable', 'apiInternalError');
  assert.deepEqual((await api.state(a)).me.roles, ['會眾']);
  const imported = api.success(await api.admin('importRoleRoster', { role: 'staff', list, actor: 'fake' }));
  assert.deepEqual(imported.rosterImport, { role: 'staff', matched: 1, added: 1, unchanged: 0, unmatched: [unmatched] });
  assert.equal(imported.players.find(p => p.id === a.id).role, 'user');
  assert.deepEqual(imported.players.find(p => p.id === a.id).roleLabels, ['attendee', 'staff']);
  assert.deepEqual(imported.players.find(p => p.id === b.id).roleLabels, ['attendee']);
  assert.equal(imported.audit[0].actor, 'roster-organizer');
  assert.deepEqual(JSON.parse(imported.audit[0].detail), { role: 'staff', source: 'roster', playerIds: [a.id], unmatchedCount: 1 });
  assert.ok(!api.document.includes('private-note'));
  const replay = api.success(await api.admin('importRoleRoster', { role: 'staff', list })).rosterImport;
  assert.equal(replay.added, 0);
  assert.equal(replay.unchanged, 1);
  assert.deepEqual((await api.state(a)).me.roles, ['會眾', '工作人員']);
  assert.equal((await scanPeer(api, a, b, 'unauthorized-staff', 'staff')).status, 403);
  const result = api.success(await scanPeer(api, b, a, 'see-staff-label')).result;
  assert.deepEqual(result.player.roles, ['會眾', '工作人員']);

  api.success(await api.admin('role', { playerId: a.id, role: 'staff' }));
  const removed = api.success(await api.admin('setRoleLabel', { playerId: a.id, role: 'staff', enabled: false }));
  assert.equal(JSON.parse(removed.audit[0].detail).source, 'manual');
  assert.deepEqual((await api.state(a)).me.roles, ['會眾']);
  assert.equal((await api.state(a)).role, 'staff');
  const restored = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey });
  assert.deepEqual((await restored.state(a)).me.roles, ['會眾']);
});

test('badge reissue ranking counts real replacements and only lists attendees', async t => {
  const api = await fixture(t);
  const [first, tied, third, staff, speaker, merchant, removed, initial] = await checkedInPlayers(api, 8);
  const uids = Array.from({ length: 11 }, (_, index) => `04A702${String(index + 1).padStart(8, '0')}`);
  await api.registerTags(...uids);
  const replace = (player, expectedUid, uid) => api.admin('replaceBadge', { playerId: player.id, expectedUid, uid });
  const snapshot = async worker => worker.success(await worker.request('/api/admin/state'));
  assert.deepEqual((await snapshot(api)).badgeReissueRanking, []);

  api.success(await api.admin('setRoleLabel', { playerId: staff.id, role: 'staff', enabled: true }));
  api.success(await api.admin('setRoleLabel', { playerId: speaker.id, role: 'speaker', enabled: true }));
  api.success(await api.admin('role', { playerId: merchant.id, role: 'booth', boothId: 'booth-1' }));
  for (const [index, player] of [first, tied, third, staff, speaker, merchant, removed].entries()) {
    api.success(await replace(player, player.uid, tagUri(uids[index])));
  }
  api.success(await replace(first, uids[0], uids[7]));
  api.success(await replace(tied, uids[1], uids[8]));
  api.success(await replace(third, uids[2], tagUri(uids[2])));
  expectError(await replace(third, third.uid, uids[9]), 409, 'game_rule', 'badgeBindingChanged');
  api.nextWriteFails();
  expectError(await replace(third, uids[2], uids[9]), 503, 'storage_unavailable', 'apiInternalError');
  api.success(await api.admin('unbindBadge', { playerId: initial.id, uid: initial.uid }));
  api.success(await replace(initial, '', uids[10]));
  api.success(await api.admin('setUserStatus', { playerId: removed.id, expectedStatus: 'active', status: 'removed' }));

  const expected = [first, tied].sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id }) => ({ playerId: id, name: `測試會眾 ${id}`, reissues: 2, rank: 1 }));
  expected.push({ playerId: third.id, name: `測試會眾 ${third.id}`, reissues: 1, rank: 3 });
  assert.deepEqual((await snapshot(api)).badgeReissueRanking, expected);
  assert.equal(Object.hasOwn(await api.state(first), 'badgeReissueRanking'), false);

  const saved = JSON.parse(api.document);
  const legacyNoOp = { ...saved.audit.find(entry => entry.action === 'replaceBadge'), playerId: third.id,
    detail: JSON.stringify({ playerId: third.id, expectedUid: uids[2], uid: uids[2].match(/../g).join(':').toLowerCase() }) };
  // Older successful reissues still count beyond the dashboard's latest 200 audit rows.
  saved.audit.push(...Array.from({ length: 200 }, () => legacyNoOp));
  const restored = await fixture(t, { savedDocument: JSON.stringify(saved), jwtKey: api.jwtKey });
  assert.deepEqual((await snapshot(restored)).badgeReissueRanking, expected);
});

test('admin history returns only the selected player, with a stable private cursor', async t => {
  const api = await fixture(t);
  const [a, b] = await checkedInPlayers(api, 2);
  const page = api.success(await api.admin('playerHistory', { playerId: a.id, limit: 1 }));
  assert.deepEqual(Object.keys(page), ['playerHistory']);
  assert.equal(page.playerHistory.entries.length, 1);
  assert.ok(page.playerHistory.nextCursor);
  const next = api.success(await api.admin('playerHistory',
    { playerId: a.id, limit: 1, before: page.playerHistory.nextCursor })).playerHistory;
  assert.equal(next.entries.length, 1);
  assert.ok(next.entries[0].position < page.playerHistory.entries[0].position);
  for (const value of [page, next]) {
    const json = JSON.stringify(value);
    for (const privateValue of [a.credential, b.credential, a.uid, b.uid, b.id, `@${a.id}`]) {
      assert.ok(!json.includes(privateValue));
    }
  }
  expectError(await api.admin('playerHistory', { playerId: b.id, before: page.playerHistory.nextCursor }),
    422, 'invalid_argument', 'invalidHistoryCursor');
  expectError(await api.action(a, 'playerHistory', { playerId: a.id }), 403, 'player_action_forbidden', 'apiPlayerActionForbidden');
});

test('Early Bird rejects missing or malformed digest configuration without exposing proof', async t => {
  const code = 'A'.repeat(32);
  const digest = createHash('sha256').update(code).digest('hex');
  for (const earlyBirdCodeSha256 of [undefined, digest.toUpperCase(), `${digest.slice(1)}\n`]) {
    const api = await fixture(t, { earlyBirdCodeSha256 });
    const player = await api.createPlayer();
    expectError(await api.action(player, 'claimEarly', { code }), 409, 'game_rule', 'earlyClaimUnavailable');
    assert.equal((await api.state(player)).earlyClaimed, false);
    assert.ok(!api.document.includes(code));
  }
});

test('Early Bird verifies proof once and unlocks the original reward on active badge check-in', async t => {
  const code = 'Ab_-'.repeat(8);
  const digest = createHash('sha256').update(code).digest('hex');
  const api = await fixture(t, { earlyBirdCodeSha256: digest });
  const [player, late] = await Promise.all([api.createPlayer(), api.createPlayer()]);
  expectError(await api.action({ id: player.id }, 'claimEarly', { code }), 401,
    'device_session_required', 'deviceSessionRequired');
  const before = api.document;
  for (const invalid of [undefined, 123, 'Z'.repeat(32), `${code.slice(1)}\n`, `${code}=`, `${code.slice(1)}+`]) {
    expectError(await api.action(player, 'claimEarly', { code: invalid }), 422, 'invalid_argument', 'earlyCodeInvalid');
  }
  assert.equal(api.document, before);
  api.success(await api.admin('parameters', { earlyPlanets: 2, earlyPacks: 3 }));
  const early = api.success(await api.action(player, 'claimEarly', { code })).state;
  assert.deepEqual(early.earlyReward, { planets: 2, packs: 3 });
  assert.equal(early.earlyClaimed, true);
  assert.equal(early.earlyUnlocked, false);
  assert.equal(early.packs, 0);
  assert.deepEqual(early.planets, []);
  api.success(await api.admin('parameters', { earlyPlanets: 1, earlyPacks: 1 }));
  api.success(await api.action(player, 'saveProfile', { tags: profileTags, contact: '' }));
  api.success(await api.admin('phase', { phase: 'active' }));
  expectError(await api.action(late, 'claimEarly', { code }), 409, 'game_rule', 'earlyPhase');
  assert.equal((await api.state(player)).earlyUnlocked, false);
  const uid = '04A70000000001';
  await api.registerTags(uid);
  const unlocked = api.success(await api.action(player, 'bindBadge', { uid })).state;
  assert.equal(unlocked.checkedIn, true);
  assert.equal(unlocked.earlyUnlocked, true);
  assert.equal(unlocked.packs, 3);
  assert.equal(new Set(unlocked.planets).size, 2);
  const grant = unlocked.ledger.find(entry => entry.reason === 'early.unlock');
  assert.equal(grant.args.packDelta, 3);
  assert.deepEqual(new Set(grant.args.planets), new Set(unlocked.planets));
  for (const data of [unlocked, api.success(await api.request('/api/admin/state')), JSON.parse(api.document)]) {
    const serialized = JSON.stringify(data);
    assert.ok(!serialized.includes(code));
    assert.ok(!serialized.includes(digest));
  }
  api.success(await api.admin('phase', { phase: 'ended' }));
  const restarted = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey });
  const saved = restarted.document;
  const retry = restarted.success(await restarted.action(player, 'claimEarly', {})).state;
  assert.deepEqual(retry.earlyReward, early.earlyReward);
  assert.equal(retry.earlyUnlocked, true);
  assert.equal(retry.packs, unlocked.packs);
  assert.deepEqual(retry.planets, unlocked.planets);
  assert.equal(retry.ledger.filter(entry => entry.reason === 'early.unlock').length, 1);
  assert.equal(restarted.document, saved);
});

test('checkpoint areas are private to the player who reveals or collects them', async t => {
  const api = await fixture(t);
  const [player, other] = await checkedInPlayers(api, 2);
  const checkpointNumber = 81;
  const uid = '04A70000000003';
  const area = 'Main hall';
  const admin = api.success(await api.admin('addCheckpoint', { checkpointNumber, area }));
  assert.equal(admin.checkpoints.find(p => p.number === checkpointNumber).area, area);
  await api.registerTags(uid);
  api.success(await api.admin('bindCheckpointTag', { checkpointNumber, uid }));
  const hidden = (await api.state(player)).checkpoints;
  assert.ok(hidden.every(p => p.area === null && typeof p.limited === 'boolean'));
  assert.ok(hidden.some(p => p.limited));
  assert.ok(hidden.some(p => !p.limited));
  const collected = api.success(await api.action(player, 'scan', { uid, scanId: 'reveal-checkpoint' })).state;
  assert.equal(collected.checkpoints.find(p => p.number === checkpointNumber).area, area);
  api.success(await api.admin('adjustInventory', {
    playerId: player.id, resource: 'hintCredits', delta: 1, expected: 0, reason: 'Test hint redemption',
  }));
  const hinted = api.success(await api.action(player, 'redeemHint', {})).state.checkpoints.find(p => p.hint != null);
  assert.equal(hinted.collectedAt, null);
  assert.equal(hinted.area, hinted.hint.args.area);
  assert.equal(hinted.limited, hidden.find(p => p.number === hinted.number).limited);
  assert.ok((await api.state(other)).checkpoints.every(p => p.area === null));
});

test('worker validates integer JSON tokens and treats record keys as own properties', async t => {
  const api = await fixture(t);
  for (const amount of ['2.0', '2e0']) {
    const reply = await api.request('/api/admin/actions', {
      post: `{"action":"parameters","args":{"agendaPacks":${amount}}}`,
    });
    assert.equal(reply.status, 422);
    assert.equal(reply.payload.error.code, 'invalid_argument');
    assert.deepEqual(reply.payload.error.message, { code: 'invalidInteger', args: { field: 'agendaPacks', min: 1, max: 3 } });
  }
  const valid = api.success(await api.admin('parameters', { agendaPacks: 2 }));
  assert.equal(valid.parameters.agendaPacks, 2);
  assert.equal(valid.audit.length, 1);
  for (const id of ['__proto__', 'constructor']) {
    const reply = await api.admin('photo', { playerId: id });
    assert.equal(reply.status, 404);
    assert.equal(reply.payload.error.code, 'player_not_found');
  }
  assert.deepEqual(Object.keys(JSON.parse(api.document).players), ['demo']);
});

test('issued login mints one revocable JWT, rolls back failed login and restores the same profile', async t => {
  const api = await fixture(t);
  const empty = api.document;
  expectError(await api.login(issuedToken()), 401, 'invalid_login', 'invalidLogin');
  expectError(await api.login('A'.repeat(42) + 'B'), 401, 'invalid_login', 'invalidLogin');
  assert.equal(api.document, empty);
  const a = await api.createPlayer();
  const { sub, jti, iat, exp, iss, aud } = decodeJwt(a.token);
  assert.deepEqual(decodeProtectedHeader(a.token), { alg: 'HS256', typ: 'JWT' });
  assert.deepEqual({ sub, iat, exp, iss, aud }, {
    sub: a.id, iat: Date.parse('2026-11-22T09:00:00.000Z') / 1000,
    exp: Date.parse('2026-11-23T09:00:00.000Z') / 1000, iss: 'sitcon-game', aud: 'sitcon-player-api',
  });
  assert.match(jti, /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
  const denied = reply => expectError(reply, 401, 'device_session_required', 'deviceSessionRequired');
  denied(await api.readState(a.id, a.credential));
  denied(await api.readState(a.id, 'A'.repeat(2049)));
  denied(await api.readState(`p-${'0'.repeat(32)}`, a.token));
  for (const [claims, header, signingKey] of [
    [{}, {}, randomBytes(32)],
    [{}, { typ: 'JWS' }],
    [{}, { alg: 'HS384' }, randomBytes(48)],
    [{ iss: 'other' }, {}],
    [{ aud: 'other' }, {}],
    [{ sub: `${a.id}\n` }, {}],
    [{ jti: 'A'.repeat(42) + 'B' }, {}],
    [{ iat: iat + 0.5 }, {}],
    [{ exp: exp + 0.5 }, {}],
    [{ exp: undefined }, {}],
  ]) {
    const jwt = await new SignJWT({ ...decodeJwt(a.token), ...claims })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT', ...header }).sign(signingKey ?? api.jwtKey);
    denied(await api.readState(a.id, jwt));
  }
  api.success(await api.action(a, 'saveProfile', { tags: profileTags, contact: '', nickname: 'Before login' }));
  const before = api.document;
  api.nextWriteFails();
  expectError(await api.login(a.credential), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  assert.equal((await api.state(a)).me.name, 'Before login');
  const simultaneous = (await Promise.all([api.login(a.credential), api.login(a.credential)])).map(api.success);
  const liveId = JSON.parse(api.document).accounts[a.id].sessionId;
  const [latest] = simultaneous.filter(({ accessToken }) => decodeJwt(accessToken).jti === liveId);
  const [superseded] = simultaneous.filter(({ accessToken }) => decodeJwt(accessToken).jti !== liveId);
  assert.ok(latest && superseded);
  assert.equal(latest.playerId, a.id);
  assert.equal(latest.expiresAt, '2026-11-23T09:00:00.000Z');
  denied(await api.logout(a.token));
  denied(await api.logout(superseded.accessToken));
  assert.equal((await api.readState(a.id, latest.accessToken)).status, 200);
  assert.deepEqual(api.success(await api.logout(latest.accessToken)), {});
  denied(await api.readState(a.id, latest.accessToken));
  const b = api.success(await api.login(a.credential));
  assert.equal(b.playerId, a.id);
  assert.equal((await api.state({ id: b.playerId, token: b.accessToken })).me.name, 'Before login');
  api.advance(86400 * 1000);
  denied(await api.readState(a.id, b.accessToken));
  denied(await api.logout(b.accessToken));
  const snapshot = JSON.stringify(api.success(await api.request('/api/admin/state')));
  const digest = createHash('sha256').update(a.credential).digest('hex');
  assert.ok(!snapshot.includes(digest));
  for (const secret of [a.credential, a.token, latest.accessToken, superseded.accessToken, b.accessToken]) {
    assert.ok(!api.document.includes(secret) && !snapshot.includes(secret));
  }
});

test('an admin binding resolves a custom station immediately for an existing player', async t => {
  const api = await fixture(t, { remoteStationFixtures: true });
  api.success(await api.admin('phase', { phase: 'active' }));
  const player = await api.createPlayer();
  const badge = '04A70000000001';
  const uid = '04A70000000002';
  await api.registerTags(badge, uid);
  api.success(await api.action(player, 'bindBadge', { uid: badge }));
  api.success(await api.action(player, 'saveProfile', { tags: ['AI', 'Vim派', '夜貓族'], contact: '' }));
  const station = { stationId: 'station-custom', name: 'Custom', packs: 2, limit: 1, remaining: 10 };
  api.success(await api.admin('station', { ...station, open: false, expectedRemaining: null }));
  assert.equal(Object.hasOwn((await api.state(player)).stationFixtureUids, station.stationId), false);
  const bind = uid => api.admin('bindStationTag', { stationId: station.stationId, uid });
  assert.equal((await bind(badge)).payload.error.message.code, 'uidReserved');
  assert.equal((await bind('04E00000000001')).payload.error.message.code, 'tagNotRegistered');
  const url = tagUri(uid);
  const admin = api.success(await bind(url));
  assert.deepEqual(admin.stations.find(s => s.id === station.stationId).boundUids, [uid]);
  assert.equal((await api.state(player)).stationFixtureUids[station.stationId], uid);
  assert.equal(JSON.parse(api.document).bindings[uid], station.stationId);
  assert.equal((await bind('04:a7:00:00:00:00:02')).payload.error.message.code, 'uidReserved');
  const other = await api.createPlayer();
  assert.equal((await api.action(other, 'bindBadge', { uid: url })).payload.error.message.code, 'notBadge');
  const scan = async (scanId, tag = uid) => api.success(await api.action(player, 'scan', { uid: tag, scanId }));
  assert.deepEqual((await scan('closed')).result.station, { result: 'closed', packs: 0, claimsLeft: 1 });
  api.success(await api.admin('station', { ...station, open: true, expectedRemaining: 10 }));
  const before = await api.state(player);
  const after = await scan('open', url);
  assert.equal(after.result.message.code, 'stationPacks');
  assert.deepEqual(after.result.station, { result: 'claimed', packs: 2, claimsLeft: 0 });
  assert.equal(after.state.packs, before.packs + 2);
  const replay = await scan('open', '04:a7:00:00:00:00:02');
  assert.deepEqual(replay.result, after.result);
  assert.equal(replay.state.packs, after.state.packs);
  assert.deepEqual((await scan('again')).result.station, { result: 'limit_reached', packs: 0, claimsLeft: 0 });
  assert.equal((await api.admin('unbindTag', { uid, target: 'station-2' })).payload.error.message.code, 'tagBindingChanged');
  const removed = api.success(await api.admin('unbindTag', { uid: url, target: station.stationId }));
  assert.deepEqual(removed.stations.find(s => s.id === station.stationId).boundUids, []);
  assert.equal(Object.hasOwn((await api.state(player)).stationFixtureUids, station.stationId), false);
  assert.equal((await scan('removed')).result.kind, 'unknown');
  expectError(await api.action(player, 'scan', { uid, scanId: 'open' }), 409, 'game_rule', 'scanBindingChanged');
  api.success(await api.action(other, 'bindBadge', { uid: url }));
  assert.equal((await api.state(other)).badgeUid, uid);
  assert.equal(JSON.parse(api.document).players[other.id].badge, uid);
  const unbadged = api.success(await api.admin('unbindBadge', { uid: tagUri(badge), playerId: player.id }));
  assert.equal(unbadged.players.find(p => p.id === player.id).badgeUid, null);
  assert.equal((await api.state(player)).checkedIn, true);
  api.success(await bind(badge));
});

test('registered checkpoint IDs share one reward and synthetic fixture scans are rejected', async t => {
  const api = await fixture(t);
  api.success(await api.admin('phase', { phase: 'active' }));
  const player = await api.createPlayer();
  const badge = '04A70000000001';
  const uid = '04A70000000003';
  const secondUid = '04A70000000004';
  await api.registerTags(badge, uid, secondUid);
  api.success(await api.action(player, 'bindBadge', { uid: badge }));
  api.success(await api.action(player, 'saveProfile', { tags: profileTags, contact: '' }));
  const admin = api.success(await api.admin('bindCheckpointTag', { checkpointNumber: 1, uid: tagUri(uid) }));
  assert.equal(Object.hasOwn(await api.state(player), 'stationFixtureUids'), false);
  assert.deepEqual(admin.checkpoints[0].boundUids, [uid]);
  api.success(await api.admin('bindCheckpointTag', { checkpointNumber: 1, uid: secondUid }));
  const conflict = await api.admin('bindStationTag', { stationId: 'station-1', uid });
  assert.equal(conflict.payload.error.message.code, 'uidReserved');
  const scan = async (tag, scanId) => api.success(await api.action(player, 'scan', { uid: tag, scanId }));
  const first = await scan(tagUri(uid), 'physical');
  assert.equal(first.result.kind, 'checkpoint');
  assert.equal(first.result.message.code, 'checkpointFound');
  assert.equal(first.result.message.args.number, 1);
  assert.equal((await scan(secondUid, 'second')).result.message.code, 'checkpointRepeat');
  for (const uid of ['04C00000000001', '04E00000000001']) {
    expectError(await api.action(player, 'scan', { uid, scanId: 'fixture' }), 409, 'game_rule', 'tagNotRegistered');
  }
  const summary = api.success(await api.request('/api/admin/state')).checkpoints[0];
  assert.equal(summary.scans, 2);
  assert.equal(summary.collectedPlayers, 1);
  const removed = api.success(await api.admin('unbindTag', { uid, target: 'checkpoint-1' }));
  assert.deepEqual(removed.checkpoints[0].boundUids, [secondUid]);
  assert.equal(removed.checkpoints[0].scans, 2);
  api.success(await api.admin('bindStationTag', { stationId: 'station-1', uid }));
});

test('noncanonical tag URLs fail as invalid IDs', async t => {
  const api = await fixture(t);
  const player = await api.createPlayer();
  const url = tagUri('04A1B2C3D4E5F6');
  for (const uid of [
    url.replace('/tag/', '/badge/'), url.replace('/tag/', '/tag//'),
    url.replace('/tag/', '/b?id='), `${url}/`,
    url.replace('.party', '.party:443'), url.replace('.party', '.example'),
    url.replace('https:', 'http:'), url.replace('04', '%30%34'),
    url.toLowerCase(), `${url}?id=04A1B2C3D4E5F6&id=04A1B2C3D4E5F6`, `${url}?extra=1`,
    `${url}#fragment`, `${url}\n`, ` ${url}`, url.slice(0, -1),
  ]) {
    expectError(await api.action(player, 'scan', { uid, scanId: 'invalid' }), 422, 'invalid_uid', 'invalidUid');
  }
});

test('a failed commit restores both players and the room before a locked round is retried', async t => {
  const api = await fixture(t);
  api.success(await api.admin('phase', { phase: 'active' }));
  const [a, b] = await Promise.all([api.createPlayer(), api.createPlayer()]);
  const [uidA, uidB] = ['04A70000000001', '04A70000000002'];
  await api.registerTags(uidA, uidB);
  for (const [device, uid] of [[a, uidA], [b, uidB]]) {
    api.success(await api.action(device, 'bindBadge', { uid }));
    api.success(await api.action(device, 'saveProfile', { tags: ['AI', 'Vim派', '夜貓族'], contact: '@private' }));
  }
  const scan = api.success(await api.action(a, 'scan', { uid: uidB, scanId: 'attendee-scan' }));
  assert.equal(scan.result.kind, 'attendee');
  assert.equal(scan.result.player.contact, '');
  const invite = api.success(await api.action(a, 'inviteBattle', { playerId: b.id }));
  const battleId = invite.state.multiplayer.battle.id;
  const joined = api.success(await api.action(b, 'scan', { uid: uidA, scanId: 'battle-return' }));
  assert.equal(joined.result.battle.joinedBattleId, battleId);
  assert.equal(joined.state.battle.accepted, true);
  api.success(await api.action(a, 'playCard', { battleId, round: 0, card: 1 }));
  const before = api.document;
  const secondPick = () => api.action(b, 'playCard', { battleId, round: 0, card: 0 });
  api.nextWriteFails();
  const failure = await secondPick();
  assert.equal(failure.status, 503);
  assert.equal(failure.payload.error.code, 'storage_unavailable');
  assert.equal(api.document, before);
  const [locked, waiting] = await Promise.all([api.state(a), api.state(b)]);
  assert.equal(locked.multiplayer.battle.played, true);
  assert.equal(waiting.multiplayer.battle.played, false);
  assert.deepEqual(waiting.battle.rounds, []);
  for (const snap of [locked, waiting]) {
    assert.deepEqual(snap.hand, [4, 4, 4, 0]);
    assert.deepEqual(snap.battle.opponentHand, [0, 0, 0, 0]);
    assert.ok(!Object.keys(snap.battle).some(key => key.startsWith('pick')));
  }
  api.success(await secondPick());
  const [winner, loser] = await Promise.all([api.state(a), api.state(b)]);
  assert.equal(winner.battle.rounds[0].outcome, 1);
  assert.equal(loser.battle.rounds[0].outcome, -1);
  assert.deepEqual(winner.hand, [4, 3, 4, 0]);
  assert.deepEqual(loser.hand, [3, 4, 4, 0]);
});

test('organizer imports validate physical row numbers and have no partial or secret-bearing writes', async t => {
  const api = await fixture(t);
  const before = api.document;
  const token = issuedToken();
  const second = issuedToken();
  const importUsers = list => api.admin('importUsers', { list });
  const importNfc = list => api.admin('importNfcTags', { list });
  expectError(await importUsers(`${token}\r\n\r\nbad`), 422, 'invalid_argument', 'invalidImportRow', { row: 3 });
  for (const list of ['', 'token', ' '.repeat(64001), Array(1001).fill(token).join('\n')]) {
    expectError(await importUsers(list), 422, 'invalid_argument', 'invalidImportSize');
  }
  const uid = '04A70000000001';
  for (const invalid of ['04C00000000001', '04E00000000001', uid.toLowerCase(), tagUri(uid), `"${uid}",extra`, `"${uid}`]) {
    expectError(await importNfc(`${uid}\n${invalid}`), 422, 'invalid_argument', 'invalidImportRow', { row: 2 });
  }
  assert.equal(api.document, before);
  const imported = api.success(await importUsers(`\uFEFF"token"\r\n"${token}"\r\n\r\n ${second}\r\n${token}`));
  assert.equal(imported.players.length, 2);
  assert.deepEqual(imported.importResult, { count: 2, skipped: 1 });
  assert.deepEqual(JSON.parse(imported.audit[0].detail), imported.importResult);
  const after = api.document;
  assert.deepEqual(api.success(await importUsers(token)).importResult, { count: 0, skipped: 1 });
  assert.equal(api.document, after);
  const third = issuedToken();
  assert.deepEqual(api.success(await importUsers(`${third}\n${token}`)).importResult, { count: 1, skipped: 1 });
  api.success(await api.login(third));
  api.success(await importNfc(uid));
  assert.deepEqual(api.success(await importNfc(`uid\n"04A70000000002"\n${uid}`)).importResult, { count: 1, skipped: 1 });
  assert.equal(Object.keys(JSON.parse(api.document).nfcTags).length, 2);
  assert.ok([token, second, third].every(secret => !api.document.includes(secret) && !JSON.stringify(imported).includes(secret)));
});

test('NFC status gates receipts, station fixtures and binding; retirement preserves earned progress', async t => {
  const api = await fixture(t, { remoteStationFixtures: true });
  const player = await api.createPlayer();
  const [badge, station, replacement, spare] = ['04A70000000001', '04A70000000002', '04A70000000003', '04A70000000004'];
  await api.registerTags(badge, station, replacement, spare);
  api.success(await api.admin('phase', { phase: 'active' }));
  api.success(await api.action(player, 'saveProfile', { tags: profileTags, contact: '', nickname: 'Keep me' }));
  api.success(await api.action(player, 'bindBadge', { uid: tagUri(badge) }));
  api.success(await api.admin('role', { playerId: player.id, role: 'staff' }));
  api.success(await api.admin('setStationBinder', { playerId: player.id, enabled: true }));
  api.success(await api.action(player, 'bindStation', { uid: station, stationId: 'station-1' }));
  const checkedIn = await api.state(player);
  const scan = () => api.action(player, 'scan', { uid: tagUri(station), scanId: 'grant' });
  const reward = api.success(await scan());
  assert.equal(reward.state.packs, checkedIn.packs + 1);
  const setTag = (uid, expectedStatus, status) => api.admin('setNfcStatus', { uid, status, expectedStatus });
  expectError(await setTag('04A70000000099', 'active', 'disabled'), 404, 'tag_not_registered', 'tagNotRegistered');
  const disabled = api.success(await setTag(station, 'active', 'disabled'));
  assert.deepEqual(disabled.nfcTags.find(t => t.uid === station), { uid: station, status: 'disabled',
    binding: { kind: 'station', target: 'station-1' } });
  assert.deepEqual((await api.state(player)).stationFixtureUids, {});
  expectError(await scan(), 409, 'game_rule', 'tagDisabled');
  expectError(await api.action(player, 'bindStation', { uid: station, stationId: 'station-1' }), 409, 'game_rule', 'tagDisabled');
  expectError(await setTag(station, 'active', 'removed'), 409, 'registry_status_changed', 'registryStatusChanged');
  const noOp = api.success(await setTag(station, 'disabled', 'disabled'));
  assert.deepEqual(noOp.audit, disabled.audit);
  api.success(await setTag(station, 'disabled', 'active'));
  assert.deepEqual(api.success(await scan()).result, reward.result);
  assert.equal((await api.state(player)).packs, reward.state.packs);
  const retired = api.success(await setTag(station, 'active', 'removed'));
  assert.deepEqual(retired.nfcTags.find(t => t.uid === station), { uid: station, status: 'removed', binding: null });
  const persisted = JSON.parse(api.document);
  assert.equal(Object.hasOwn(persisted.bindings, station), false);
  assert.equal(Object.hasOwn(persisted.players[player.id].bindings, station), false);
  expectError(await scan(), 409, 'game_rule', 'tagDisabled');
  expectError(await setTag(station, 'disabled', 'active'), 409, 'registry_status_changed', 'registryStatusChanged');
  assert.deepEqual(api.success(await api.admin('importNfcTags', { list: station })).importResult, { count: 0, skipped: 1 });
  api.success(await api.admin('bindCheckpointTag', { uid: spare, checkpointNumber: 1 }));
  api.success(await setTag(spare, 'active', 'disabled'));
  expectError(await api.admin('bindCheckpointTag', { uid: spare, checkpointNumber: 2 }), 409, 'game_rule', 'tagDisabled');
  api.success(await api.admin('unbindTag', { uid: spare, target: 'checkpoint-1' }));
  api.success(await setTag(badge, 'active', 'removed'));
  assert.equal((await api.state(player)).badgeUid, null);
  expectError(await api.action(player, 'bindBadge', { uid: badge }), 409, 'game_rule', 'tagDisabled');
  api.success(await api.action(player, 'bindBadge', { uid: replacement }));
  const repaired = await api.state(player);
  assert.equal(repaired.badgeUid, replacement);
  assert.equal(repaired.checkedIn, true);
  assert.equal(repaired.packs, reward.state.packs);
  assert.deepEqual(repaired.hand, reward.state.hand);
  assert.deepEqual(repaired.missions, checkedIn.missions);
});

test('disabling an account revokes sessions, live rooms, offers and scan receipts without erasing progress', async t => {
  const api = await fixture(t);
  api.success(await api.admin('phase', { phase: 'active' }));
  const [a, b] = await Promise.all([api.createPlayer(), api.createPlayer()]);
  const [uidA, uidB] = ['04A70000000001', '04A70000000002'];
  await api.registerTags(uidA, uidB);
  for (const [device, uid] of [[a, uidA], [b, uidB]]) {
    api.success(await api.action(device, 'bindBadge', { uid }));
    api.success(await api.action(device, 'saveProfile', { tags: profileTags, contact: '', nickname: 'Same nickname' }));
  }
  const scanB = scanId => api.action(a, 'scan', { uid: uidB, scanId });
  api.success(await scanB('scan-b'));
  api.success(await api.action(b, 'scan', { uid: uidA, scanId: 'scan-a' }));
  api.success(await api.admin('setNfcStatus', { uid: uidB, status: 'disabled', expectedStatus: 'active' }));
  expectError(await api.action(a, 'requestFriend', { playerId: b.id }), 409, 'game_rule', 'scanFirst');
  expectError(await api.action(a, 'inviteBattle', { playerId: b.id }), 409, 'game_rule', 'scanFirst');
  api.success(await api.admin('setNfcStatus', { uid: uidB, status: 'active', expectedStatus: 'disabled' }));
  expectError(await api.action(a, 'requestFriend', { playerId: b.id }), 409, 'game_rule', 'scanFirst');
  api.success(await scanB('after-reactivation'));
  api.success(await api.action(a, 'requestFriend', { playerId: b.id }));
  api.success(await api.action(b, 'requestFriend', { playerId: a.id }));
  api.success(await api.action(a, 'inviteBattle', { playerId: b.id }));
  const setUser = (id, expectedStatus, status) => api.admin('setUserStatus', { playerId: id, status, expectedStatus });
  expectError(await setUser('demo', 'active', 'disabled'), 404, 'player_not_found', 'playerNotFound');
  const disabled = api.success(await setUser(b.id, 'active', 'disabled'));
  assert.equal(disabled.players.find(p => p.id === b.id).badgeUid, uidB);
  expectError(await api.login(b.credential), 401, 'invalid_login', 'invalidLogin');
  expectError(await api.readState(b.id, b.token), 401, 'device_session_required', 'deviceSessionRequired');
  expectError(await scanB('scan-b'), 409, 'game_rule', 'playerNotFound');
  expectError(await scanB('fresh'), 409, 'game_rule', 'playerNotFound');
  expectError(await api.action(a, 'inviteBattle', { playerId: b.id }), 422, 'invalid_argument', 'playerNotFound');
  const social = (await api.state(a)).multiplayer;
  assert.deepEqual(social, { outgoingFriends: [], scanned: [], battle: null });
  expectError(await setUser(b.id, 'active', 'removed'), 409, 'registry_status_changed', 'registryStatusChanged');
  api.success(await setUser(b.id, 'disabled', 'active'));
  expectError(await api.readState(b.id, b.token), 401, 'device_session_required', 'deviceSessionRequired');
  const restored = api.success(await api.login(b.credential));
  assert.equal(restored.playerId, b.id);
  const state = await api.state({ id: b.id, token: restored.accessToken });
  assert.equal(state.me.name, 'Same nickname');
  assert.equal(state.badgeUid, uidB);
  assert.deepEqual(state.hand, [4, 4, 4, 0]);
  const removed = api.success(await setUser(b.id, 'active', 'removed'));
  assert.equal(removed.players.find(p => p.id === b.id).accountStatus, 'removed');
  assert.equal(removed.nfcTags.find(t => t.uid === uidB).binding, null);
  expectError(await scanB('scan-b'), 409, 'game_rule', 'playerNotFound');
  expectError(await api.login(b.credential), 401, 'invalid_login', 'invalidLogin');
  assert.deepEqual(api.success(await api.admin('importUsers', { list: b.credential })).importResult, { count: 0, skipped: 1 });
  expectError(await setUser(b.id, 'disabled', 'active'), 409, 'registry_status_changed', 'registryStatusChanged');
  assert.equal((await api.admin('photo', { playerId: b.id })).status, 404);
  const archived = JSON.parse(api.document).players[b.id];
  const packs = (await api.state(a)).packs;
  const delivery = { audience: { kind: 'all' }, deliveryId: 'after-removal', amount: 2, reason: 'Test', message: 'Test grant' };
  const { remotePreview } = api.success(await api.admin('previewRemotePacks', delivery));
  api.success(await api.admin('remotePacks', { ...delivery, revision: remotePreview.revision }));
  assert.equal((await api.state(a)).packs, packs + 2);
  assert.deepEqual(JSON.parse(api.document).players[b.id], archived);
});

test('station and checkpoint removals release tags without reversing rewards', async t => {
  const api = await fixture(t, { remoteStationFixtures: true });
  api.success(await api.admin('phase', { phase: 'active' }));
  const player = await api.createPlayer();
  const [badge, stationTag, pointTag] = ['04A70000000001', '04A70000000002', '04A70000000003'];
  await api.registerTags(badge, stationTag, pointTag);
  api.success(await api.action(player, 'bindBadge', { uid: badge }));
  api.success(await api.action(player, 'saveProfile', { tags: profileTags, contact: '' }));
  const stationId = 'station-new';
  const checkpointNumber = 81;
  const addPoint = () => api.admin('addCheckpoint', { checkpointNumber, area: 'Main hall' });
  api.success(await api.admin('station', { stationId, name: 'New', open: true, packs: 1, limit: 1, remaining: 10, expectedRemaining: null }));
  api.success(await addPoint());
  expectError(await addPoint(), 409, 'checkpoint_exists', 'checkpointExists');
  api.success(await api.admin('bindStationTag', { uid: stationTag, stationId }));
  api.success(await api.admin('bindCheckpointTag', { uid: pointTag, checkpointNumber }));
  api.success(await api.action(player, 'scan', { uid: stationTag, scanId: 'station-reward' }));
  const earned = api.success(await api.action(player, 'scan', { uid: pointTag, scanId: 'checkpoint-reward' })).state;
  const before = api.document;
  api.nextWriteFails();
  expectError(await api.admin('removeStation', { stationId }), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  api.success(await api.admin('removeStation', { stationId }));
  api.success(await api.admin('removeStation', { stationId: 'station-1' }));
  api.success(await api.admin('removeCheckpoint', { checkpointNumber: 1 }));
  const removed = api.success(await api.admin('removeCheckpoint', { checkpointNumber }));
  for (const uid of [stationTag, pointTag]) assert.equal(removed.nfcTags.find(t => t.uid === uid).binding, null);
  assert.equal(removed.checkpoints.some(p => p.number === checkpointNumber), false);
  expectError(await api.admin('bindCheckpointTag', { uid: pointTag, checkpointNumber }), 404, 'checkpoint_not_found', 'checkpointNotFound');
  const current = await api.state(player);
  assert.equal(current.packs, earned.packs);
  assert.equal(current.coins, earned.coins);
  assert.equal(current.stationFixtureUids[stationId], undefined);
  const newcomer = await api.state(await api.createPlayer());
  assert.equal(newcomer.stations.some(s => s.id === 'station-1' || s.id === stationId), false);
  assert.equal(newcomer.checkpoints.some(p => p.number === 1 || p.number === checkpointNumber), false);
  const restored = api.success(await addPoint());
  assert.equal(restored.checkpoints.find(p => p.number === checkpointNumber).collectedPlayers, 1);
  api.success(await api.admin('bindCheckpointTag', { uid: pointTag, checkpointNumber }));
  assert.equal(api.success(await api.action(player, 'scan', { uid: pointTag, scanId: 'checkpoint-again' })).result.message.code, 'checkpointRepeat');
});

test('badge bind receipt is atomic across contenders and repeatable after the phase closes', async t => {
  const api = await fixture(t);
  const [a, b] = await Promise.all([api.createPlayer(), api.createPlayer()]);
  const uid = '04A70000000001';
  await api.registerTags(uid);
  const bind = player => api.action(player, 'bindBadge', { uid: tagUri(uid) });
  expectError(await bind(a), 409, 'game_rule', 'badgePhase');
  api.success(await api.admin('phase', { phase: 'active' }));
  for (const player of [a, b]) api.success(await api.action(player, 'saveProfile', { tags: profileTags, contact: '' }));
  const race = await Promise.all([bind(a), bind(b)]);
  const winnerIndex = race.findIndex(reply => reply.status === 200);
  const winner = [a, b][winnerIndex];
  const { result, state } = api.success(race[winnerIndex]);
  expectError(race[1 - winnerIndex], 409, 'game_rule', 'badgeTaken');
  assert.deepEqual(result, { playerId: winner.id, uid, created: true, checkedIn: true, boundAt: '2026-11-22T09:00:00.000Z' });
  api.advance(1000);
  api.success(await api.admin('phase', { phase: 'ended' }));
  const before = api.document;
  const repeated = api.success(await bind(winner));
  assert.deepEqual(repeated.result, { ...result, created: false });
  assert.deepEqual(repeated.state.hand, state.hand);
  assert.equal(api.document, before);

  const legacy = JSON.parse(before);
  delete legacy.players[winner.id].badgeBoundAt;
  const fromLedger = await fixture(t, { savedDocument: JSON.stringify(legacy), jwtKey: api.jwtKey });
  assert.deepEqual(fromLedger.success(await fromLedger.action(winner, 'bindBadge', { uid })).result, repeated.result);
  legacy.players[winner.id].ledger = legacy.players[winner.id].ledger.filter(entry => entry.reason !== 'badge.bind');
  const undated = await fixture(t, { savedDocument: JSON.stringify(legacy), jwtKey: api.jwtKey });
  assert.deepEqual(undated.success(await undated.action(winner, 'bindBadge', { uid })).result, {
    ...repeated.result, boundAt: null,
  });
});

test('rolling scan limits count normalized unregistered and disabled attempts but exclude exact receipts', async t => {
  const api = await fixture(t);
  api.success(await api.admin('phase', { phase: 'active' }));
  const [a, b] = await Promise.all([api.createPlayer(), api.createPlayer()]);
  const [badge, unassigned, disabled, unknown] = ['04A70000000001', '04A70000000002', '04A70000000003', '04A70000000004'];
  const scan = (device, uid, scanId, mode) => api.action(device, 'scan', { uid, scanId, mode });
  expectError(await scan(b, badge, 'before-profile'), 403, 'not_checked_in', 'checkInRequired');
  await api.registerTags(badge, unassigned, disabled);
  api.success(await api.action(a, 'bindBadge', { uid: badge }));
  api.success(await api.action(a, 'saveProfile', { tags: profileTags, contact: '@own-contact' }));
  api.success(await api.admin('setNfcStatus', { uid: disabled, expectedStatus: 'active', status: 'disabled' }));
  api.success(await api.admin('role', { playerId: b.id, role: 'staff' }));
  api.success(await api.admin('setStationBinder', { playerId: b.id, enabled: true }));
  const first = api.success(await scan(a, tagUri(badge), '__proto__')).result;
  assert.equal(first.player.id, a.id);
  assert.equal(first.player.contact, '@own-contact');
  assert.ok(JSON.parse(api.document).players[a.id].scans.__proto__.scannedAt);
  for (let i = 0; i < 29; i++) {
    const [uid, error] = i % 2 === 0 ? [unknown, 'tagNotRegistered'] : [disabled, 'tagDisabled'];
    expectError(await scan(a, uid.toLowerCase(), `attempt-${i}`), 409, 'game_rule', error);
  }
  expectError(await scan(a, unassigned, 'over-limit'), 429, 'too_many_scans', 'tooManyScans');
  assert.deepEqual(api.success(await scan(a, badge, '__proto__')).result, first);
  assert.equal(api.success(await scan(b, unassigned, '__proto__', 'staff')).result.kind, 'bindStation');
  const attempts = JSON.parse(api.document).scanAttempts;
  assert.equal(attempts.filter(attempt => attempt.playerId === a.id).length, 31);
  assert.deepEqual(attempts.find(attempt => attempt.throttled), {
    at: '2026-11-22T09:00:00.000Z', playerId: a.id, uid: unassigned, throttled: true,
  });
  assert.ok(attempts.some(attempt => attempt.uid === unknown));
  api.advance(60_000);
  assert.equal(api.success(await scan(a, unassigned, 'over-limit')).result.kind, 'unknown');
});

test('checkpoint scan receipts persist typed rewards, roll back on failure and record closed scans', async t => {
  const api = await fixture(t);
  const player = await api.createPlayer();
  const badge = '04A70000000001';
  const points = Array.from({ length: 7 }, (_, i) => `04A7100000000${i + 1}`);
  const station = '04A72000000001';
  await api.registerTags(badge, station, ...points);
  for (const [i, uid] of points.entries()) {
    api.success(await api.admin('bindCheckpointTag', { uid, checkpointNumber: i + 1 }));
  }
  api.success(await api.admin('bindStationTag', { uid: station, stationId: 'station-4' }));
  api.success(await api.admin('phase', { phase: 'active' }));
  api.success(await api.action(player, 'bindBadge', { uid: badge }));
  api.success(await api.action(player, 'saveProfile', { tags: profileTags, contact: '' }));
  const scan = (uid, scanId) => api.action(player, 'scan', { uid, scanId });
  api.success(await api.admin('phase', { phase: 'ended' }));
  const notOpen = api.success(await scan(points[0], 'ended')).result;
  assert.deepEqual(notOpen.checkpoint, {
    number: 1, result: 'not_open', rewardCards: [], collectedCount: 0, postcardUnlocked: false,
  });
  assert.deepEqual(api.success(await scan(station, 'station-closed')).result.station, { result: 'closed', packs: 0, claimsLeft: 1 });
  api.success(await api.admin('phase', { phase: 'active' }));
  assert.deepEqual(api.success(await scan(station, 'station-empty')).result.station, { result: 'sold_out', packs: 0, claimsLeft: 1 });
  const before = api.document;
  api.nextWriteFails();
  expectError(await scan(points[0], 'new-0'), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  assert.deepEqual(api.success(await scan(points[0], 'ended')).result, notOpen);
  let seventh;
  for (const [i, uid] of points.entries()) {
    api.advance(1000);
    const claim = api.success(await scan(uid, `new-${i}`)).result;
    assert.equal(claim.checkpoint.collectedCount, i + 1);
    assert.equal(claim.checkpoint.result, 'collected');
    assert.deepEqual(claim.checkpoint.rewardCards, [claim.message.args.card]);
    assert.ok([0, 1, 2].includes(claim.checkpoint.rewardCards[0]));
    assert.equal(claim.checkpoint.postcardUnlocked, i === 6);
    seventh = claim;
    assert.equal((await api.state(player)).postcardUnlocked, i === 6);
  }
  const reopened = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey, initialTime: '2026-11-22T09:00:30.000Z' });
  const check = scanId => reopened.action(player, 'scan', { uid: points[6], scanId });
  assert.deepEqual(reopened.success(await check('new-6')).result, seventh);
  assert.deepEqual(reopened.success(await check('repeat-6')).result.checkpoint, {
    number: 7, result: 'already_collected', rewardCards: [], collectedCount: 7, postcardUnlocked: false,
  });
});

test('attendee receipts use current authorization but keep the original private-safe presentation', async t => {
  const api = await fixture(t);
  api.success(await api.admin('phase', { phase: 'active' }));
  const [a, b, staff] = await Promise.all([api.createPlayer(), api.createPlayer(), api.createPlayer()]);
  const [badgeA, badgeB, badgeC] = ['04A70000000001', '04A70000000002', '04A70000000003'];
  await api.registerTags(badgeA, badgeB, badgeC);
  for (const [player, uid, contact] of [[a, badgeA, '@alice'], [b, badgeB, '@bob'], [staff, badgeC, '']]) {
    api.success(await api.action(player, 'bindBadge', { uid }));
    api.success(await api.action(player, 'saveProfile', { tags: profileTags, contact }));
  }
  const scan = (player, uid, scanId, mode) => api.action(player, 'scan', { uid, scanId, mode });
  const first = api.success(await scan(a, badgeB, 'first'));
  assert.equal(first.result.player.contact, '');
  assert.equal(first.result.friendStatus, 'none');
  assert.deepEqual(first.result.battle, { canStart: true, reason: null, cooldownEndsAt: null, joinedBattleId: null });
  assert.deepEqual(first.result.missionProgress.map(p => p.tag).sort(), [...profileTags].sort());
  assert.ok(first.result.missionProgress.every(p => p.current === 0 && p.target === 3));
  assert.ok(Object.values(first.state.rankings).flat().every(entry => entry.player.contact === ''));
  api.success(await api.action(a, 'requestFriend', { playerId: b.id }));
  assert.equal(api.success(await scan(a, badgeB, 'pending')).result.friendStatus, 'awaiting_scan');
  assert.equal(api.success(await scan(b, badgeA, 'friend-return')).result.friendStatus, 'friends');
  const friends = api.success(await scan(a, badgeB, 'friends'));
  assert.equal(friends.result.friendStatus, 'friends');
  assert.equal(friends.result.player.contact, '@bob');
  assert.deepEqual(friends.result.missionProgress, []);
  assert.equal(friends.state.friends.find(p => p.id === b.id).contact, '@bob');
  api.success(await api.action(b, 'saveProfile', { tags: profileTags, contact: '@current', nickname: 'Bob updated' }));
  const currentFriend = (await api.state(a)).friends.find(p => p.id === b.id);
  assert.equal(currentFriend.name, 'Bob updated');
  assert.equal(currentFriend.contact, '@current');
  assert.deepEqual(api.success(await scan(a, badgeB, 'first')).result, first.result);
  const invite = api.success(await api.action(a, 'inviteBattle', { playerId: b.id }));
  assert.equal(api.success(await scan(a, badgeB, 'my-busy')).result.battle.reason.code, 'battleBusy');
  assert.equal(api.success(await scan(staff, badgeB, 'peer-busy')).result.battle.reason.code, 'opponentBattleBusy');
  api.success(await api.action(a, 'cancelBattle', { battleId: invite.state.multiplayer.battle.id }));
  for (const resource of ['scissors', 'rock', 'paper']) {
    api.success(await api.admin('adjustInventory', { playerId: b.id, resource, expected: 4, delta: -4, reason: 'Low hand' }));
  }
  assert.equal(api.success(await scan(a, badgeB, 'peer-low')).result.battle.reason.code, 'opponentCardsLow');
  assert.equal(api.success(await scan(b, badgeA, 'my-low')).result.battle.reason.code, 'cardsLow');
  const role = (player, role) => api.admin('role', { playerId: player.id, role });
  api.success(await role(a, 'staff'));
  api.success(await role(staff, 'staff'));
  expectError(await scan(a, badgeB, 'first', 'staff'), 409, 'game_rule', 'scanIdConflict');
  expectError(await scan(a, badgeA, 'first'), 409, 'game_rule', 'scanIdConflict');
  const readOnly = api.success(await scan(staff, badgeB, 'first', 'staff')).result;
  assert.equal(readOnly.kind, 'staffPlayer');
  assert.equal(readOnly.player.id, b.id);
  assert.equal(readOnly.player.contact, '');
  const own = api.success(await scan(a, badgeA, 'staff-own', 'staff')).result;
  assert.equal(own.kind, 'staffPlayer');
  assert.equal(own.uid, badgeA);
  assert.equal(own.player.id, a.id);
  assert.equal(own.player.contact, '');
  assert.equal(own.battle, null);
  assert.deepEqual(api.success(await scan(a, badgeA, 'staff-own', 'staff')).result, own);
  api.success(await role(staff, 'user'));
  expectError(await scan(staff, badgeB, 'first', 'staff'), 403, 'role_forbidden', 'operatorPermission');
  api.success(await api.admin('unbindBadge', { uid: badgeB, playerId: b.id }));
  api.success(await api.action(b, 'bindBadge', { uid: badgeB }));
  expectError(await scan(a, badgeB, 'friends'), 409, 'game_rule', 'scanBindingChanged');
  api.success(await api.admin('phase', { phase: 'ended' }));
  assert.equal(api.success(await scan(a, badgeB, 'after-close')).result.battle.reason.code, 'battlesClosed');
});

test('configured booths bind registered tags and record task or visit without duplicate effects', async t => {
  const api = await fixture(t);
  api.success(await api.admin('phase', { phase: 'active' }));
  const [player, merchant] = await Promise.all([api.createPlayer(), api.createPlayer()]);
  const [badge, taskTag, visitTag] = ['04A70000000001', '04A70000000002', '04A70000000003'];
  await api.registerTags(badge, taskTag, visitTag);
  api.success(await api.action(player, 'bindBadge', { uid: badge }));
  api.success(await api.action(player, 'saveProfile', { tags: profileTags, contact: '@not-for-booths' }));
  const define = fields => api.admin('booth', fields);
  const task = { boothId: 'booth-1', name: 'Real booth', url: 'https://example.com/task', hasTask: true };
  const visit = { boothId: 'booth-visit', name: 'Visit only', url: 'http://example.org/hello', hasTask: false };
  for (const url of ['/relative', 'javascript:alert(1)', 'https://@example.com', 'https://user:pass@example.com', 'https:///example.com']) {
    expectError(await define({ ...task, url }), 422, 'invalid_argument', 'invalidBoothUrl');
  }
  api.success(await define(task));
  api.success(await define(visit));
  for (const [booth, uid] of [[task, taskTag], [visit, visitTag]]) {
    const snapshot = api.success(await api.admin('bindBoothTag', { boothId: booth.boothId, uid: tagUri(uid) }));
    assert.deepEqual(snapshot.nfcTags.find(tag => tag.uid === uid).binding, { kind: 'booth', target: booth.boothId });
    assert.deepEqual(snapshot.booths.find(b => b.id === booth.boothId).boundUids, [uid]);
  }
  const scan = (who, uid, scanId, mode) => api.action(who, 'scan', { uid, scanId, mode });
  expectError(await scan(player, '04D00000000001', 'unregistered'), 409, 'game_rule', 'tagNotRegistered');
  const visitReceipt = api.success(await scan(player, taskTag, 'visit')).result;
  const expectedBooth = { id: task.boothId, name: task.name, url: task.url, hasTask: true, visited: true, completed: false };
  assert.deepEqual(visitReceipt.booth, expectedBooth);
  assert.equal(visitReceipt.message.code, 'boothVisitRecorded');
  const assign = boothId => api.admin('role', { playerId: merchant.id, role: 'booth', boothId });
  api.success(await assign(task.boothId));
  const before = api.document;
  api.nextWriteFails();
  expectError(await scan(merchant, badge, 'complete', 'booth'), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  const complete = api.success(await scan(merchant, badge, 'complete', 'booth')).result;
  assert.equal(complete.player.contact, '');
  assert.deepEqual(complete.booth, { ...expectedBooth, completed: true });
  assert.deepEqual(api.success(await scan(merchant, badge, 'complete', 'booth')).result, complete);
  assert.equal(api.success(await scan(merchant, badge, 'repeat', 'booth')).result.repeated, true);
  assert.deepEqual(api.success(await scan(player, taskTag, 'visit')).result, visitReceipt);

  api.success(await assign(visit.boothId));
  expectError(await scan(merchant, badge, 'complete', 'booth'), 409, 'game_rule', 'scanBindingChanged');
  const visited = api.success(await scan(merchant, badge, 'only-visit', 'booth')).result;
  assert.equal(visited.message.code, 'boothVisitRecorded');
  assert.equal(visited.booth.completed, false);
  assert.equal(visited.booth.visited, true);
  assert.equal(visited.booth.hasTask, false);
  const updated = api.success(await define({ ...task, url: 'https://example.com/updated' }));
  assert.deepEqual(updated.booths.filter(booth => booth.visits > 0).map(({ id, visits, completions }) => [id, visits, completions]),
    [[task.boothId, 1, 1], [visit.boothId, 1, 0]]);
  const merchantBadge = '04A70000000004';
  await api.registerTags(merchantBadge);
  api.success(await api.action(merchant, 'bindBadge', { uid: merchantBadge }));
  expectError(await scan(merchant, merchantBadge, 'booth-own', 'booth'), 409, 'game_rule', 'operatorSelfScan');
  expectError(await scan(player, taskTag, 'visit'), 409, 'game_rule', 'scanBindingChanged');
  assert.equal(api.success(await scan(player, taskTag, 'new-url')).result.booth.url, 'https://example.com/updated');
  const restored = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey });
  const restarted = restored.success(await restored.action(merchant, 'scan', { uid: badge, scanId: 'only-visit', mode: 'booth' }));
  assert.deepEqual(restarted.result, visited);

  const unsafe = JSON.parse(api.document);
  unsafe.booths[task.boothId].url = 'javascript:alert(1)';
  const invalid = await fixture(t, { savedDocument: JSON.stringify(unsafe), jwtKey: api.jwtKey });
  expectError(await invalid.action(player, 'scan', { uid: taskTag, scanId: 'new-url' }), 409, 'game_rule', 'invalidBoothUrl');
  expectError(await invalid.action(player, 'scan', { uid: taskTag, scanId: 'unsafe-url' }), 409, 'game_rule', 'invalidBoothUrl');
  assert.equal(Object.hasOwn(JSON.parse(invalid.document).players[player.id].scans, 'unsafe-url'), false);
});

test('booth removal releases tags and assignments atomically and keeps progress across restart', async t => {
  const api = await fixture(t);
  const [visitor, merchant] = await checkedInPlayers(api, 2);
  const config = { boothId: 'booth-removable', name: 'New booth', url: 'https://example.com/', hasTask: true };
  const remove = boothId => api.admin('removeBooth', { boothId });
  const [tag, secondTag] = ['04A70000000011', '04A70000000012'];
  await api.registerTags(tag, secondTag);
  api.success(await api.admin('addBooth', config));
  expectError(await api.admin('addBooth', { ...config, name: 'Duplicate' }), 409, 'booth_exists', 'boothExists');
  for (const uid of [tag, secondTag]) api.success(await api.admin('bindBoothTag', { boothId: config.boothId, uid }));
  api.success(await api.admin('role', { playerId: merchant.id, role: 'booth', boothId: config.boothId }));
  const completed = api.success(await scanPeer(api, merchant, visitor, 'complete-removable', 'booth')).result;
  assert.equal(completed.booth.completed, true);
  api.success(await api.action(visitor, 'scan', { uid: tag, scanId: 'visit-removable' }));
  expectError(await api.action(visitor, 'removeBooth', { boothId: config.boothId }),
    403, 'player_action_forbidden', 'apiPlayerActionForbidden');

  const before = api.document;
  api.nextWriteFails();
  expectError(await remove(config.boothId), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  assert.equal((await api.state(merchant)).role, 'booth');

  const removed = api.success(await remove(config.boothId));
  assert.equal(removed.booths.some(booth => booth.id === config.boothId), false);
  assert.equal(removed.players.find(({ id }) => id === merchant.id).boothId, null);
  assert.deepEqual(removed.nfcTags.filter(({ uid }) => uid === tag || uid === secondTag),
    [tag, secondTag].map(uid => ({ uid, status: 'active', binding: null })));
  assert.equal(removed.audit[0].action, 'removeBooth');
  expectError(await remove(config.boothId), 404, 'booth_not_found', 'boothNotFound');
  expectError(await api.action(visitor, 'scan', { uid: tag, scanId: 'visit-removable' }), 409, 'game_rule', 'scanBindingChanged');
  expectError(await scanPeer(api, merchant, visitor, 'after-removal', 'booth'), 403, 'role_forbidden', 'operatorPermission');
  expectError(await api.admin('bindBoothTag', { boothId: config.boothId, uid: tag }), 422, 'invalid_argument', 'boothNotFound');
  api.success(await remove('booth-1'));

  const restored = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey });
  const state = await restored.state(visitor);
  assert.equal(state.booths.some(booth => booth.id === config.boothId || booth.id === 'booth-1'), false);
  assert.equal(state.packs, (await api.state(visitor)).packs);
  const recreated = restored.success(await restored.admin('addBooth', config));
  const booth = recreated.booths.find(({ id }) => id === config.boothId);
  assert.deepEqual([booth.visits, booth.completions], [1, 1]);
  restored.success(await restored.admin('bindBoothTag', { boothId: config.boothId, uid: tag }));
  assert.equal((await restored.state(merchant)).role, 'user');
});

test('only a fresh reciprocal player scan commits both consent effects and their receipt', async t => {
  const api = await fixture(t);
  const [a, b, c] = await checkedInPlayers(api, 3);
  const scan = (actor, peer, scanId, mode) => scanPeer(api, actor, peer, scanId, mode);
  const early = api.success(await scan(b, a, 'earlier')).result;
  api.success(await scan(a, b, 'initiation'));
  api.success(await api.action(a, 'requestFriend', { playerId: b.id }));
  api.success(await api.action(b, 'requestFriend', { playerId: a.id }));
  const invited = api.success(await api.action(a, 'inviteBattle', { playerId: b.id }));
  const battleId = invited.state.battle.id;
  assert.equal(invited.state.battle.accepted, false);
  assert.deepEqual(Object.keys(invited.state.multiplayer.battle).sort(), ['id', 'incoming', 'played']);
  assert.deepEqual(api.success(await scan(b, a, 'earlier')).result, early);
  assert.equal(api.success(await scan(b, c, 'wrong-badge')).result.battle.joinedBattleId, null);
  api.success(await api.admin('role', { playerId: b.id, role: 'staff' }));
  assert.equal(api.success(await scan(b, a, 'operator', 'staff')).result.kind, 'staffPlayer');
  for (const action of ['respondFriend', 'respondBattle', 'readyBattle', 'simulateReciprocalScan']) {
    expectError(await api.action(b, action, { playerId: a.id, battleId, accept: true }),
      403, 'player_action_forbidden', 'apiPlayerActionForbidden');
  }
  assert.equal((await api.state(b)).battle.accepted, false);
  assert.deepEqual((await api.state(b)).friends, []);
  const before = api.document;
  api.nextWriteFails();
  expectError(await scan(b, a, 'reciprocal'), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  assert.equal((await api.state(b)).battle.accepted, false);
  const joined = api.success(await scan(b, a, 'reciprocal'));
  assert.equal(joined.result.battle.joinedBattleId, battleId);
  assert.equal(joined.result.friendStatus, 'friends');
  assert.equal(joined.state.battle.accepted, true);
  assert.deepEqual(joined.state.battle.rounds, []);
  const established = joined.result.scannedAt;
  for (const [mine, peer] of [[a, b], [b, a]]) {
    const state = await api.state(mine);
    assert.equal(state.friendMethods[peer.id], 'scan');
    assert.equal(state.friends[0].contact, `@${peer.id}`);
    assert.equal(state.battle.opponent.contact, '');
    assert.deepEqual(state.multiplayer.outgoingFriends, []);
    assert.deepEqual(state.hand, [4, 4, 4, 0]);
    for (const mission of state.missions.filter(mission => mission.own)) {
      assert.deepEqual(mission.friends, [peer.id]);
      assert.equal(mission.completedAt, null);
    }
    assert.equal(JSON.parse(api.document).players[mine.id].friendEstablishedAt[peer.id], established);
  }
  assert.deepEqual(api.success(await scan(b, a, 'reciprocal')).result, joined.result);
  expectError(await api.action(b, 'inviteBattle', { playerId: c.id }), 409, 'game_rule', 'battleBusy');
  expectError(await api.action(a, 'cancelBattle', { battleId }), 409, 'game_rule', 'battleCannotCancel');
  api.success(await api.admin('parameters', { battleLossCoins: 7 }));
  for (const round of [0, 1]) {
    api.success(await api.action(a, 'playCard', { battleId, round, card: 1 }));
    api.success(await api.action(b, 'playCard', { battleId, round, card: 0 }));
  }
  for (const [mine, peer, points, coins] of [[a, b, 3, 30], [b, a, 0, 7]]) {
    const state = await api.state(mine);
    assert.equal(state.history[0].points, points);
    assert.equal(state.history[0].coins, coins);
    assert.equal(state.history[0].newFriend, false);
    assert.deepEqual(state.history[0].completedMissions, []);
    assert.equal(state.friendMethods[peer.id], 'scan');
    assert.equal(JSON.parse(api.document).players[mine.id].friendEstablishedAt[peer.id], established);
    assert.equal(state.ledger.filter(entry => entry.reason === 'friend.add').length, 1);
  }
});

test('freshness, expiry, changed bindings and a newly ineligible hand do not spend or join', async t => {
  const api = await fixture(t);
  const [a, b] = await checkedInPlayers(api, 2);
  api.success(await api.admin('parameters', { inviteSeconds: 4 }));
  const initiate = action => api.action(a, action, { playerId: b.id });
  const scan = (actor, peer, scanId) => scanPeer(api, actor, peer, scanId);
  api.success(await scan(a, b, 'old'));
  api.advance(30_000);
  api.success(await scan(a, b, 'old'));
  assert.deepEqual((await api.state(a)).multiplayer.scanned, []);
  expectError(await initiate('requestFriend'), 409, 'game_rule', 'scanFirst');
  expectError(await initiate('inviteBattle'), 409, 'game_rule', 'scanFirst');
  api.success(await scan(a, b, 'fresh'));
  api.success(await initiate('requestFriend'));
  api.success(await initiate('inviteBattle'));
  api.advance(4_000);
  const expired = api.success(await scan(b, a, 'expired'));
  assert.equal(expired.result.battle.joinedBattleId, null);
  assert.equal(expired.result.friendStatus, 'none');
  assert.equal(expired.state.battle, null);
  assert.deepEqual(expired.state.hand, [4, 4, 4, 0]);

  api.success(await initiate('requestFriend'));
  api.success(await initiate('inviteBattle'));
  api.success(await api.admin('unbindBadge', { uid: b.uid, playerId: b.id }));
  api.success(await api.action(b, 'bindBadge', { uid: b.uid }));
  expectError(await initiate('inviteBattle'), 409, 'game_rule', 'scanFirst');
  const rebind = api.success(await scan(b, a, 'rebound'));
  assert.equal(rebind.result.battle.joinedBattleId, null);
  assert.equal(rebind.result.friendStatus, 'none');
  api.success(await scan(a, b, 'for-empty'));
  api.success(await initiate('inviteBattle'));
  for (const resource of ['scissors', 'rock', 'paper']) {
    api.success(await api.admin('adjustInventory', { playerId: b.id, resource, expected: 4, delta: -4, reason: 'Test eligibility' }));
  }
  const unfit = api.success(await scan(b, a, 'no-hand'));
  assert.equal(unfit.result.battle.reason.code, 'cardsLow');
  assert.equal(unfit.result.battle.joinedBattleId, null);
  assert.equal((await api.state(a)).multiplayer.battle, null);
  assert.deepEqual((await api.state(a)).hand, [4, 4, 4, 0]);
  assert.deepEqual((await api.state(b)).history, []);
});

test('reconnect catches up timed rounds at scheduled deadlines and reveals only authorized peek data', async t => {
  const api = await fixture(t);
  const [a, b, c, d] = await checkedInPlayers(api, 4);
  const scan = (actor, peer, scanId) => scanPeer(api, actor, peer, scanId);
  for (const [friend, i] of [[c, 1], [d, 2]]) {
    api.success(await scan(a, friend, `friend-${i}`));
    api.success(await api.action(a, 'requestFriend', { playerId: friend.id }));
    api.success(await scan(friend, a, 'return'));
  }
  api.success(await api.admin('parameters', { roundSeconds: 2 }));
  for (const [player, resource, expected, delta] of [
    [a, 'scissors', 4, -3], [a, 'rock', 4, -4], [a, 'paper', 4, -4], [a, 'wild', 0, 2], [a, 'peekCards', 0, 2],
    [b, 'scissors', 4, -1], [b, 'rock', 4, -4], [b, 'paper', 4, -4],
  ]) {
    api.success(await api.admin('adjustInventory', { playerId: player.id, resource, expected, delta, reason: 'Test timeout' }));
  }
  api.success(await scan(a, b, 'invite'));
  const { id: battleId } = api.success(await api.action(a, 'inviteBattle', { playerId: b.id })).state.battle;
  const { result, state } = api.success(await scan(b, a, 'join'));
  assert.equal(result.battle.joinedBattleId, battleId);
  assert.equal(state.battle.deadline, '2026-11-22T09:00:02.000Z');
  assert.deepEqual(state.battle.opponentHand, [0, 0, 0, 0]);
  const looked = api.success(await api.action(a, 'usePeek', { battleId, round: 0 })).state;
  assert.deepEqual(looked.battle.opponentHand, [3, 0, 0, 0]);
  assert.equal(looked.peekCards, 1);
  assert.equal((await api.state(b)).battle.opponentPeekUsed, true);
  assert.deepEqual((await api.state(b)).battle.opponentHand, [0, 0, 0, 0]);
  expectError(await api.action(a, 'usePeek', { battleId, round: 0 }), 409, 'game_rule', 'peekUsed');
  api.success(await api.admin('parameters', { roundSeconds: 3 }));
  const restarted = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey, initialTime: '2026-11-22T09:00:02.000Z' });
  // Replay is a saved scan receipt, not a game tick.
  const replay = restarted.success(await scanPeer(restarted, b, a, 'join'));
  assert.deepEqual(replay.result, result);
  assert.deepEqual(replay.state.battle.rounds, []);
  const next = await restarted.state(a);
  assert.equal(next.battle.deadline, '2026-11-22T09:00:05.000Z');
  assert.deepEqual(next.battle.rounds[0], {
    mine: 0, opponent: 0, outcome: 0, automatic: true, wild: false, opponentAutomatic: true, opponentWild: false,
  });
  expectError(await restarted.action(a, 'usePeek', { battleId, round: 1 }), 409, 'game_rule', 'peekUsed');
  restarted.advance(8_000);
  const [finishedA, finishedB] = await Promise.all([restarted.state(a), restarted.state(b)]);
  assert.deepEqual(finishedA.battle.rounds.map(r => [r.automatic, r.wild]), [[true, false], [true, true], [true, true]]);
  assert.deepEqual(finishedB.battle.rounds.map(r => [r.opponentAutomatic, r.opponentWild]), [[true, false], [true, true], [true, true]]);
  assert.deepEqual(finishedA.ledger.filter(l => l.reason === 'battle.round').map(l => l.at).reverse(), [
    '2026-11-22T09:00:02.000Z', '2026-11-22T09:00:05.000Z', '2026-11-22T09:00:08.000Z',
  ]);
  assert.equal(finishedA.history[0].at, '2026-11-22T09:00:08.000Z');
  assert.equal(finishedB.history[0].at, finishedA.history[0].at);
  assert.equal(finishedA.history[0].newFriend, true);
  assert.equal(finishedB.history[0].newFriend, true);
  assert.deepEqual(finishedA.history[0].completedMissions.map(m => m.tag).sort(), [...profileTags].sort());
  assert.ok(finishedA.history[0].completedMissions.every(m => m.coins === 12));
  assert.deepEqual(finishedB.history[0].completedMissions, []);
  assert.equal(finishedA.friendMethods[b.id], 'battle');
  assert.equal(finishedB.friendMethods[a.id], 'battle');
  assert.equal(finishedA.cooldownUntil, '2026-11-22T09:01:08.000Z');
  const settled = restarted.document;
  await restarted.state(b);
  assert.equal(restarted.document, settled);
});

test('closing combat cancels pending invites without spending while accepted rounds finish', async t => {
  const api = await fixture(t);
  const [a, b, c, d] = await checkedInPlayers(api, 4);
  const invite = async (sender, recipient) => {
    api.success(await scanPeer(api, sender, recipient, 'invite'));
    return api.success(await api.action(sender, 'inviteBattle', { playerId: recipient.id })).state.battle.id;
  };
  const live = await invite(a, b);
  api.success(await scanPeer(api, b, a, 'join'));
  await invite(c, d);
  const disabled = api.success(await api.admin('eventControls', { battlesOpen: false, shopOpen: true }));
  assert.deepEqual(disabled.eventControls, { battlesOpen: false, shopOpen: true });
  const closed = api.success(await scanPeer(api, d, c, 'closed'));
  assert.equal(closed.result.battle.joinedBattleId, null);
  assert.equal(closed.result.battle.reason.code, 'battlesClosed');
  assert.equal(closed.state.battle, null);
  assert.equal(closed.state.battlesOpen, false);
  assert.equal(closed.state.shopOpen, true);
  assert.deepEqual(closed.state.hand, [4, 4, 4, 0]);
  expectError(await api.action(c, 'inviteBattle', { playerId: d.id }), 409, 'game_rule', 'battlesClosed');
  for (const round of [0, 1, 2]) {
    api.success(await api.action(a, 'playCard', { battleId: live, round, card: 1 }));
    api.success(await api.action(b, 'playCard', { battleId: live, round, card: 1 }));
  }
  const finished = await api.state(a);
  const record = finished.history[0];
  assert.equal(record.battle.rounds.length, 3);
  assert.equal(record.points, 1);
  assert.equal(record.coins, 10);
  assert.equal(finished.multiplayer.battle, null);
  api.success(await api.admin('eventControls', { battlesOpen: true, shopOpen: false }));
  const independentlyClosed = await api.state(c);
  assert.equal(independentlyClosed.battlesOpen, true);
  assert.equal(independentlyClosed.shopOpen, false);
  expectError(await api.action(c, 'buyEgg', {}), 409, 'game_rule', 'shopClosed');
});

test('loading v2 data discards old offers and pending rooms but advances an already accepted ready gate', async t => {
  const api = await fixture(t);
  const [a, b, c, d] = await checkedInPlayers(api, 4);
  for (const [sender, recipient] of [[a, b], [c, d]]) {
    api.success(await scanPeer(api, sender, recipient, 'invite'));
    api.success(await api.action(sender, 'inviteBattle', { playerId: recipient.id }));
  }
  const battleId = (await api.state(a)).battle.id;
  const staleId = (await api.state(c)).battle.id;
  api.success(await scanPeer(api, b, a, 'return'));
  api.success(await api.action(a, 'playCard', { battleId, round: 0, card: 1 }));
  api.success(await api.action(b, 'playCard', { battleId, round: 0, card: 0 }));
  const prior = JSON.parse(api.document);
  const room = prior.attendeeBattles[battleId];
  Object.assign(room, { waitingReady: true, readyA: true, readyB: false, deadline: Date.parse('2026-11-22T09:00:07.000Z') });
  delete prior.attendeeBattles[staleId].badges;
  prior.outgoingFriendOffers = { [c.id]: { [d.id]: room.deadline } };
  prior.incomingFriendOffers = { [d.id]: { [c.id]: room.deadline } };
  prior.players[c.id].attendeeScans[d.id] = d.uid;
  const restarted = await fixture(t, { savedDocument: JSON.stringify(prior), jwtKey: api.jwtKey });
  const live = await restarted.state(a);
  assert.equal(Object.hasOwn(JSON.parse(restarted.document), 'incomingFriendOffers'), false);
  assert.equal(live.battle.deadline, '2026-11-22T09:00:07.000Z');
  assert.equal(live.battle.rounds[0].outcome, 1);
  assert.deepEqual(live.hand, [4, 3, 4, 0]);
  assert.equal(Object.hasOwn(JSON.parse(restarted.document).attendeeBattles[battleId], 'waitingReady'), false);
  assert.deepEqual((await restarted.state(c)).multiplayer, { outgoingFriends: [], scanned: [], battle: null });
  expectError(await restarted.action(c, 'requestFriend', { playerId: d.id }), 409, 'game_rule', 'scanFirst');
  const reciprocal = restarted.success(await scanPeer(restarted, d, c, 'new-return'));
  assert.equal(reciprocal.result.friendStatus, 'none');
  assert.equal(reciprocal.result.battle.joinedBattleId, null);
  assert.deepEqual(reciprocal.state.hand, [4, 4, 4, 0]);
});

test('station windows, shared stock, persistence rollback and retries agree across accounts', async t => {
  const api = await fixture(t);
  const [a, b] = await checkedInPlayers(api, 2);
  const uid = '04A72000000041';
  await api.registerTags(uid);
  const config = {
    stationId: 'station-window', name: 'Timed supply', remaining: 3, packs: 2, limit: 2, open: true,
    opensAt: '2026-11-22T17:00:01+08:00', closesAt: '2026-11-22T17:00:02+08:00',
  };
  const edit = (fields = {}) => api.admin('station', { expectedRemaining: null, ...config, ...fields });
  for (const fields of [
    { opensAt: '2026-11-22T17:00:01' }, { opensAt: '2026-02-30T17:00:01+08:00' },
    { closesAt: '2026-11-22T09:00:01Z' },
  ]) expectError(await edit(fields), 422, 'invalid_argument', 'invalidStationWindow');
  const station = state => state.stations.find(s => s.id === config.stationId);
  const created = station(api.success(await edit()));
  assert.equal(created.remaining, 3);
  assert.equal(created.isOpen, false);
  assert.equal(created.opensAt, config.opensAt);
  assert.equal(created.closesAt, config.closesAt);
  api.success(await api.admin('bindStationTag', { uid, stationId: config.stationId }));
  const scan = (client, player, scanId) => client.action(player, 'scan', { uid, scanId });
  assert.deepEqual(api.success(await scan(api, a, 'before-window')).result.station,
    { result: 'closed', packs: 0, claimsLeft: 2 });
  api.advance(1000);
  const before = api.document;
  api.nextWriteFails();
  expectError(await scan(api, a, 'race'), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  const successes = (await Promise.all([scan(api, a, 'race'), scan(api, b, 'race')])).map(api.success);
  const winner = successes.findIndex(receipt => receipt.result.station.result === 'claimed');
  assert.notEqual(winner, -1);
  assert.deepEqual(successes[winner].result.station, { result: 'claimed', packs: 2, claimsLeft: 1 });
  assert.deepEqual(successes[1 - winner].result.station, { result: 'sold_out', packs: 0, claimsLeft: 2 });
  assert.equal(successes[winner].state.packs, 2);
  assert.equal(successes[1 - winner].state.packs, 0);
  expectError(await edit({ expectedRemaining: 3 }), 409, 'station_stock_changed', 'stationStockChanged');
  expectError(await edit({ expectedRemaining: null }), 409, 'station_stock_changed', 'stationStockChanged');
  const restored = await fixture(t, {
    savedDocument: api.document, jwtKey: api.jwtKey, initialTime: '2026-11-22T09:00:02.000Z',
  });
  const winnerAccount = [a, b][winner];
  assert.deepEqual(restored.success(await scan(restored, winnerAccount, 'race')).result, successes[winner].result);
  assert.deepEqual(restored.success(await scan(restored, winnerAccount, 'closed-at-end')).result.station,
    { result: 'closed', packs: 0, claimsLeft: 1 });
  const summary = station(restored.success(await restored.request('/api/admin/state')));
  assert.equal(summary.remaining, 1);
  assert.equal(summary.recipients, 1);
  assert.equal(summary.packsGranted, 2);
  assert.equal(summary.lastScan, '2026-11-22T09:00:02.000Z');
  assert.equal(summary.isOpen, false);
});

test('legacy station inventory subtracts grants since the last reset and fails closed on unknown amounts', async t => {
  const api = await fixture(t);
  const [a, b] = await checkedInPlayers(api, 2);
  const [knownTag, unknownTag] = ['04A72000000042', '04A72000000043'];
  await api.registerTags(knownTag, unknownTag);
  const station = (stationId, remaining, expectedRemaining) =>
    api.admin('station', { stationId, name: stationId, remaining, expectedRemaining, open: true, packs: 2, limit: 4 });
  const scan = (client, player, uid, scanId) => client.action(player, 'scan', { uid, scanId });
  api.success(await station('station-known', 8, null));
  api.success(await station('station-unknown', 8, null));
  api.success(await api.admin('bindStationTag', { uid: knownTag, stationId: 'station-known' }));
  api.success(await api.admin('bindStationTag', { uid: unknownTag, stationId: 'station-unknown' }));
  api.success(await scan(api, a, knownTag, 'pre-reset'));
  api.advance(1000);
  api.success(await station('station-known', 5, 6));
  api.advance(1000);
  api.success(await scan(api, b, knownTag, 'post-reset'));
  api.success(await scan(api, b, unknownTag, 'unquantified'));
  const legacy = JSON.parse(api.document);
  delete legacy.sharedStationInventory;
  legacy.stations['station-known'].remaining = 5;
  legacy.stations['station-unknown'].remaining = 8;
  for (const id of [a.id, b.id]) {
    for (const log of legacy.players[id].ledger.filter(entry => entry.reason === 'scan.station')) {
      delete log.args.packDelta;
      if (log.args.station === 'station-unknown') delete log.args.amount;
    }
  }
  const restored = await fixture(t, {
    savedDocument: JSON.stringify(legacy), jwtKey: api.jwtKey, initialTime: '2026-11-22T09:00:03.000Z',
  });
  const get = (state, id) => state.stations.find(s => s.id === id);
  const admin = restored.success(await restored.request('/api/admin/state'));
  const known = get(admin, 'station-known');
  assert.equal(known.remaining, 3);
  assert.equal(known.recipients, 2);
  assert.equal(known.packsGranted, 4);
  const unknown = get(admin, 'station-unknown');
  assert.equal(unknown.remaining, null);
  assert.equal(unknown.stockUnknown, true);
  assert.equal(unknown.packsGranted, null);
  assert.equal(get(await restored.state(a), 'station-unknown').remaining, null);
  assert.equal(restored.success(await scan(restored, a, unknownTag, 'before-reconciliation')).result.station.result, 'closed');
  const reconciled = restored.success(await restored.admin('station', {
    stationId: 'station-unknown', name: 'Reconciled', remaining: 2, expectedRemaining: null, open: true, packs: 2, limit: 4,
  }));
  assert.equal(get(reconciled, 'station-unknown').remaining, 2);
  assert.equal(restored.success(await scan(restored, a, unknownTag, 'after-reconciliation')).result.station.result, 'claimed');
  const restarted = await fixture(t, { savedDocument: restored.document, jwtKey: api.jwtKey });
  const after = restarted.success(await restarted.request('/api/admin/state'));
  assert.equal(get(after, 'station-unknown').remaining, 0);
  assert.equal(get(after, 'station-unknown').packsGranted, null);
  assert.equal(get(after, 'station-known').remaining, 3);
});

test('staff station permission is explicit for new assignments and legacy authorization remains revocable', async t => {
  const api = await fixture(t);
  const [player] = await checkedInPlayers(api, 1);
  const uid = '04A72000000044';
  await api.registerTags(uid);
  const permission = (client, enabled) => client.admin('setStationBinder', { playerId: player.id, enabled });
  const scan = (client, scanId) => client.action(player, 'scan', { uid, scanId, mode: 'staff' });
  const bind = client => client.action(player, 'bindStation', { uid, stationId: 'station-1' });
  expectError(await permission(api, true), 403, 'role_forbidden', 'staffRequired');
  api.success(await api.admin('role', { playerId: player.id, role: 'staff' }));
  assert.equal((await api.state(player)).canBindStations, false);
  assert.equal(api.success(await scan(api, 'readonly')).result.kind, 'operatorTag');
  expectError(await bind(api), 409, 'game_rule', 'stationBinderRequired');
  const legacy = JSON.parse(api.document);
  delete legacy.accounts[player.id].canBindStations;
  const restored = await fixture(t, { savedDocument: JSON.stringify(legacy), jwtKey: api.jwtKey });
  assert.equal((await restored.state(player)).canBindStations, true);
  assert.equal(restored.success(await scan(restored, 'unassigned')).result.kind, 'bindStation');
  restored.success(await permission(restored, false));
  expectError(await scan(restored, 'unassigned'), 409, 'game_rule', 'stationBinderRequired');
  restored.success(await permission(restored, true));
  const before = restored.document;
  restored.nextWriteFails();
  expectError(await bind(restored), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(restored.document, before);
  restored.success(await bind(restored));
  const snapshot = restored.success(await restored.request('/api/admin/state'));
  const station = snapshot.stations.find(station => station.id === 'station-1');
  assert.deepEqual(station.staffBindings, [{ uid, playerId: player.id, at: '2026-11-22T09:00:00.000Z' }]);
  assert.equal(snapshot.audit[0].actor, player.id);
  assert.equal(snapshot.audit[0].action, 'bindStation');
});

test('badge replacement disables the prior UID atomically without granting another starter hand', async t => {
  const api = await fixture(t);
  const [player, peer] = await checkedInPlayers(api, 2);
  const next = '04A72000000045';
  await api.registerTags(next);
  api.success(await scanPeer(api, peer, player, 'old-badge'));
  const replace = () => api.admin('replaceBadge', { playerId: player.id, expectedUid: player.uid, uid: next });
  const before = api.document;
  api.nextWriteFails();
  expectError(await replace(), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  const changed = api.success(await replace());
  assert.equal(changed.nfcTags.find(t => t.uid === player.uid).status, 'disabled');
  assert.equal(changed.nfcTags.find(t => t.uid === next).binding.target, player.id);
  expectError(await scanPeer(api, peer, player, 'old-badge'), 409, 'game_rule', 'tagDisabled');
  expectError(await api.action(peer, 'bindBadge', { uid: player.uid }), 409, 'game_rule', 'tagDisabled');
  const state = await api.state(player);
  assert.equal(state.badgeUid, next);
  assert.equal(state.checkedIn, true);
  assert.deepEqual(state.hand, [4, 4, 4, 0]);
  assert.equal(state.ledger.filter(entry => entry.reason === 'checkin').length, 1);
  assert.equal(api.success(await api.admin('unbindBadge', { playerId: player.id, uid: next }))
    .nfcTags.find(t => t.uid === next).status, 'active');
});

test('pack receipts survive rollback, reconnect, last-pack consumption and phase close', async t => {
  const api = await fixture(t);
  const [player] = await checkedInPlayers(api, 1);
  api.success(await api.admin('photo', { playerId: player.id }));
  const open = (client, requestId, all) => client.action(player, 'openPacks', { requestId, all });
  expectError(await api.action(player, 'openPacks', {}), 422, 'invalid_argument', 'packOpenIdRequired');
  const before = api.document;
  api.nextWriteFails();
  expectError(await open(api, '__proto__', true), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  const original = api.success(await open(api, '__proto__', true));
  assert.equal(original.state.packs, 0);
  assert.equal(original.result.length, 3);
  assert.deepEqual(original.state.ledger[0].args, {
    requestId: '__proto__', count: 1, source: 'pack', packDelta: -1, cardDeltas: [0, 1, 2, 3].map(i =>
      original.result.filter(card => card === i).length),
  });
  expectError(await open(api, '__proto__', false), 409, 'game_rule', 'packOpenIdConflict');
  api.success(await api.admin('phase', { phase: 'ended' }));
  const restored = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey });
  const replay = restored.success(await open(restored, '__proto__', true));
  assert.deepEqual(replay.result, original.result);
  assert.deepEqual(replay.state.hand, original.state.hand);
  assert.equal(replay.state.ledger.filter(e => e.reason === 'pack.open').length, 1);
  expectError(await open(restored, 'new', true), 409, 'game_rule', 'eventEnded');
});

test('mission target and public friend edits settle exactly once with first contributors and reward facts', async t => {
  const api = await fixture(t);
  const [a, b] = await checkedInPlayers(api, 2);
  const target = (state, tag) => state.missions.find(m => m.tag === tag);
  const original = (await api.state(a)).missions;
  const topic = original.find(m => !m.own);
  const opposingIndex = ['技術', '派系', '興趣'].indexOf(topic.category);
  assert.notEqual(opposingIndex, -1);
  const own = original.find(m => m.category === topic.category && m.own);
  api.success(await scanPeer(api, a, b, 'start'));
  api.success(await api.action(a, 'requestFriend', { playerId: b.id }));
  api.success(await scanPeer(api, b, a, 'confirm'));
  assert.equal(target(await api.state(a), own.tag).current, 1);
  assert.equal(target(await api.state(a), own.tag).rewardCoins, null);
  const configured = api.success(await api.admin('parameters', { missionTarget: 1, missionCoins: 17, missionCount: 2 }));
  assert.equal(configured.parameters.randomEggPrice, 10);
  const settled = target(await api.state(a), own.tag);
  assert.equal(settled.rewardCoins, 17);
  assert.deepEqual(settled.contributors, [b.id]);
  assert.equal(settled.target, 1);
  const update = () => api.action(b, 'saveProfile', {
    tags: profileTags.map((tag, i) => i === opposingIndex ? topic.tag : tag), contact: '',
  });
  const before = api.document;
  api.advance(1000);
  api.nextWriteFails();
  expectError(await update(), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  assert.equal(target(await api.state(a), topic.tag).completedAt, null);
  api.success(await update());
  api.success(await api.admin('parameters', { missionTarget: 2, missionCoins: 200 }));
  const after = await api.state(a);
  assert.deepEqual(after.missions.map(m => m.tag), original.map(m => m.tag));
  assert.deepEqual(target(after, own.tag), { ...settled, current: 0, friends: [] });
  assert.equal(target(after, topic.tag).completedAt, '2026-11-22T09:00:01.000Z');
  assert.equal(target(after, topic.tag).rewardCoins, 17);
  assert.deepEqual(target(after, topic.tag).contributors, [b.id]);
  assert.equal(after.coins, 4 * 17);
  assert.equal(after.ledger.filter(e => e.reason === 'mission.complete' && e.args.tag === topic.tag).length, 1);
});

test('event close settles locked picks immediately and freezes rank, recap, and admin report across restart', async t => {
  const api = await fixture(t);
  const [a, b, c, d] = await checkedInPlayers(api, 4);
  api.success(await api.admin('parameters', { roundSeconds: 60 }));
  const invite = async (sender, recipient) => {
    api.success(await scanPeer(api, sender, recipient, 'offer'));
    return api.success(await api.action(sender, 'inviteBattle', { playerId: recipient.id })).state.battle.id;
  };
  const battleId = await invite(a, b);
  api.success(await scanPeer(api, b, a, 'join'));
  api.success(await api.action(a, 'playCard', { battleId, round: 0, card: 2 }));
  await invite(c, d);
  api.advance(2000);
  const before = api.document;
  api.nextWriteFails();
  expectError(await api.admin('phase', { phase: 'ended' }), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  const close = api.success(await api.admin('phase', { phase: 'ended' }));
  assert.deepEqual(close.eventControls, { battlesOpen: true, shopOpen: true });
  const ended = await api.state(a);
  const closeAt = '2026-11-22T09:00:02.000Z';
  assert.equal(ended.battlesOpen, false);
  assert.equal(ended.shopOpen, false);
  assert.equal(ended.multiplayer.battle, null);
  assert.equal(ended.history[0].at, closeAt);
  assert.equal(ended.history[0].battle.rounds[0].mine, 2);
  assert.equal(ended.history[0].battle.rounds[0].automatic, false);
  assert.ok(ended.history[0].battle.rounds.every(round => round.opponentAutomatic));
  assert.ok(ended.ledger.filter(e => e.reason === 'battle.round').every(e => e.at === closeAt));
  assert.equal(ended.recap.battles, 1);
  assert.equal(ended.recap.closedAt, closeAt);
  assert.equal((await api.state(c)).multiplayer.battle, null);
  assert.deepEqual((await api.state(d)).hand, [4, 4, 4, 0]);
  assert.equal(close.closeout.closedAt, closeAt);
  const finalRankings = Object.fromEntries(Object.entries(ended.rankings).map(([metric, entries]) => [
    metric, entries.map(({ player: { id, name }, value }) => ({ id, name, value })),
  ]));
  assert.deepEqual(close.finalRankings, finalRankings);
  const restarted = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey, initialTime: closeAt });
  restarted.success(await restarted.action(a, 'saveProfile', { tags: profileTags, nickname: 'After closing', contact: 'Updated' }));
  restarted.success(await restarted.admin('adjustInventory', {
    playerId: a.id, resource: 'points', expected: ended.points, delta: 100, reason: 'Post-event correction',
  }));
  const edited = await restarted.state(a);
  assert.equal(edited.me.name, 'After closing');
  assert.deepEqual(edited.recap, ended.recap);
  assert.deepEqual(edited.rankings, ended.rankings);
  const adminAfterEdit = restarted.success(await restarted.request('/api/admin/state'));
  assert.deepEqual(adminAfterEdit.closeout, close.closeout);
  assert.deepEqual(adminAfterEdit.finalRankings, finalRankings);
  const reopened = restarted.success(await restarted.admin('phase', { phase: 'active' }));
  assert.equal(reopened.closeout, null);
  assert.equal(reopened.finalRankings, null);
  assert.equal((await restarted.state(a)).recap, null);
  assert.equal((await restarted.state(a)).points, ended.points + 100);
});

test('remote pack preview validates every audience and binds confirmation to fields and eligible accounts', async t => {
  const api = await fixture(t, { adminActor: 'organizer' });
  const [a, b, disabled] = await checkedInPlayers(api, 3);
  const unchecked = await api.createPlayer();
  api.success(await api.action(b, 'saveProfile', { tags: ['資安', 'Vim派', '夜貓族'], contact: '' }));
  api.success(await api.admin('setUserStatus', { playerId: disabled.id, expectedStatus: 'active', status: 'disabled' }));
  await api.state(b); // A heartbeat is not gameplay activity.
  api.success(await scanPeer(api, a, a, 'qualifying'));

  const base = { deliveryId: ' fair-draw ', amount: 3, reason: '  Host choice ', message: '  Thanks for playing!  ' };
  const preview = async audience => api.success(await api.admin('previewRemotePacks', { ...base, audience })).remotePreview;
  const check = ({ recipients, totalPacks, disabled, uncheckedIn, revision }, expected) => {
    assert.deepEqual([recipients, totalPacks, disabled, uncheckedIn], expected);
    assert.match(revision, /^[0-9a-f]{64}$/);
  };
  check(await preview({ kind: 'all' }), [2, 6, 0, 0]);
  check(await preview({ kind: 'present' }), [1, 3, 0, 0]);
  check(await preview({ kind: 'hashtag', value: 'AI' }), [1, 3, 0, 0]);
  check(await preview({ kind: 'player', value: unchecked.id }), [1, 3, 0, 0]);
  const audience = { kind: 'list', value: [unchecked.id, b.id, disabled.id, a.id, a.id] };
  const reversed = { ...audience, value: [...audience.value].reverse() };
  const list = await preview(audience);
  check(list, [2, 6, 1, 1]);
  assert.deepEqual(await preview(reversed), list);
  const beforeInvalid = api.document;
  const submit = (a = {}) => api.admin('remotePacks', { ...base, audience: reversed, revision: list.revision, ...a });
  for (const unknown of ['unissued-id', 'constructor']) {
    const audience = { kind: 'list', value: [a.id, unknown] };
    expectError(await api.admin('previewRemotePacks', { ...base, audience }), 404, 'player_not_found', 'playerNotFound');
    expectError(await submit({ audience }), 404, 'player_not_found', 'playerNotFound');
  }
  expectError(await api.admin('previewRemotePacks', { ...base, audience: { kind: 'hashtag', value: '#AI' } }),
    422, 'invalid_argument', 'invalidAudience');
  const emptyAudience = { kind: 'list', value: [unchecked.id, disabled.id] };
  const empty = await preview(emptyAudience);
  check(empty, [0, 0, 1, 1]);
  expectError(await submit({ audience: emptyAudience, revision: empty.revision }), 409, 'game_rule', 'emptyAudience');
  expectError(await submit({ message: 'Changed after preview' }), 409, 'audience_changed', 'audienceChanged');
  assert.equal(api.document, beforeInvalid);
  api.nextWriteFails();
  expectError(await submit(), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, beforeInvalid);
  api.success(await api.admin('setUserStatus', { playerId: b.id, expectedStatus: 'active', status: 'disabled' }));
  expectError(await submit(), 409, 'audience_changed', 'audienceChanged');
  assert.equal((await api.state(a)).packs, 0);

  const fresh = await preview(audience);
  check(fresh, [1, 3, 2, 1]);
  const beforeFailedGrant = api.document;
  api.nextWriteFails();
  expectError(await submit({ revision: fresh.revision }), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, beforeFailedGrant);
  const success = api.success(await submit({ revision: fresh.revision, actor: 'impersonator' }));
  const { remoteDelivery } = success;
  const canonicalAudience = { ...audience, value: [...new Set(audience.value)].sort() };
  assert.deepEqual(remoteDelivery, {
    deliveryId: 'fair-draw', amount: 3, reason: 'Host choice', message: 'Thanks for playing!',
    audience: canonicalAudience, recipients: 1, totalPacks: 3, sentAt: '2026-11-22T09:00:00.000Z',
  });
  assert.deepEqual(success.remoteDeliveries, [remoteDelivery]);
  assert.equal(Object.hasOwn(success, 'remotePreview'), false);
  assert.equal(success.audit[0].actor, 'organizer');
  assert.deepEqual(JSON.parse(success.audit[0].detail), remoteDelivery);
  const snapshot = api.success(await api.request('/api/admin/state'));
  assert.equal(Object.hasOwn(snapshot, 'remoteDelivery'), false);
  assert.deepEqual(snapshot.remoteDeliveries, [remoteDelivery]);
  assert.equal((await api.state(a)).packs, 3);

  // Exact replay uses original recipients even after membership and phase change.
  api.success(await api.admin('setUserStatus', { playerId: b.id, expectedStatus: 'disabled', status: 'active' }));
  api.success(await api.admin('phase', { phase: 'ended' }));
  const beforeReplay = api.document;
  assert.deepEqual(api.success(await submit({ revision: fresh.revision })).remoteDelivery, remoteDelivery);
  expectError(await submit({ revision: fresh.revision, amount: 4 }), 409, 'game_rule', 'deliveryConflict');
  expectError(await api.admin('previewRemotePacks', { ...base, audience: { kind: 'all' }, deliveryId: 'after-end' }),
    409, 'game_rule', 'eventEnded');
  assert.equal(api.document, beforeReplay);
});

test('single-account notices survive restart and login, and acknowledgment is isolated and idempotent', async t => {
  const api = await fixture(t);
  const [a] = await checkedInPlayers(api, 1);
  const b = await api.createPlayer();
  const grant = {
    deliveryId: '__proto__', amount: 2, reason: 'Welcome', message: 'Open these after check-in',
    audience: { kind: 'player', value: b.id },
  };
  const { remotePreview } = api.success(await api.admin('previewRemotePacks', grant));
  api.success(await api.admin('remotePacks', { ...grant, revision: remotePreview.revision }));
  api.success(await api.logout(b.token));
  const restarted = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey });
  const { accessToken } = restarted.success(await restarted.login(b.credential));
  const signedIn = { id: b.id, token: accessToken };
  const notice = {
    id: 'remote:__proto__', kind: 'remote', amount: 2, message: grant.message, createdAt: '2026-11-22T09:00:00.000Z',
  };
  assert.deepEqual((await restarted.state(a)).rewardNotices, []);
  restarted.success(await restarted.action(a, 'ackRewardNotice', { id: notice.id }));
  const bState = await restarted.state(signedIn);
  assert.equal(bState.checkedIn, false);
  assert.equal(bState.packs, 2);
  assert.deepEqual(bState.rewardNotices, [notice]);
  assert.deepEqual(bState.ledger.find(log => log.reason === 'reward.remote').args, {
    source: 'remote', noticeId: notice.id, amount: 2, packDelta: 2, deliveryId: '__proto__', reason: 'Welcome',
  });
  const ack = () => restarted.action(signedIn, 'ackRewardNotice', { id: notice.id });
  const before = restarted.document;
  restarted.nextWriteFails();
  expectError(await ack(), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(restarted.document, before);
  assert.deepEqual(restarted.success(await ack()).state.rewardNotices, []);
  const after = restarted.document;
  assert.equal(restarted.success(await ack()).state.packs, 2);
  restarted.success(await restarted.action(signedIn, 'ackRewardNotice', { id: 'unknown' }));
  assert.equal(restarted.document, after);
  const again = await fixture(t, { savedDocument: restarted.document, jwtKey: api.jwtKey });
  assert.deepEqual((await again.state(signedIn)).rewardNotices, []);
});

test('agenda recommends five minutes ahead, rolls back failed dispatch and sends due slots before closeout', async t => {
  const api = await fixture(t, { adminActor: 'organizer' });
  const [a, disabled] = await checkedInPlayers(api, 2);
  const unchecked = await api.createPlayer();
  api.success(await api.admin('setUserStatus', { playerId: disabled.id, expectedStatus: 'active', status: 'disabled' }));
  const due = { slot: '  lightning-talk  ', endsAt: '2026-11-22T17:06:00+08:00' };
  const scheduled = api.success(await api.admin('scheduleAgenda', due)).agendaSlots[0];
  assert.deepEqual(scheduled, {
    slot: 'lightning-talk', endsAt: '2026-11-22T09:06:00.000Z', packs: null, status: 'scheduled',
    recommendation: null, recipients: null, sentAt: null,
  });
  expectError(await api.admin('scheduleAgenda', { ...due, endsAt: '2026-11-22T17:06:00' }),
    422, 'invalid_argument', 'invalidAgendaTime');
  const confirmed = { ...due, packs: 2, actor: 'impersonator' };
  api.success(await api.admin('confirmAgenda', confirmed));
  expectError(await api.admin('confirmAgenda', { ...confirmed, packs: 1 }), 409, 'game_rule', 'agendaConflict');
  api.success(await api.admin('scheduleAgenda', { slot: 'no-confirmation', endsAt: '2026-11-22T09:05:00Z' }));
  api.success(await api.admin('confirmAgenda', { slot: 'too-late', endsAt: '2026-11-22T09:20:00Z', packs: 3 }));
  api.advance(60_000);
  const state = () => api.request('/api/admin/state');
  const recommendation = api.success(await state()).agendaSlots[0].recommendation;
  assert.equal(recommendation.asOf, '2026-11-22T09:01:00.000Z');
  assert.equal(recommendation.present, 0);
  assert.equal(recommendation.recommendedPacks, 1);
  api.advance(300_000);
  const before = api.document;
  api.nextWriteFails();
  expectError(await state(), 503, 'storage_unavailable', 'apiInternalError');
  assert.equal(api.document, before);
  const close = api.success(await api.admin('phase', { phase: 'ended' }));
  assert.equal(close.closeout.metrics.packs, 2);
  assert.deepEqual(close.agendaSlots.map(slot => [slot.status, slot.recipients]), [
    ['sent', 1], ['skipped', null], ['skipped', null],
  ]);
  assert.deepEqual(close.agendaSlots[0].recommendation, recommendation);
  assert.equal(close.agendaSlots[0].confirmedBy, 'organizer');
  assert.equal(close.agendaSlots[0].sentAt, '2026-11-22T09:06:00.000Z');
  const { actor, detail } = close.audit.find(entry => entry.action === 'sendAgenda');
  assert.equal(actor, 'agenda-scheduler');
  assert.deepEqual(JSON.parse(detail), {
    slot: 'lightning-talk', endsAt: '2026-11-22T09:06:00.000Z', packs: 2, recipients: 1,
    sentAt: '2026-11-22T09:06:00.000Z', confirmedBy: 'organizer',
  });
  const restarted = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey, initialTime: '2026-11-22T09:26:00Z' });
  const replay = restarted.success(await restarted.admin('confirmAgenda', confirmed));
  assert.deepEqual(replay.agendaSlots, close.agendaSlots);
  expectError(await restarted.admin('confirmAgenda', { ...confirmed, packs: 3 }), 409, 'game_rule', 'agendaConflict');
  expectError(await restarted.admin('cancelAgenda', due), 409, 'game_rule', 'agendaConflict');
  assert.deepEqual((await restarted.state(a)).rewardNotices, [{
    id: 'agenda:lightning-talk', kind: 'agenda', amount: 2, message: '', createdAt: '2026-11-22T09:06:00.000Z',
  }]);
  assert.deepEqual((await restarted.state(unchecked)).rewardNotices, []);
  assert.equal(JSON.parse(restarted.document).players[disabled.id].packs, 0);
});

test('agenda accepts pre-event preparation, dispatches a missed confirmed slot at startup and catches up on confirm', async t => {
  const api = await fixture(t);
  const initial = { slot: 'session', endsAt: '2026-11-22T09:10:00Z', packs: 1 };
  api.success(await api.admin('scheduleAgenda', { ...initial, endsAt: '2026-11-22T09:09:00Z' }));
  api.success(await api.admin('confirmAgenda', initial));
  api.success(await api.admin('cancelAgenda', { slot: initial.slot }));
  const rescheduled = { ...initial, endsAt: '2026-11-22T09:11:00Z', packs: 3 };
  api.success(await api.admin('confirmAgenda', rescheduled));
  expectError(await api.admin('confirmAgenda', { slot: 'overdue-before', endsAt: '2026-11-22T08:00:00Z', packs: 3 }),
    409, 'game_rule', 'eventInactive');
  const [player] = await checkedInPlayers(api, 1);
  assert.equal((await api.state(player)).packs, 0);
  const at = '2026-11-22T09:12:00.000Z';
  const restarted = await fixture(t, { savedDocument: api.document, jwtKey: api.jwtKey, initialTime: at });
  assert.equal((await restarted.state(player)).packs, 3);
  const scheduled = { slot: 'overdue', endsAt: '2026-11-22T09:00:00Z' };
  const saved = restarted.success(await restarted.admin('scheduleAgenda', scheduled));
  assert.equal(saved.agendaSlots[0].sentAt, at);
  assert.equal(saved.agendaSlots[1].status, 'scheduled');
  assert.equal((await restarted.state(player)).packs, 3);
  const catchUp = restarted.success(await restarted.admin('confirmAgenda', { ...scheduled, packs: 2 }));
  assert.deepEqual(catchUp.agendaSlots.map(slot => [slot.status, slot.recommendation.asOf, slot.sentAt]), [
    ['sent', at, at], ['sent', at, at],
  ]);
  assert.equal((await restarted.state(player)).packs, 5);
});

test('legacy agenda and remote IDs are reserved globally without reconstructing receipts or issuing notices', async t => {
  const api = await fixture(t);
  const [historic, later] = await checkedInPlayers(api, 2);
  const legacy = JSON.parse(api.document);
  delete legacy.legacyGrantIds;
  const past = legacy.players[historic.id];
  past.packs = 6;
  past.agenda.push(' legacy-talk ');
  past.deliveries['old-subsidy'] = { amount: 3, reason: 'Legacy' };
  const restarted = await fixture(t, { savedDocument: JSON.stringify(legacy), jwtKey: api.jwtKey });
  const before = restarted.document;
  const preview = { deliveryId: 'old-subsidy', amount: 3, reason: 'Legacy', message: 'Do not send again',
    audience: { kind: 'player', value: later.id } };
  expectError(await restarted.admin('previewRemotePacks', preview), 409, 'game_rule', 'deliveryConflict');
  expectError(await restarted.admin('remotePacks', { ...preview, revision: '0'.repeat(64) }),
    409, 'game_rule', 'deliveryConflict');
  expectError(await restarted.admin('confirmAgenda', { slot: 'legacy-talk', endsAt: '2026-11-22T09:00:00Z', packs: 3 }),
    409, 'game_rule', 'agendaConflict');
  expectError(await restarted.admin('agenda', { slot: 'new-slot' }), 422, 'unknown_admin_action', 'apiUnknownAdminAction');
  const snapshot = restarted.success(await restarted.request('/api/admin/state'));
  assert.deepEqual(snapshot.remoteDeliveries, []);
  assert.deepEqual(snapshot.agendaSlots, []);
  assert.equal(restarted.document, before);
  assert.equal((await restarted.state(historic)).packs, 6);
  assert.equal((await restarted.state(later)).packs, 0);
  assert.deepEqual((await restarted.state(historic)).rewardNotices, []);
});

test('presence records only new gameplay activity and coarsens a separate authenticated heartbeat', async t => {
  const api = await fixture(t, { initialTime: '2026-11-22T09:00:10.250Z' });
  const [a, b] = await checkedInPlayers(api, 2);
  const activity = p => JSON.parse(api.document).playerActivity?.[p.id];
  const scan = (who, peer, id) => scanPeer(api, who, peer, id);
  assert.equal(activity(a), undefined);
  expectError(await api.readState(a.id, b.token), 401, 'device_session_required', 'deviceSessionRequired');
  assert.equal(activity(a), undefined);
  await api.state(a);
  assert.deepEqual(activity(a), { lastAppAt: '2026-11-22T09:00:00.000Z' });
  api.success(await scan(a, b, 'a-scanned-b'));
  const scanned = activity(a).lastActionAt;
  assert.equal(scanned, '2026-11-22T09:00:10.250Z');
  api.advance(1000);
  api.success(await scan(a, b, 'a-scanned-b'));
  await api.state(a);
  assert.deepEqual(activity(a), { lastAppAt: '2026-11-22T09:00:00.000Z', lastActionAt: scanned });
  api.success(await api.action(a, 'requestFriend', { playerId: b.id }));
  const friended = activity(a).lastActionAt;
  assert.equal(friended, '2026-11-22T09:00:11.250Z');
  api.advance(1000);
  api.success(await api.action(a, 'requestFriend', { playerId: b.id }));
  const { state: invited } = api.success(await api.action(a, 'inviteBattle', { playerId: b.id }));
  assert.equal(activity(a).lastActionAt, friended);
  api.success(await scan(b, a, 'b-scanned-a'));
  const battleId = invited.multiplayer.battle.id;
  api.success(await api.action(a, 'playCard', { battleId, round: 0, card: 0 }));
  const played = activity(a).lastActionAt;
  assert.equal(played, '2026-11-22T09:00:12.250Z');
  api.advance(1000);
  api.success(await api.action(a, 'playCard', { battleId, round: 0, card: 1 }));
  assert.equal(activity(a).lastActionAt, played);
  api.success(await api.admin('photo', { playerId: a.id }));
  assert.equal(activity(a).lastActionAt, played);
  const open = () => api.action(a, 'openPacks', { requestId: 'new-pack' });
  const { result: cards } = api.success(await open());
  const opened = activity(a).lastActionAt;
  assert.equal(opened, '2026-11-22T09:00:13.250Z');
  api.advance(1000);
  assert.deepEqual(api.success(await open()).result, cards);
  assert.equal(activity(a).lastActionAt, opened);
  api.success(await api.admin('adjustInventory', { playerId: a.id, resource: 'coins', delta: 10, expected: 0, reason: 'Test' }));
  api.success(await api.action(a, 'buyEgg', {}));
  assert.equal(activity(a).lastActionAt, '2026-11-22T09:00:14.250Z');
  api.advance(3_600_000);
  await api.state(a);
  const { remotePreview } = api.success(await api.admin('previewRemotePacks', {
    deliveryId: 'presence-expired', audience: { kind: 'present' }, amount: 1, reason: 'Test', message: 'Thank you',
  }));
  assert.equal(remotePreview.recipients, 0);
  assert.deepEqual(activity(a), { lastAppAt: '2026-11-22T10:00:00.000Z', lastActionAt: '2026-11-22T09:00:14.250Z' });
});

test('idle and overlapping agenda ticks do not open needless persistence transactions', async () => {
  let document = JSON.stringify({ version: 2, players: {}, audit: [], phase: 'before',
    parameters: {}, stations: {}, bindings: {}, bindingConflicts: [] });
  let transactions = 0;
  let now = new Date('2026-11-22T09:00:00Z');
  const api = new GameApi({
    load: async () => document,
    save: async next => { document = next; },
    ensureAvailable() { transactions++; },
  }, () => now, randomBytes(32), false, undefined, 'local-test-admin');
  try {
    await api.initialize();
    const initialized = transactions;
    await api.processDueAgenda();
    assert.equal(transactions, initialized);
    const args = { slot: 'first', endsAt: '2026-11-22T09:10:00Z', packs: 2 };
    await api.request('POST', '/api/admin/actions', { action: 'confirmAgenda', args });
    const prepared = transactions;
    await api.processDueAgenda();
    assert.equal(transactions, prepared);
    now = new Date('2026-11-22T09:05:00Z');
    await Promise.all([api.processDueAgenda(), api.processDueAgenda()]);
    assert.equal(transactions, prepared + 1);
    const [slot] = JSON.parse(document).agendaSlots;
    assert.equal(slot.recommendation.asOf, now.toISOString());
    assert.equal(slot.status, 'confirmed');
  } finally {
    await api.drain();
  }
});
