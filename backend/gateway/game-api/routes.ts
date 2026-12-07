import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import {
  AccountRole, EventPhase, GameArgumentError, GameEngine, GameMessage, GameStateError, PlayerCard,
  ScannerMode, ScanResult, Station, cardIndex, gameToWire, handCards, hatchToWire, scanToWire,
  stationToWire, validBoothUrl,
} from '../game/engine.ts';
import type { BoothConfig, GameWire } from '../game/engine.ts';
import type { RewardNotice, SavedScan, ScanBinding } from '../game/state.ts';
import { stamp } from '../game/time.ts';
import { PlayerSessions, canonicalSecret, credentialHash, issuedLoginToken } from './player-sessions.ts';
import { Multiplayer } from './multiplayer.ts';
import type { MultiplayerWire } from './multiplayer.ts';
import {
  ApiError, args, booleanField, integerField, notFound, optionalString, requireEmptyBody, stringField, tagUidField, wrongMethod,
} from './protocol.ts';
import type { JsonObject } from './protocol.ts';
import { PlayerStorage, Store } from './store.ts';
import type { Persistence, PlayerState, RegistryStatus, ScanAttempt } from './store.ts';
import { adminSnapshot } from './admin-snapshot.ts';
import { buildCloseout } from './closeout.ts';
import { initializeStationInventory } from './station-inventory.ts';
import { OrganizerGrants } from './grants.ts';
import { defaultRoleLabels, playerHistory, publicRoles, roleLabel, rosterPlayerIds } from './player-admin.ts';
import { invalidateOrganizerMetrics } from './organizer-metrics.ts';

const playerRoute = /^\/api\/players\/([a-zA-Z0-9_-]{1,40})\/(state|actions)$/;
const playerId = /^[a-zA-Z0-9_-]{1,40}$/;
const playerActions = {
  bindBadge: true, saveProfile: true, finishTutorial: true, claimEarly: true, scan: true,
  requestFriend: true, inviteBattle: true, cancelBattle: true, playCard: true, usePeek: true,
  tick: true, openPacks: true, buyEgg: true, selectAppearance: true, redeemHint: true, bindStation: true, ackRewardNotice: true,
};
const playerActionForbidden = new ApiError(403, 'player_action_forbidden', 'apiPlayerActionForbidden');
const playerNotFound = new ApiError(404, 'player_not_found', 'apiPlayerNotFound');
const managedPlayerNotFound = new ApiError(404, 'player_not_found', 'playerNotFound');
const tagNotRegistered = new ApiError(404, 'tag_not_registered', 'tagNotRegistered');
const registryStatusChanged = new ApiError(409, 'registry_status_changed', 'registryStatusChanged');
const notCheckedIn = new ApiError(403, 'not_checked_in', 'checkInRequired');
const tooManyScans = new ApiError(429, 'too_many_scans', 'tooManyScans');
const scanBindingChanged = new GameStateError(new GameMessage('scanBindingChanged'));
const scanLimit = 30;
const scanWindowMs = 60_000;
const scanTelemetryMs = 6 * scanWindowMs;
// Only recognized fields enter the audit, never ignored credentials.
const auditedAdminArgs: Readonly<Record<string, readonly string[]>> = {
  replaceBadge: ['playerId', 'expectedUid', 'uid'],
  adjustInventory: ['playerId', 'resource', 'delta', 'expected', 'reason'],
  phase: ['phase'],
  eventControls: ['battlesOpen', 'shopOpen'],
  photo: ['playerId'],
  boothComplete: ['playerId', 'boothId'],
  booth: ['boothId', 'name', 'url', 'hasTask'],
  addBooth: ['boothId', 'name', 'url', 'hasTask'],
  removeBooth: ['boothId'],
  bindBoothTag: ['boothId', 'uid'],
  role: ['playerId', 'role', 'boothId'],
  setStationBinder: ['playerId', 'enabled'],
  setRoleLabel: ['playerId', 'role', 'enabled'],
  station: ['stationId', 'name', 'packs', 'limit', 'remaining', 'expectedRemaining', 'open', 'opensAt', 'closesAt'],
  removeStation: ['stationId'],
  addCheckpoint: ['checkpointNumber', 'area'],
  removeCheckpoint: ['checkpointNumber'],
  bindStationTag: ['stationId', 'uid'],
  bindCheckpointTag: ['checkpointNumber', 'uid'],
  unbindBadge: ['playerId', 'uid'],
  unbindTag: ['target', 'uid'],
  setUserStatus: ['playerId', 'status', 'expectedStatus'],
  setNfcStatus: ['uid', 'status', 'expectedStatus'],
};
const demoBadgeUids = new Set(Array.from({ length: 18 }, (_, i) => GameEngine.playerUid(i + 1)));
const nonBadgeUids = new Set([
  ...Array.from({ length: 42 }, (_, i) => GameEngine.checkpointUid(i + 1)),
  ...Array.from({ length: 3 }, (_, i) => GameEngine.boothUid(i + 1)),
  ...Array.from({ length: 4 }, (_, i) => GameEngine.stationUid(i + 1)),
]);

type Player = [id: string, core: GameEngine];
type ScanTelemetry = { attempt: ScanAttempt; activity: boolean; at: Date };

function boothIdField(a: JsonObject): string {
  const id = stringField(a, 'boothId', 46);
  if (!/^booth-[a-zA-Z0-9-]{1,40}$/.test(id)) throw new GameArgumentError(new GameMessage('invalidArgument'));
  return id;
}

function reservedTag(uid: string): boolean {
  return uid === GameEngine.selfUid || demoBadgeUids.has(uid) || nonBadgeUids.has(uid);
}
// A v2 save may predate the binding fingerprint. Verify the old logical
// target where the receipt or its existing ledger entry identifies one.
function legacyScanTarget(receipt: SavedScan, scanId: string, state: PlayerState, actorId: string): string | null | undefined {
  if (receipt.kind === 'self') return `player:${actorId}`;
  if (receipt.targetPlayerId != null) return `player:${receipt.targetPlayerId}`;
  switch (receipt.kind) {
    case 'unknown':
    case 'bindStation':
      return null;
    case 'checkpoint': {
      const number = receipt.message?.args?.number;
      return typeof number === 'number' ? `checkpoint-${number}` : undefined;
    }
    case 'booth':
      return receipt.booth?.id;
    case 'staffStation':
      return receipt.station != null && 'id' in receipt.station ? receipt.station.id : undefined;
    case 'station': {
      const prefix = `scanId=${scanId} UID=${receipt.source} `;
      const entry = state.ledger.findLast(log => log.reason === 'scan.station' && log.detail.startsWith(prefix));
      const station = entry?.args?.station;
      return typeof station === 'string' ? station : undefined;
    }
    default:
      return undefined;
  }
}

function stationTime(a: JsonObject, key: 'opensAt' | 'closesAt'): string | null {
  const value = a[key];
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 35) throw new GameArgumentError(new GameMessage('invalidStationWindow'));
  return value;
}

type ImportResult = { count: number; skipped: number };

function importEntries(list: unknown, header: string, parse: (entry: string) => string | undefined,
  exists: (entry: string) => boolean) {
  const invalidSize = () => new GameArgumentError(new GameMessage('invalidImportSize'));
  if (typeof list !== 'string' || list.length > 64000) throw invalidSize();
  const entries = new Set<string>();
  let first = true, rows = 0, skipped = 0;
  const lines = (list.startsWith('\uFEFF') ? list.slice(1) : list).split('\n');
  for (const [index, line] of lines.entries()) {
    const cell = line.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
    if (!cell) continue;
    // Neither registry value can contain commas, quotes or newlines.
    const value = /^"([^"]*)"$/.exec(cell)?.[1] ?? cell;
    if (first && value.toLowerCase() === header) {
      first = false;
      continue;
    }
    first = false;
    if (++rows > 1000) throw invalidSize();
    const entry = parse(value);
    if (entry === undefined) throw new GameArgumentError(new GameMessage('invalidImportRow', { row: index + 1 }));
    if (entries.has(entry) || exists(entry)) skipped++;
    else entries.add(entry);
  }
  if (!rows) throw invalidSize();
  return { entries, skipped };
}

function statusChange(args: JsonObject, current: RegistryStatus): RegistryStatus {
  const { status, expectedStatus } = args;
  if ((status !== 'active' && status !== 'disabled' && status !== 'removed') ||
      (expectedStatus !== 'active' && expectedStatus !== 'disabled')) {
    throw new GameArgumentError(new GameMessage('invalidArgument'));
  }
  if (current !== expectedStatus) throw registryStatusChanged;
  return status;
}

export class GameApi {
  #store: Store;
  #clock: () => Date;
  #sessions: PlayerSessions;
  #multiplayer: Multiplayer;
  #grants: OrganizerGrants;
  #adminActor: string;
  #players = new Map<string, GameEngine>();
  #instance = `${Date.now() * 1000}-${randomInt(2 ** 32)}`;
  #tail = Promise.resolve();
  #sequence = 0;
  #remoteStationFixtures: boolean;
  #earlyBirdDigest: Buffer | null;
  #scanAttempts = new Map<string, { times: number[]; next: number }>();

  constructor(
    persistence: Persistence, clock: () => Date, jwtKey: Uint8Array, remoteStationFixtures: boolean,
    earlyBirdCodeSha256: string | undefined, adminActor: string,
  ) {
    this.#store = new Store(persistence);
    this.#clock = clock;
    this.#remoteStationFixtures = remoteStationFixtures;
    this.#adminActor = adminActor;
    this.#earlyBirdDigest = earlyBirdCodeSha256?.length === 64 && /^[0-9a-f]{64}$/.test(earlyBirdCodeSha256)
      ? Buffer.from(earlyBirdCodeSha256, 'hex') : null;
    this.#sessions = new PlayerSessions(this.#store, clock, jwtKey);
    this.#multiplayer = new Multiplayer(this.#store, clock, id => this.#player(id), this.#sessions);
    this.#grants = new OrganizerGrants(this.#store, id => this.#player(id));
  }

  async initialize(): Promise<void> {
    await this.#store.load();
    await this.#exclusive(async () => {
      this.#store.discardLegacyConsent();
      initializeStationInventory(this.#store);
      this.#grants.initialize();
      await this.#player('demo');
      if (this.#store.data.phase === EventPhase.ended) {
        this.#grants.skipUnsent();
        if (this.#store.data.closeout == null) await this.#freezeEvent(this.#clock());
      }
    });
  }

  async processDueAgenda(): Promise<void> {
    let at: Date;
    await this.#exclusive(() => this.#dispatchDueAgenda(at), {
      when: () => this.#grants.due(at = this.#clock()),
    });
  }

  async #dispatchDueAgenda(at: Date) {
    if (!this.#grants.due(at)) return;
    for (const room of Object.values(this.#store.sessionMap('attendeeBattles'))) {
      if (room.accepted && room.deadline <= at.getTime()) await this.#multiplayer.advance(room.a, at);
    }
    await this.#grants.processDue(at);
  }

  async health(): Promise<{ status: string; mode: string }> {
    await this.#store.checkHealth();
    return { status: 'ok', mode: 'test' };
  }

  async drain(): Promise<void> {
    await this.#tail;
    for (const player of this.#players.values()) player.dispose();
    this.#players.clear();
  }

  #exclusive<T>(body: () => Promise<T>, options?: {
    when?: () => boolean;
    afterRollback?: (error: unknown) => Promise<void> | undefined;
  }) {
    const result = this.#tail.then(async () => {
      if (options?.when?.() === false) return;
      try {
        return await this.#store.transaction(body);
      } catch (error) {
        // A failed multi-player transaction invalidates mutated cached cores.
        if (this.#store.rolledBackChanges) {
          invalidateOrganizerMetrics(this.#store);
          for (const player of this.#players.values()) player.dispose();
          this.#players.clear();
        }
        await options?.afterRollback?.(error);
        throw error;
      }
    });
    this.#tail = result.then(() => {}, () => {});
    return result;
  }

  async #player(id: string): Promise<GameEngine> {
    if (!playerId.test(id)) throw notFound;
    const existing = this.#players.get(id);
    if (existing) return existing;
    const data = this.#store.data;
    const fresh = !Object.hasOwn(data.players, id);
    const core = new GameEngine({
      storage: new PlayerStorage(this.#store, id),
      clock: this.#clock,
      playerId: id,
      importedNickname: `測試會眾 ${id}`,
      currentStations: () => this.#store.data.stations,
      eventControls: () => this.#store.eventControls,
      badgeActive: uid => this.#tagActive(uid),
      stationBinder: () => this.#store.sessionMap('accounts')[id]?.canBindStations ?? true,
      publicRoles: () => publicRoles(this.#store.sessionMap('accounts')[id]?.roleLabels),
      currentAttendee: peer => {
        if (!this.#sessions.isActive(peer)) return null;
        const profile = this.#store.data.players[peer];
        return profile == null ? null : GameEngine.attendeeCard(
          peer, profile, publicRoles(this.#store.sessionMap('accounts')[peer]?.roleLabels));
      },
    });
    core.useBoothConfigs(data.booths);
    try {
      await core.initialize();
      if (fresh) {
        if (Object.keys(data.parameters).length) await core.configureParameters(data.parameters);
        if (data.phase !== EventPhase.before) await core.setMockPhase(data.phase);
        for (const [number, area] of Object.entries(data.checkpointConfigs ?? {})) {
          if (area === null) await core.removeCheckpoint(Number(number));
          else await core.configureCheckpoint(Number(number), area);
        }
      }
      core.useGlobalBindings(data.bindings, { conflicts: new Set(data.bindingConflicts) });
      this.#players.set(id, core);
      return core;
    } catch (error) {
      core.dispose();
      throw error;
    }
  }

  async #allPlayers({ includeRemoved = true } = {}): Promise<Player[]> {
    const players: Player[] = [];
    const accounts = this.#store.sessionMap('accounts');
    for (const id of Object.keys(this.#store.data.players)) {
      if (includeRemoved || accounts[id]?.status !== 'removed') players.push([id, await this.#player(id)]);
    }
    return players;
  }

  async #playerState(id: string, core: GameEngine, actionResult?: { result: unknown }) {
    const closeout = this.#store.data.closeout;
    const state: GameWire & {
      multiplayer?: MultiplayerWire; stationFixtureUids?: Record<string, string>; rewardNotices?: RewardNotice[];
    } = gameToWire(core, { rankings: closeout?.rankings, recap: closeout?.recaps[id] ?? null,
    });
    if (this.#sessions.isActive(id)) {
      state.rewardNotices = this.#store.data.players[id].rewardNotices ?? [];
      const { liveBattle, multiplayer } = await this.#multiplayer.snapshot(id, core);
      if (liveBattle != null) state.battle = liveBattle;
      state.multiplayer = multiplayer;
      if (this.#remoteStationFixtures) {
        const { bindings, bindingConflicts } = this.#store.data;
        const conflicts = new Set(bindingConflicts);
        const stationIds = new Set(core.stations.map(station => station.id));
        const uids: Record<string, string> = Object.create(null);
        for (const [uid, station] of Object.entries(bindings)) {
          if (stationIds.has(station) && !conflicts.has(uid) && this.#tagActive(uid)) uids[station] ??= uid;
        }
        state.stationFixtureUids = uids;
      }
    }
    return {
      state,
      serverTime: stamp(this.#clock()),
      sequence: ++this.#sequence,
      instance: this.#instance,
      ...actionResult,
    };
  }

  request(method: string, path: string, body: JsonObject | null, authorization: readonly string[] | undefined) {
    let telemetry: ScanTelemetry | undefined;
    return this.#exclusive(async () => {
      const result = await this.#route(method, path, body, authorization, value => { telemetry = value; });
      if (telemetry != null) this.#saveScanAttempt(telemetry);
      return result;
    }, {
      afterRollback: error => {
        const value = telemetry;
        if (value != null && (error instanceof ApiError || error instanceof GameArgumentError ||
            (error instanceof GameStateError && error.localizedMessage.code !== 'storageFailure'))) {
          // Count normalized rejections, including 429, without committing any
          // gameplay or exposing telemetry for invalid authorization/mode.
          return this.#store.transaction(() => this.#saveScanAttempt(value));
        }
      },
    });
  }

  async #route(method: string, path: string, body: JsonObject | null, authorization: readonly string[] | undefined,
    recordScan: (telemetry: ScanTelemetry) => void) {
    if (path === '/api/admin/state' && method === 'GET') {
      await this.#dispatchDueAgenda(this.#clock());
      return this.#adminState();
    }
    if (path === '/api/admin/actions' && method === 'POST') {
      const action = stringField(body!, 'action', 80);
      const a = args(body!);
      if (action === 'playerHistory') {
        const id = stringField(a, 'playerId', 40);
        if (!Object.hasOwn(this.#store.sessionMap('accounts'), id)) throw managedPlayerNotFound;
        return { playerHistory: playerHistory(id, this.#store.data.players[id]?.ledger ?? [], a) };
      }
      const at = this.#clock();
      if (action === 'importRoleRoster') {
        const role = roleLabel(a.role);
        const roster = rosterPlayerIds(a.list);
        const accounts = this.#store.sessionMap('accounts');
        const unmatched: string[] = [];
        const changed: string[] = [];
        for (const id of roster) {
          if (!Object.hasOwn(accounts, id)) unmatched.push(id);
          else if (!(accounts[id].roleLabels ?? defaultRoleLabels).includes(role)) changed.push(id);
        }
        if (changed.length) {
          const editable = this.#store.editSessionMap('accounts');
          for (const id of changed) {
            const account = accounts[id];
            editable[id] = { ...account, roleLabels: [...(account.roleLabels ?? defaultRoleLabels), role] };
          }
          this.#auditAdmin(action, { role, source: 'roster', playerIds: changed, unmatchedCount: unmatched.length }, at);
        }
        const matched = roster.size - unmatched.length;
        return { ...await this.#adminState(),
          rosterImport: { role, matched, added: changed.length, unchanged: matched - changed.length, unmatched } };
      }
      const grant = await this.#grants.adminAction(action, a, at, this.#adminActor);
      if (grant != null) {
        const { audit, ...transient } = grant;
        if (audit != null) this.#auditAdmin(action, audit, at);
        if (action === 'scheduleAgenda' || action === 'confirmAgenda') await this.#dispatchDueAgenda(at);
        return { ...await this.#adminState(), ...transient };
      }
      const result = await this.#adminAction(action, a);
      if (result === false) return this.#adminState();
      if (result?.count === 0) return { ...await this.#adminState(), importResult: result };
      const auditArgs: JsonObject = result ?? (action === 'parameters' ? a : Object.fromEntries(
        auditedAdminArgs[action].filter(key => Object.hasOwn(a, key)).map(key => [key, a[key]]),
      ));
      if (action === 'setRoleLabel') auditArgs.source = 'manual';
      this.#auditAdmin(action, auditArgs, at);
      const snapshot = await this.#adminState();
      return result ? { ...snapshot, importResult: result } : snapshot;
    }
    if (path === '/api/session/login' || path === '/api/session/logout') {
      if (method !== 'POST') throw wrongMethod;
      requireEmptyBody(body!);
      if (path === '/api/session/login') return this.#sessions.login(authorization);
      await this.#sessions.logout(authorization);
      return {};
    }
    const match = playerRoute.exec(path);
    if (!match) throw notFound;
    const [, id, endpoint] = match;
    if (method !== (endpoint === 'state' ? 'GET' : 'POST')) throw wrongMethod;
    await this.#sessions.requirePlayer(id, authorization);
    // Reject admin attempts before loading/creating player accounts.
    const action = body == null ? null : stringField(body, 'action', 80);
    if (action != null && !Object.hasOwn(playerActions, action)) throw playerActionForbidden;
    const core = await this.#player(id);
    if (action !== 'scan') await this.#multiplayer.advance(id);
    if (action == null) {
      const minute = Math.floor(this.#clock().getTime() / 60_000) * 60_000;
      this.#markActivity(id, 'lastAppAt', new Date(minute));
      return this.#playerState(id, core);
    }
    const result = await this.#playerAction(id, core, action, args(body!), recordScan);
    return this.#playerState(id, core, { result });
  }

  async #playerAction(actor: string, core: GameEngine, action: string, a: JsonObject,
    recordScan: (telemetry: ScanTelemetry) => void): Promise<unknown> {
    switch (action) {
      case 'bindBadge': {
        const binding = await core.bindBadge(this.#availableBadgeUid(actor, a));
        if (binding.created) this.#bumpTagBindings(binding.uid);
        return { ...binding, playerId: actor, boundAt: binding.boundAt == null ? null : stamp(binding.boundAt) };
      }
      case 'saveProfile': {
        const tags = a.tags;
        if (!Array.isArray(tags) || tags.length > 9 || tags.some(t => typeof t !== 'string')) {
          throw new GameArgumentError(new GameMessage('invalidTagList'));
        }
        const edited = await core.saveProfile(tags, stringField(a, 'contact', 1000, true), { nickname: optionalString(a, 'nickname', 120) });
        if (edited && core.phase === EventPhase.active) {
          const at = this.#clock();
          for (const friend of core.friends) await (await this.#player(friend.id)).refreshMissions(at);
        }
        break;
      }
      case 'finishTutorial':
        await core.finishTutorial();
        break;
      case 'claimEarly':
        if (core.earlyClaimed) break;
        if (this.#earlyBirdDigest == null) throw new GameStateError(new GameMessage('earlyClaimUnavailable'));
        if (typeof a.code !== 'string' || a.code.length !== 32 || !/^[A-Za-z0-9_-]{32}$/.test(a.code) ||
            !timingSafeEqual(this.#earlyBirdDigest, createHash('sha256').update(a.code).digest())) {
          throw new GameArgumentError(new GameMessage('earlyCodeInvalid'));
        }
        await core.claimEarly();
        break;
      case 'scan': {
        const mode = Object.hasOwn(a, 'mode') ? stringField(a, 'mode', 10) : ScannerMode.user;
        if (mode !== ScannerMode.user && mode !== ScannerMode.staff && mode !== ScannerMode.booth) {
          throw new GameArgumentError(new GameMessage('invalidScannerMode'));
        }
        return scanToWire(await this.#scan(actor, core, tagUidField(a), stringField(a, 'scanId', 160), mode, recordScan));
      }
      case 'requestFriend': {
        const at = await this.#multiplayer.requestFriend(actor, core, stringField(a, 'playerId', 100));
        if (at != null) this.#markActivity(actor, 'lastActionAt', at);
        break;
      }
      case 'inviteBattle':
        await this.#multiplayer.invite(actor, core, stringField(a, 'playerId', 100));
        break;
      case 'cancelBattle':
        await this.#multiplayer.cancel(actor, core, stringField(a, 'battleId', 100));
        break;
      case 'playCard': {
        const card = handCards[integerField(a, 'card', 0, 3)];
        const asCard = a.asCard == null ? null : handCards[integerField(a, 'asCard', 0, 3)];
        const at = await this.#multiplayer.play(actor, core, stringField(a, 'battleId', 100), integerField(a, 'round', 0, 2), card, asCard);
        if (at != null) this.#markActivity(actor, 'lastActionAt', at);
        break;
      }
      case 'usePeek':
        await this.#multiplayer.peek(actor, core, stringField(a, 'battleId', 100), integerField(a, 'round', 0, 2));
        break;
      case 'tick':
        break;
      case 'openPacks': {
        const requestId = a.requestId;
        if (typeof requestId !== 'string') throw new GameArgumentError(new GameMessage('packOpenIdRequired'));
        const all = Object.hasOwn(a, 'all') ? booleanField(a, 'all') : false;
        const replay = Object.hasOwn(this.#store.data.players[actor].packOpens ?? {}, requestId);
        const result = await core.openPacks({ requestId, all });
        if (!replay) this.#markActivity(actor, 'lastActionAt', this.#clock());
        return result.map(cardIndex);
      }
      case 'buyEgg': {
        const hatch = await core.buyEgg({ series: a.series == null ? null : integerField(a, 'series', 0, 5) });
        this.#markActivity(actor, 'lastActionAt', this.#clock());
        return hatchToWire(hatch);
      }
      case 'ackRewardNotice':
        await core.ackRewardNotice(stringField(a, 'id', 127));
        break;
      case 'selectAppearance':
        await core.selectAppearance(a.planet == null ? null : integerField(a, 'planet', 0, 41), integerField(a, 'style', -1, 5));
        break;
      case 'redeemHint':
        return (await core.redeemHint()).toJson();
      case 'bindStation': {
        if (core.role !== AccountRole.staff) throw new GameStateError(new GameMessage('staffRequired'));
        if (!core.canBindStations) throw new GameStateError(new GameMessage('stationBinderRequired'));
        const uid = tagUidField(a);
        this.#requireActiveTag(uid);
        const data = this.#store.data;
        if (Object.values(data.players).some(p => p.badge === uid)) throw new GameStateError(new GameMessage('uidReserved'));
        const stationId = stringField(a, 'stationId', 48);
        const boundAt = this.#clock();
        await core.bindStation(uid, stationId, boundAt);
        const at = stamp(boundAt);
        this.#saveTagBinding(uid, stationId, { playerId: actor, at });
        data.audit.push({ at, actor, playerId: actor, action: 'bindStation', detail: JSON.stringify({ stationId, uid }) });
        break;
      }
      default:
        throw playerActionForbidden;
    }
    return null;
  }

  #bumpTagBindings(...uids: (string | null)[]) {
    const data = this.#store.data;
    const revisions = { ...data.scanBindingRevisions };
    for (const uid of uids) if (uid != null) revisions[uid] = (revisions[uid] ?? 0) + 1;
    data.scanBindingRevisions = revisions;
    this.#store.changed();
  }

  #saveTagBinding(uid: string, target: string | null, binder?: { playerId: string; at: string }) {
    const data = this.#store.data;
    if (target === null) delete data.bindings[uid];
    else data.bindings[uid] = target;
    if (binder != null) data.stationBinderAudit = { ...data.stationBinderAudit, [uid]: binder };
    else if (data.stationBinderAudit?.[uid] != null) {
      const { [uid]: _, ...rest } = data.stationBinderAudit;
      data.stationBinderAudit = rest;
    }
    this.#bumpTagBindings(uid);
    const conflicts = new Set(data.bindingConflicts);
    for (const player of this.#players.values()) player.useGlobalBindings(data.bindings, { conflicts });
  }

  #tagActive(uid: string): boolean {
    return this.#store.sessionMap('nfcTags')[uid] === 'active';
  }

  #requireActiveTag(uid: string): void {
    const status = this.#store.sessionMap('nfcTags')[uid];
    if (status !== 'active') throw new GameStateError(new GameMessage(status === undefined ? 'tagNotRegistered' : 'tagDisabled'));
  }

  async #forgetTagBinding(uid: string): Promise<void> {
    for (const [id, state] of Object.entries(this.#store.data.players)) {
      if (Object.hasOwn(state.bindings, uid)) await (await this.#player(id)).forgetLocalTagBinding(uid);
    }
    this.#saveTagBinding(uid, null);
  }

  #auditAdmin(action: string, detail: JsonObject, at: Date) {
    this.#store.data.audit.push({
      at: stamp(at), actor: this.#adminActor, action, playerId: detail.playerId ?? 'all', detail: JSON.stringify(detail),
    });
    this.#store.changed();
  }

  #markActivity(id: string, key: 'lastActionAt' | 'lastAppAt', at: Date) {
    const data = this.#store.data;
    const current = data.playerActivity?.[id];
    if (current?.[key] != null && Date.parse(current[key]) >= at.getTime()) return;
    data.playerActivity = { ...data.playerActivity, [id]: { ...current, [key]: stamp(at) } };
    this.#store.changed();
  }

  #saveScanAttempt({ attempt, activity, at }: ScanTelemetry) {
    const data = this.#store.data;
    const cutoff = at.getTime() - scanTelemetryMs;
    const first = data.scanAttempts?.findIndex(entry => Date.parse(entry.at) > cutoff) ?? -1;
    const attempts = first === -1 ? [] : data.scanAttempts!.slice(first);
    attempts.push(attempt);
    data.scanAttempts = attempts;
    this.#store.changed();
    if (activity) this.#markActivity(attempt.playerId, 'lastActionAt', at);
  }

  #countScan(actorId: string, scannedAt: Date) {
    let attempts = this.#scanAttempts.get(actorId);
    if (attempts == null) {
      attempts = { times: [], next: 0 };
      this.#scanAttempts.set(actorId, attempts);
    }
    // Keeping the last 30 attempts (including throttled ones) suffices to
    // decide whether this new attempt exceeds the rolling limit.
    const now = scannedAt.getTime();
    const limited = attempts.times.length === scanLimit && attempts.times[attempts.next] > now - scanWindowMs;
    attempts.times[attempts.next] = now;
    attempts.next = (attempts.next + 1) % scanLimit;
    return limited;
  }

  async #scan(actorId: string, actor: GameEngine, normalized: string, scanId: string, mode: ScannerMode,
    recordScan: (telemetry: ScanTelemetry) => void): Promise<ScanResult> {
    actor.requireScannerMode(mode);
    const { players, bindings, bindingConflicts, scanBindingRevisions } = this.#store.data;
    const state = players[actorId];
    const receipt = Object.hasOwn(state.scans, scanId) ? state.scans[scanId] : undefined;
    const exact = receipt != null && receipt.source === normalized && (receipt.mode ?? ScannerMode.user) === mode;
    const scannedAt = this.#clock();
    const playerScan = mode === ScannerMode.user;
    if (!exact) {
      const throttled = this.#countScan(actorId, scannedAt);
      recordScan({
        attempt: { at: stamp(scannedAt), playerId: actorId, uid: normalized, throttled },
        activity: playerScan && actor.checkedIn && receipt == null && !throttled, at: scannedAt,
      });
      if (throttled) throw tooManyScans;
    }
    if (playerScan && !actor.checkedIn) throw notCheckedIn;
    if (receipt != null && !exact) throw new GameStateError(new GameMessage('scanIdConflict'));
    this.#requireActiveTag(normalized);

    let targetId: string | undefined;
    const tagTarget = bindings[normalized];
    for (const id in players) {
      if (players[id].badge !== normalized) continue;
      if (targetId !== undefined || tagTarget !== undefined) throw new GameStateError(new GameMessage('ambiguousBadge'));
      targetId = id;
    }
    if (bindingConflicts.includes(normalized)) {
      throw new GameStateError(new GameMessage(targetId == null ? 'ambiguousTag' : 'ambiguousBadge'));
    }
    const binding: ScanBinding = {
      target: targetId != null ? `player:${targetId}` : tagTarget ?? null,
      revision: scanBindingRevisions?.[normalized] ?? 0,
    };
    if (receipt != null) {
      const previousPlayer = receipt.targetPlayerId;
      if ((targetId != null && !this.#sessions.isActive(targetId)) ||
          (previousPlayer != null && PlayerSessions.reservedId(previousPlayer) && !this.#sessions.isActive(previousPlayer))) {
        throw new GameStateError(new GameMessage('playerNotFound'));
      }
      const previousBinding = receipt.binding;
      if (previousBinding != null) {
        if (previousBinding.target !== binding.target || previousBinding.revision !== binding.revision) throw scanBindingChanged;
      } else {
        const previousTarget = legacyScanTarget(receipt, scanId, state, actorId);
        const legacyCheckpointInspection = receipt.kind === 'operatorTag' && binding.target?.startsWith('checkpoint-');
        if (binding.revision !== 0 || (previousTarget !== binding.target && !legacyCheckpointInspection)) throw scanBindingChanged;
      }
      const prior = actor.replayScan(normalized, scanId, mode)!;
      if (prior.booth != null) {
        const current = actor.booths.find(booth => booth.id === prior.booth!.id);
        if (current == null) throw scanBindingChanged;
        if (!validBoothUrl(current.url)) throw new GameStateError(new GameMessage('invalidBoothUrl'));
        if (prior.booth.url !== current.url) throw scanBindingChanged;
      }
      // Older operator receipts may have saved contacts. A receipt cannot
      // restore that disclosure or bypass current friend authorization.
      if (prior.player?.contact && prior.kind !== 'self' &&
          (!playerScan || !actor.hasFriend(prior.player.id))) {
        return new ScanResult(prior.kind, prior.message, {
          ...prior, player: new PlayerCard({ ...prior.player, contact: '' }),
        });
      }
      return prior;
    }
    await this.#multiplayer.advance(actorId, scannedAt);
    if (targetId === actorId && !playerScan) throw new GameStateError(new GameMessage('operatorSelfScan'));
    if (targetId == null || targetId === actorId) {
      const result = await actor.scan(normalized, scanId, { mode, binding, at: scannedAt });
      const claim = result.station;
      if (tagTarget != null && claim != null && 'result' in claim && claim.result === 'claimed') {
        const data = this.#store.data;
        const stock = data.stations[tagTarget];
        data.stations[tagTarget] = { ...stock, remaining: stock.remaining! - claim.packs };
        this.#store.changed();
      }
      return result;
    }
    if (!this.#sessions.isActive(targetId)) throw new GameStateError(new GameMessage('playerNotFound'));
    const target = await this.#player(targetId);
    if (playerScan && !target.checkedIn) {
      return actor.recordResolvedScan(normalized, scanId, mode,
        new ScanResult('unknown', new GameMessage('scan.unknown'), { uid: normalized, scannedAt }), binding);
    }
    const fields = { uid: normalized, scannedAt, targetPlayerId: targetId };
    let result: ScanResult;
    if (playerScan) {
      await this.#multiplayer.advance(targetId, scannedAt);
      await actor.recordAttendeeScan(targetId, normalized, scannedAt, binding.revision);
      await this.#multiplayer.friendFromScan(actor, target, scannedAt);
      const joinedBattleId = await this.#multiplayer.acceptBattleFromScan(actor, target, scannedAt);
      const friendStatus = this.#multiplayer.friendStatus(actorId, actor, targetId, scannedAt);
      const player = friendStatus === 'friends' ? target.me : Multiplayer.publicCard(target);
      const missionProgress = friendStatus === 'friends' ? [] : actor.missions
        .filter(mission => mission.completedAt == null && player.tags.includes(mission.tag))
        .map(mission => ({ tag: mission.tag, current: mission.progress, target: mission.target }));
      result = new ScanResult('attendee', new GameMessage('scan.player'), {
        ...fields, player, missionProgress, friendStatus,
        battle: this.#multiplayer.scanBattle(actorId, actor, targetId, target, scannedAt, joinedBattleId),
      });
    } else {
      const player = Multiplayer.publicCard(target);
      if (mode === ScannerMode.staff) {
        result = new ScanResult('staffPlayer', new GameMessage('staffIdentity'), { ...fields, player });
      } else {
        const { booth, repeated, message } = await target.completeBoothTask(actor.boothId!, scannedAt);
        result = new ScanResult('boothComplete', message, { ...fields, player, booth, repeated });
      }
    }
    return actor.recordResolvedScan(normalized, scanId, mode, result, binding);
  }

  async #target(a: JsonObject): Promise<Player> {
    const id = stringField(a, 'playerId', 40);
    const account = this.#store.sessionMap('accounts')[id];
    if (account == null || account.status === 'removed') {
      throw playerNotFound;
    }
    return [id, await this.#player(id)];
  }

  #availableBadgeUid(id: string, a: JsonObject): string {
    const uid = tagUidField(a);
    this.#requireActiveTag(uid);
    const { players, bindings, bindingConflicts } = this.#store.data;
    if (Object.hasOwn(bindings, uid) || bindingConflicts.includes(uid)) throw new GameStateError(new GameMessage('notBadge'));
    if (Object.entries(players).some(([playerId, player]) => playerId !== id && player.badge === uid)) {
      throw new GameStateError(new GameMessage('badgeTaken'));
    }
    return uid;
  }

  async #adminAction(action: string, a: JsonObject): Promise<ImportResult | false | void> {
    const data = this.#store.data;
    switch (action) {
      case 'importUsers': {
        const credentials = this.#store.sessionMap('loginCredentials');
        const { entries, skipped } = importEntries(a.list, 'token', token => {
          if (issuedLoginToken(token)) return credentialHash(token);
          if (canonicalSecret(token)) {
            const hash = credentialHash(token);
            if (Object.hasOwn(credentials, hash)) return hash;
          }
        }, hash => Object.hasOwn(credentials, hash));
        if (!entries.size) return { count: 0, skipped };
        const accounts = this.#store.editSessionMap('accounts');
        const index = this.#store.editSessionMap('loginCredentials');
        for (const hash of entries) {
          let id: string;
          do {
            id = `p-${randomBytes(16).toString('hex')}`;
          } while (Object.hasOwn(accounts, id) || Object.hasOwn(data.players, id));
          accounts[id] = { credentialHash: hash, status: 'active', canBindStations: false };
          index[hash] = id;
          await this.#player(id);
        }
        return { count: entries.size, skipped };
      }
      case 'importNfcTags': {
        const tags = this.#store.sessionMap('nfcTags');
        const { entries, skipped } = importEntries(a.list, 'uid',
          uid => /^[0-9A-F]{14}$/.test(uid) && !reservedTag(uid) ? uid : undefined, uid => Object.hasOwn(tags, uid));
        if (!entries.size) return { count: 0, skipped };
        const index = this.#store.editSessionMap('nfcTags');
        for (const uid of entries) index[uid] = 'active';
        return { count: entries.size, skipped };
      }
      case 'setUserStatus': {
        const id = stringField(a, 'playerId', 40);
        const accounts = this.#store.sessionMap('accounts');
        if (!Object.hasOwn(accounts, id)) throw managedPlayerNotFound;
        const account = accounts[id];
        const status = statusChange(a, account.status);
        if (status === account.status) return false;
        const { sessionId: _, ...saved } = account;
        this.#store.editSessionMap('accounts')[id] = { ...saved, status };
        if (status !== 'active') this.#multiplayer.deactivate(id);
        if (status === 'removed') {
          const core = await this.#player(id);
          if (core.badgeUid != null) {
            this.#bumpTagBindings(core.badgeUid);
            await core.removeBadge();
          }
        }
        break;
      }
      case 'setNfcStatus': {
        const uid = tagUidField(a);
        const current = this.#store.sessionMap('nfcTags')[uid];
        if (current === undefined) throw tagNotRegistered;
        const status = statusChange(a, current);
        if (status === current) return false;
        this.#store.editSessionMap('nfcTags')[uid] = status;
        if (status === 'disabled' && Object.values(data.players).some(state => state.badge === uid)) this.#bumpTagBindings(uid);
        if (status === 'removed') {
          for (const [id, state] of Object.entries(data.players)) {
            if (state.badge === uid) await (await this.#player(id)).removeBadge();
          }
          const conflict = data.bindingConflicts.indexOf(uid);
          if (conflict !== -1) data.bindingConflicts.splice(conflict, 1);
          await this.#forgetTagBinding(uid);
        }
        break;
      }
      case 'unbindBadge': {
        const [, player] = await this.#target(a);
        const uid = tagUidField(a);
        if (player.badgeUid !== uid) throw new GameStateError(new GameMessage('badgeBindingChanged'));
        this.#bumpTagBindings(uid);
        await player.removeBadge();
        break;
      }
      case 'unbindTag': {
        const target = stringField(a, 'target', 48);
        const uid = tagUidField(a);
        if (data.bindings[uid] !== target || data.bindingConflicts.includes(uid)) {
          throw new GameStateError(new GameMessage('tagBindingChanged'));
        }
        await this.#forgetTagBinding(uid);
        break;
      }
      case 'replaceBadge': {
        const [id, target] = await this.#target(a);
        const expected = stringField(a, 'expectedUid', 14, true);
        if ((target.badgeUid ?? '') !== expected) throw new GameStateError(new GameMessage('badgeBindingChanged'));
        const uid = this.#availableBadgeUid(id, a);
        if (uid === expected) return false;
        await target.replaceBadge(uid);
        const tags = this.#store.sessionMap('nfcTags');
        if (expected && tags[expected] === 'active') this.#store.editSessionMap('nfcTags')[expected] = 'disabled';
        this.#bumpTagBindings(expected || null, uid);
        break;
      }
      case 'adjustInventory': {
        const [id, target] = await this.#target(a);
        const resource = stringField(a, 'resource', 20);
        const delta = integerField(a, 'delta', -10000, 10000);
        if (delta < 0 && handCards.some(card => card === resource)) {
          await this.#multiplayer.advance(id);
          if (this.#multiplayer.roomFor(id)?.accepted === true) {
            throw new GameStateError(new GameMessage('inventoryBattleActive'));
          }
        }
        await target.adjustInventory({ resource, delta,
          expected: integerField(a, 'expected', 0, Number.MAX_SAFE_INTEGER), reason: stringField(a, 'reason', 200).trim(),
        });
        break;
      }
      case 'setRoleLabel': {
        const id = stringField(a, 'playerId', 40);
        const role = roleLabel(a.role);
        const enabled = booleanField(a, 'enabled');
        const accounts = this.#store.sessionMap('accounts');
        if (!Object.hasOwn(accounts, id)) throw managedPlayerNotFound;
        const account = accounts[id];
        const labels = account.roleLabels ?? defaultRoleLabels;
        if (labels.includes(role) === enabled) return false;
        this.#store.editSessionMap('accounts')[id] = { ...account,
          roleLabels: enabled ? [...labels, role] : labels.filter(label => label !== role) };
        break;
      }
      case 'phase': {
        const phase = stringField(a, 'phase', 10);
        if (phase !== EventPhase.before && phase !== EventPhase.active && phase !== EventPhase.ended) {
          throw new GameArgumentError(new GameMessage('invalidPhase'));
        }
        if (phase === data.phase) return false;
        const at = this.#clock();
        if (phase === EventPhase.ended) {
          await this.#freezeEvent(at);
        } else {
          for (const [, core] of await this.#allPlayers()) await core.setMockPhase(phase, at);
          if (phase !== EventPhase.active) this.#multiplayer.closePending();
          data.phase = phase;
          delete data.closeout;
          if (phase === EventPhase.active) {
            data.eventStartedAt = stamp(at);
            await this.#dispatchDueAgenda(at);
          } else {
            delete data.eventStartedAt;
          }
        }
        this.#store.changed();
        break;
      }
      case 'eventControls': {
        const controls = { battlesOpen: booleanField(a, 'battlesOpen'), shopOpen: booleanField(a, 'shopOpen') };
        const current = this.#store.eventControls;
        if (current.battlesOpen === controls.battlesOpen && current.shopOpen === controls.shopOpen) return false;
        data.eventControls = controls;
        if (!controls.battlesOpen) this.#multiplayer.closePending({ friends: false });
        this.#store.changed();
        break;
      }
      case 'photo': {
        const [, core] = await this.#target(a);
        await core.simulatePhotoReward();
        break;
      }
      case 'addBooth':
      case 'booth': {
        const id = boothIdField(a);
        const name = stringField(a, 'name', 120).trim();
        const url = a.url;
        if (action === 'addBooth' && (await this.#player('demo')).booths.some(booth => booth.id === id)) {
          throw new ApiError(409, 'booth_exists', 'boothExists');
        }
        if (typeof url !== 'string' || url.length > 2048 || !validBoothUrl(url)) {
          throw new GameArgumentError(new GameMessage('invalidBoothUrl'));
        }
        const booth: BoothConfig = { id, name, url, hasTask: booleanField(a, 'hasTask') };
        data.booths = { ...data.booths, [id]: booth };
        this.#store.changed();
        for (const core of this.#players.values()) core.useBoothConfigs(data.booths);
        break;
      }
      case 'removeBooth': {
        const id = boothIdField(a);
        if (!(await this.#player('demo')).booths.some(booth => booth.id === id)) {
          throw new ApiError(404, 'booth_not_found', 'boothNotFound');
        }
        for (const [playerId, player] of Object.entries(data.players)) {
          if (player.role === AccountRole.booth && player.boothId === id) {
            await (await this.#player(playerId)).configureRole(AccountRole.user);
          }
        }
        for (const [uid, target] of Object.entries(data.bindings)) {
          if (target === id) await this.#forgetTagBinding(uid);
        }
        data.booths = { ...data.booths, [id]: null };
        this.#store.changed();
        for (const core of this.#players.values()) core.useBoothConfigs(data.booths);
        break;
      }
      case 'boothComplete': {
        const boothId = stringField(a, 'boothId', 80);
        const [, core] = await this.#target(a);
        await core.simulateBoothCompletion(boothId);
        break;
      }
      case 'role': {
        const role = stringField(a, 'role', 10);
        if (role !== AccountRole.user && role !== AccountRole.staff && role !== AccountRole.booth) {
          throw new GameArgumentError(new GameMessage('invalidAccountRole'));
        }
        const boothId = optionalString(a, 'boothId', 80);
        const [id, core] = await this.#target(a);
        if (core.role !== role) {
          const account = this.#store.sessionMap('accounts')[id];
          this.#store.editSessionMap('accounts')[id] = { ...account, canBindStations: false };
        }
        await core.configureRole(role, { boothId });
        break;
      }
      case 'setStationBinder': {
        const [id, core] = await this.#target(a);
        const enabled = booleanField(a, 'enabled');
        if (enabled && core.role !== AccountRole.staff) throw new GameStateError(new GameMessage('staffRequired'));
        const account = this.#store.sessionMap('accounts')[id];
        if (account.canBindStations === enabled) return false;
        this.#store.editSessionMap('accounts')[id] = { ...account, canBindStations: enabled };
        break;
      }
      case 'bindCheckpointTag':
      case 'bindBoothTag':
      case 'bindStationTag': {
        let target: string;
        if (action === 'bindCheckpointTag') {
          const number = integerField(a, 'checkpointNumber', 1, 9999);
          if (!(await this.#player('demo')).checkpoints.some(point => point.number === number)) {
            throw new ApiError(404, 'checkpoint_not_found', 'checkpointNotFound');
          }
          target = `checkpoint-${number}`;
        } else if (action === 'bindBoothTag') {
          target = boothIdField(a);
          const booth = (await this.#player('demo')).booths.find(booth => booth.id === target);
          if (booth == null) throw new GameArgumentError(new GameMessage('boothNotFound'));
          if (!validBoothUrl(booth.url)) throw new GameStateError(new GameMessage('invalidBoothUrl'));
        } else {
          target = stringField(a, 'stationId', 48);
          if (!Object.hasOwn(data.stations, target)) {
            throw new GameArgumentError(new GameMessage('stationNotFound'));
          }
        }
        const uid = tagUidField(a);
        this.#requireActiveTag(uid);
        if (data.bindingConflicts.includes(uid) || Object.hasOwn(data.bindings, uid) ||
            Object.values(data.players).some(player => player.badge === uid)) {
          throw new GameStateError(new GameMessage('uidReserved'));
        }
        this.#saveTagBinding(uid, target);
        break;
      }
      case 'station': {
        const station = new Station({
          id: stringField(a, 'stationId', 48), name: stringField(a, 'name', 120),
          packs: integerField(a, 'packs', 1, 100), limit: integerField(a, 'limit', 1, 100),
          remaining: integerField(a, 'remaining', 0, 100000), open: booleanField(a, 'open'),
          opensAt: stationTime(a, 'opensAt'), closesAt: stationTime(a, 'closesAt'),
        });
        GameEngine.validateStation(station);
        const expected = a.expectedRemaining === null ? null : integerField(a, 'expectedRemaining', 0, 100000);
        if ((data.stations[station.id]?.remaining ?? null) !== expected) {
          throw new ApiError(409, 'station_stock_changed', 'stationStockChanged');
        }
        data.stations[station.id] = stationToWire(station);
        this.#store.changed();
        break;
      }
      case 'removeStation': {
        const id = stringField(a, 'stationId', 48);
        if (!Object.hasOwn(data.stations, id)) {
          throw new ApiError(404, 'station_not_found', 'stationNotFound');
        }
        for (const [uid, target] of Object.entries(data.bindings)) {
          if (target === id) await this.#forgetTagBinding(uid);
        }
        delete data.stations[id];
        this.#store.changed();
        break;
      }
      case 'addCheckpoint':
      case 'removeCheckpoint': {
        const number = integerField(a, 'checkpointNumber', 1, 9999);
        const exists = (await this.#player('demo')).checkpoints.some(point => point.number === number);
        const adding = action === 'addCheckpoint';
        if (adding && exists) throw new ApiError(409, 'checkpoint_exists', 'checkpointExists');
        if (!adding && !exists) throw new ApiError(404, 'checkpoint_not_found', 'checkpointNotFound');
        const area = adding ? stringField(a, 'area', 80).trim() : null;
        if (area === null) {
          const target = `checkpoint-${number}`;
          for (const [uid, binding] of Object.entries(data.bindings)) {
            if (binding === target) await this.#forgetTagBinding(uid);
          }
        }
        for (const [, core] of await this.#allPlayers()) {
          if (area === null) await core.removeCheckpoint(number);
          else await core.configureCheckpoint(number, area);
        }
        data.checkpointConfigs = { ...data.checkpointConfigs, [number]: area };
        this.#store.changed();
        break;
      }
      case 'parameters': {
        const keys = Object.keys(a);
        if (!keys.length || keys.some(key => !Object.hasOwn(GameEngine.defaultParameters, key))) {
          throw new GameArgumentError(new GameMessage('unknownParameter'));
        }
        const parameters: Record<string, number> = {};
        for (const key of keys) {
          const [min, max] = GameEngine.parameterBounds(key);
          parameters[key] = integerField(a, key, min, max);
        }
        GameEngine.validateParameters(data.parameters, parameters);
        for (const [, core] of await this.#allPlayers()) await core.configureParameters(parameters);
        Object.assign(data.parameters, parameters);
        this.#store.changed();
        break;
      }
      default:
        throw new ApiError(422, 'unknown_admin_action', 'apiUnknownAdminAction');
    }
  }

  async #freezeEvent(at: Date) {
    await this.#dispatchDueAgenda(at);
    this.#grants.skipUnsent();
    await this.#multiplayer.finishAt(at);
    const all = await this.#allPlayers();
    for (const [, core] of all) {
      if (core.phase === EventPhase.ended) await core.freezeMissions();
      else await core.setMockPhase(EventPhase.ended, at);
    }
    const data = this.#store.data;
    data.phase = EventPhase.ended;
    const accounts = this.#store.sessionMap('accounts');
    const players = all.filter(([id]) => Object.hasOwn(accounts, id));
    const { metrics, stations, booths, checkpoints, heat, insights } =
      adminSnapshot(this.#store, players, await this.#player('demo'), () => at, { fresh: true });
    data.closeout = buildCloseout(at, players, data.players, id => this.#sessions.isActive(id),
      { metrics, stations, booths, checkpoints, heat, insights });
    this.#store.changed();
  }

  async #adminState() {
    const accounts = this.#store.sessionMap('accounts');
    const players = (await this.#allPlayers()).filter(([id]) => Object.hasOwn(accounts, id));
    for (const [id] of players) if (accounts[id].status === 'active') await this.#multiplayer.advance(id);
    const demo = await this.#player('demo');
    const closeout = this.#store.data.closeout;
    const finalRankings = closeout == null ? null : Object.fromEntries(Object.entries(closeout.rankings).map(
      ([metric, entries]) => [metric, entries.map(({ player: { id, name }, value }) => ({ id, name, value }))],
    ));
    return { ...adminSnapshot(this.#store, players, demo, this.#clock), closeout: closeout?.report ?? null, finalRankings };
  }
}
