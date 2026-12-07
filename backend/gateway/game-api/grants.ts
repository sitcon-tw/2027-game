import { createHash } from 'node:crypto';
import { EventPhase, GameArgumentError, GameEngine, GameMessage, GameStateError, hashtagOptions } from '../game/engine.ts';
import { isStationTimestamp, parseDate, stamp } from '../game/time.ts';
import { buildHeat, presentPlayerIds } from './activity-metrics.ts';
import type { Heat } from './activity-metrics.ts';
import { ApiError, integerField, isJsonObject, stringField } from './protocol.ts';
import type { JsonObject } from './protocol.ts';
import type { Store } from './store.ts';

const recommendationLeadMs = 5 * 60_000;
const publicTags = new Set(Object.values(hashtagOptions).flat());
const playerId = /^[a-zA-Z0-9_-]{1,40}$/;
const noSlots: readonly AgendaSlot[] = Object.freeze([]);
const unknownPlayer = new ApiError(404, 'player_not_found', 'playerNotFound');
const unknownSlot = new ApiError(404, 'agenda_not_found', 'agendaNotFound');
const audienceChanged = new ApiError(409, 'audience_changed', 'audienceChanged');

export type Audience = { kind: 'all' | 'present' } | { kind: 'hashtag' | 'player'; value: string } |
  { kind: 'list'; value: string[] };
type Delivery = { deliveryId: string; amount: number; reason: string; message: string; audience: Audience };
export type RemoteDelivery = Delivery & { recipients: number; totalPacks: number; sentAt: string };
type RemotePreview = { recipients: number; totalPacks: number; revision: string; disabled: number; uncheckedIn: number };
export type AgendaSlot = {
  slot: string;
  endsAt: string;
  packs: number | null;
  status: 'scheduled' | 'confirmed' | 'sent' | 'skipped' | 'cancelled';
  recommendation: Heat | null;
  recipients: number | null;
  sentAt: string | null;
  confirmedBy?: string;
};

type GrantResult = { remotePreview?: RemotePreview; remoteDelivery?: RemoteDelivery; audit?: JsonObject };

function trimmed(a: JsonObject, key: string, max: number): string {
  const value = a[key];
  return stringField({ [key]: typeof value === 'string' ? value.trim() : value }, key, max);
}

function audienceField(value: unknown): Audience {
  const invalidAudience = new GameArgumentError(new GameMessage('invalidAudience'));
  if (!isJsonObject(value)) throw invalidAudience;
  switch (value.kind) {
    case 'all':
    case 'present':
      if (Object.hasOwn(value, 'value')) throw invalidAudience;
      return { kind: value.kind };
    case 'hashtag':
      if (typeof value.value !== 'string' || !publicTags.has(value.value)) throw invalidAudience;
      return { kind: 'hashtag', value: value.value };
    case 'player':
      if (typeof value.value !== 'string' || value.value.length > 40 || !playerId.test(value.value)) throw invalidAudience;
      return { kind: 'player', value: value.value };
    case 'list': {
      if (!Array.isArray(value.value) || value.value.length === 0 ||
          value.value.some(id => typeof id !== 'string' || id.length > 40 || !playerId.test(id))) throw invalidAudience;
      const ids = new Set<string>(value.value);
      return { kind: 'list', value: Array.from(ids).sort() };
    }
    default:
      throw invalidAudience;
  }
}

function deliveryFields(a: JsonObject): Delivery {
  return {
    deliveryId: trimmed(a, 'deliveryId', 120), amount: integerField(a, 'amount', 1, 10_000),
    reason: trimmed(a, 'reason', 200), message: trimmed(a, 'message', 240), audience: audienceField(a.audience),
  };
}

function sameDelivery(prior: RemoteDelivery, request: Delivery): boolean {
  return prior.amount === request.amount && prior.reason === request.reason && prior.message === request.message &&
    JSON.stringify(prior.audience) === JSON.stringify(request.audience);
}

function agendaEndsAt(a: JsonObject): string {
  const value = a.endsAt;
  if (typeof value !== 'string' || !isStationTimestamp(value)) {
    throw new GameArgumentError(new GameMessage('invalidAgendaTime'));
  }
  return stamp(parseDate(value));
}

// The worker clock has millisecond precision; never dispatch a fraction early.
function agendaDeadline(endsAt: string) {
  return Date.parse(endsAt) + Number(/\.\d{3}\d*[1-9]\d*Z$/.test(endsAt));
}

function isPending(slot: AgendaSlot) {
  return slot.status === 'scheduled' || slot.status === 'confirmed';
}

export class OrganizerGrants {
  #store: Store;
  #player: (id: string) => Promise<GameEngine>;
  #nextDue?: { slots: readonly AgendaSlot[]; phase: EventPhase; time: number };

  constructor(store: Store, player: (id: string) => Promise<GameEngine>) {
    this.#store = store;
    this.#player = player;
  }

  initialize() {
    const data = this.#store.data;
    if (data.legacyGrantIds != null) return;
    const agenda = new Set<string>();
    const remote = new Set<string>();
    for (const player of Object.values(data.players)) {
      for (const slot of player.agenda ?? []) agenda.add(slot.trim());
      for (const id of Object.keys(player.deliveries ?? {})) remote.add(id.trim());
    }
    data.legacyGrantIds = { agenda: Array.from(agenda), remote: Array.from(remote) };
    this.#store.changed();
  }

  #eligible(audience: Audience, at: Date) {
    const accounts = this.#store.sessionMap('accounts');
    const players = this.#store.data.players;
    const explicit = audience.kind === 'player' || audience.kind === 'list';
    const candidates = audience.kind === 'player' ? [audience.value] : audience.kind === 'list' ? audience.value :
      audience.kind === 'present' ? presentPlayerIds(this.#store, at) : Object.keys(accounts);
    const ids: string[] = [];
    let disabled = 0;
    let uncheckedIn = 0;
    for (const id of candidates) {
      const account = Object.hasOwn(accounts, id) ? accounts[id] : undefined;
      if (account == null && explicit) throw unknownPlayer;
      if (account?.status !== 'active') {
        if (explicit) disabled++;
        continue;
      }
      const player = players[id];
      if (audience.kind !== 'player' && player?.checkedIn !== true) {
        if (explicit) uncheckedIn++;
        continue;
      }
      if (audience.kind === 'hashtag' && !player.tags.includes(audience.value)) continue;
      ids.push(id);
    }
    ids.sort();
    return { ids, disabled, uncheckedIn };
  }

  async #remote(action: 'previewRemotePacks' | 'remotePacks', a: JsonObject, at: Date): Promise<GrantResult> {
    const request = deliveryFields(a);
    const revision = action === 'remotePacks' ? stringField(a, 'revision', 64) : null;
    if (revision != null && (revision.length !== 64 || /[^0-9a-f]/.test(revision))) throw audienceChanged;
    const data = this.#store.data;
    const prior = data.remoteDeliveries?.find(delivery => delivery.deliveryId === request.deliveryId);
    if (data.legacyGrantIds!.remote.includes(request.deliveryId) || (prior != null && !sameDelivery(prior, request))) {
      throw new GameStateError(new GameMessage('deliveryConflict'));
    }
    if (prior != null && action === 'remotePacks') return { remoteDelivery: prior };
    if (data.phase !== EventPhase.active) {
      throw new GameStateError(new GameMessage(data.phase === EventPhase.before ? 'eventBefore' : 'eventEnded'));
    }
    const { ids, disabled, uncheckedIn } = this.#eligible(request.audience, at);
    const remotePreview = {
      recipients: ids.length, totalPacks: request.amount * ids.length,
      revision: createHash('sha256').update(JSON.stringify([request, ids])).digest('hex'), disabled, uncheckedIn,
    };
    if (action === 'previewRemotePacks') return { remotePreview };
    if (revision !== remotePreview.revision) throw audienceChanged;
    if (ids.length === 0) throw new GameStateError(new GameMessage('emptyAudience'));
    for (const id of ids) {
      await (await this.#player(id)).grantReward({ kind: 'remote', key: request.deliveryId, amount: request.amount,
        message: request.message, reason: request.reason, at });
    }
    const remoteDelivery: RemoteDelivery = {
      ...request, recipients: remotePreview.recipients, totalPacks: remotePreview.totalPacks, sentAt: stamp(at),
    };
    data.remoteDeliveries = [...(data.remoteDeliveries ?? []), remoteDelivery];
    this.#store.changed();
    return { remoteDelivery, audit: remoteDelivery };
  }

  async adminAction(action: string, a: JsonObject, at: Date, actor: string): Promise<GrantResult | undefined> {
    if (action === 'previewRemotePacks' || action === 'remotePacks') return this.#remote(action, a, at);
    if (action !== 'scheduleAgenda' && action !== 'confirmAgenda' && action !== 'cancelAgenda') return;
    const slot = trimmed(a, 'slot', 120);
    const data = this.#store.data;
    const previous = data.agendaSlots ?? noSlots;
    const index = previous.findIndex(item => item.slot === slot);
    const prior = previous[index];
    const endsAt = action === 'cancelAgenda' ? null : agendaEndsAt(a);
    const packs = action === 'confirmAgenda' ? integerField(a, 'packs', 1, 3) : null;
    const conflict = () => new GameStateError(new GameMessage('agendaConflict'));
    if (data.legacyGrantIds!.agenda.includes(slot)) throw conflict();
    if (prior?.status === 'sent' || prior?.status === 'confirmed') {
      if (action === 'confirmAgenda' && prior.endsAt === endsAt && prior.packs === packs) return {};
      if (action !== 'cancelAgenda' || prior.status === 'sent') throw conflict();
    }
    if (prior?.status === 'skipped') throw conflict();
    if (data.phase === EventPhase.ended || (action === 'confirmAgenda' && data.phase !== EventPhase.active &&
        agendaDeadline(endsAt!) <= at.getTime())) throw new GameStateError(new GameMessage('eventInactive'));
    let entry: AgendaSlot;
    let audit: JsonObject;
    if (action === 'cancelAgenda') {
      if (prior == null) throw unknownSlot;
      if (prior.status === 'cancelled') return {};
      entry = { ...prior, status: 'cancelled' };
      audit = { slot, endsAt: prior.endsAt, packs: prior.packs, status: entry.status };
    } else {
      if (action === 'scheduleAgenda' && prior?.status === 'scheduled' && prior.endsAt === endsAt) return {};
      entry = {
        slot, endsAt: endsAt!, packs, status: action === 'confirmAgenda' ? 'confirmed' : 'scheduled',
        recommendation: prior?.endsAt === endsAt ? prior.recommendation : null, recipients: null, sentAt: null,
        ...(action === 'confirmAgenda' ? { confirmedBy: actor } : {}),
      };
      audit = { slot, endsAt: entry.endsAt, packs, status: entry.status };
    }
    const next = [...previous];
    if (index === -1) next.push(entry);
    else next[index] = entry;
    data.agendaSlots = next;
    this.#store.changed();
    return { audit };
  }

  due(at: Date): boolean {
    const { phase, agendaSlots: slots = noSlots } = this.#store.data;
    if (this.#nextDue?.slots !== slots || this.#nextDue.phase !== phase) {
      let time = Infinity;
      if (phase !== EventPhase.ended) for (const entry of slots) {
        if (!isPending(entry)) continue;
        const end = agendaDeadline(entry.endsAt);
        if (entry.recommendation == null) time = Math.min(time, end - recommendationLeadMs);
        if (phase === EventPhase.active && entry.status === 'confirmed') time = Math.min(time, end);
      }
      this.#nextDue = { slots, phase, time };
    }
    return this.#nextDue.time <= at.getTime();
  }

  async processDue(at: Date): Promise<void> {
    if (!this.due(at)) return;
    const data = this.#store.data;
    const now = at.getTime();
    const slots = [...data.agendaSlots!];
    // All due entries on this tick see the same server metrics and audience.
    let recommendation: Heat | undefined;
    let recipients: string[] | undefined;
    for (const [index, slot] of slots.entries()) {
      if (!isPending(slot)) continue;
      const end = agendaDeadline(slot.endsAt);
      let entry = slot;
      if (entry.recommendation == null && end - recommendationLeadMs <= now) {
        entry = { ...entry, recommendation: recommendation ??= buildHeat(this.#store, at) };
      }
      if (data.phase === EventPhase.active && entry.status === 'confirmed' && end <= now) {
        recipients ??= this.#eligible({ kind: 'all' }, at).ids;
        const packs = entry.packs!;
        for (const id of recipients) {
          await (await this.#player(id)).grantReward({ kind: 'agenda', key: entry.slot, amount: packs, message: '', at });
        }
        entry = { ...entry, status: 'sent', recipients: recipients.length, sentAt: stamp(at) };
        const { slot: slotId, endsAt, sentAt, confirmedBy } = entry;
        data.audit.push({ at: sentAt!, actor: 'agenda-scheduler', action: 'sendAgenda', playerId: 'all',
          detail: JSON.stringify({ slot: slotId, endsAt, packs, recipients: recipients.length, sentAt, confirmedBy }) });
      }
      slots[index] = entry;
    }
    data.agendaSlots = slots;
    this.#store.changed();
  }

  skipUnsent() {
    const data = this.#store.data;
    if (!data.agendaSlots?.some(isPending)) return;
    data.agendaSlots = data.agendaSlots.map(slot => isPending(slot) ? { ...slot, status: 'skipped' } : slot);
    this.#store.changed();
  }
}
