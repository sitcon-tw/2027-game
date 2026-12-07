import assert from 'node:assert/strict';
import test from 'node:test';
import { playerHistory, roleLabel, rosterPlayerIds } from './player-admin.ts';

const alice = `p-${'a'.repeat(32)}`;
const bob = `p-${'b'.repeat(32)}`;

test('roster matches only issued IDs in first column, including quoted CSV', () => {
  const csv = `\uFEFFplayer_id,ignored\r\n"${alice}","line 1\r\nline 2, with ""quotes"""\r\n${bob},unmatched@example.test\n${alice},duplicate\n`;
  assert.deepEqual([...rosterPlayerIds(csv)], [alice, bob]);
  assert.equal(roleLabel('staff'), 'staff');
  assert.throws(() => roleLabel('scanner'), /invalidRoleLabel/);
  assert.throws(() => rosterPlayerIds(`player_id,comment\n"${alice}","not closed`), /invalidRosterRow/);
  assert.throws(() => rosterPlayerIds('player_id\nwrong@example.test'), /invalidRosterRow/);
  assert.throws(() => rosterPlayerIds(`player_id\n ${alice}`), /invalidRosterRow/);
});

test('private history orders equal timestamps by position and excludes raw text', () => {
  const oldest = '2027-03-27T01:00:00.000Z';
  const latest = '2027-03-27T02:00:00.000Z';
  const ledger = [
    { at: latest, reason: 'profile.edit', detail: 'secret contact', coins: 0 },
    { at: latest, reason: 'reward.remote', detail: 'private reason', coins: 0, args: { packDelta: 2, code: 'never expose' } },
    { at: oldest, reason: 'pack.open', detail: 'private data', coins: 0, args: { packDelta: -2, cardDeltas: [1, 2, 3] } },
  ];
  const first = playerHistory(alice, ledger, { limit: 1 });
  assert.deepEqual(first.entries, [{ at: latest, position: 1, kind: 'reward.remote', coins: 0, packDelta: 2 }]);
  assert.ok(first.nextCursor);
  const second = playerHistory(alice, ledger, { limit: 2, before: first.nextCursor });
  assert.deepEqual(second.entries.map(e => e.position), [0, 2]);
  assert.deepEqual(second.entries[1], { at: oldest, position: 2, kind: 'pack.open', coins: 0, packDelta: -2, cardDelta: 6 });
  assert.equal(second.nextCursor, null);
  assert.throws(() => playerHistory(bob, ledger, { before: first.nextCursor }), /invalidHistoryCursor/);
  assert.throws(() => playerHistory(alice, ledger, { before: 'bogus=' }), /invalidHistoryCursor/);
  assert.throws(() => playerHistory(alice, ledger, { limit: 101 }), /invalidInteger/);
});
