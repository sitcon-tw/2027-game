import { colorNames, opposingTags, seriesNames } from '../game/service.ts';
import type { LedgerFacts, LedgerSource } from '../game/service.ts';
import type { GameState, FriendMethod } from '../game/state.ts';
import { addSeconds, isBefore, parseDate, stamp } from '../game/time.ts';
import type { LedgerWire, RoundWire } from '../game/wire.ts';
import { buildHeat } from './activity-metrics.ts';
import type { Heat } from './activity-metrics.ts';
import type { Store } from './store.ts';

const minute = 60;
const bucketSeconds = 5 * minute;
const binSeconds = 10 * minute;
const hour = 60 * minute;
const planetCount = seriesNames.length * colorNames.length;
type Distribution = { value: number; players: number }[];
type Population = { key: string; count: number }[];
type Counts = Map<string, number>;
type Anomaly = { kind: 'scan_burst' | 'tag_burst' | 'battle_pair'; from: string; to: string; subjects: string[]; count: number };

export interface OrganizerInsights {
  asOf: string;
  appActive: number;
  battle: {
    total: number;
    perPresent: number;
    perPlayer: Distribution;
    normalCards: [number, number, number];
    bins: { from: string; to: string; battles: number; participants: number }[];
    wins: number;
    draws: number;
    losses: number;
  };
  economy: {
    coins: { source: LedgerSource; issued: number; spent: number }[];
    eggs: { random: number; series: number };
    planets: Distribution;
    completeSeries: number;
    completeCollections: number;
    packs: { source: LedgerSource; granted: number; opened: number }[];
    normalInventory: [number, number, number];
    planetUnlocks: number[];
    earlyClaims: number;
    earlyUnlocked: number;
  };
  missions: {
    topics: { category: string; tag: string; own: boolean; assigned: number; completed: number; meanSeconds: number | null }[];
    perPlayer: Distribution;
    fullyCompleted: number;
    hintsRedeemed: number;
  };
  friends: { pairs: number; methods: { method: FriendMethod; count: number }[]; perPlayer: Distribution };
  populations: { hashtags: Population; roles: Population; opposing: { left: string; right: string; leftCount: number; rightCount: number }[] };
  checkpointMean: number;
  anomalies: Anomaly[];
}

export function recordedAt(value: string | null | undefined, cutoff: Date): Date | undefined {
  if (value == null) return;
  const at = parseDate(value);
  if (Number.isFinite(at.getTime()) && !isBefore(cutoff, at)) return at;
}

const inWindow = (at: Date | undefined, from: Date): at is Date => at != null && isBefore(from, at);
const pairKey = (a: string, b: string) => JSON.stringify(a < b ? [a, b] : [b, a]);
const bump = <K>(counts: Map<K, number>, key: K) => counts.set(key, (counts.get(key) ?? 0) + 1);

function distribution(counts: ReadonlyMap<number, number>): Distribution {
  return Array.from(counts, ([value, players]) => ({ value, players })).sort((a, b) => a.value - b.value);
}

function population(counts: Counts): Population {
  return Array.from(counts, ([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

export interface SettledMatch {
  a: string;
  b: string;
  at: Date;
  rounds: readonly RoundWire[];
}

export function settledMatches(players: ReadonlyMap<string, Pick<GameState, 'history'>>, at: Date): ReadonlyMap<string, SettledMatch> {
  const matches = new Map<string, SettledMatch>();
  for (const [a, state] of players) {
    for (const record of state.history) {
      const { battle } = record;
      const b = battle.opponent.id;
      if (!battle.finished || !battle.id.startsWith('live-') || a === b || !players.has(b)) continue;
      const completed = recordedAt(record.at, at);
      if (completed == null) continue;
      const prior = matches.get(battle.id);
      if (prior == null || isBefore(completed, prior.at)) matches.set(battle.id, { a, b, at: completed, rounds: battle.rounds });
    }
  }
  return matches;
}

export function matchOutcome(rounds: readonly RoundWire[]): number {
  let score = 0;
  for (const round of rounds) score += Math.sign(round.outcome);
  return Math.sign(score);
}

interface FriendPair { a: string; b: string; method?: FriendMethod; at?: Date }

function collectFriends(players: ReadonlyMap<string, Pick<GameState, 'friends' | 'friendEstablishedAt'>>, at: Date) {
  const pairs = new Map<string, FriendPair>();
  for (const [a, state] of players) {
    for (const [b, source] of Object.entries(state.friends)) {
      if (a === b || !players.has(b)) continue;
      const rawAt = state.friendEstablishedAt?.[b];
      const established = recordedAt(rawAt, at);
      if (rawAt != null && established == null) continue;
      // These two legacy values were the actual persisted method enums.
      const method = source === 'scan' || source === '互掃名牌' ? 'scan' :
        source === 'battle' || source === '對戰自動成為好友' ? 'battle' : undefined;
      const key = pairKey(a, b);
      const prior = pairs.get(key);
      if (prior == null || (established != null && (prior.at == null || isBefore(established, prior.at))) ||
          (prior.method == null && method != null && (prior.at == null || (established != null && !isBefore(prior.at, established))))) {
        pairs.set(key, { a, b, method, at: established });
      }
    }
  }
  return pairs;
}

function ledgerSource(entry: LedgerWire): LedgerSource | undefined {
  if (entry.args?.source != null) return entry.args.source;
  // Legacy source may be known even when the corresponding quantity is not.
  switch (entry.reason) {
    case 'checkin': return 'checkin';
    case 'mission.complete': return 'mission';
    case 'battle.settle': return 'battle';
    case 'egg.buy': return 'egg';
    case 'early.unlock': return 'early';
    case 'series.complete': return 'series';
    case 'pack.open': return 'pack';
    case 'scan.station': return 'station';
    case 'mock.agenda': return 'agenda';
    case 'mock.remote': return 'remote';
    case 'mock.photo': return 'photo';
    case 'admin.inventory': return 'compensation';
  }
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function planetIndex(value: unknown): number | undefined {
  const index = integer(value);
  if (index != null && index >= 0 && index < planetCount) return index;
}

function packDelta(source: LedgerSource, args: LedgerFacts | undefined): number {
  if (args?.packDelta != null) return args.packDelta;
  if (source === 'pack') return -(integer(args?.count) ?? 0);
  if (source === 'station' || source === 'agenda' || source === 'remote') return integer(args?.amount) ?? 0;
  if (source === 'compensation' && args?.resource === 'packs') return integer(args?.delta) ?? 0;
  return 0;
}

type Attempt = { at: Date; playerId: string };

function scanAnomalies(store: Store, at: Date): Anomaly[] {
  // The journal retains one extra minute so the first rolling window in this
  // reporting bucket has its full history, including throttled submissions.
  const from = addSeconds(at, -bucketSeconds);
  const retained = addSeconds(from, -minute);
  const accounts = store.sessionMap('accounts');
  const byPlayer = new Map<string, Attempt[]>();
  const byTag = new Map<string, Attempt[]>();
  for (const entry of store.data.scanAttempts ?? []) {
    const time = recordedAt(entry.at, at);
    if (!inWindow(time, retained) || !Object.hasOwn(accounts, entry.playerId)) continue;
    const attempt = { at: time, playerId: entry.playerId };
    const player = byPlayer.get(entry.playerId);
    if (player == null) byPlayer.set(entry.playerId, [attempt]);
    else player.push(attempt);
    const tag = byTag.get(entry.uid);
    if (tag == null) byTag.set(entry.uid, [attempt]);
    else tag.push(attempt);
  }

  const results: Anomaly[] = [];
  const summarize = (groups: Map<string, Attempt[]>, distinct: boolean, threshold: number, kind: Anomaly['kind']) => {
    for (const [subject, attempts] of groups) {
      if (attempts.length < threshold) continue;
      attempts.sort((a, b) => isBefore(a.at, b.at) ? -1 : isBefore(b.at, a.at) ? 1 : 0);
      const players: Counts | undefined = distinct ? new Map() : undefined;
      let start = 0, best = threshold;
      let end: Date | undefined;
      for (const [index, attempt] of attempts.entries()) {
        const lower = addSeconds(attempt.at, -minute);
        if (players != null) bump(players, attempt.playerId);
        while (!isBefore(lower, attempts[start].at)) {
          const old = attempts[start++].playerId;
          if (players != null) {
            const count = players.get(old)!;
            if (count === 1) players.delete(old);
            else players.set(old, count - 1);
          }
        }
        const count = players?.size ?? index - start + 1;
        if (isBefore(from, attempt.at) && count >= best) {
          best = count;
          end = attempt.at;
        }
      }
      if (end != null) results.push({ kind, from: stamp(addSeconds(end, -minute)), to: stamp(end), subjects: [subject], count: best });
    }
  };
  summarize(byPlayer, false, 30, 'scan_burst');
  summarize(byTag, true, 25, 'tag_burst');
  return results;
}

export interface OrganizerMetrics { heat: Heat; insights: OrganizerInsights }

export function buildOrganizerMetrics(store: Store, at: Date): OrganizerMetrics {
  const accounts = store.sessionMap('accounts');
  const players = new Map<string, GameState>();
  const heat = buildHeat(store, at);
  const asOf = heat.asOf;
  const windowStart = addSeconds(at, -hour);
  const heartbeatStart = addSeconds(at, -bucketSeconds);
  let appActive = 0;
  const roles: Counts = new Map(), hashtags: Counts = new Map();
  for (const [id, account] of Object.entries(accounts)) {
    if (account.status === 'active' && inWindow(recordedAt(store.data.playerActivity?.[id]?.lastAppAt, at), heartbeatStart)) appActive++;
    const state = Object.hasOwn(store.data.players, id) ? store.data.players[id] : undefined;
    if (state != null) players.set(id, state);
    if (account.status === 'removed') continue;
    if (account.roleLabels == null) bump(roles, 'attendee');
    else for (const role of account.roleLabels) bump(roles, role);
    if (state?.tags.length) for (const tag of new Set(state.tags)) bump(hashtags, tag);
  }

  const matches = settledMatches(players, at);
  const battleCounts: Counts = new Map();
  const normalCards: [number, number, number] = [0, 0, 0];
  const windows = Array.from({ length: hour / binSeconds }, (_, index) => ({
    end: addSeconds(windowStart, (index + 1) * binSeconds), battles: 0, participants: new Set<string>(),
  }));
  const battlePairs = new Map<string, { subjects: string[]; count: number }>();
  let wins = 0, draws = 0, losses = 0;
  for (const { a, b, at: completed, rounds } of matches.values()) {
    bump(battleCounts, a);
    bump(battleCounts, b);
    if (matchOutcome(rounds) === 0) draws += 2;
    else { wins++; losses++; }
    for (const round of rounds) {
      if (round.mine >= 0 && round.mine < normalCards.length) normalCards[round.mine]++;
      if (round.opponent >= 0 && round.opponent < normalCards.length) normalCards[round.opponent]++;
    }
    if (!isBefore(windowStart, completed)) continue;
    const bin = windows.find(({ end }) => !isBefore(end, completed))!;
    bin.battles++;
    bin.participants.add(a);
    bin.participants.add(b);
    const key = pairKey(a, b);
    const pair = battlePairs.get(key);
    if (pair == null) battlePairs.set(key, { subjects: a < b ? [a, b] : [b, a], count: 1 });
    else pair.count++;
  }

  const friendPairs = collectFriends(players, at);
  const friendCounts: Counts = new Map();
  const methods = new Map<FriendMethod, number>();
  for (const { a, b, method } of friendPairs.values()) {
    bump(friendCounts, a);
    bump(friendCounts, b);
    if (method != null) bump(methods, method);
  }

  const coins = new Map<LedgerSource, OrganizerInsights['economy']['coins'][number]>();
  const packs = new Map<LedgerSource, OrganizerInsights['economy']['packs'][number]>();
  const topics = new Map<string, OrganizerInsights['missions']['topics'][number] & { seconds: number; timed: number }>();
  const normalInventory: [number, number, number] = [0, 0, 0];
  const planetUnlocks = Array<number>(planetCount).fill(0);
  const eggs = { random: 0, series: 0 };
  const planetCounts = new Map<number, number>(), missionCounts = new Map<number, number>();
  const checkedInBattleCounts = new Map<number, number>(), checkedInFriendCounts = new Map<number, number>();
  let checkedIn = 0, completeSeries = 0, completeCollections = 0, fullyCompleted = 0, hintsRedeemed = 0;
  let earlyClaims = 0, earlyUnlocked = 0, checkpointCount = 0;

  for (const [id, state] of players) {
    let checkin: Date | undefined;
    let futureCheckin = false, futureEarlyClaim = false, futureEarlyUnlock = false;
    const unlocked = new Set<number>();
    for (const entry of state.ledger) {
      const args = entry.args;
      const source = ledgerSource(entry);
      if (source === 'local' || (source === 'battle' && !(typeof args?.battleId === 'string' && matches.has(args.battleId)))) continue;
      const delta = source == null ? 0 : packDelta(source, args);
      const { reason } = entry;
      if (entry.coins === 0 && delta === 0 && reason !== 'checkin' && reason !== 'hint.redeem' &&
          reason !== 'early.claim' && reason !== 'early.unlock' && reason !== 'egg.buy' &&
          !(source === 'compensation' && args?.planet != null)) continue;
      const time = parseDate(entry.at);
      if (!Number.isFinite(time.getTime())) continue;
      if (isBefore(at, time)) {
        futureCheckin ||= entry.reason === 'checkin';
        futureEarlyClaim ||= entry.reason === 'early.claim';
        futureEarlyUnlock ||= entry.reason === 'early.unlock';
        continue;
      }
      if (entry.reason === 'checkin' && (checkin == null || isBefore(time, checkin))) checkin = time;
      if (entry.reason === 'hint.redeem') hintsRedeemed++;
      if (source == null) continue;
      if (entry.coins !== 0) {
        const row = coins.get(source) ?? { source, issued: 0, spent: 0 };
        row.issued += Math.max(0, entry.coins);
        row.spent += Math.max(0, -entry.coins);
        coins.set(source, row);
      }
      if (delta > 0 || (delta < 0 && source === 'pack')) {
        const row = packs.get(source) ?? { source, granted: 0, opened: 0 };
        if (delta > 0) row.granted += delta;
        else row.opened -= delta;
        packs.set(source, row);
      }
      if (source === 'egg' && entry.reason === 'egg.buy') {
        if (args?.series === null) eggs.random++;
        else if (typeof args?.series === 'number' && seriesNames[args.series] != null) eggs.series++;
      }
      if (entry.reason === 'egg.buy' || (source === 'compensation' && args?.delta === 1)) {
        const planet = planetIndex(args?.planet);
        if (planet != null) unlocked.add(planet);
      } else if (entry.reason === 'early.unlock' && Array.isArray(args?.planets)) {
        for (const value of args.planets) {
          const planet = planetIndex(value);
          if (planet != null) unlocked.add(planet);
        }
      }
    }

    if (state.early && !futureEarlyClaim) earlyClaims++;
    if (state.earlyUnlocked && !futureEarlyUnlock) earlyUnlocked++;
    let owned = 0;
    const series = Array<number>(seriesNames.length).fill(0);
    for (const [key, time] of Object.entries(state.planets)) {
      const planet = planetIndex(Number(key));
      if (planet == null || recordedAt(time, at) == null) continue;
      owned++;
      series[Math.floor(planet / colorNames.length)]++;
      unlocked.add(planet);
    }
    for (const planet of unlocked) planetUnlocks[planet]++;
    if (!state.checkedIn || (checkin == null && futureCheckin)) continue;
    checkedIn++;
    bump(checkedInBattleCounts, battleCounts.get(id) ?? 0);
    bump(checkedInFriendCounts, friendCounts.get(id) ?? 0);
    bump(planetCounts, owned);
    if (series.includes(colorNames.length)) completeSeries++;
    if (owned === planetCount) completeCollections++;
    for (const time of Object.values(state.checkpoints)) if (recordedAt(time, at) != null) checkpointCount++;
    for (let i = 0; i < normalInventory.length; i++) normalInventory[i] += state.hand[i];

    let completed = 0;
    for (const mission of state.missions) {
      const { category, tag, own } = mission;
      const key = JSON.stringify([category, tag, own]);
      const topic = topics.get(key) ?? { category, tag, own, assigned: 0, completed: 0, meanSeconds: null, seconds: 0, timed: 0 };
      topic.assigned++;
      const time = recordedAt(mission.completedAt, at);
      if (time != null) {
        completed++;
        topic.completed++;
        if (checkin != null && !isBefore(time, checkin)) {
          topic.seconds += (time.getTime() - checkin.getTime()) / 1000;
          topic.timed++;
        }
      }
      topics.set(key, topic);
    }
    bump(missionCounts, completed);
    if (completed > 0 && completed === state.missions.length) fullyCompleted++;
  }

  const anomalies = scanAnomalies(store, at);
  for (const { subjects, count } of battlePairs.values()) {
    if (count >= 6) anomalies.push({ kind: 'battle_pair', from: heat.windowStart, to: asOf, subjects, count });
  }
  anomalies.sort((a, b) => isBefore(parseDate(a.to), parseDate(b.to)) ? 1 : isBefore(parseDate(b.to), parseDate(a.to)) ? -1 : b.count - a.count);

  return { heat, insights: {
    asOf, appActive,
    battle: {
      total: matches.size, perPresent: heat.lambda, perPlayer: distribution(checkedInBattleCounts), normalCards,
      bins: windows.map(({ end, battles, participants }, index) => ({
        from: stamp(index === 0 ? windowStart : windows[index - 1].end), to: stamp(end), battles, participants: participants.size,
      })), wins, draws, losses,
    },
    economy: {
      coins: Array.from(coins.values()).sort((a, b) => a.source.localeCompare(b.source)),
      eggs, planets: distribution(planetCounts), completeSeries, completeCollections,
      packs: Array.from(packs.values()).sort((a, b) => a.source.localeCompare(b.source)),
      normalInventory, planetUnlocks, earlyClaims, earlyUnlocked,
    },
    missions: {
      topics: Array.from(topics.values(), ({ seconds, timed, ...topic }) => ({ ...topic, meanSeconds: timed ? seconds / timed : null }))
        .sort((a, b) => a.category.localeCompare(b.category) || a.tag.localeCompare(b.tag) || Number(b.own) - Number(a.own)),
      perPlayer: distribution(missionCounts), fullyCompleted, hintsRedeemed,
    },
    friends: { pairs: friendPairs.size, methods: [...methods].sort(([a], [b]) => a.localeCompare(b)).map(([method, count]) => ({ method, count })),
      perPlayer: distribution(checkedInFriendCounts) },
    populations: { roles: population(roles), hashtags: population(hashtags), opposing: opposingTags.map(([left, right]) => ({
      left, right, leftCount: hashtags.get(left) ?? 0, rightCount: hashtags.get(right) ?? 0,
    })) },
    checkpointMean: checkedIn > 0 ? checkpointCount / checkedIn : 0,
    anomalies,
  } };
}

const organizerCache = new WeakMap<Store, {
  phase: Store['data']['phase']; at: Date; bucket: number; report: OrganizerMetrics;
}>();

export function invalidateOrganizerMetrics(store: Store): void { organizerCache.delete(store); }

export function organizerMetrics(store: Store, at: Date, fresh = false): OrganizerMetrics {
  if (fresh) invalidateOrganizerMetrics(store);
  const cached = organizerCache.get(store);
  const bucket = Math.floor(at.getTime() / (bucketSeconds * 1000));
  const phase = store.data.phase;
  if (cached?.phase === phase && cached.bucket === bucket && !isBefore(at, cached.at)) return cached.report;
  const report = buildOrganizerMetrics(store, at);
  if (!fresh) organizerCache.set(store, { phase, at, bucket, report });
  return report;
}
