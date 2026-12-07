import { fixtureStations } from './fixtures.ts';
import { GameMessage, GameStateError, eventPhases } from './service.ts';
import type { AccountRole, EarlyReward, EventControls, EventPhase, MessageWire, ScannerMode } from './service.ts';
import type { BattleRecordWire, BattleWire, BoothWire, LedgerWire, MissionWire, PrivatePlayerWire, ScanWire, StationWire } from './wire.ts';

export type SavedBattle = BattleWire<PrivatePlayerWire>;
type AddedScanFields = 'scannedAt' | 'missionProgress' | 'friendStatus' | 'battle' | 'checkpoint';
export interface ScanBinding {
  target: string | null;
  revision: number;
}
export interface BadgeBindingEvidence {
  uid: string;
  revision: number;
}
export interface AttendeeScanEvidence extends BadgeBindingEvidence {
  at: number;
}
export type FriendMethod = 'scan' | 'battle';
type MissionIdentity = Pick<MissionWire, 'tag' | 'category' | 'own' | 'completedAt'>;
type SavedMission = MissionIdentity & Partial<Pick<MissionWire, 'target' | 'rewardCoins' | 'contributors'>>;
export interface SavedScan extends Omit<ScanWire<PrivatePlayerWire>, AddedScanFields | 'booth' | 'message' | 'repeated'>,
  Partial<Pick<ScanWire, AddedScanFields>> {
  source: string;
  mode?: ScannerMode;
  assignedBooth: string | null;
  binding?: ScanBinding;
  booth: (Omit<BoothWire, 'hasTask'> & Partial<Pick<BoothWire, 'hasTask'>>) | null;
  message?: MessageWire;
  repeated?: boolean;
}

export interface BoothProgress {
  boothVisited: string[];
  boothCompleted: string[];
  hintCredits: number;
  hintRemainder: number;
}

export interface RewardNotice {
  id: string;
  createdAt: string;
  kind: 'remote' | 'agenda';
  amount: number;
  message: string;
}

export interface GameState extends BoothProgress {
  version: number;
  name: string;
  tags: string[];
  contact: string;
  badge: string | null;
  badgeBoundAt?: string | null;
  checkedIn: boolean;
  early: boolean;
  earlyUnlocked: boolean;
  earlyReward?: EarlyReward;
  eventControls?: EventControls;
  postcardUnlocked?: boolean;
  tutorial: boolean;
  role: AccountRole;
  boothId: string | null;
  recipients: Record<string, BoothProgress>;
  phase: number;
  hand: number[];
  coins: number;
  points: number;
  packs: number;
  peek: number;
  planets: Record<string, string>;
  seriesRewards: number[];
  planet: number | null;
  style: number;
  missions: SavedMission[];
  closedMissions?: MissionWire[];
  players: PrivatePlayerWire[];
  friends: Record<string, string>;
  friendEstablishedAt?: Record<string, string>;
  checkpoints: Record<string, string>;
  checkpointConfigs: Record<number, string | null>; // Overrides the fixtures; null removes a checkpoint.
  hints: Record<string, MessageWire>;
  stationClaims: Record<string, number>;
  stationStock: Record<string, number | null>; // null is a removed station, not stock of zero.
  stationConfigs: Record<string, Omit<StationWire, 'id' | 'remaining' | 'opensAt' | 'closesAt'> &
    Partial<Pick<StationWire, 'opensAt' | 'closesAt'>>>;
  bindings: Record<string, string>;
  ledger: LedgerWire[];
  history: BattleRecordWire<PrivatePlayerWire>[];
  battle: SavedBattle | null;
  cooldown: string | null;
  bag: number[];
  scans: Record<string, SavedScan>;
  packOpens?: Record<string, { all: boolean; cards: number[] }>;
  agenda: string[];
  deliveries: Record<string, { amount: number; reason: string }>;
  rewardNotices?: RewardNotice[];
  photo: boolean;
  sequence: number;
  opponentHands: Record<string, number[]>;
  parameters?: Record<string, number>;
  attendeeScans?: Record<string, AttendeeScanEvidence>;
}

export function freshState(name: string, phase: EventPhase): GameState {
  return {
    version: 1, name, tags: [], contact: '', badge: null, checkedIn: false, early: false,
    earlyUnlocked: false, tutorial: false, role: 'user', boothId: null, recipients: {},
    phase: eventPhases.indexOf(phase), hand: [0, 0, 0, 0], coins: 0, points: 0, packs: 0, peek: 0,
    planets: {}, seriesRewards: [], planet: null, style: -1, missions: [], players: [], friends: Object.create(null),
    checkpoints: {}, checkpointConfigs: {}, hints: {}, boothVisited: [], boothCompleted: [], stationClaims: {},
    stationStock: Object.fromEntries(Object.entries(fixtureStations).map(([id, station]) => [id, station.remaining])),
    stationConfigs: {}, bindings: {}, ledger: [], history: [], battle: null, cooldown: null,
    hintCredits: 0, hintRemainder: 0, bag: [], scans: Object.create(null), agenda: [], deliveries: Object.create(null),
    photo: false, sequence: 0, opponentHands: {},
  };
}

export function decodeState(raw: string): GameState {
  let state: GameState & { staff?: boolean };
  try {
    state = JSON.parse(raw);
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new TypeError();
  } catch {
    throw new GameStateError(new GameMessage('corruptSave'));
  }
  if (state.version !== 1) throw new GameStateError(new GameMessage('unsupportedSave'));
  if (!Object.hasOwn(state, 'role')) state.role = state.staff === true ? 'staff' : 'user';
  delete state.staff;
  if (!Object.hasOwn(state, 'checkpointConfigs')) state.checkpointConfigs = {};
  if (!Object.hasOwn(state, 'stationConfigs')) state.stationConfigs = {};
  if (!Object.hasOwn(state, 'boothId')) state.boothId = null;
  if (!Object.hasOwn(state, 'recipients')) state.recipients = {};
  // These keys come from users rather than closed fixture namespaces.
  Object.setPrototypeOf(state.friends, null);
  Object.setPrototypeOf(state.scans, null);
  Object.setPrototypeOf(state.deliveries, null);
  if (state.packOpens) Object.setPrototypeOf(state.packOpens, null);
  if (state.attendeeScans) {
    Object.setPrototypeOf(state.attendeeScans, null);
    for (const [peer, scan] of Object.entries(state.attendeeScans)) {
      if (typeof scan === 'string') delete state.attendeeScans[peer];
    }
  }
  if (state.friendEstablishedAt) Object.setPrototypeOf(state.friendEstablishedAt, null);
  return state;
}
