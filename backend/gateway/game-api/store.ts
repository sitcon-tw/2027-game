import type { BoothConfig, EventControls, EventPhase, GameStorage, StationWire } from '../game/engine.ts';
import type { BadgeBindingEvidence, GameState } from '../game/state.ts';
import type { Closeout } from './closeout.ts';
import type { AgendaSlot, RemoteDelivery } from './grants.ts';
import type { RoleLabel } from './player-admin.ts';

export interface Persistence {
  load(): Promise<string>;
  save(document: string): Promise<void>;
  ensureAvailable(): void | Promise<void>;
  checkHealth?(): Promise<void>;
}

export class StorageUnavailable extends Error {}

type Index<T> = Record<string, T>;
export type RegistryStatus = 'active' | 'disabled' | 'removed';
export type Account = {
  credentialHash: string; status: RegistryStatus; sessionId?: string;
  canBindStations?: boolean; roleLabels?: readonly RoleLabel[];
};
export type BattlePick = [card: number, shown: number, automatic: boolean];
export type ReciprocalBadges = { senderBadge: BadgeBindingEvidence; recipientBadge: BadgeBindingEvidence };
export type FriendScanOffer = ReciprocalBadges & { deadline: number };
export type BattleRound = [BattlePick, BattlePick, outcome: number];
export type BattleRoom = {
  id: string;
  a: string;
  b: string;
  deadline: number;
  accepted?: boolean;
  waitingReady?: boolean;
  // Only needed when decoding previously accepted v2 rooms.
  readyA?: boolean;
  readyB?: boolean;
  badges?: ReciprocalBadges;
  rounds?: BattleRound[];
  pickA?: BattlePick | null;
  pickB?: BattlePick | null;
  peekA?: readonly number[];
  peekB?: readonly number[];
};
type SessionIndexes = {
  accounts: Index<Account>;
  loginCredentials: Index<string>;
  nfcTags: Index<RegistryStatus>;
  incomingFriendScans: Index<Index<FriendScanOffer>>;
  outgoingFriendScans: Index<Index<FriendScanOffer>>;
  attendeeBattleSeats: Index<string>;
  attendeeBattles: Index<BattleRoom>;
};
export type PlayerState = GameState;
type AuditEntry = {
  at: string;
  actor: string;
  action: string;
  playerId: unknown;
  detail: string;
};
export type ScanAttempt = { at: string; playerId: string; uid: string; throttled: boolean };
type Document = Partial<SessionIndexes> & {
  version: 2;
  players: Index<PlayerState>;
  audit: AuditEntry[];
  phase: EventPhase;
  eventStartedAt?: string;
  parameters: Index<number>;
  eventControls?: EventControls;
  closeout?: Closeout;
  playerActivity?: Index<{ lastActionAt?: string; lastAppAt?: string }>;
  scanAttempts?: ScanAttempt[];
  agendaSlots?: AgendaSlot[];
  remoteDeliveries?: RemoteDelivery[];
  legacyGrantIds?: { agenda: string[]; remote: string[] };
  stations: Index<StationWire>;
  sharedStationInventory?: boolean;
  stationBinderAudit?: Index<{ playerId: string; at: string }>;
  incomingFriendOffers?: unknown;
  outgoingFriendOffers?: unknown;
  removedStations?: string[];
  checkpointConfigs?: Index<string | null>;
  // A null overlay hides a built-in booth without erasing player progress.
  booths?: Index<BoothConfig | null>;
  scanBindingRevisions?: Index<number>;
  bindings: Index<string>;
  bindingConflicts: string[];
};

function copyIndex<T>(index: Index<T>): Index<T> {
  return Object.assign(Object.create(null), index);
}

const emptyIndex = Object.freeze(Object.create(null));
const defaultEventControls: EventControls = Object.freeze({ battlesOpen: true, shopOpen: true });

async function storageOperation<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    throw new StorageUnavailable('Game state storage is unavailable', { cause });
  }
}

// A single document commits all players, global settings and audit atomically.
export class Store {
  #persistence: Persistence;
  #dirty = false;
  #transaction = false;
  rolledBackChanges = false;
  data!: Document;

  constructor(persistence: Persistence) {
    this.#persistence = persistence;
  }

  async load(): Promise<void> {
    const document = await storageOperation(() => this.#persistence.load());
    const data = JSON.parse(document) as Document;
    if (data?.version !== 2) throw new Error('Issued login requires a version-2 game database');
    data.bindings = copyIndex(data.bindings ?? emptyIndex);
    data.bindingConflicts ??= [];
    // Preserve legacy fixtures, promoting only unambiguous station bindings.
    for (const state of Object.values(data.players)) {
      for (const [uid, station] of Object.entries(state.bindings)) {
        if (Object.hasOwn(data.bindings, uid) && data.bindings[uid] !== station) {
          if (!data.bindingConflicts.includes(uid)) data.bindingConflicts.push(uid);
        } else {
          data.bindings[uid] = station;
        }
      }
    }
    this.data = data;
  }

  get eventControls() { return this.data.eventControls ?? defaultEventControls; }

  discardLegacyConsent(): void {
    // Old buttons could create pending consent without reciprocal scan evidence.
    const data = this.data;
    if (Object.hasOwn(data, 'incomingFriendOffers') || Object.hasOwn(data, 'outgoingFriendOffers')) {
      this.changed();
      delete data.incomingFriendOffers;
      delete data.outgoingFriendOffers;
    }
    const stale = Object.values(this.sessionMap('attendeeBattles')).filter(room => !room.accepted && room.badges == null);
    if (stale.length === 0) return;
    const rooms = this.editSessionMap('attendeeBattles');
    const seats = this.editSessionMap('attendeeBattleSeats');
    for (const room of stale) {
      delete rooms[room.id];
      if (seats[room.a] === room.id) delete seats[room.a];
      if (seats[room.b] === room.id) delete seats[room.b];
    }
  }

  async ensureAvailable(): Promise<void> {
    await storageOperation(() => this.#persistence.ensureAvailable());
  }

  async checkHealth(): Promise<void> {
    await storageOperation(() => this.#persistence.checkHealth
      ? this.#persistence.checkHealth()
      : this.#persistence.ensureAvailable());
  }

  sessionMap<K extends keyof SessionIndexes>(key: K): Readonly<SessionIndexes[K]> {
    return this.data[key] ?? emptyIndex;
  }

  // Session indexes are copied only on writes so unused indexes stay absent.
  editSessionMap<K extends keyof SessionIndexes>(key: K): SessionIndexes[K] {
    this.changed();
    const next = Object.assign(Object.create(null), this.data[key]) as SessionIndexes[K];
    const indexes: Partial<SessionIndexes> = this.data;
    indexes[key] = next;
    return next;
  }

  changed(): void {
    if (!this.#transaction) throw new Error('Persistence outside transaction');
    this.#dirty = true;
  }

  async transaction<T>(body: () => T | Promise<T>): Promise<T> {
    if (this.#transaction) throw new Error('Nested transaction');
    this.rolledBackChanges = false;
    await this.ensureAvailable();
    const previous = this.data;
    this.data = {
      ...previous,
      players: copyIndex(previous.players),
      audit: [...previous.audit],
      parameters: copyIndex(previous.parameters),
      stations: copyIndex(previous.stations),
      bindings: copyIndex(previous.bindings),
      bindingConflicts: [...previous.bindingConflicts],
    };
    this.#transaction = true;
    this.#dirty = false;
    try {
      const result = await body();
      if (this.#dirty) {
        const document = JSON.stringify(this.data);
        await storageOperation(() => this.#persistence.save(document));
      }
      return result;
    } catch (error) {
      this.rolledBackChanges = this.#dirty;
      this.data = previous;
      throw error;
    } finally {
      this.#transaction = false;
      this.#dirty = false;
    }
  }
}

export class PlayerStorage implements GameStorage {
  #store: Store;
  #playerId: string;
  #loaded: string | null = null;

  constructor(store: Store, playerId: string) {
    this.#store = store;
    this.#playerId = playerId;
  }

  async read(): Promise<string | null> {
    const state = this.#store.data.players[this.#playerId];
    return this.#loaded = state == null ? null : JSON.stringify(state);
  }

  async write(value: string): Promise<void> {
    // The core writes its loaded document on initialize, even if unchanged.
    const loaded = this.#loaded;
    this.#loaded = null;
    if (value === loaded) return;
    this.#store.data.players[this.#playerId] = JSON.parse(value);
    this.#store.changed();
  }
}
