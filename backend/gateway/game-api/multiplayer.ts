import { randomBytes, randomInt } from 'node:crypto';
import {
  Battle, EventPhase, GameArgumentError, GameEngine, GameMessage, GameStateError, HandCard,
  PlayerCard, RoundResult, battleToWire, cardIndex, handCards,
} from '../game/engine.ts';
import type { BattleWire, FriendStatus, ScanBattle } from '../game/engine.ts';
import type { AttendeeScanEvidence, BadgeBindingEvidence } from '../game/state.ts';
import type { BattlePick, BattleRoom, BattleRound, FriendScanOffer, ReciprocalBadges, Store } from './store.ts';
import type { PlayerSessions } from './player-sessions.ts';

const scanFreshness = 30_000;
const incomingOffers = 'incomingFriendScans';
const outgoingOffers = 'outgoingFriendScans';
const seats = 'attendeeBattleSeats';
const rooms = 'attendeeBattles';
const noOffers: Readonly<Record<string, FriendScanOffer>> = Object.freeze(Object.create(null));
const noRounds: readonly BattleRound[] = [];
type OfferIndex = typeof incomingOffers | typeof outgoingOffers;

export interface MultiplayerWire {
  outgoingFriends: string[];
  scanned: string[];
  battle: { id: string; incoming: boolean; played: boolean } | null;
}

function automaticPick(player: GameEngine): BattlePick {
  const cards = player.hand;
  const normal = cards[0] + cards[1] + cards[2];
  if (normal === 0) return [cardIndex(HandCard.wild), randomInt(3), true];
  let chosen = randomInt(normal);
  for (let i = 0; i < 3; i++) {
    if (chosen < cards[i]) return [i, i, true];
    chosen -= cards[i];
  }
  throw new Error('Invalid attendee hand');
}

// Called within the serialized store transaction. Replacing rather than
// mutating rooms and offers lets both players roll back together.
export class Multiplayer {
  #store: Store;
  #clock: () => Date;
  #player: (id: string) => Promise<GameEngine>;
  #sessions: PlayerSessions;

  constructor(store: Store, clock: () => Date, player: (id: string) => Promise<GameEngine>, sessions: PlayerSessions) {
    this.#store = store;
    this.#clock = clock;
    this.#player = player;
    this.#sessions = sessions;
  }

  static publicCard(core: GameEngine): PlayerCard {
    const { id, name, tags, planet, style, roles } = core.me;
    return new PlayerCard({ id, name, tags, planet, style, roles });
  }

  #combatOpen(): boolean {
    return this.#store.data.phase === EventPhase.active && this.#store.eventControls.battlesOpen;
  }

  #badge(id: string): BadgeBindingEvidence | null {
    const { players, bindings, bindingConflicts, scanBindingRevisions } = this.#store.data;
    const uid = players[id]?.badge;
    if (uid == null || !this.#sessions.isActive(id) || this.#store.sessionMap('nfcTags')[uid] !== 'active' ||
        Object.hasOwn(bindings, uid) || bindingConflicts.includes(uid)) return null;
    return { uid, revision: scanBindingRevisions?.[uid] ?? 0 };
  }

  #matchesBadge(id: string, evidence: BadgeBindingEvidence): boolean {
    const current = this.#badge(id);
    return current?.uid === evidence.uid && current.revision === evidence.revision;
  }

  #recentScan(peer: string, evidence: Readonly<AttendeeScanEvidence> | undefined, now: number): evidence is AttendeeScanEvidence {
    return evidence != null && evidence.at <= now && now - evidence.at < scanFreshness && this.#matchesBadge(peer, evidence);
  }

  #validBadges(sender: string, recipient: string, badges: ReciprocalBadges): boolean {
    return this.#matchesBadge(sender, badges.senderBadge) && this.#matchesBadge(recipient, badges.recipientBadge);
  }

  async #prepare(actor: string, core: GameEngine, peer: string, at: Date) {
    if (core.phase !== EventPhase.active) {
      throw new GameStateError(new GameMessage(core.phase === EventPhase.before ? 'eventBefore' : 'eventEnded'));
    }
    if (!core.checkedIn) throw new GameStateError(new GameMessage('checkInRequired'));
    if (peer === actor || !this.#sessions.isActive(peer)) {
      throw new GameArgumentError(new GameMessage('playerNotFound'));
    }
    const senderBadge = this.#badge(actor);
    const seen = core.attendeeScan(peer);
    if (senderBadge == null || !this.#recentScan(peer, seen, at.getTime())) {
      throw new GameStateError(new GameMessage('scanFirst'));
    }
    const target = await this.#player(peer);
    if (!target.checkedIn) throw new GameStateError(new GameMessage('checkInRequired'));
    return { target, badges: { senderBadge, recipientBadge: { uid: seen.uid, revision: seen.revision } } };
  }

  #offers(key: OfferIndex, id: string): Readonly<Record<string, FriendScanOffer>> {
    const index = this.#store.sessionMap(key);
    return Object.hasOwn(index, id) ? index[id] : noOffers;
  }

  #editOffer(key: OfferIndex, id: string, peer: string, at: number, offer?: FriendScanOffer): void {
    const next: Record<string, FriendScanOffer> = Object.create(null);
    for (const [player, saved] of Object.entries(this.#offers(key, id))) {
      if (player !== peer && saved.deadline > at) next[player] = saved;
    }
    if (offer != null) next[peer] = offer;
    const index = this.#store.editSessionMap(key);
    if (Object.keys(next).length === 0) delete index[id];
    else index[id] = next;
  }

  #clearOffer(sender: string, recipient: string, at: number): void {
    if (Object.hasOwn(this.#offers(outgoingOffers, sender), recipient)) this.#editOffer(outgoingOffers, sender, recipient, at);
    if (Object.hasOwn(this.#offers(incomingOffers, recipient), sender)) this.#editOffer(incomingOffers, recipient, sender, at);
  }

  deactivate(id: string): void {
    const room = this.roomFor(id);
    if (room) this.#close(room);
    const at = this.#clock().getTime();
    for (const peer of Object.keys(this.#offers(outgoingOffers, id))) this.#clearOffer(id, peer, at);
    for (const peer of Object.keys(this.#offers(incomingOffers, id))) this.#clearOffer(peer, id, at);
  }

  closePending({ friends = true } = {}): void {
    const pending = Object.values(this.#store.sessionMap(rooms)).filter(data => !data.accepted);
    if (pending.length > 0) {
      const roomIndex = this.#store.editSessionMap(rooms);
      const seatIndex = this.#store.editSessionMap(seats);
      for (const data of pending) {
        delete roomIndex[data.id];
        if (seatIndex[data.a] === data.id) delete seatIndex[data.a];
        if (seatIndex[data.b] === data.id) delete seatIndex[data.b];
      }
    }
    if (!friends) return;
    for (const key of [incomingOffers, outgoingOffers] as const) {
      const ids = Object.keys(this.#store.sessionMap(key));
      if (ids.length === 0) continue;
      const index = this.#store.editSessionMap(key);
      for (const id of ids) delete index[id];
    }
  }

  async finishAt(at: Date): Promise<void> {
    this.closePending();
    for (const battle of Object.values(this.#store.sessionMap(rooms))) {
      // Resolve overdue rounds at their original deadlines, then accelerate
      // any remaining rounds at the actual close instant.
      await this.advance(battle.a, at);
      for (let room = this.roomFor(battle.a); room?.id === battle.id; room = this.roomFor(battle.a)) {
        await this.#resolve(room, at);
      }
    }
  }

  async requestFriend(actor: string, core: GameEngine, peer: string): Promise<Date | null> {
    const at = this.#clock();
    const { badges } = await this.#prepare(actor, core, peer, at);
    if (core.hasFriend(peer) || this.#pendingFriend(actor, peer, at.getTime())) return null;
    const offer = { ...badges, deadline: at.getTime() + 1000 * core.inviteSeconds };
    this.#editOffer(outgoingOffers, actor, peer, at.getTime(), offer);
    this.#editOffer(incomingOffers, peer, actor, at.getTime(), offer);
    await core.recordAttendeeFriendRequest(peer, at);
    return at;
  }

  #pendingFriend(sender: string, recipient: string, at: number): boolean {
    const offer = this.#offers(outgoingOffers, sender)[recipient];
    return offer != null && offer.deadline > at && this.#validBadges(sender, recipient, offer);
  }

  async friendFromScan(actor: GameEngine, sender: GameEngine, at: Date): Promise<void> {
    const actorId = actor.playerId;
    const senderId = sender.playerId;
    if (actor.phase !== EventPhase.active || !this.#pendingFriend(senderId, actorId, at.getTime())) return;
    await actor.addAttendeeFriend(senderId, at);
    await sender.addAttendeeFriend(actorId, at);
    this.#clearOffer(actorId, senderId, at.getTime());
    this.#clearOffer(senderId, actorId, at.getTime());
  }

  friendStatus(actor: string, core: GameEngine, peer: string, at: Date): FriendStatus {
    if (core.hasFriend(peer)) return 'friends';
    return this.#pendingFriend(actor, peer, at.getTime()) ? 'awaiting_scan' : 'none';
  }

  scanBattle(actor: string, core: GameEngine, peer: string, target: GameEngine, at: Date, joinedBattleId: string | null): ScanBattle {
    const blocker = !this.#combatOpen()
      ? { reason: new GameMessage('battlesClosed'), cooldownEndsAt: null }
      : this.#battleBlocker(core, at, false, this.roomFor(actor) != null)
        ?? this.#battleBlocker(target, at, true, this.roomFor(peer) != null)
        ?? (this.#badge(actor) == null ? { reason: new GameMessage('scanFirst'), cooldownEndsAt: null } : null);
    return {
      canStart: blocker == null, reason: blocker?.reason ?? null,
      cooldownEndsAt: blocker?.cooldownEndsAt ?? null, joinedBattleId,
    };
  }

  roomFor(player: string): Room | null {
    const index = this.#store.sessionMap(seats);
    const room = Object.hasOwn(index, player) ? this.#store.sessionMap(rooms)[index[player]] : undefined;
    return room == null ? null : new Room(room);
  }

  #update(room: Room): void {
    this.#store.editSessionMap(rooms)[room.id] = room.data;
  }

  #close(room: Room): void {
    delete this.#store.editSessionMap(rooms)[room.id];
    const index = this.#store.editSessionMap(seats);
    if (index[room.a] === room.id) delete index[room.a];
    if (index[room.b] === room.id) delete index[room.b];
  }

  #battleBlocker(player: GameEngine, now: Date, other: boolean, seated = false) {
    if (seated) {
      return { reason: new GameMessage(other ? 'opponentBattleBusy' : 'battleBusy'), cooldownEndsAt: null };
    }
    const cooldownEndsAt = player.cooldownUntil;
    if (cooldownEndsAt != null && cooldownEndsAt > now) {
      return { reason: new GameMessage('battleCooldown'), cooldownEndsAt };
    }
    if (player.hand.reduce((sum, n) => sum + n, 0) < 3) {
      return { reason: new GameMessage(other ? 'opponentCardsLow' : 'cardsLow'), cooldownEndsAt: null };
    }
    return null;
  }

  async invite(actor: string, core: GameEngine, peer: string): Promise<void> {
    if (!this.#combatOpen()) throw new GameStateError(new GameMessage('battlesClosed'));
    const at = this.#clock();
    const { target, badges } = await this.#prepare(actor, core, peer, at);
    await this.advance(peer, at);
    const existing = this.roomFor(actor);
    if (existing && !existing.accepted && existing.a === actor && existing.b === peer) return;
    const blocker = this.#battleBlocker(core, at, false, existing != null)
      ?? this.#battleBlocker(target, at, true, this.roomFor(peer) != null);
    if (blocker != null) throw new GameStateError(blocker.reason);
    const id = `live-${randomBytes(18).toString('base64url')}`;
    this.#update(new Room({ id, a: actor, b: peer, badges, deadline: at.getTime() + 1000 * core.inviteSeconds }));
    const index = this.#store.editSessionMap(seats);
    index[actor] = id;
    index[peer] = id;
    await core.recordAttendeeBattleEvent('invite', id, peer, at);
  }

  #requireRoom(actor: string, id: string): Room {
    const room = this.roomFor(actor);
    if (room?.id !== id) throw new GameStateError(new GameMessage('noBattle'));
    return room;
  }

  #validInvite(room: Room, at: number): boolean {
    const badges = room.data.badges;
    return this.#combatOpen() && room.deadline > at && badges != null && this.#validBadges(room.a, room.b, badges) &&
      this.#store.sessionMap(seats)[room.a] === room.id && this.#store.sessionMap(seats)[room.b] === room.id;
  }

  async acceptBattleFromScan(actor: GameEngine, inviter: GameEngine, at: Date): Promise<string | null> {
    const room = this.roomFor(actor.playerId);
    if (room == null || room.accepted || room.b !== actor.playerId || room.a !== inviter.playerId) return null;
    if (!this.#validInvite(room, at.getTime()) || !actor.checkedIn || !inviter.checkedIn ||
        this.#battleBlocker(actor, at, false) != null || this.#battleBlocker(inviter, at, true) != null) {
      this.#close(room);
      return null;
    }
    const { badges: _, ...data } = room.data;
    this.#update(new Room({ ...data, accepted: true, deadline: this.#roundDeadline(inviter, at) }));
    await inviter.recordAttendeeBattleEvent('accept', room.id, room.b, at);
    await actor.recordAttendeeBattleEvent('accept', room.id, room.a, at);
    return room.id;
  }

  async cancel(actor: string, core: GameEngine, id: string): Promise<void> {
    const room = this.#requireRoom(actor, id);
    if (room.accepted || room.a !== actor) throw new GameStateError(new GameMessage('battleCannotCancel'));
    this.#close(room);
    await core.recordAttendeeBattleEvent('cancel', room.id, room.b, this.#clock());
  }

  #roundDeadline(player: GameEngine, at: Date): number {
    return at.getTime() + 1000 * player.roundSeconds;
  }

  #round(actor: string, id: string, round: number): Room {
    const room = this.#requireRoom(actor, id);
    if (!room.accepted || room.rounds.length !== round || room.deadline <= this.#clock().getTime()) {
      throw new GameStateError(new GameMessage('noBattle'));
    }
    return room;
  }

  async play(actor: string, core: GameEngine, id: string, round: number, card: HandCard, asCard: HandCard | null): Promise<Date | null> {
    const room = this.#round(actor, id, round);
    if (room.pick(actor) != null) return null; // A locked card cannot be changed.
    if (card === HandCard.wild && (asCard == null || asCard === HandCard.wild)) {
      throw new GameArgumentError(new GameMessage('wildChoiceRequired'));
    }
    if (card !== HandCard.wild && asCard != null) {
      throw new GameArgumentError(new GameMessage('normalCardFixed'));
    }
    const index = cardIndex(card);
    if (core.hand[index] < 1) throw new GameStateError(new GameMessage('cardUnavailable'));
    const next = room.change({ [room.pickKey(actor)]: [index, cardIndex(asCard ?? card), false] });
    const at = this.#clock();
    if (next.pick(next.peer(actor)) == null) this.#update(next);
    else await this.#resolve(next, at);
    return at;
  }

  async peek(actor: string, core: GameEngine, id: string, round: number): Promise<void> {
    const room = this.#round(actor, id, round);
    const key = room.peekKey(actor);
    if (room.data[key] != null) throw new GameStateError(new GameMessage('peekUsed'));
    if (room.pick(actor) != null) throw new GameStateError(new GameMessage('peekTiming'));
    await core.consumeAttendeePeek(id);
    // The snapshot stays fixed after reveal and never includes locked choices.
    this.#update(room.change({ [key]: (await this.#player(room.peer(actor))).hand }));
  }

  async #resolve(room: Room, at: Date): Promise<void> {
    const a = await this.#player(room.a);
    const b = await this.#player(room.b);
    const pickA = room.pick(room.a) ?? automaticPick(a);
    const pickB = room.pick(room.b) ?? automaticPick(b);
    const outcome = GameEngine.roundOutcome(handCards[pickA[1]], handCards[pickB[1]]);
    const rounds: BattleRound[] = [...room.rounds, [pickA, pickB, outcome]];
    const wins = rounds.filter(r => r[2] === 1).length;
    const losses = rounds.filter(r => r[2] === -1).length;
    const finished = rounds.length === 3 || wins === 2 || losses === 2;
    const next = room.change({ rounds, deadline: finished ? at.getTime() : this.#roundDeadline(a, at), pickA: null, pickB: null });
    await a.applyAttendeeRound(next.view(room.a, Multiplayer.publicCard(b), finished), handCards[pickA[0]], at);
    await b.applyAttendeeRound(next.view(room.b, Multiplayer.publicCard(a), finished), handCards[pickB[0]], at);
    if (finished) {
      this.#clearOffer(room.a, room.b, at.getTime());
      this.#clearOffer(room.b, room.a, at.getTime());
      this.#close(room);
    } else {
      this.#update(next);
    }
  }

  async advance(actor: string, now = this.#clock()): Promise<void> {
    while (true) {
      let room = this.roomFor(actor);
      if (room == null) return;
      if (!room.accepted) {
        if (!this.#validInvite(room, now.getTime())) this.#close(room);
        return;
      }
      if (room.data.waitingReady !== undefined) {
        const { waitingReady, readyA: _a, readyB: _b, ...data } = room.data;
        const deadline = waitingReady ? Math.min(room.deadline, this.#roundDeadline(await this.#player(room.a), now)) : room.deadline;
        room = new Room({ ...data, deadline });
        this.#update(room);
      }
      if (room.deadline > now.getTime()) return;
      await this.#resolve(room, new Date(room.deadline));
    }
  }

  async snapshot(actor: string, core: GameEngine): Promise<{ liveBattle: BattleWire | null; multiplayer: MultiplayerWire }> {
    const now = this.#clock().getTime();
    const room = this.roomFor(actor);
    return {
      liveBattle: room == null ? null : battleToWire(room.view(actor, Multiplayer.publicCard(await this.#player(room.peer(actor))))),
      multiplayer: {
        outgoingFriends: Object.keys(this.#offers(outgoingOffers, actor)).filter(peer => this.#pendingFriend(actor, peer, now)),
        scanned: Object.entries(core.attendeeScans).filter(([peer, badge]) => this.#recentScan(peer, badge, now)).map(([peer]) => peer),
        battle: room && { id: room.id, incoming: room.b === actor, played: room.pick(actor) != null },
      },
    };
  }
}

class Room {
  readonly data: BattleRoom;

  constructor(data: BattleRoom) {
    this.data = data;
  }

  get id(): string { return this.data.id; }
  get a(): string { return this.data.a; }
  get b(): string { return this.data.b; }
  get accepted(): boolean { return this.data.accepted === true; }
  get deadline(): number { return this.data.deadline; }
  get rounds(): readonly BattleRound[] { return this.data.rounds ?? noRounds; }
  peer(player: string): string { return player === this.a ? this.b : this.a; }
  pickKey(player: string): 'pickA' | 'pickB' { return player === this.a ? 'pickA' : 'pickB'; }
  peekKey(player: string): 'peekA' | 'peekB' { return player === this.a ? 'peekA' : 'peekB'; }
  pick(player: string): BattlePick | null | undefined { return this.data[this.pickKey(player)]; }
  change(fields: Partial<BattleRoom>): Room { return new Room({ ...this.data, ...fields }); }

  view(actor: string, opponent: PlayerCard, finished = false): Battle {
    const first = actor === this.a;
    const shownHand = this.data[this.peekKey(actor)];
    return new Battle({
      id: this.id,
      opponent,
      deadline: new Date(this.deadline),
      accepted: this.accepted,
      finished,
      peekUsed: shownHand != null,
      opponentPeekUsed: this.data[this.peekKey(this.peer(actor))] != null,
      opponentHand: shownHand ?? [0, 0, 0, 0],
      rounds: this.rounds.map(([a, b, outcome]) => {
        const mine = first ? a : b;
        const peer = first ? b : a;
        return new RoundResult(handCards[mine[1]], handCards[peer[1]], first ? outcome : -outcome, {
          automatic: mine[2], wild: mine[0] === cardIndex(HandCard.wild),
          opponentAutomatic: peer[2], opponentWild: peer[0] === cardIndex(HandCard.wild),
        });
      }),
    });
  }
}
