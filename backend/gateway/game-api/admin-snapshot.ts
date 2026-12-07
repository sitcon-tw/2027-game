import { AccountRole, boothToWire, stationToWire } from '../game/engine.ts';
import type { BoothWire, GameEngine, StationWire } from '../game/engine.ts';
import { checkpointNumberForTarget } from '../game/fixtures.ts';
import { addSeconds, isBefore, stamp } from '../game/time.ts';
import type { Heat } from './activity-metrics.ts';
import { organizerMetrics, recordedAt } from './organizer-metrics.ts';
import type { OrganizerInsights } from './organizer-metrics.ts';
import type { Store } from './store.ts';
import { defaultRoleLabels } from './player-admin.ts';
import { tagUidField } from './protocol.ts';
import { stationTotals } from './station-inventory.ts';

export interface AdminReport {
  heat: Heat;
  insights: OrganizerInsights;
  metrics: {
    players: number; checkedIn: number; coins: number; points: number; packs: number; handTotal: number; planets: number;
    friends: number; checkpoints: number; missions: number; battles: number; scans: number; auditActions: number;
  };
  stations: (StationWire & {
    boundUids: string[]; isOpen: boolean; stockUnknown: boolean; recipients: number;
    packsGranted: number | null; lastScan: string | null;
    staffBindings: { uid: string; playerId: string; at: string }[];
  })[];
  booths: (BoothWire & { boundUids: string[]; visits: number; completions: number })[];
  checkpoints: {
    number: number; area: string; scans: number; collected: boolean; collectedPlayers: number;
    boundUids: string[]; firstScan: string | null; lastScan: string | null;
    uniqueScanners: number; collectionRate: number; unswept: boolean;
  }[];
}

function phaseStartedAt(store: Store, now: Date): Date | undefined {
  const saved = recordedAt(store.data.eventStartedAt, now);
  if (saved != null) return saved;
  // Older admin actions wrote this exact allowlisted JSON payload.
  const legacy = store.data.audit.findLast(entry => entry.action === 'phase' &&
    entry.detail === '{"phase":"active"}' && recordedAt(entry.at, now) != null);
  return recordedAt(legacy?.at, now);
}

function badgeReissueCounts(store: Store): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { action, playerId, detail } of store.data.audit) {
    if (action !== 'replaceBadge' || typeof playerId !== 'string') continue;
    const replacement = JSON.parse(detail);
    // Initial binding and legacy same-tag submissions are not reissues.
    if (!replacement.expectedUid || replacement.expectedUid === tagUidField(replacement)) continue;
    counts.set(playerId, (counts.get(playerId) ?? 0) + 1);
  }
  return counts;
}

export function adminSnapshot(store: Store, players: [string, GameEngine][], demo: GameEngine,
  clock: () => Date, { fresh = false } = {}) {
  const now = clock();
  const { heat, insights } = organizerMetrics(store, now, fresh);
  const accounts = store.sessionMap('accounts');
  const checkpoints = demo.checkpoints.map(({ number, area }) => ({
    number, area, scans: 0, collectedPlayers: 0, uniqueScanners: 0, checkedInScanners: 0,
    first: undefined as Date | undefined, last: undefined as Date | undefined,
  }));
  const checkpointByNumber = new Map(checkpoints.map(checkpoint => [checkpoint.number, checkpoint]));
  const noteScan = (checkpoint: (typeof checkpoints)[number], at: Date) => {
    if (checkpoint.first == null || isBefore(at, checkpoint.first)) checkpoint.first = at;
    if (checkpoint.last == null || isBefore(checkpoint.last, at)) checkpoint.last = at;
  };
  const nfcBindings = new Map<string, { kind: 'player' | 'station' | 'checkpoint' | 'booth'; target: string }>();
  const uidsByTarget = new Map<string, string[]>();
  const conflicts = new Set(store.data.bindingConflicts);
  const booths = new Map(demo.booths.map(booth => [booth.id, { ...boothToWire(booth), visits: 0, completions: 0 }]));
  for (const [uid, target] of Object.entries(store.data.bindings)) {
    if (conflicts.has(uid)) continue;
    const number = checkpointNumberForTarget(target);
    nfcBindings.set(uid, { kind: number != null ? 'checkpoint' : booths.has(target) ? 'booth' : 'station', target });
    const uids = uidsByTarget.get(target);
    if (uids) uids.push(uid);
    else uidsByTarget.set(target, [uid]);
  }
  const metrics = {
    players: players.length, checkedIn: 0, coins: 0, points: 0, packs: 0, handTotal: 0, planets: 0,
    friends: insights.friends.pairs, checkpoints: 0, missions: 0, battles: insights.battle.total,
    scans: 0, auditActions: store.data.audit.length,
  };
  const reissueCounts = badgeReissueCounts(store);
  const ranked: { playerId: string; name: string; reissues: number }[] = [];
  const summaries = players.map(([id, core]) => {
    const state = store.data.players[id];
    const account = accounts[id];
    const badge = core.badgeUid;
    if (badge != null && !conflicts.has(badge)) {
      if (nfcBindings.has(badge)) {
        conflicts.add(badge);
        nfcBindings.delete(badge);
      } else nfcBindings.set(badge, { kind: 'player', target: id });
    }
    for (const boothId of new Set(state.boothVisited)) {
      const booth = booths.get(boothId);
      if (booth != null) booth.visits++;
    }
    for (const boothId of new Set(state.boothCompleted)) {
      const booth = booths.get(boothId);
      if (booth != null) booth.completions++;
    }
    const scannedCheckpoints = new Set<number>();
    const observedCollections = new Set<number>();
    let collectedCount = 0;
    for (const scan of Object.values(state.scans)) {
      metrics.scans++;
      const number = scan.kind === 'checkpoint' ? scan.checkpoint?.number ?? scan.message?.args?.number : undefined;
      const checkpoint = typeof number === 'number' ? checkpointByNumber.get(number) : undefined;
      if (checkpoint == null) continue;
      const scanned = recordedAt(scan.scannedAt, now);
      if (scanned == null) continue;
      checkpoint.scans++;
      scannedCheckpoints.add(checkpoint.number);
      if (scan.checkpoint?.result === 'collected' || state.checkpoints[checkpoint.number] === scan.scannedAt) {
        observedCollections.add(checkpoint.number);
      }
      noteScan(checkpoint, scanned);
    }
    for (const [key, recorded] of Object.entries(state.checkpoints)) {
      const collected = recordedAt(recorded, now);
      if (collected == null) continue;
      collectedCount++;
      const checkpoint = checkpointByNumber.get(Number(key));
      if (checkpoint == null) continue;
      checkpoint.collectedPlayers++;
      // A persisted collection proves one scan even on a legacy save whose
      // receipt did not include a timestamp.
      if (!observedCollections.has(checkpoint.number)) checkpoint.scans++;
      scannedCheckpoints.add(checkpoint.number);
      noteScan(checkpoint, collected);
    }
    for (const number of scannedCheckpoints) {
      const checkpoint = checkpointByNumber.get(number)!;
      checkpoint.uniqueScanners++;
      if (core.checkedIn) checkpoint.checkedInScanners++;
    }
    const hand = core.hand;
    const ownedPlanets = [...core.planets];
    const summary = {
      id,
      name: core.me.name,
      checkedIn: core.checkedIn,
      badgeUid: core.badgeUid,
      accountStatus: account?.status ?? null,
      coins: core.coins,
      points: core.points,
      packs: core.packs,
      peekCards: core.peekCards,
      hintCredits: core.hintCredits,
      hand,
      ownedPlanets,
      handTotal: hand.reduce((sum, n) => sum + n, 0),
      planets: ownedPlanets.length,
      friends: Object.keys(state.friends).reduce((count, peer) =>
        count + Number(accounts[peer]?.status === 'active' && Object.hasOwn(store.data.players, peer)), 0),
      checkpoints: collectedCount,
      missions: state.missions.filter(m => recordedAt(m.completedAt, now) != null).length,
      role: core.role,
      roleLabels: account?.roleLabels ?? defaultRoleLabels,
      boothId: core.boothId,
      canBindStations: core.role === 'staff' && (account?.canBindStations ?? true),
    };
    const reissues = reissueCounts.get(id);
    if (reissues != null && summary.accountStatus !== 'removed' && summary.role === AccountRole.user &&
        summary.roleLabels.length === 1 && summary.roleLabels[0] === 'attendee') {
      ranked.push({ playerId: id, name: summary.name, reissues });
    }
    if (summary.checkedIn) metrics.checkedIn++;
    metrics.coins += summary.coins;
    metrics.points += summary.points;
    metrics.packs += summary.packs;
    metrics.handTotal += summary.handTotal;
    metrics.planets += summary.planets;
    metrics.checkpoints += summary.checkpoints;
    metrics.missions += summary.missions;
    return summary;
  });
  const stockStats = stationTotals(players.map(([id]) => store.data.players[id]));
  const started = store.data.phase === 'active' ? phaseStartedAt(store, now) : undefined;
  const unsweptBefore = addSeconds(now, -3600);
  const boundUids = (target: string) => (uidsByTarget.get(target) ?? []).filter(uid => !conflicts.has(uid));
  const report: AdminReport = {
    heat, insights,
    metrics,
    stations: demo.stations.map(station => {
      const stats = stockStats.get(station.id);
      const uids = boundUids(station.id);
      return {
        ...stationToWire(station), boundUids: uids,
        stockUnknown: station.remaining == null, isOpen: store.data.phase === 'active' && station.isOpenAt(now),
        recipients: stats?.recipients ?? 0, packsGranted: stats == null ? 0 : stats.packsGranted,
        lastScan: stats?.lastScan == null ? null : stamp(stats.lastScan),
        staffBindings: uids.flatMap(uid => {
          const binder = store.data.stationBinderAudit?.[uid];
          return binder == null ? [] : [{ uid, ...binder }];
        }),
      };
    }),
    booths: Array.from(booths.values(), booth => ({ ...booth, boundUids: boundUids(booth.id) })),
    checkpoints: checkpoints.map(({ number, area, scans, collectedPlayers, uniqueScanners, checkedInScanners, first, last }) => {
      const lastOpportunity = started == null || (last != null && isBefore(started, last)) ? last : started;
      return {
        number, area, scans, collected: collectedPlayers > 0, collectedPlayers, uniqueScanners,
        boundUids: boundUids(`checkpoint-${number}`),
        firstScan: first == null ? null : stamp(first),
        lastScan: last == null ? null : stamp(last),
        collectionRate: metrics.checkedIn === 0 ? 0 : checkedInScanners / metrics.checkedIn,
        unswept: store.data.phase === 'active' && lastOpportunity != null && !isBefore(unsweptBefore, lastOpportunity),
      };
    }),
  };
  ranked.sort((a, b) => b.reissues - a.reissues || a.playerId.localeCompare(b.playerId));
  let rank = 0;
  const badgeReissueRanking = ranked.map((row, index) => {
    if (ranked[index - 1]?.reissues !== row.reissues) rank = index + 1;
    return { ...row, rank };
  });
  return {
    ...report,
    mode: 'test',
    phase: store.data.phase,
    eventControls: store.eventControls,
    agendaSlots: store.data.agendaSlots ?? [],
    remoteDeliveries: store.data.remoteDeliveries ?? [],
    serverTime: stamp(now),
    accountMode: 'independent-test-fixtures',
    players: summaries,
    badgeReissueRanking,
    nfcTags: Object.entries(store.sessionMap('nfcTags')).map(([uid, status]) =>
      ({ uid, status, binding: nfcBindings.get(uid) ?? null })),
    audit: store.data.audit.slice(-200).reverse(),
    parameters: demo.parameters,
  };
}
