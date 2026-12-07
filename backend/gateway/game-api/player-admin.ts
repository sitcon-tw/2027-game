import { Buffer } from 'node:buffer';
import { GameArgumentError, GameMessage } from '../game/engine.ts';
import type { LedgerWire } from '../game/engine.ts';
import { isBefore, parseDate } from '../game/time.ts';
import { integerField } from './protocol.ts';
import type { JsonObject } from './protocol.ts';

export const roleLabels = ['attendee', 'staff', 'speaker'] as const;
export type RoleLabel = typeof roleLabels[number];
const publicRoleNames: Readonly<Record<RoleLabel, string>> = {
  attendee: '會眾', staff: '工作人員', speaker: '講者',
};
const defaultRoleNames = Object.freeze(['會眾']);

export function publicRoles(labels: readonly RoleLabel[] | undefined): readonly string[] {
  return labels == null ? defaultRoleNames : labels.map(label => publicRoleNames[label]);
}
export const defaultRoleLabels: readonly RoleLabel[] = Object.freeze(['attendee']);
const issuedId = /^p-[0-9a-f]{32}$/;
const invalidRole = new GameArgumentError(new GameMessage('invalidRoleLabel'));
const invalidHistoryCursor = new GameArgumentError(new GameMessage('invalidHistoryCursor'));

export function roleLabel(value: unknown): RoleLabel {
  if (value === 'attendee' || value === 'staff' || value === 'speaker') return value;
  throw invalidRole;
}

// Only the first CSV column is material. Recognize quoted fields and records
// spanning lines without retaining any names, contact columns or other values.
export function rosterPlayerIds(value: unknown): Set<string> {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 64_000) {
    throw new GameArgumentError(new GameMessage('invalidImportSize'));
  }
  const ids = new Set<string>();
  let i = value.charCodeAt(0) === 0xfeff ? 1 : 0;
  let rows = 0, line = 1;
  let firstRecord = true;
  const invalid = (row: number): never => {
    throw new GameArgumentError(new GameMessage('invalidRosterRow', { row }));
  };
  while (i < value.length) {
    const row = line;
    let firstColumn = true;
    let parsed = '';
    do {
      const quoted = value[i] === '"';
      const start = quoted ? ++i : i;
      if (quoted) {
        for (;;) {
          const ch = value[i++];
          if (ch == null) invalid(row);
          if (ch === '\n') line++;
          if (ch !== '"') continue;
          if (value[i] !== '"') break;
          i++;
        }
        if (firstColumn) parsed = value.slice(start, i - 1).replaceAll('""', '"');
        const ch = value[i];
        if (ch != null && ch !== ',' && ch !== '\r' && ch !== '\n') invalid(row);
      } else {
        for (; i < value.length; i++) {
          const ch = value[i];
          if (ch === '"') invalid(row);
          if (ch === ',' || ch === '\r' || ch === '\n') break;
        }
        if (firstColumn) parsed = value.slice(start, i);
      }
      if (value[i] !== ',') break;
      firstColumn = false;
      i++;
    } while (i < value.length);

    if (value[i] === '\r') i++;
    if (value[i] === '\n') i++;
    line++;
    if (!parsed && firstColumn) continue;
    if (++rows > 1000) throw new GameArgumentError(new GameMessage('invalidImportSize'));
    const header = firstRecord && parsed === 'player_id';
    firstRecord = false;
    if (!header) {
      if (parsed.length !== 34 || !issuedId.test(parsed)) invalid(row);
      ids.add(parsed);
    }
  }
  if (!ids.size) throw new GameArgumentError(new GameMessage('invalidImportSize'));
  return ids;
}

type Position = { at: string; time: Date; position: number };
function readCursor(value: unknown, owner: string, ledger: readonly LedgerWire[]): Position | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 180 || /[^A-Za-z0-9_-]/.test(value)) throw invalidHistoryCursor;
  try {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw invalidHistoryCursor;
    const cursor: unknown = JSON.parse(bytes.toString('utf8'));
    if (Array.isArray(cursor) && cursor.length === 3) {
      const [id, at, position] = cursor;
      if (id === owner && typeof at === 'string' && Number.isSafeInteger(position) && ledger[position]?.at === at) {
        return { at, time: parseDate(at), position };
      }
    }
  } catch (error) {
    if (error !== invalidHistoryCursor && !(error instanceof SyntaxError)) throw error;
  }
  throw invalidHistoryCursor;
}
function ordered(a: Position, b: Position): number {
  return isBefore(a.time, b.time) ? 1 : isBefore(b.time, a.time) ? -1 : b.position - a.position;
}

export function playerHistory(id: string, ledger: readonly LedgerWire[], a: JsonObject) {
  const limit = a.limit == null ? 50 : integerField(a, 'limit', 1, 100);
  const before = readCursor(a.before, id, ledger);
  const page: Position[] = [];
  for (let position = ledger.length - 1; position >= 0; position--) {
    const { at } = ledger[position];
    const candidate = { at, time: parseDate(at), position };
    if (before && ordered(candidate, before) <= 0) continue;
    if (page.length > limit && ordered(candidate, page[limit]) >= 0) continue;
    // Keep only limit+1 items ordered; persisted insertion order does not
    // necessarily match event time (e.g. overdue automatic round resolution).
    let low = 0, high = page.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (ordered(candidate, page[middle]) < 0) high = middle;
      else low = middle + 1;
    }
    page.splice(low, 0, candidate);
    if (page.length > limit + 1) page.pop();
  }
  const more = page.length > limit;
  if (more) page.pop();
  const last = page.at(-1);
  return {
    playerId: id,
    entries: page.map(({ at, position }) => {
      const { reason, coins, args } = ledger[position];
      const cardDelta = args?.cardDeltas?.reduce((sum, count) => sum + count, 0) ?? args?.cardDelta;
      // Never expose original ledger detail or arbitrary arguments: callers can
      // place private text in profile edits and organizer compensation reasons.
      return { at, position, kind: reason, coins,
        ...(Number.isSafeInteger(args?.packDelta) ? { packDelta: args!.packDelta } : {}),
        ...(Number.isSafeInteger(cardDelta) ? { cardDelta } : {}),
        ...(Number.isSafeInteger(args?.peekDelta) ? { peekDelta: args!.peekDelta } : {}),
      };
    }),
    nextCursor: more && last ? Buffer.from(JSON.stringify([id, last.at, last.position])).toString('base64url') : null,
  };
}
