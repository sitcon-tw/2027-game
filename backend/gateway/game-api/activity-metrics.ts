import { cardIndex, HandCard } from '../game/service.ts';
import type { LedgerFacts } from '../game/service.ts';
import { addSeconds, isBefore, parseDate, stamp } from '../game/time.ts';
import type { Store } from './store.ts';

export interface Heat {
  asOf: string;
  windowStart: string;
  present: number;
  completedBattles: number;
  participants: number;
  lambda: number;
  participationRate: number;
  otherCards: number;
  supplyPerPlayer: number;
  shortageRate: number;
  medianHand: number;
  netGap: number;
  basePacks: number;
  adjustment: number;
  recommendedPacks: number;
}

const hour = 60 * 60;
const packSize = 3;
const wildIndex = cardIndex(HandCard.wild);
const clampPacks = (n: number) => Math.min(3, Math.max(1, n));

function inWindow(value: string, start: Date, end: Date): boolean {
  const time = parseDate(value);
  return isBefore(start, time) && !isBefore(end, time);
}

function presentWithin(store: Store, start: Date, end: Date): string[] {
  const ids: string[] = [];
  const accounts = store.sessionMap('accounts');
  for (const [id, { lastActionAt }] of Object.entries(store.data.playerActivity ?? {})) {
    if (accounts[id]?.status === 'active' && lastActionAt != null && inWindow(lastActionAt, start, end)) ids.push(id);
  }
  return ids;
}

export function presentPlayerIds(store: Store, at: Date): string[] {
  return presentWithin(store, addSeconds(at, -hour), at);
}

function supplyCards(facts: LedgerFacts | undefined): number {
  switch (facts?.source) {
    case 'checkpoint':
      return facts.card != null && facts.card >= 0 && facts.card < wildIndex ? Math.max(0, facts.cardDelta ?? 0) : 0;
    case 'station':
    case 'photo':
    case 'series':
      return packSize * Math.max(0, facts.packDelta ?? 0);
    default:
      return 0;
  }
}

export function buildHeat(store: Store, at: Date): Heat {
  const start = addSeconds(at, -hour);
  const presentIds = presentWithin(store, start, at);
  const present = presentIds.length;
  const withoutBattle = new Set(presentIds);
  const battles = new Set<string>();
  const accounts = store.sessionMap('accounts');
  let otherCards = 0;
  for (const [id, state] of Object.entries(store.data.players)) {
    if (!Object.hasOwn(accounts, id)) continue;
    for (const record of state.history) {
      const { battle } = record;
      // Gateway Multiplayer uses live- IDs in both histories; mock battles have their own namespace.
      if (!battle.finished || !battle.id.startsWith('live-') || !Object.hasOwn(accounts, battle.opponent.id) ||
          battles.has(battle.id) || !inWindow(record.at, start, at)) continue;
      battles.add(battle.id);
      withoutBattle.delete(id);
      withoutBattle.delete(battle.opponent.id);
    }
    for (const entry of state.ledger) {
      const cards = supplyCards(entry.args);
      if (cards > 0 && inWindow(entry.at, start, at)) otherCards += cards;
    }
  }

  const handSizes: number[] = [];
  let shortage = 0;
  for (const id of presentIds) {
    // The hand contains all normal cards and wilds, but not separately stored peek cards.
    const size = store.data.players[id]?.hand.reduce((sum, count) => sum + count, 0) ?? 0;
    handSizes.push(size);
    if (size < 3) shortage++;
  }
  handSizes.sort((a, b) => a - b);

  const completedBattles = battles.size;
  const participants = present - withoutBattle.size;
  const lambda = present === 0 ? 0 : 2 * completedBattles / present;
  const participationRate = present === 0 ? 0 : participants / present;
  const supplyPerPlayer = present === 0 ? 0 : otherCards / present;
  const shortageRate = present === 0 ? 0 : shortage / present;
  const medianHand = present === 0 ? 0 : (handSizes[Math.floor((present - 1) / 2)] + handSizes[Math.floor(present / 2)]) / 2;
  const netGap = 2.15 * lambda - supplyPerPlayer;
  const basePacks = clampPacks(Math.ceil(netGap / packSize));
  const adjustment = shortageRate >= 0.1 ? 1 : medianHand >= 30 && shortageRate < 0.02 ? -1 : 0;
  return {
    asOf: stamp(at), windowStart: stamp(start), present, completedBattles, participants, lambda, participationRate,
    otherCards, supplyPerPlayer, shortageRate, medianHand, netGap, basePacks, adjustment,
    recommendedPacks: clampPacks(basePacks + adjustment),
  };
}
