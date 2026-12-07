import { fixtureStations } from '../game/fixtures.ts';
import { isBefore, parseDate } from '../game/time.ts';
import type { StationWire } from '../game/wire.ts';
import type { PlayerState, Store } from './store.ts';

interface StationTotals {
  recipients: number;
  packsGranted: number | null;
  lastScan: Date | null;
  grantedSinceReset: number | null;
}

export function stationTotals(players: Iterable<PlayerState>, resets?: ReadonlyMap<string, Date>) {
  const totals = new Map<string, StationTotals>();
  const total = (id: string) => {
    let station = totals.get(id);
    if (station == null) {
      station = { recipients: 0, packsGranted: 0, lastScan: null, grantedSinceReset: 0 };
      totals.set(id, station);
    }
    return station;
  };
  for (const player of players) {
    const documentedClaims = new Map<string, number>();
    const localResets = new Map<string, number>();
    if (resets?.size) {
      for (const [index, log] of player.ledger.entries()) {
        if (log.reason !== 'admin.station') continue;
        // Legacy reset entries carry a station ID as their first token. Only
        // use this to order equal timestamps, not to derive amounts.
        const id = typeof log.args?.station === 'string' ? log.args.station : log.detail.split(' ', 1)[0];
        const reset = resets.get(id);
        if (reset?.getTime() === parseDate(log.at).getTime()) localResets.set(id, index);
      }
    }
    for (const [index, log] of player.ledger.entries()) {
      if (log.reason !== 'scan.station') continue;
      const id = log.args?.station;
      if (typeof id !== 'string') continue;
      const station = total(id);
      const at = parseDate(log.at);
      if (station.lastScan == null || isBefore(station.lastScan, at)) station.lastScan = at;
      const amount = log.args?.packDelta ?? log.args?.amount;
      if (log.args?.awarded !== true && !(typeof amount === 'number' && amount > 0)) continue;
      documentedClaims.set(id, (documentedClaims.get(id) ?? 0) + 1);
      const packs = typeof amount === 'number' && Number.isSafeInteger(amount) && amount > 0 ? amount : null;
      station.packsGranted = packs == null || station.packsGranted == null ? null : station.packsGranted + packs;
      const reset = resets?.get(id);
      const resetPosition = localResets.get(id);
      if (reset != null && (isBefore(at, reset) || (!isBefore(reset, at) && resetPosition != null && index < resetPosition))) continue;
      station.grantedSinceReset = packs == null || station.grantedSinceReset == null ? null : station.grantedSinceReset + packs;
    }
    for (const [id, count] of Object.entries(player.stationClaims ?? {})) {
      if (count <= 0) continue;
      const station = total(id);
      station.recipients++;
      if (count > (documentedClaims.get(id) ?? 0)) {
        // An unaccounted-for grant has no trustworthy amount or order.
        station.packsGranted = null;
        station.grantedSinceReset = null;
      }
      documentedClaims.delete(id);
    }
    for (const id of documentedClaims.keys()) total(id).recipients++;
  }
  return totals;
}

/** Convert v2 per-player stock once. Subsequent reads never recalculate stock. */
export function initializeStationInventory(store: Store): void {
  const data = store.data;
  if (data.sharedStationInventory === true) return;
  const removed = new Set(data.removedStations);
  const stations: Record<string, StationWire> = Object.create(null);
  for (const [id, fixture] of Object.entries(fixtureStations)) {
    if (!removed.has(id)) stations[id] = { id, ...fixture, opensAt: null, closesAt: null };
  }
  for (const [id, station] of Object.entries(data.stations)) {
    if (!removed.has(id)) stations[id] = { ...station, opensAt: station.opensAt ?? null, closesAt: station.closesAt ?? null };
  }
  const resets = new Map<string, Date>();
  for (const entry of data.audit) {
    if (entry.action !== 'station') continue;
    const change = JSON.parse(entry.detail) as { stationId?: string; remaining?: number };
    if (change.stationId != null && Number.isSafeInteger(change.remaining)) resets.set(change.stationId, parseDate(entry.at));
  }
  const totals = stationTotals(Object.values(data.players), resets);
  for (const [id, station] of Object.entries(stations)) {
    const sinceReset = totals.get(id)?.grantedSinceReset;
    if (sinceReset === null) station.remaining = null;
    else if (station.remaining != null) station.remaining = Math.max(0, station.remaining - (sinceReset ?? 0));
  }
  data.stations = stations;
  data.sharedStationInventory = true;
  delete data.removedStations;
  store.changed();
}
