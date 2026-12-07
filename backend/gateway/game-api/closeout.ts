import { playerToWire, rankingMetrics } from '../game/engine.ts';
import type { GameEngine, GameWire, RecapWire } from '../game/engine.ts';
import { stamp } from '../game/time.ts';
import type { AdminReport } from './admin-snapshot.ts';
import { matchOutcome, recordedAt, settledMatches } from './organizer-metrics.ts';
import type { PlayerState } from './store.ts';

type Checkpoint = AdminReport['checkpoints'][number];
type AddedCheckpointFields = 'firstScan' | 'uniqueScanners' | 'collectionRate' | 'unswept';

export interface CloseoutReport extends Omit<AdminReport, 'heat' | 'insights' | 'checkpoints'> {
  closedAt: string;
  // Snapshots from before organizer reports were added remain frozen as written.
  heat?: AdminReport['heat'];
  insights?: AdminReport['insights'];
  checkpoints: (Omit<Checkpoint, AddedCheckpointFields> & Partial<Pick<Checkpoint, AddedCheckpointFields>>)[];
}

export interface Closeout {
  report: CloseoutReport;
  recaps: Record<string, RecapWire>;
  rankings: GameWire['rankings'];
}

type BattleTally = Pick<RecapWire, 'wins' | 'draws' | 'losses'> & { playedCards: number[] };

function playerRecap(core: GameEngine, state: PlayerState, at: Date, closedAt: string, tally?: BattleTally): RecapWire {
  const { wins = 0, draws = 0, losses = 0, playedCards = [0, 0, 0] } = tally ?? {};
  const missions = state.missions;
  return {
    closedAt, battles: wins + draws + losses, wins, draws, losses, playedCards,
    planets: Object.values(state.planets).filter(time => recordedAt(time, at) != null).length,
    completeSeries: state.seriesRewards.length,
    checkpoints: Object.values(state.checkpoints).filter(time => recordedAt(time, at) != null).length,
    checkpointTotal: core.checkpoints.length,
    friends: core.friends.length, missions: missions.filter(mission => recordedAt(mission.completedAt, at) != null).length,
    missionTotal: missions.length,
  };
}

export function buildCloseout(at: Date, players: [string, GameEngine][], states: Readonly<Record<string, PlayerState>>,
  active: (id: string) => boolean, report: AdminReport): Closeout {
  const closedAt = stamp(at);
  const matches = settledMatches(new Map(players.map(([id]) => [id, states[id]])), at);
  const tallies = new Map<string, BattleTally>();
  for (const { a, b, rounds } of matches.values()) {
    const result = matchOutcome(rounds);
    for (const [id, mine] of [[a, true], [b, false]] as const) {
      const tally = tallies.get(id) ?? { wins: 0, draws: 0, losses: 0, playedCards: [0, 0, 0] };
      const outcome = mine ? result : -result;
      if (outcome > 0) tally.wins++;
      else if (outcome < 0) tally.losses++;
      else tally.draws++;
      for (const round of rounds) {
        const card = mine ? round.mine : round.opponent;
        if (card >= 0 && card < tally.playedCards.length) tally.playedCards[card]++;
      }
      tallies.set(id, tally);
    }
  }
  const recaps: Record<string, RecapWire> = Object.create(null);
  const entries = players.flatMap(([id, core]) => {
    const recap = recaps[id] = playerRecap(core, states[id], at, closedAt, tallies.get(id));
    if (!active(id) || !core.checkedIn) return [];
    return [{ player: playerToWire(core.me, false), values: { points: core.points, ...recap } }];
  });
  const rankings = Object.fromEntries(rankingMetrics.map(metric => [metric,
    entries.map(({ player, values }) => ({ player, value: values[metric] }))
      .sort((a, b) => b.value - a.value || a.player.id.localeCompare(b.player.id)),
  ]));
  return { report: { closedAt, ...report }, recaps, rankings };
}
