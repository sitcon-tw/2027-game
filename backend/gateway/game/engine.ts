import {
  AccountRole, Battle, BattleRecord, Booth, Checkpoint, EventPhase, GameArgumentError, GameMessage,
  GameStateError, HatchResult, HandCard, LedgerEntry, Mission, PlayerCard, RankEntry, RoundResult,
  ScannerMode, ScanResult, Station, cardIndex, cardNames, eventPhases, handCards, hashtagOptions,
  opposingTags, seriesNames, validBoothUrl,
} from './service.ts';
import type { BadgeBinding, BoothConfig, CompletedBattleMission, EventControls, GameService, LedgerFacts, StationClaim } from './service.ts';
import {
  attendeeByUid, boothByUid, boothNames, boothUid, checkpointAreaByIndex, checkpointByUid, checkpointUid,
  checkpointNumberForTarget,
  fixturePlayer, fixtureStations, operatorAttendees, playerUid, selfUid, stationByUid, stationUid, unknownUid,
} from './fixtures.ts';
import { addSeconds, isBefore, isStationTimestamp, optionalDate, parseDate, stamp } from './time.ts';
import { decodeState, freshState } from './state.ts';
import type { AttendeeScanEvidence, BoothProgress, FriendMethod, GameState, SavedBattle, SavedScan, ScanBinding } from './state.ts';
import { boothFromWire, missionToWire, scanToWire, stationFromWire } from './wire.ts';
import type { PrivatePlayerWire, StationWire } from './wire.ts';

export * from './service.ts';
export * from './wire.ts';

/** A single JSON document is the commit boundary for each game mutation. */
export interface GameStorage {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
}

export interface GameRandom {
  nextInt(max: number): number;
}

export interface GameEngineOptions {
  storage: GameStorage;
  clock?: () => Date;
  random?: GameRandom;
  importedNickname?: string;
  playerId?: string;
  initialPhase?: EventPhase;
  currentAttendee?: (id: string) => PlayerCard | null;
  currentStations?: () => Readonly<Record<string, StationWire>>;
  eventControls?: () => EventControls;
  stationBinder?: () => boolean;
  badgeActive?: (uid: string) => boolean;
  publicRoles?: () => readonly string[];
}

type LogOptions = { coins?: number; at?: Date; args?: LedgerFacts };
const defaultEventControls: EventControls = Object.freeze({ battlesOpen: true, shopOpen: true });
const legacyEarlyReward = Object.freeze({ planets: 1, packs: 1 });
const parameterBounds: Readonly<Record<string, readonly [min: number, max: number]>> = {
  missionCoins: [0, 3600], battleWinCoins: [0, 3600], battleDrawCoins: [0, 3600], battleLossCoins: [0, 3600],
  agendaPacks: [1, 3], missionCount: [2, 6], missionTarget: [1, 25], postcardThreshold: [1, 42],
  tagMin: [1, 3], tagMax: [1, 3], seriesWildCards: [0, 6], seriesPeekCards: [0, 6],
  earlyPlanets: [0, 42], earlyPacks: [0, 100],
};
const tagCategories = Object.entries(hashtagOptions);
const validTags = new Set(Object.values(hashtagOptions).flat());
const accountRoles = new Set<string>(Object.values(AccountRole));
const fixtureBooths = Object.fromEntries(boothNames.map((name, i) =>
  [`booth-${i + 1}`, { id: `booth-${i + 1}`, name, url: 'https://sitcon.org/', hasTask: true }]));
const totalCards = (cards: readonly number[]) => cards.reduce((sum, n) => sum + n, 0);
const displayHand = (cards: readonly number[]) => `[${cards.join(', ')}]`;

function playerJson(p: PlayerCard): PrivatePlayerWire {
  return { id: p.id, name: p.name, tags: p.tags, contact: p.contact, planet: p.planet, style: p.style };
}

function playerFromSaved(p: PrivatePlayerWire): PlayerCard {
  return new PlayerCard(p);
}

function battleJson(b: Battle): SavedBattle {
  return {
    id: b.id, opponent: playerJson(b.opponent), deadline: stamp(b.deadline), accepted: b.accepted,
    finished: b.finished, peekUsed: b.peekUsed, opponentPeekUsed: b.opponentPeekUsed, opponentHand: b.opponentHand,
    rounds: b.rounds.map(r => ({
      mine: cardIndex(r.mine), opponent: cardIndex(r.opponent), outcome: r.outcome, automatic: r.automatic, wild: r.wild,
      opponentAutomatic: r.opponentAutomatic, opponentWild: r.opponentWild,
    })),
  };
}

function battleFrom(b: SavedBattle): Battle {
  return new Battle({ ...b, opponent: playerFromSaved(b.opponent), deadline: parseDate(b.deadline),
    rounds: b.rounds.map(r => new RoundResult(handCards[r.mine], handCards[r.opponent], r.outcome, r)),
  });
}

function scanFrom(r: SavedScan): ScanResult {
  const message = r.message != null && typeof r.message === 'object' && !Array.isArray(r.message)
    ? GameMessage.fromJson(r.message) : new GameMessage(`scan.${r.kind}`);
  const battle = r.battle;
  return new ScanResult(r.kind, message, {
    uid: r.uid, player: r.player == null ? null : playerFromSaved(r.player), openPacks: r.openPacks,
    targetPlayerId: r.targetPlayerId, repeated: r.repeated ?? false,
    station: r.station == null || 'result' in r.station ? r.station : new Station(r.station),
    booth: r.booth == null ? null : boothFromWire(r.booth),
    scannedAt: optionalDate(r.scannedAt), missionProgress: r.missionProgress,
    friendStatus: r.friendStatus, checkpoint: r.checkpoint,
    battle: battle == null ? null : {
      ...battle, reason: battle.reason == null ? null : GameMessage.fromJson(battle.reason),
      cooldownEndsAt: optionalDate(battle.cooldownEndsAt),
    },
  });
}

export class GameEngine implements GameService {
  static readonly defaultParameters = Object.freeze({
    randomEggPrice: 10, seriesEggPrice: 40, hintThreshold: 2, missionCoins: 12, agendaPacks: 1,
    battleWinCoins: 30, battleDrawCoins: 10, battleLossCoins: 0, battleCooldownSeconds: 60,
    inviteSeconds: 30, roundSeconds: 10, missionCount: 6, missionTarget: 3, postcardThreshold: 7,
    tagMin: 1, tagMax: 3, seriesWildCards: 1, seriesPeekCards: 1, earlyPlanets: 1, earlyPacks: 1,
  });
  static readonly selfUid = selfUid;
  static readonly unknownUid = unknownUid;
  static readonly playerUid = playerUid;
  static readonly checkpointUid = checkpointUid;
  static readonly boothUid = boothUid;
  static readonly stationUid = stationUid;

  static parameterBounds(key: string) { return parameterBounds[key] ?? [1, 3600] as const; }

  static validateParameters(current: Readonly<Record<string, number>>, values: Readonly<Record<string, number>>) {
    for (const [parameter, value] of Object.entries(values)) {
      if (!Object.hasOwn(GameEngine.defaultParameters, parameter)) throw new GameArgumentError(new GameMessage('unknownParameter'));
      const [min, max] = GameEngine.parameterBounds(parameter);
      if (!Number.isInteger(value) || value < min || value > max || (parameter === 'missionCount' && value % 2 !== 0)) {
        throw new GameArgumentError(new GameMessage('parameterRange', { parameter }));
      }
    }
    const next = { ...GameEngine.defaultParameters, ...current, ...values };
    if (next.tagMin > next.tagMax) throw new GameArgumentError(new GameMessage('tagBoundsInvalid', { min: next.tagMin, max: next.tagMax }));
    return next;
  }
  static normalizeUid(value: string): string {
    const uid = value.replace(/[\s:-]/g, '').toUpperCase();
    if (!/^[0-9A-F]{14}$/.test(uid)) throw new GameArgumentError(new GameMessage('invalidUid'));
    return uid;
  }

  readonly storage: GameStorage;
  readonly importedNickname: string;
  readonly initialPhase: EventPhase;
  readonly #playerId: string;
  readonly #clock: () => Date;
  readonly #random: GameRandom;
  readonly #currentAttendee?: (id: string) => PlayerCard | null;
  readonly #currentStations?: GameEngineOptions['currentStations'];
  readonly #eventControls?: GameEngineOptions['eventControls'];
  readonly #stationBinder?: GameEngineOptions['stationBinder'];
  readonly #badgeActive?: GameEngineOptions['badgeActive'];
  readonly #publicRoles?: GameEngineOptions['publicRoles'];
  #s!: GameState;
  #saved = '{}';
  #initializing?: Promise<void>;
  #tail = Promise.resolve();
  #listeners: (() => void)[] = [];
  // Face-to-face intent is transient, not a persistent inbox.
  #friendRequests = new Map<string, Date>();
  #scannedPlayers = new Set<string>();
  #globalBindings?: Readonly<Record<string, string>>;
  #bindingConflicts = new Set<string>();
  #boothConfigs?: Readonly<Record<string, BoothConfig | null>>;

  constructor({ storage, clock = () => new Date(), random = { nextInt: max => Math.floor(Math.random() * max) },
    importedNickname = 'OPass 模擬會眾', initialPhase = EventPhase.before, playerId = 'mock-opass-self',
    currentAttendee, currentStations, eventControls, stationBinder, badgeActive, publicRoles }: GameEngineOptions) {
    this.storage = storage;
    this.#clock = clock;
    this.#random = random;
    this.importedNickname = importedNickname;
    this.initialPhase = initialPhase;
    this.#playerId = playerId;
    this.#currentAttendee = currentAttendee;
    this.#currentStations = currentStations;
    this.#eventControls = eventControls;
    this.#stationBinder = stationBinder;
    this.#badgeActive = badgeActive;
    this.#publicRoles = publicRoles;
  }

  get now() { return this.#clock(); }
  exportState() { return this.#s == null ? '{}' : JSON.stringify(this.#s); }

  addListener(listener: () => void) { this.#listeners.push(listener); }
  removeListener(listener: () => void) {
    const i = this.#listeners.indexOf(listener);
    if (i !== -1) this.#listeners.splice(i, 1);
  }
  notifyListeners() {
    for (const listener of this.#listeners.slice()) {
      if (this.#listeners.includes(listener)) listener();
    }
  }
  dispose() { this.#listeners.length = 0; }

  /** Server-owned overlay; independent saved fixture bindings are retained. */
  useGlobalBindings(bindings: Readonly<Record<string, string>>, { conflicts = new Set<string>() }: {
    conflicts?: ReadonlySet<string>;
  } = {}) {
    this.#globalBindings = { ...bindings };
    this.#bindingConflicts = new Set(conflicts);
  }

  useBoothConfigs(configs: Readonly<Record<string, BoothConfig | null>> | undefined) {
    this.#boothConfigs = configs;
  }

  initialize(): Promise<void> { return this.#initializing ??= this.#load(); }

  async #load() {
    let raw: string | null;
    try {
      raw = await this.storage.read();
    } catch (error) {
      if (error instanceof Error && 'localizedMessage' in error) throw error;
      throw new GameStateError(new GameMessage('storageFailure'));
    }
    this.#s = raw == null ? freshState(this.importedNickname, this.initialPhase) : decodeState(raw);
    if (!accountRoles.has(this.role) ||
        (this.role === AccountRole.booth && this.#booth(this.boothId!) == null) ||
        (this.role !== AccountRole.booth && this.boothId != null)) {
      throw new GameStateError(new GameMessage('corruptSave'));
    }
    // Legacy simulated matches are not authoritative rooms on the gateway.
    if (this.#currentAttendee && this.#s.battle?.finished === false) this.#s.battle = null;
    if (this.#currentStations) {
      this.#s.stationStock = {};
      this.#s.stationConfigs = {};
    }
    if (this.earlyClaimed) this.#s.earlyReward ??= legacyEarlyReward;
    this.#s.postcardUnlocked ??= Object.keys(this.#s.checkpoints).length >= GameEngine.defaultParameters.postcardThreshold;
    for (const mission of this.#s.missions) {
      if (mission.completedAt == null || mission.target != null) continue;
      mission.target = GameEngine.defaultParameters.missionTarget;
      mission.rewardCoins = this.#s.ledger.find(log => log.reason === 'mission.complete' &&
        log.at === mission.completedAt && log.args?.tag === mission.tag)?.coins ?? null;
    }
    this.#advanceExpired();
    this.#saved = this.exportState();
    await this.#writeState(this.#saved);
    this.notifyListeners();
  }

  async #writeState(value: string) {
    try {
      await this.storage.write(value);
    } catch (error) {
      if (error instanceof Error && 'localizedMessage' in error) throw error;
      throw new GameStateError(new GameMessage('storageFailure'));
    }
  }

  async #change<T>(action: () => T): Promise<T> {
    await this.initialize();
    const result = this.#tail.then(async () => {
      const pending = new Map(this.#friendRequests);
      const scanned = new Set(this.#scannedPlayers);
      try {
        const value = action();
        const saved = this.exportState();
        if (saved === this.#saved) return value;
        await this.#writeState(saved);
        this.notifyListeners();
        this.#saved = saved;
        return value;
      } catch (error) {
        this.#s = decodeState(this.#saved);
        this.#friendRequests = pending;
        this.#scannedPlayers = scanned;
        throw error;
      }
    });
    this.#tail = result.then(() => {}, () => {});
    return result;
  }

  #active() {
    if (this.phase !== EventPhase.active) throw new GameStateError(new GameMessage(this.phase === EventPhase.before ? 'eventBefore' : 'eventEnded'));
    if (!this.checkedIn) throw new GameStateError(new GameMessage('checkInRequired'));
  }

  #log(reason: string, detail: string, { coins = 0, at = this.now, args = {} }: LogOptions = {}) {
    const balance = this.coins + coins;
    if (balance < 0) throw new GameStateError(new GameMessage('insufficientCoins'));
    this.#s.coins = balance;
    this.#s.ledger.push({ at: stamp(at), reason, detail: `${detail}；金幣餘額 ${balance}`, args, coins });
  }

  get parameters(): Readonly<Record<string, number>> {
    return this.#s.parameters == null ? GameEngine.defaultParameters : Object.freeze({ ...GameEngine.defaultParameters, ...this.#s.parameters });
  }
  static attendeeCard(id: string, profile: Pick<GameState, 'name' | 'tags' | 'contact' | 'planet' | 'style' | 'role'>,
    publicRoles?: readonly string[]): PlayerCard {
    const { name, tags, contact, planet, style, role } = profile;
    const roles = publicRoles ?? (role === AccountRole.staff ? ['工作人員'] : role === AccountRole.booth ? ['贊助者'] : ['會眾']);
    return new PlayerCard({ id, name, tags, contact, planet, style, roles });
  }
  get playerId() { return this.#playerId; }
  get me() { return GameEngine.attendeeCard(this.#playerId, this.#s, this.#publicRoles?.()); }
  get checkedIn() { return this.#s.checkedIn; }
  get badgeUid() { return this.#s.badge; }
  get earlyClaimed() { return this.#s.early; }
  get earlyUnlocked() { return this.#s.earlyUnlocked; }
  get earlyReward() { return this.#s.earlyReward ?? null; }
  get postcardUnlocked() { return this.#s.postcardUnlocked === true; }
  get eventControls() { return this.#eventControls?.() ?? this.#s.eventControls ?? defaultEventControls; }
  get battlesOpen() { return this.phase === EventPhase.active && this.eventControls.battlesOpen; }
  get shopOpen() { return this.phase === EventPhase.active && this.eventControls.shopOpen; }
  get canBindStations() {
    return this.phase === EventPhase.active && this.role === AccountRole.staff && (this.#stationBinder?.() ?? true);
  }
  get tutorialSeen() { return this.#s.tutorial; }
  get role() { return this.#s.role; }
  get boothId() { return this.#s.boothId; }
  get phase() { return eventPhases[this.#s.phase]; }
  get hand() { return Object.freeze(this.#s.hand.slice()); }
  get coins() { return this.#s.coins; }
  get points() { return this.#s.points; }
  get packs() { return this.#s.packs; }
  get peekCards() { return this.#s.peek; }
  get planets() { return new Set(Object.keys(this.#s.planets).map(Number)); }
  get planetDates() { return new Map(Object.entries(this.#s.planets).map(([k, v]) => [Number(k), parseDate(v)])); }
  get missions() {
    const frozen = this.#s.closedMissions;
    if (frozen != null) return Object.freeze(frozen.map(m => new Mission({ ...m, completedAt: optionalDate(m.completedAt) })));
    if (!this.#s.missions.length) return [];
    const friends = this.friends;
    const target = this.parameters.missionTarget;
    return Object.freeze(this.#s.missions.map(m => new Mission({
      ...m, target: m.target ?? target, friends: friends.filter(f => f.tags.includes(m.tag)).map(f => f.id),
      completedAt: optionalDate(m.completedAt),
    })));
  }
  #checkpointArea(number: number) {
    const area = this.#s.checkpointConfigs[number];
    return area === undefined ? checkpointAreaByIndex[number - 1] : area;
  }

  #requireCheckpoint(number: number) {
    if (this.#checkpointArea(number) == null) throw new GameArgumentError(new GameMessage('checkpointNotFound'));
  }

  get checkpoints() {
    const checkpoints: Checkpoint<string>[] = [];
    const add = (number: number, area: string | null | undefined) => {
      if (area == null) return;
      checkpoints.push(new Checkpoint({ number, area, collectedAt: optionalDate(this.#s.checkpoints[number]),
        hint: Object.hasOwn(this.#s.hints, number) ? new GameMessage('checkpointHint', { number, area }) : null,
      }));
    };
    for (let i = 0; i < checkpointAreaByIndex.length; i++) {
      add(i + 1, this.#checkpointArea(i + 1));
    }
    for (const key in this.#s.checkpointConfigs) {
      const number = Number(key);
      if (number > checkpointAreaByIndex.length) add(number, this.#s.checkpointConfigs[number]);
    }
    return Object.freeze(checkpoints);
  }
  get demoPlayers(): readonly PlayerCard[] {
    if (this.#currentAttendee) return [];
    if (!this.#s.players.length && this.role !== AccountRole.user) return operatorAttendees;
    return Object.freeze(this.#s.players.map(playerFromSaved));
  }
  #findPlayer(id: string): PlayerCard {
    const p = this.demoPlayers.find(p => p.id === id);
    if (!p) throw new GameArgumentError(new GameMessage('playerNotFound'));
    return p;
  }
  get friends() {
    if (!this.#currentAttendee) return Object.freeze(this.demoPlayers.filter(p => Object.hasOwn(this.#s.friends, p.id)));
    const friends: PlayerCard[] = [];
    for (const id of Object.keys(this.#s.friends)) {
      const player = this.#currentAttendee(id);
      if (player != null) friends.push(player);
    }
    return Object.freeze(friends);
  }
  get friendMethods() {
    return Object.freeze(Object.fromEntries(Object.entries(this.#s.friends).map(([id, method]) => [
      id, method === '互掃名牌' ? 'scan' : method === '對戰自動成為好友' ? 'battle' : method,
    ])));
  }
  hasFriend(id: string) { return Object.hasOwn(this.#s.friends, id); }
  #booth(id: string, progress: BoothProgress = this.#s): Booth | undefined {
    const config = this.#boothConfigs != null && Object.hasOwn(this.#boothConfigs, id)
      ? this.#boothConfigs[id] : Object.hasOwn(fixtureBooths, id) ? fixtureBooths[id] : undefined;
    if (config == null) return;
    return new Booth({ ...config, visited: progress.boothVisited.includes(id), completed: progress.boothCompleted.includes(id) });
  }

  #requireBooth(id: string, progress: BoothProgress = this.#s): Booth {
    const booth = this.#booth(id, progress);
    if (booth == null) throw new GameArgumentError(new GameMessage('boothNotFound'));
    if (!validBoothUrl(booth.url)) throw new GameStateError(new GameMessage('invalidBoothUrl'));
    return booth;
  }

  get booths() {
    const ids = new Set([...Object.keys(fixtureBooths), ...Object.keys(this.#boothConfigs ?? {})]);
    const booths: Booth[] = [];
    for (const id of ids) {
      const booth = this.#booth(id);
      if (booth != null) booths.push(booth);
    }
    return Object.freeze(booths);
  }
  get stations() {
    if (this.#currentStations != null) {
      return Object.freeze(Object.values(this.#currentStations()).map(stationFromWire));
    }
    const stations: Station[] = [];
    for (const [id, remaining] of Object.entries(this.#s.stationStock)) {
      if (remaining === null) continue;
      const config = this.#s.stationConfigs[id];
      const fixture = fixtureStations[id as keyof typeof fixtureStations];
      stations.push(new Station({ id, name: config?.name ?? fixture?.name, remaining,
        packs: config?.packs ?? fixture?.packs, limit: config?.limit ?? fixture?.limit,
        open: config?.open ?? fixture?.open,
        opensAt: config?.opensAt, closesAt: config?.closesAt,
      }));
    }
    return Object.freeze(stations);
  }
  get ledger() {
    return Object.freeze(this.#s.ledger.toReversed().map(l => new LedgerEntry(parseDate(l.at), l.reason, l.detail, l)));
  }
  get history() {
    return Object.freeze(this.#s.history.toReversed().map(h => new BattleRecord(
      battleFrom(h.battle), parseDate(h.at), h.points, h.coins, h.reward == null ? null : handCards[h.reward],
      h,
    )));
  }
  get battle() { return this.#s.battle == null ? null : battleFrom(this.#s.battle); }
  get cooldownUntil() { return optionalDate(this.#s.cooldown); }
  get hintCredits() { return this.#s.hintCredits; }
  get hintRemainder() { return this.#s.hintRemainder; }
  get randomEggPrice() { return this.parameters.randomEggPrice; }
  get seriesEggPrice() { return this.parameters.seriesEggPrice; }
  get inviteSeconds() { return this.#s.parameters?.inviteSeconds ?? GameEngine.defaultParameters.inviteSeconds; }
  get roundSeconds() { return this.#s.parameters?.roundSeconds ?? GameEngine.defaultParameters.roundSeconds; }

  configureParameters(values: Readonly<Record<string, number>>) {
    return this.#change(() => {
      const before = this.parameters;
      const next = GameEngine.validateParameters(before, values);
      this.#s.parameters = next;
      this.#log('admin.parameters', `調整參數 ${JSON.stringify(values)}`);
      if (before.missionTarget !== next.missionTarget) this.#recomputeMissions(this.now);
      if (this.phase === EventPhase.active && before.postcardThreshold !== next.postcardThreshold) this.#refreshPostcard();
    });
  }

  configureEventControls(controls: EventControls) {
    return this.#change(() => {
      this.#s.eventControls = controls;
      if (!controls.battlesOpen && this.battle?.accepted === false) this.#s.battle = null;
    });
  }

  static validateStation(station: Station): asserts station is Station & { remaining: number } {
    if (!/^station-[a-zA-Z0-9-]{1,40}$/.test(station.id) || !station.name.trim() || station.name.length > 120 ||
        !Number.isInteger(station.packs) || station.packs < 1 || station.packs > 100 ||
        !Number.isInteger(station.limit) || station.limit < 1 || station.limit > 100 ||
        station.remaining == null || !Number.isInteger(station.remaining) || station.remaining < 0 || station.remaining > 100000) {
      throw new GameArgumentError(new GameMessage('invalidStation'));
    }
    const { opensAt, closesAt } = station;
    if ((opensAt != null && !isStationTimestamp(opensAt)) || (closesAt != null && !isStationTimestamp(closesAt)) ||
        (opensAt != null && closesAt != null && !isBefore(parseDate(opensAt), parseDate(closesAt)))) {
      throw new GameArgumentError(new GameMessage('invalidStationWindow'));
    }
  }

  configureStation(station: Station) {
    return this.#change(() => {
      GameEngine.validateStation(station);
      const { id, name, packs, limit, remaining, open, opensAt, closesAt } = station;
      this.#s.stationConfigs[id] = { name: name.trim(), packs, limit, open, opensAt, closesAt };
      this.#s.stationStock[id] = remaining;
      this.#log('admin.station', `${id} ${name}`, { args: { station: id, remaining } });
    });
  }

  removeStation(id: string): Promise<void> {
    return this.#change(() => {
      if (!Object.hasOwn(this.#s.stationStock, id) || this.#s.stationStock[id] === null) return;
      this.#s.stationStock[id] = null;
      delete this.#s.stationConfigs[id];
      this.#removeLocalBindingsFor(id);
      this.#log('admin.station.remove', `移除補給站 ${id}`);
    });
  }

  configureCheckpoint(number: number, area: string): Promise<void> {
    return this.#change(() => {
      const normalized = area.trim();
      if (!Number.isInteger(number) || number < 1 || number > 9999 || !normalized || normalized.length > 80) {
        throw new GameArgumentError(new GameMessage('invalidCheckpoint'));
      }
      this.#s.checkpointConfigs[number] = normalized;
      this.#log('admin.checkpoint', `設定打卡點 ${number} ${normalized}`);
    });
  }

  removeCheckpoint(number: number): Promise<void> {
    return this.#change(() => {
      if (this.#checkpointArea(number) == null) return;
      this.#s.checkpointConfigs[number] = null;
      this.#removeLocalBindingsFor(`checkpoint-${number}`);
      this.#log('admin.checkpoint.remove', `移除打卡點 ${number}`);
    });
  }

  #removeLocalBindingsFor(target: string) {
    for (const uid in this.#s.bindings) {
      if (Object.hasOwn(this.#s.bindings, uid) && this.#s.bindings[uid] === target) delete this.#s.bindings[uid];
    }
  }

  bindBadge(uid: string): Promise<BadgeBinding> {
    return this.#change(() => {
      const normalized = this.#validateBadgeUid(uid);
      if (this.badgeUid === normalized) return this.#badgeBinding(normalized, false);
      if (this.badgeUid != null) throw new GameStateError(new GameMessage('badgeLocked'));
      if (this.phase !== EventPhase.active) throw new GameStateError(new GameMessage('badgePhase'));
      this.#setBadge(normalized, 'badge.bind');
      return this.#badgeBinding(normalized, true);
    });
  }

  #badgeBinding(uid: string, created: boolean): BadgeBinding {
    const at = this.#s.badgeBoundAt;
    if (at !== undefined) return { uid, created, checkedIn: this.checkedIn, boundAt: optionalDate(at) };
    const legacy = this.#s.ledger.findLast(entry =>
      (entry.reason === 'badge.bind' || entry.reason === 'badge.replace') &&
      entry.detail.startsWith(`名牌 UID=${uid}；`));
    return { uid, created, checkedIn: this.checkedIn, boundAt: optionalDate(legacy?.at) };
  }

  /** Operator-only replacement; the player-facing GameService cannot call it. */
  replaceBadge(uid: string) {
    return this.#change(() => this.#setBadge(this.#validateBadgeUid(uid), 'badge.replace'));
  }

  removeBadge() {
    return this.#change(() => {
      this.#log('badge.remove', `名牌 UID=${this.#s.badge}`);
      this.#s.badge = null;
      this.#s.badgeBoundAt = null;
    });
  }

  forgetLocalTagBinding(uid: string) {
    return this.#change(() => { delete this.#s.bindings[uid]; });
  }

  #validateBadgeUid(uid: string) {
    const normalized = GameEngine.normalizeUid(uid);
    if (attendeeByUid.has(normalized)) throw new GameStateError(new GameMessage('badgeTaken'));
    if (checkpointByUid.has(normalized) || boothByUid.has(normalized) || stationByUid.has(normalized) ||
        Object.hasOwn(this.#globalBindings ?? this.#s.bindings, normalized)) {
      throw new GameStateError(new GameMessage('notBadge'));
    }
    return normalized;
  }

  #setBadge(normalized: string, reason: string) {
    if (this.badgeUid === normalized) return;
    this.#s.badge = normalized;
    const at = this.now;
    this.#s.badgeBoundAt = stamp(at);
    this.#log(reason, `名牌 UID=${normalized}`, { at, args: { uid: normalized } });
    this.#checkInIfReady();
  }

  #validateTags(tags: readonly string[]) {
    const chosen = new Set(tags);
    if (chosen.size !== tags.length || tags.some(tag => !validTags.has(tag))) throw new GameArgumentError(new GameMessage('invalidTags'));
    const { tagMin: min, tagMax: max } = this.parameters;
    for (const [category, options] of tagCategories) {
      const count = options.reduce((n, tag) => n + Number(chosen.has(tag)), 0);
      if (count < min || count > max) throw new GameArgumentError(new GameMessage('categoryTagCount', { category, min, max }));
    }
    for (const [first, second] of opposingTags) {
      if (chosen.has(first) && chosen.has(second)) throw new GameArgumentError(new GameMessage('opposingTags', { first, second }));
    }
  }

  saveProfile(tags: readonly string[], contact: string, { nickname }: { nickname?: string | null } = {}) {
    return this.#change(() => {
      this.#validateTags(tags);
      if (nickname != null) {
        const name = nickname.trim();
        if (!name) throw new GameArgumentError(new GameMessage('nicknameRequired'));
        this.#s.name = name;
      }
      if (contact.length > 1000) throw new GameArgumentError(new GameMessage('contactTooLong'));
      const changedTags = tags.length !== this.#s.tags.length || tags.some(tag => !this.#s.tags.includes(tag));
      if (changedTags) this.#s.tags = [...tags];
      this.#s.contact = contact.trim();
      this.#log('profile.edit', `更新公開 Hashtag ${this.#s.tags.join('、')}；聯絡資訊${this.#s.contact ? '已更新' : '留空'}`);
      this.#checkInIfReady();
      return changedTags;
    });
  }

  refreshMissions(at = this.now) {
    return this.#change(() => this.#recomputeMissions(at));
  }

  #checkInIfReady() {
    if (this.phase !== EventPhase.active || this.checkedIn || this.badgeUid == null || !this.#s.tags.length ||
        this.#badgeActive?.(this.badgeUid) === false) return;
    const at = this.now;
    this.#s.checkedIn = true;
    for (let i = 0; i < 3; i++) this.#s.hand[i] += 4;
    const categories = tagCategories.slice();
    const pairs = this.parameters.missionCount / 2;
    for (let i = 0; i < pairs; i++) {
      const picked = i + this.#random.nextInt(categories.length - i);
      const [category, options] = categories[picked];
      categories[picked] = categories[i];
      const own = options.filter(tag => this.#s.tags.includes(tag));
      const other = options.filter(tag => !this.#s.tags.includes(tag));
      this.#s.missions.push(
        { tag: own[this.#random.nextInt(own.length)], category, own: true, completedAt: null },
        { tag: other[this.#random.nextInt(other.length)], category, own: false, completedAt: null },
      );
    }
    if (!this.#currentAttendee) this.#generatePlayers();
    this.#log('checkin', `完成報到；起始牌 剪刀4／石頭4／布4；產生${this.#s.missions.length}個 Hashtag 任務`,
      { at, args: { source: 'checkin', cardDeltas: [4, 4, 4, 0] } });
    this.#unlockEarly(at);
  }

  #unlockEarly(at: Date) {
    const reward = this.earlyReward;
    if (reward == null || this.earlyUnlocked) return;
    this.#s.earlyUnlocked = true;
    this.#s.packs += reward.packs;
    const available = this.#availablePlanets(null);
    const planets: number[] = [];
    for (let i = 0; i < reward.planets && available.length; i++) {
      const index = this.#random.nextInt(available.length);
      const planet = available[index];
      available[index] = available[available.length - 1];
      available.pop();
      planets.push(planet);
      this.#unlockPlanet(planet, at);
    }
    this.#log('early.unlock', `早鳥解鎖：${reward.packs}包＋${planets.length}顆星球（不扣金幣）`,
      { at, args: { source: 'early', packDelta: reward.packs, planets } });
  }

  #generatePlayers() {
    // The fixture catalog has three peers per mission in the default demo.
    let index = 0;
    for (const mission of this.#s.missions) {
      for (let copy = 0; copy < 3; copy++) {
        const tags = tagCategories.map(([category, options]) => category === mission.category
          ? mission.tag : options[(index + copy) % options.length]);
        const p = fixturePlayer(++index, tags);
        this.#s.players.push(playerJson(p));
        this.#s.opponentHands[p.id] = [4, 4, 4, 0];
      }
    }
  }

  finishTutorial() { return this.#change(() => { this.#s.tutorial = true; }); }

  claimEarly() {
    return this.#change(() => {
      if (this.earlyClaimed) return;
      if (this.phase !== EventPhase.before) throw new GameStateError(new GameMessage('earlyPhase'));
      this.#s.early = true;
      const { earlyPlanets: planets, earlyPacks: packs } = this.parameters;
      this.#s.earlyReward = { planets, packs };
      this.#log('early.claim', `已登記早鳥：${planets}顆隨機星球＋${packs}包，報到前鎖定`,
        { args: { source: 'early', planets, packs } });
    });
  }

  #saveScan(scanId: string, source: string, mode: ScannerMode, r: ScanResult, binding: ScanBinding) {
    this.#s.scans[scanId] = {
      ...scanToWire(r), source, mode, binding, assignedBooth: mode === ScannerMode.booth ? this.boothId : null,
    };
  }

  /** Permission is checked before looking up a receipt, including after revocation. */
  requireScannerMode(mode: ScannerMode) {
    if ((mode === ScannerMode.staff && this.role !== AccountRole.staff) ||
        (mode === ScannerMode.booth && this.role !== AccountRole.booth)) {
      throw new GameStateError(new GameMessage('operatorPermission'));
    }
    if (mode !== ScannerMode.user && this.phase !== EventPhase.active) {
      throw new GameStateError(new GameMessage(this.phase === EventPhase.before ? 'eventBefore' : 'eventEnded'));
    }
    if (mode === ScannerMode.booth && this.#booth(this.boothId!) == null) {
      throw new GameStateError(new GameMessage('boothAssignmentRequired'));
    }
  }

  /** Trusted server orchestration only; never a player action. */
  replayScan(uid: string, scanId: string, mode: ScannerMode) {
    this.requireScannerMode(mode);
    const normalized = GameEngine.normalizeUid(uid);
    if (!scanId.trim() || scanId.length > 160) throw new GameArgumentError(new GameMessage('scanIdRequired'));
    const previous = this.#s.scans[scanId];
    if (previous == null) return null;
    if (previous.source !== normalized || (previous.mode ?? ScannerMode.user) !== mode) {
      throw new GameStateError(new GameMessage('scanIdConflict'));
    }
    if (mode === ScannerMode.booth && previous.assignedBooth !== this.boothId) {
      throw new GameStateError(new GameMessage('scanBindingChanged'));
    }
    if (previous.kind === 'bindStation' && !this.canBindStations) throw new GameStateError(new GameMessage('stationBinderRequired'));
    return scanFrom(previous);
  }

  /** Saves an authoritative cross-account result in the actor's receipt journal. */
  recordResolvedScan(uid: string, scanId: string, mode: ScannerMode, result: ScanResult, binding: ScanBinding) {
    return this.#change(() => {
      const prior = this.replayScan(uid, scanId, mode);
      if (prior != null) return prior;
      const normalized = GameEngine.normalizeUid(uid);
      this.#saveScan(scanId, normalized, mode, result, binding);
      this.#log(mode === ScannerMode.user ? 'scan.attendee' : 'scan.operator', `scanId=${scanId} UID=${normalized} ${mode}`,
        { at: result.scannedAt!, args: { mode, targetPlayerId: result.targetPlayerId } });
      return result;
    });
  }

  scan(uid: string, scanId: string, { mode = ScannerMode.user, binding, at }: {
    mode?: ScannerMode; binding?: ScanBinding; at?: Date;
  } = {}) {
    return this.#change(() => {
      const normalized = GameEngine.normalizeUid(uid);
      const previous = this.replayScan(normalized, scanId, mode);
      const current = binding ?? { target: this.#boundTagTarget(normalized) ?? null, revision: 0 };
      if (previous != null) {
        const saved = this.#s.scans[scanId].binding;
        if (saved != null && (saved.target !== current.target || saved.revision !== current.revision)) {
          throw new GameStateError(new GameMessage('scanBindingChanged'));
        }
        if (previous.player != null && previous.kind === 'player') this.#scannedPlayers.add(previous.player.id);
        return previous;
      }
      if (mode === ScannerMode.user && !this.checkedIn) throw new GameStateError(new GameMessage('checkInRequired'));
      const scannedAt = at ?? this.now;
      const result = mode === ScannerMode.user ? this.#scanNew(normalized, scanId, scannedAt) : this.#scanOperator(normalized, mode, scannedAt);
      if (mode !== ScannerMode.user) {
        this.#log('scan.operator', `scanId=${scanId} UID=${normalized} ${mode}`,
          { at: scannedAt, args: { mode, targetPlayerId: result.targetPlayerId } });
      }
      this.#saveScan(scanId, normalized, mode, result, current);
      return result;
    });
  }

  #boundTagTarget(uid: string) {
    if (this.#bindingConflicts.has(uid)) throw new GameStateError(new GameMessage('ambiguousTag'));
    return (this.#globalBindings ?? this.#s.bindings)[uid];
  }

  #scanOperator(uid: string, mode: ScannerMode, scannedAt: Date) {
    if (mode === ScannerMode.staff && uid === this.badgeUid) {
      const player = new PlayerCard({ ...this.me, contact: '' });
      return new ScanResult('staffPlayer', new GameMessage('staffIdentity'), { uid, player, targetPlayerId: player.id, scannedAt });
    }
    if (uid === this.badgeUid || (uid === selfUid && this.badgeUid == null)) throw new GameStateError(new GameMessage('operatorSelfScan'));
    const fixture = this.#currentAttendee ? undefined : attendeeByUid.get(uid);
    if (fixture != null) {
      const player = new PlayerCard({ ...(this.demoPlayers.find(p => p.id === uid) ?? fixture), contact: '' });
      if (mode === ScannerMode.staff) {
        return new ScanResult('staffPlayer', new GameMessage('staffIdentity'), { uid, player, targetPlayerId: player.id, scannedAt });
      }
      const progress = this.#s.recipients[player.id] ??= { boothVisited: [], boothCompleted: [], hintCredits: 0, hintRemainder: 0 };
      const current = this.#requireBooth(this.boothId!, progress);
      const repeated = this.#markBoothProgress(progress, current);
      const booth = this.#booth(current.id, progress)!;
      return new ScanResult('boothComplete', this.#boothReceiptMessage(booth, repeated),
        { uid, player, targetPlayerId: player.id, booth, repeated, scannedAt });
    }
    if (mode === ScannerMode.booth) throw new GameStateError(new GameMessage('attendeeBadgeRequired'));
    const target = this.#boundTagTarget(uid);
    const checkpoint = checkpointByUid.get(uid) ?? checkpointNumberForTarget(target);
    if (checkpoint !== undefined) this.#requireCheckpoint(checkpoint);
    const boothNumber = boothByUid.get(uid);
    const boothId = boothNumber != null ? `booth-${boothNumber}` : target?.startsWith('booth-') ? target : undefined;
    if (boothId != null) this.#requireBooth(boothId);
    const fixtureStation = this.#currentStations == null ? stationByUid.get(uid) : undefined;
    const stationId = fixtureStation ?? (checkpoint === undefined && boothId === undefined ? target : undefined);
    if (stationId != null) {
      return new ScanResult('staffStation', new GameMessage('staffStationInfo'),
        { uid, station: this.#findStation(stationId), scannedAt });
    }
    const bindable = checkpoint === undefined && boothId === undefined && this.canBindStations;
    return new ScanResult(bindable ? 'bindStation' : 'operatorTag',
      new GameMessage(bindable ? 'scan.bindStation' : 'operatorTagInfo'), { uid, scannedAt });
  }

  #markBoothProgress(progress: BoothProgress, booth: Booth) {
    if (booth.hasTask ? booth.completed : booth.visited) return true;
    if (!booth.visited) progress.boothVisited.push(booth.id);
    if (!booth.hasTask) return false;
    progress.boothCompleted.push(booth.id);
    const total = progress.hintRemainder + 1;
    const threshold = this.parameters.hintThreshold;
    progress.hintCredits += Math.trunc(total / threshold);
    progress.hintRemainder = total % threshold;
    return false;
  }

  #boothReceiptMessage(booth: Booth, repeated: boolean) {
    return new GameMessage(!booth.hasTask ? 'boothVisitRecorded' : repeated ? 'boothAlreadyComplete' : 'boothTaskComplete');
  }

  /** Recipient-side operation used inside the API's multi-account transaction. */
  completeBoothTask(id: string, at = this.now) {
    return this.#change(() => {
      this.#active();
      const booth = this.#requireBooth(id);
      const repeated = this.#markBoothProgress(this.#s, booth);
      if (!repeated) {
        this.#log(booth.hasTask ? 'booth.complete' : 'booth.visit',
          booth.hasTask ? 'Recipient booth task completed' : 'Recipient booth visit recorded', { at, args: { boothId: id } });
      }
      const updated = this.#booth(id)!;
      return { booth: updated, repeated, message: this.#boothReceiptMessage(updated, repeated) };
    });
  }

  #findStation(id: string) {
    if (this.#currentStations != null) {
      const station = this.#currentStations()[id];
      if (station == null) throw new GameArgumentError(new GameMessage('stationNotFound'));
      return stationFromWire(station);
    }
    const station = this.stations.find(s => s.id === id);
    if (!station) throw new GameArgumentError(new GameMessage('stationNotFound'));
    return station;
  }

  #refreshPostcard() {
    if (this.postcardUnlocked || Object.keys(this.#s.checkpoints).length < this.parameters.postcardThreshold) return false;
    this.#s.postcardUnlocked = true;
    return true;
  }

  #scanNew(uid: string, scanId: string, scannedAt: Date) {
    const fields = { uid, scannedAt };
    if (uid === this.badgeUid || (uid === selfUid && this.badgeUid == null)) {
      this.#log('scan.self', `scanId=${scanId} UID=${uid}`, { at: scannedAt });
      return new ScanResult('self', new GameMessage('scan.self'), { ...fields, player: this.me });
    }
    const player = this.demoPlayers.find(p => p.id === uid);
    if (player != null) {
      this.#scannedPlayers.add(player.id);
      this.#log('scan.player', `scanId=${scanId} UID=${uid} ${player.name}`, { at: scannedAt });
      const card = Object.hasOwn(this.#s.friends, player.id) ? player : new PlayerCard({ ...player, contact: '' });
      return new ScanResult('player', new GameMessage('scan.player'), { ...fields, player: card });
    }
    const target = this.#boundTagTarget(uid);
    const number = checkpointByUid.get(uid) ?? checkpointNumberForTarget(target);
    if (number != null) {
      this.#requireCheckpoint(number);
      const collectedCount = Object.keys(this.#s.checkpoints).length;
      if (this.phase !== EventPhase.active) {
        this.#log('scan.checkpoint.closed', `scanId=${scanId} UID=${uid}`, { at: scannedAt, args: { number } });
        return new ScanResult('checkpoint', new GameMessage(this.phase === EventPhase.before ? 'eventBefore' : 'eventEnded'), {
          ...fields, checkpoint: { number, result: 'not_open', collectedCount, rewardCards: [], postcardUnlocked: false },
        });
      }
      if (Object.hasOwn(this.#s.checkpoints, number)) {
        this.#log('scan.checkpoint.repeat', `scanId=${scanId} UID=${uid} 打卡小石${number}再次掃描，無獎勵`,
          { at: scannedAt, args: { number } });
        return new ScanResult('checkpoint', new GameMessage('checkpointRepeat', { number }), {
          ...fields, checkpoint: { number, result: 'already_collected', collectedCount, rewardCards: [], postcardUnlocked: false },
        });
      }
      this.#s.checkpoints[number] = stamp(scannedAt);
      const card = cardIndex(this.#draw());
      this.#s.hand[card]++;
      this.#log('scan.checkpoint', `scanId=${scanId} UID=${uid} 打卡小石${number}＋${cardNames[card]}1張`,
        { at: scannedAt, args: { number, scanId, source: 'checkpoint', card, cardDelta: 1 } });
      return new ScanResult('checkpoint', new GameMessage('checkpointFound', { number, card }), {
        ...fields, checkpoint: {
          number, result: 'collected', collectedCount: collectedCount + 1,
          rewardCards: [card], postcardUnlocked: this.#refreshPostcard(),
        },
      });
    }
    const boothNumber = boothByUid.get(uid);
    const boothId = boothNumber != null ? `booth-${boothNumber}` : target?.startsWith('booth-') ? target : undefined;
    if (boothId != null) {
      this.#active();
      const booth = this.#requireBooth(boothId);
      if (!booth.visited) this.#s.boothVisited.push(boothId);
      this.#log('scan.booth', `scanId=${scanId} UID=${uid} ${boothId}`,
        { at: scannedAt, args: { boothId } });
      return new ScanResult('booth', new GameMessage('boothVisitRecorded'), { ...fields, booth: this.#booth(boothId) });
    }
    const stationId = (this.#currentStations == null ? stationByUid.get(uid) : undefined) ?? target;
    if (stationId != null) {
      const station = this.#findStation(stationId);
      const claimed = this.#s.stationClaims[stationId] ?? 0;
      let message: GameMessage;
      let result: StationClaim['result'];
      if (this.phase !== EventPhase.active || !station.isOpenAt(scannedAt) || station.remaining == null) {
        result = 'closed';
        message = new GameMessage('stationClosed');
      } else if (claimed >= station.limit) {
        result = 'limit_reached';
        message = new GameMessage('stationLimit');
      } else if (station.remaining < station.packs) {
        result = 'sold_out';
        message = new GameMessage('stationEmpty');
      } else {
        this.#s.stationClaims[stationId] = claimed + 1;
        if (!this.#currentStations) this.#s.stationStock[stationId] = station.remaining - station.packs;
        this.#s.packs += station.packs;
        result = 'claimed';
        message = new GameMessage('stationPacks', { count: station.packs });
      }
      const awarded = result === 'claimed';
      const packs = awarded ? station.packs : 0;
      this.#log('scan.station', `scanId=${scanId} UID=${uid} ${stationId}：${message.code}；未開卡包${this.packs}`,
        { at: scannedAt, args: { scanId, station: stationId, awarded, amount: packs, source: 'station', packDelta: packs } });
      return new ScanResult('station', message, { ...fields, openPacks: awarded,
        station: { result, packs, claimsLeft: Math.max(0, station.limit - claimed - Number(awarded)) },
      });
    }
    this.#log('scan.unknown', `scanId=${scanId} UID=${uid} 無法辨識`, { at: scannedAt });
    return new ScanResult('unknown', new GameMessage('scan.unknown'), fields);
  }

  get attendeeScans(): Readonly<Record<string, AttendeeScanEvidence>> {
    return Object.freeze({ ...this.#s.attendeeScans });
  }
  attendeeScan(peer: string): Readonly<AttendeeScanEvidence> | undefined { return this.#s.attendeeScans?.[peer]; }

  /** The gateway records a valid new peer scan before reconciling reciprocal consent. */
  recordAttendeeScan(peer: string, normalized: string, at: Date, revision: number) {
    return this.#change(() => {
      const scans = this.#s.attendeeScans ??= Object.create(null);
      scans[peer] = { uid: normalized, at: at.getTime(), revision };
    });
  }

  recordAttendeeFriendRequest(peer: string, at: Date) {
    return this.#change(() => this.#log('friend.request', `${peer}：等待對方回掃`, { at, args: { playerId: peer } }));
  }

  recordAttendeeBattleEvent(event: 'invite' | 'accept' | 'cancel', battleId: string, peer: string, at: Date) {
    return this.#change(() => this.#log(`battle.${event}`, battleId, { at, args: { battleId, opponentId: peer } }));
  }

  /** Server only: both seats update inside the same persistence transaction. */
  addAttendeeFriend(peer: string, at: Date) {
    return this.#change(() => this.#addFriend(peer, 'scan', at));
  }

  applyAttendeeRound(resolved: Battle, consumed: HandCard, at: Date) {
    return this.#change(() => {
      const index = cardIndex(consumed);
      if (this.#s.hand[index] < 1) throw new GameStateError(new GameMessage('cardUnavailable'));
      this.#s.hand[index]--;
      const round = resolved.rounds.at(-1)!;
      this.#log('battle.round', `${resolved.id} 回合${resolved.rounds.length}：${cardNames[index]}；結果${round.outcome}`, {
        at, args: { battleId: resolved.id, opponentId: resolved.opponent.id, round: resolved.rounds.length, source: 'battle',
          card: index, cardDelta: -1, shown: cardIndex(round.mine), automatic: round.automatic, outcome: round.outcome },
      });
      if (resolved.finished) {
        this.#s.battle = battleJson(resolved);
        this.#settle(resolved, at);
      }
    });
  }

  consumeAttendeePeek(battleId: string) {
    return this.#change(() => {
      if (this.peekCards < 1) throw new GameStateError(new GameMessage('peekEmpty'));
      this.#s.peek--;
      this.#log('battle.peek', `${battleId} 消耗透視卡1張`, { args: { battleId, source: 'battle', peekDelta: -1 } });
    });
  }

  requestFriend(playerId: string) {
    return this.#change(() => {
      this.#active();
      this.#findPlayer(playerId);
      if (!this.#scannedPlayers.has(playerId)) throw new GameStateError(new GameMessage('scanFirst'));
      if (this.hasFriend(playerId)) return;
      this.#friendRequests.set(playerId, addSeconds(this.now, this.inviteSeconds));
      this.#log('friend.request', `${playerId}：等待對方回掃；不發獎勵`);
    });
  }

  simulateReciprocalScan(playerId: string) {
    return this.#change(() => {
      this.#active();
      this.#advanceExpired();
      const p = this.#findPlayer(playerId);
      const current = this.battle;
      if (current != null && !current.finished && !current.accepted && current.opponent.id === playerId) {
        const opponentHand = this.#s.opponentHands[playerId];
        if (totalCards(opponentHand) < 3) throw new GameStateError(new GameMessage('opponentCardsLow'));
        this.#s.battle = battleJson(new Battle({
          id: current.id, opponent: p, deadline: addSeconds(this.now, this.roundSeconds), accepted: true, opponentHand,
        }));
        this.#log('battle.accept', `${current.id} ${playerId} 模擬對手已回掃`);
        return;
      }
      const deadline = this.#friendRequests.get(playerId);
      if (deadline == null || !isBefore(this.now, deadline)) throw new GameStateError(new GameMessage('friendRequestExpired'));
      this.#friendRequests.delete(playerId);
      this.#addFriend(playerId, 'scan', this.now);
    });
  }

  #addFriend(id: string, method: FriendMethod, at: Date) {
    if (this.hasFriend(id)) return null;
    this.#s.friends[id] = method;
    const established = this.#s.friendEstablishedAt ??= Object.create(null);
    established[id] = stamp(at);
    this.#log('friend.add', `${id} 好友成立；好友本身不發金幣`, { at, args: { playerId: id, method } });
    return this.#recomputeMissions(at);
  }

  #recomputeMissions(at: Date) {
    const completed: CompletedBattleMission[] = [];
    if (this.phase !== EventPhase.active) return completed;
    const { missionTarget: target, missionCoins: coins } = this.parameters;
    const formal = this.friends;
    for (const mission of this.#s.missions) {
      if (mission.completedAt != null) continue;
      const contributors: string[] = [];
      for (const player of formal) {
        if (player.tags.includes(mission.tag)) {
          contributors.push(player.id);
          if (contributors.length === target) break;
        }
      }
      if (contributors.length < target) continue;
      mission.completedAt = stamp(at);
      mission.target = target;
      mission.rewardCoins = coins;
      mission.contributors = contributors;
      this.#log('mission.complete', `Hashtag #${mission.tag} ${target}位正式好友；任務＋${coins}金幣`,
        { coins, at, args: { source: 'mission', tag: mission.tag, category: mission.category, own: mission.own, target, contributors } });
      completed.push({ tag: mission.tag, coins });
    }
    return completed;
  }

  battleBlocked(opponent: PlayerCard) {
    if (this.phase !== EventPhase.active) return new GameMessage(this.phase === EventPhase.before ? 'eventBefore' : 'eventEnded');
    if (!this.battlesOpen) return new GameMessage('battlesClosed');
    if (!this.checkedIn) return new GameMessage('checkInRequired');
    if (!this.#s.players.some(p => p.id === opponent.id) &&
        !(this.#s.players.length === 0 && this.role !== AccountRole.user && attendeeByUid.has(opponent.id))) {
      return new GameMessage('playerNotFound');
    }
    if (this.#s.battle?.finished === false) return new GameMessage('battleBusy');
    const cooldown = this.cooldownUntil;
    if (cooldown != null && isBefore(this.now, cooldown)) return new GameMessage('battleCooldown');
    if (totalCards(this.#s.hand) < 3) return new GameMessage('cardsLow');
    if (totalCards(this.#s.opponentHands[opponent.id]) < 3) return new GameMessage('opponentCardsLow');
    return null;
  }

  inviteBattle(playerId: string) {
    return this.#change(() => {
      this.#advanceExpired();
      const p = this.#findPlayer(playerId);
      const blocked = this.battleBlocked(p);
      if (blocked != null) throw new GameStateError(blocked);
      if (!this.#scannedPlayers.has(playerId)) throw new GameStateError(new GameMessage('scanFirst'));
      const id = `mock-battle-${++this.#s.sequence}`;
      this.#s.battle = battleJson(new Battle({
        id, opponent: p, deadline: addSeconds(this.now, this.inviteSeconds), opponentHand: this.#s.opponentHands[p.id],
      }));
      this.#log('battle.invite', `${id} ${playerId}：等待對方回掃`);
    });
  }

  cancelBattle() {
    return this.#change(() => {
      const b = this.#s.battle;
      if (b == null || b.finished) {
        this.#s.battle = null;
        return;
      }
      if (b.accepted) throw new GameStateError(new GameMessage('battleCannotCancel'));
      this.#s.battle = null;
      this.#log('battle.cancel', `${b.id} 取消邀請，未消耗卡牌`);
    });
  }

  playCard(card: HandCard, { asCard }: { asCard?: HandCard | null } = {}) {
    return this.#change(() => {
      this.#active();
      const before = this.battle;
      if (before == null || !before.accepted || before.finished) throw new GameStateError(new GameMessage('noBattle'));
      if (!isBefore(this.now, before.deadline)) {
        this.#advanceExpired();
        return; // A late tap cannot play into the following round.
      }
      if (this.#s.hand[cardIndex(card)] < 1) throw new GameStateError(new GameMessage('cardUnavailable'));
      if (card === HandCard.wild && (asCard == null || asCard === HandCard.wild)) {
        throw new GameArgumentError(new GameMessage('wildChoiceRequired'));
      }
      if (card !== HandCard.wild && asCard != null) throw new GameArgumentError(new GameMessage('normalCardFixed'));
      this.#resolveRound(before, card, card === HandCard.wild ? asCard! : card, false, this.now);
    });
  }

  #randomCard(cards: readonly number[]): HandCard {
    const normalCount = cards[0] + cards[1] + cards[2];
    if (normalCount === 0) {
      if (cards[3] === 0) throw new GameStateError(new GameMessage('battleCardsEmpty'));
      return HandCard.wild;
    }
    let choice = this.#random.nextInt(normalCount);
    for (let i = 0; i < 3; i++) {
      if (choice < cards[i]) return handCards[i];
      choice -= cards[i];
    }
    throw new GameStateError(new GameMessage('invalidCardCount'));
  }

  static roundOutcome(mine: HandCard, other: HandCard): number {
    if (mine === other) return 0;
    return (cardIndex(mine) - cardIndex(other) + 3) % 3 === 1 ? 1 : -1;
  }

  #resolveRound(b: Battle, consumed: HandCard, effective: HandCard, automatic: boolean, at: Date) {
    const mine = this.#s.hand;
    const mineIndex = cardIndex(consumed);
    mine[mineIndex]--;
    const other = [...b.opponentHand];
    const otherConsumed = this.#randomCard(other);
    const otherIndex = cardIndex(otherConsumed);
    other[otherIndex]--;
    const otherEffective = otherConsumed === HandCard.wild ? handCards[this.#random.nextInt(3)] : otherConsumed;
    const outcome = GameEngine.roundOutcome(effective, otherEffective);
    const rounds = [...b.rounds, new RoundResult(effective, otherEffective, outcome, {
      automatic, wild: consumed === HandCard.wild, opponentAutomatic: true, opponentWild: otherConsumed === HandCard.wild,
    })];
    this.#s.opponentHands[b.opponent.id] = other;
    const finished = rounds.length >= 3 || b.wins + Number(outcome > 0) >= 2 || b.losses + Number(outcome < 0) >= 2;
    const next = new Battle({
      id: b.id, opponent: b.opponent, deadline: finished ? at : addSeconds(at, this.roundSeconds), accepted: true,
      rounds, finished, peekUsed: b.peekUsed, opponentHand: other,
    });
    this.#s.battle = battleJson(next);
    const choice = consumed === HandCard.wild ? `→${cardNames[cardIndex(effective)]}` : '';
    this.#log('battle.round',
      `${b.id} 回合${rounds.length}：${automatic ? '逾時代出' : '手動'} ${cardNames[mineIndex]}${choice}；` +
      `模擬對手${cardNames[otherIndex]}；結果${outcome}；雙方各消耗1張；剩餘手牌${displayHand(mine)}／${displayHand(other)}`,
      { at, args: { source: 'battle', battleId: b.id, opponentId: b.opponent.id, round: rounds.length,
        card: mineIndex, cardDelta: -1, shown: cardIndex(effective), automatic, outcome } });
    if (finished) this.#settle(next, at);
  }

  #settle(b: Battle, at: Date) {
    const parameters = this.parameters;
    const result = b.result;
    const points = result > 0 ? 3 : result === 0 ? 1 : 0;
    const coins = result > 0 ? parameters.battleWinCoins : result === 0 ? parameters.battleDrawCoins : parameters.battleLossCoins;
    const card = result >= 0 ? cardIndex(this.#draw()) : null;
    if (card != null) this.#s.hand[card]++;
    this.#s.points += points;
    this.#s.cooldown = stamp(addSeconds(at, parameters.battleCooldownSeconds));
    this.#log('battle.settle',
      `${b.id} 對手${b.opponent.id} 結果${result}；積分＋${points}；` +
      `${card == null ? '無抽牌' : `抽牌＋${cardNames[card]}1張`}；冷卻至${this.#s.cooldown}`,
      { coins, at, args: { battleId: b.id, opponentId: b.opponent.id, source: 'battle', points, result, card, cardDelta: Number(card != null) } });
    const completedMissions = this.#addFriend(b.opponent.id, 'battle', at);
    this.#s.history.push({ battle: battleJson(b), at: stamp(at), points, coins, reward: card,
      newFriend: completedMissions != null, completedMissions: completedMissions ?? [] });
    this.#advanceHint(at);
  }

  usePeek() {
    return this.#change(() => {
      this.#active();
      const b = this.battle;
      if (b == null || b.finished || !b.accepted) throw new GameStateError(new GameMessage('peekTiming'));
      if (!isBefore(this.now, b.deadline)) {
        this.#advanceExpired();
        return;
      }
      if (b.peekUsed) throw new GameStateError(new GameMessage('peekUsed'));
      if (this.peekCards < 1) throw new GameStateError(new GameMessage('peekEmpty'));
      this.#s.peek--;
      this.#s.battle!.peekUsed = true;
      this.#log('battle.peek', `${b.id} 消耗透視卡1張；模擬對手收到使用通知；目前手牌${displayHand(b.opponentHand)}；倒數不暫停`,
        { args: { battleId: b.id, source: 'battle', peekDelta: -1 } });
    });
  }

  #advanceExpired() {
    for (const [id, deadline] of this.#friendRequests) {
      if (!isBefore(this.now, deadline)) this.#friendRequests.delete(id);
    }
    for (let b = this.battle; b != null && !b.finished && !isBefore(this.now, b.deadline); b = this.battle) {
      if (!b.accepted) {
        this.#s.battle = null;
        this.#log('battle.invite.expired', `${b.id} 未回掃，取消且不消耗`, { at: b.deadline });
        return;
      }
      const selected = this.#randomCard(this.#s.hand);
      const effective = selected === HandCard.wild ? handCards[this.#random.nextInt(3)] : selected;
      this.#resolveRound(b, selected, effective, true, b.deadline);
    }
  }

  async tick() {
    await this.initialize();
    const current = this.battle;
    if (current != null && !current.finished && !isBefore(this.now, current.deadline)) {
      await this.#change(() => this.#advanceExpired());
    } else {
      for (const [id, deadline] of this.#friendRequests) {
        if (!isBefore(this.now, deadline)) this.#friendRequests.delete(id);
      }
    }
  }

  #draw(): HandCard {
    let bag = this.#s.bag;
    if (!bag.length) {
      bag = [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2];
      for (let length = bag.length; length > 1; length--) {
        const picked = this.#random.nextInt(length);
        const last = length - 1;
        [bag[picked], bag[last]] = [bag[last], bag[picked]];
      }
      this.#s.bag = bag;
    }
    return handCards[bag.pop()!];
  }

  openPacks({ requestId, all = false }: { requestId: string; all?: boolean }) {
    return this.#change(() => {
      if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 160) {
        throw new GameArgumentError(new GameMessage('packOpenIdRequired'));
      }
      const receipts = this.#s.packOpens ??= Object.create(null) as NonNullable<GameState['packOpens']>;
      const prior = receipts[requestId];
      if (prior != null) {
        if (prior.all !== all) throw new GameStateError(new GameMessage('packOpenIdConflict'));
        return Object.freeze(prior.cards.map(i => handCards[i]));
      }
      this.#active();
      if (this.packs < 1) throw new GameStateError(new GameMessage('packsEmpty'));
      const count = all ? this.packs : 1;
      const cards: HandCard[] = [];
      const indices: number[] = [];
      const cardDeltas = [0, 0, 0, 0];
      for (let i = 0; i < count * 3; i++) {
        const card = this.#draw();
        cards.push(card);
        const index = cardIndex(card);
        indices.push(index);
        cardDeltas[index]++;
        this.#s.hand[index]++;
      }
      this.#s.packs -= count;
      receipts[requestId] = { all, cards: indices };
      this.#log('pack.open',
        `開啟${count}包；抽出${cards.map(c => cardNames[cardIndex(c)]).join('、')}；剩餘卡包${this.packs}；手牌${displayHand(this.#s.hand)}`,
        { args: { requestId, count, source: 'pack', packDelta: -count, cardDeltas } });
      return Object.freeze(cards);
    });
  }

  buyEgg({ series }: { series?: number | null } = {}) {
    return this.#change(() => {
      this.#active();
      if (!this.shopOpen) throw new GameStateError(new GameMessage('shopClosed'));
      if (series != null && (!Number.isInteger(series) || series < 0 || series >= 6)) throw new GameArgumentError(new GameMessage('invalidSeries'));
      const price = series == null ? this.randomEggPrice : this.seriesEggPrice;
      const available = this.#availablePlanets(series ?? null);
      if (!available.length) throw new GameStateError(new GameMessage(series == null ? 'allPlanetsOwned' : 'seriesOwned'));
      if (this.coins < price) throw new GameStateError(new GameMessage('coinsShort', { amount: price - this.coins }));
      const at = this.now;
      const hatch = this.#unlockPlanet(available[this.#random.nextInt(available.length)], at);
      this.#log('egg.buy', `${series == null ? '隨機蛋' : `${seriesNames[series]}星球蛋`} 解鎖星球${hatch.planet}；花費${price}`,
        { coins: -price, at, args: { source: 'egg', planet: hatch.planet, series: series ?? null } });
      return hatch;
    });
  }

  #availablePlanets(series: number | null) {
    const owned = this.#s.planets;
    const first = series == null ? 0 : series * 7;
    const end = series == null ? 42 : first + 7;
    const available: number[] = [];
    for (let i = first; i < end; i++) {
      if (!Object.hasOwn(owned, i)) available.push(i);
    }
    return available;
  }

  #unlockPlanet(planet: number, at = this.now) {
    this.#s.planets[planet] = stamp(at);
    const group = Math.trunc(planet / 7);
    let completed = this.phase !== EventPhase.ended && !this.#s.seriesRewards.includes(group);
    for (let i = group * 7; completed && i < (group + 1) * 7; i++) completed = Object.hasOwn(this.#s.planets, i);
    if (completed) {
      this.#s.seriesRewards.push(group);
      const { seriesWildCards: wild, seriesPeekCards: peek } = this.parameters;
      this.#s.hand[cardIndex(HandCard.wild)] += wild;
      this.#s.peek += peek;
      this.#s.packs++;
      this.#log('series.complete', `${seriesNames[group]}7色集滿；萬用卡＋${wild}、透視卡＋${peek}、卡包＋1、名片樣式${group}解鎖`,
        { at, args: { source: 'series', series: group, card: cardIndex(HandCard.wild), cardDelta: wild, peekDelta: peek, packDelta: 1 } });
      return new HatchResult(planet, true, wild, peek, 1);
    }
    return new HatchResult(planet, false);
  }

  selectAppearance(planet: number | null, style: number) {
    return this.#change(() => {
      if (planet != null && !Object.hasOwn(this.#s.planets, planet)) throw new GameStateError(new GameMessage('planetLocked'));
      if (!Number.isInteger(style) || style < -1 || style >= 6 || (style >= 0 && !this.#s.seriesRewards.includes(style))) {
        throw new GameStateError(new GameMessage('styleLocked'));
      }
      this.#s.planet = planet;
      this.#s.style = style;
      this.#log('appearance.edit', `代表星球${planet ?? '基本卡面'}；名片樣式${style}`);
    });
  }

  #advanceHint(at?: Date) {
    const total = this.hintRemainder + 1;
    const threshold = this.parameters.hintThreshold;
    this.#s.hintCredits += Math.trunc(total / threshold);
    this.#s.hintRemainder = total % threshold;
    if (total >= threshold) this.#log('hint.earn', `累積${threshold}次對戰／攤位任務，提示＋1；剩餘${this.hintCredits}`, { at });
  }

  redeemHint() {
    return this.#change(() => {
      this.#active();
      if (this.hintCredits < 1) {
        throw new GameStateError(new GameMessage('hintsEmpty', { count: this.parameters.hintThreshold }));
      }
      const available = this.checkpoints.filter(p => p.collectedAt == null && p.hint == null);
      if (!available.length) throw new GameStateError(new GameMessage('hintsExhausted'));
      const { number, area } = available[this.#random.nextInt(available.length)];
      const hint = new GameMessage('checkpointHint', { number, area });
      this.#s.hints[number] = hint.toJson();
      this.#s.hintCredits--;
      this.#log('hint.redeem', `${hint.code} {number: ${number}, area: ${area}}；提示－1`, { args: hint.args });
      return hint;
    });
  }

  ranking(metric: string) {
    let mine: number;
    let fixtureScore: (index: number) => number;
    switch (metric) {
      case 'points': mine = this.points; fixtureScore = i => (i * 7 + 3) % 46; break;
      case 'friends': mine = this.friends.length; fixtureScore = i => (i * 3) % 19; break;
      case 'planets': mine = Object.keys(this.#s.planets).length; fixtureScore = i => (i * 5) % 43; break;
      case 'checkpoints': mine = Object.keys(this.#s.checkpoints).length; fixtureScore = i => (i * 4) % 43; break;
      case 'missions': mine = this.#s.missions.filter(m => m.completedAt != null).length; fixtureScore = i => i % 7; break;
      default: throw new GameArgumentError(new GameMessage('unknownRanking', { metric }));
    }
    // Fixture standings are synthetic, never remote live data.
    const entries = this.demoPlayers.map((p, i) => new RankEntry(p, fixtureScore(i)));
    entries.push(new RankEntry(this.me, mine));
    entries.sort((a, b) => b.value - a.value || (a.player.id < b.player.id ? -1 : a.player.id > b.player.id ? 1 : 0));
    return Object.freeze(entries);
  }

  bindStation(uid: string, stationId: string, at = this.now) {
    return this.#change(() => {
      if (this.role !== AccountRole.staff) throw new GameStateError(new GameMessage('staffRequired'));
      if (!this.canBindStations) throw new GameStateError(new GameMessage('stationBinderRequired'));
      const normalized = GameEngine.normalizeUid(uid);
      if (this.#findStation(stationId).remaining == null) throw new GameStateError(new GameMessage('stationClosed'));
      if (normalized === selfUid || normalized === this.badgeUid || attendeeByUid.has(normalized) ||
          checkpointByUid.has(normalized) || boothByUid.has(normalized) || stationByUid.has(normalized) ||
          this.#bindingConflicts.has(normalized) || Object.hasOwn(this.#globalBindings ?? this.#s.bindings, normalized)) {
        throw new GameStateError(new GameMessage('uidReserved'));
      }
      if (!this.#globalBindings) this.#s.bindings[normalized] = stationId;
      this.#log('station.bind', `工作人員把${normalized}綁定${stationId}`,
        { at, args: { station: stationId, uid: normalized, binderId: this.playerId } });
    });
  }

  /** Corrects one player's inventory without rewriting earned history. */
  adjustInventory({ resource, delta, expected, reason }: { resource: string; delta: number; expected: number; reason: string }) {
    return this.#change(() => {
      const field = resource === 'peekCards' ? 'peek' :
        resource === 'coins' || resource === 'points' || resource === 'packs' || resource === 'hintCredits' ? resource : null;
      const card = Object.hasOwn(HandCard, resource) ? cardIndex(resource as HandCard) : null;
      const planet = resource.startsWith('planet:') ? Number(resource.slice(7)) : NaN;
      const isPlanet = Number.isInteger(planet) && planet >= 0 && planet < 42 && resource === `planet:${planet}`;
      if ((field == null && card == null && !isPlanet) || !Number.isInteger(delta) || delta === 0 || (isPlanet && Math.abs(delta) !== 1)) {
        throw new GameArgumentError(new GameMessage('invalidInventoryAdjustment'));
      }
      const current = field != null ? this.#s[field] : card != null ? this.#s.hand[card] : Number(Object.hasOwn(this.#s.planets, planet));
      if (current !== expected) throw new GameStateError(new GameMessage('inventoryChanged'));
      if (delta < -current) throw new GameStateError(new GameMessage('inventoryInsufficient'));
      if (delta > (isPlanet ? 1 : Number.MAX_SAFE_INTEGER) - current) throw new GameStateError(new GameMessage('inventoryLimit'));
      if (card != null) {
        if (delta < 0 && this.battle?.finished === false) throw new GameStateError(new GameMessage('inventoryBattleActive'));
        this.#s.hand[card] = current + delta;
      } else if (isPlanet) {
        if (delta > 0) {
          this.#unlockPlanet(planet);
        } else {
          delete this.#s.planets[planet];
          if (this.#s.planet === planet) this.#s.planet = null;
        }
      } else if (field != null && field !== 'coins') {
        this.#s[field] = current + delta;
      }
      this.#log('admin.inventory', `${resource}：${current} → ${current + delta}；${reason}`,
        { coins: resource === 'coins' ? delta : 0, args: {
          source: 'compensation', resource, delta, reason,
          ...(isPlanet ? { planet } : {}),
          ...(card == null ? {} : { card, cardDelta: delta }),
          ...(resource === 'packs' ? { packDelta: delta } : {}),
          ...(resource === 'peekCards' ? { peekDelta: delta } : {}),
        } });
    });
  }

  /** Local capability only, absent from the remote action allowlist. */
  grantLocalResources({ resource, amount }: { resource: string; amount: number }) {
    return this.#change(() => {
      if (!Number.isInteger(amount) || amount <= 0 || (resource !== 'coins' && resource !== 'packs')) {
        throw new GameArgumentError(new GameMessage('invalidGrant'));
      }
      const current = resource === 'coins' ? this.coins : this.packs;
      // The storage protocol uses JSON numbers, which must stay exactly representable in Node.
      if (amount > Number.MAX_SAFE_INTEGER - current) throw new GameArgumentError(new GameMessage('grantTooLarge'));
      if (resource === 'packs') this.#s.packs += amount;
      this.#log(`cheat.${resource}`, `Local grant: ${amount} ${resource}`, { coins: resource === 'coins' ? amount : 0,
        args: { source: 'local', amount, ...(resource === 'packs' ? { packDelta: amount } : {}) } });
    });
  }

  setMockPhase(value: EventPhase, at = this.now) {
    return this.#change(() => {
      if (this.phase === value) return;
      this.#advanceExpired();
      if (value !== EventPhase.active) {
        this.#friendRequests.clear();
        if (this.battle?.accepted === false) this.#s.battle = null;
      }
      if (value === EventPhase.ended) {
        for (let battle = this.battle; battle != null && !battle.finished; battle = this.battle) {
          const selected = this.#randomCard(this.#s.hand);
          const effective = selected === HandCard.wild ? handCards[this.#random.nextInt(3)] : selected;
          this.#resolveRound(battle, selected, effective, true, at);
        }
        this.#freezeMissionProgress();
      } else {
        delete this.#s.closedMissions;
      }
      this.#s.phase = eventPhases.indexOf(value);
      if (value === EventPhase.active) {
        this.#checkInIfReady();
        if (this.checkedIn) this.#unlockEarly(at);
        this.#recomputeMissions(at);
        this.#refreshPostcard();
      }
      this.#log('mock.phase', `本機模擬年會階段：${value}`, { at });
    });
  }

  freezeMissions() { return this.#change(() => this.#freezeMissionProgress()); }

  #freezeMissionProgress() { this.#s.closedMissions ??= this.missions.map(missionToWire); }

  configureRole(role: AccountRole, { boothId }: { boothId?: string | null } = {}) {
    return this.#change(() => {
      if (role === AccountRole.booth && (boothId == null || this.#booth(boothId) == null)) {
        throw new GameArgumentError(new GameMessage('boothAssignmentRequired'));
      }
      this.#s.role = role;
      this.#s.boothId = role === AccountRole.booth ? boothId! : null;
      this.#log('admin.role', 'Account role assigned', { args: { role, boothId: this.#s.boothId } });
    });
  }

  grantReward({ kind, key, amount, message, at, reason }: {
    kind: 'agenda' | 'remote'; key: string; amount: number; message: string; at: Date; reason?: string;
  }) {
    return this.#change(() => {
      const noticeId = `${kind}:${key}`;
      (this.#s.rewardNotices ??= []).push({ id: noticeId, kind, amount, message, createdAt: stamp(at) });
      this.#s.packs += amount;
      const origin = kind === 'agenda' ? { slot: key } : { deliveryId: key, reason };
      this.#log(`reward.${kind}`, `${noticeId}：＋${amount}包；未開卡包${this.packs}`, {
        at, args: { source: kind, noticeId, amount, packDelta: amount, ...origin },
      });
    });
  }

  ackRewardNotice(id: string) {
    return this.#change(() => {
      const notices = this.#s.rewardNotices;
      const index = notices?.findIndex(notice => notice.id === id) ?? -1;
      if (index !== -1) notices!.splice(index, 1);
    });
  }

  simulateBoothCompletion(id: string) {
    return this.completeBoothTask(id);
  }

  simulatePhotoReward() {
    return this.#change(() => {
      this.#active();
      if (this.#s.photo) return;
      this.#s.photo = true;
      this.#s.packs++;
      this.#log('mock.photo', `模擬 Avatar chef 合照獎勵＋1包（每人一次）；未開卡包${this.packs}`,
        { args: { source: 'photo', packDelta: 1 } });
    });
  }
}
