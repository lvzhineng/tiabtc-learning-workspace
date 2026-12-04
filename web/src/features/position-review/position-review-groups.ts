import { positionKey, positionPnl, type ReviewPosition } from './position-review-types';

export const EXNESS_GROUP_WINDOW_SECONDS = 60;

export interface PositionReviewRow {
  key: string;
  members: ReviewPosition[];
  entryTimeMs: number;
  exitTimeMs: number | null;
  openCount: number;
  pnl: number;
  tagIds: number[];
}

export function groupReviewPositions(positions: ReviewPosition[]): ReviewPosition[][] {
  const groups: ReviewPosition[][] = [];
  const exnessBuckets = new Map<string, ReviewPosition[]>();

  for (const position of positions) {
    if (position.venue !== 'exness') {
      groups.push([position]);
      continue;
    }
    // Older responses encode the API account in native IDs. Unlinked CSVs
    // come from a single account and have no currency. Keep uncertain rows apart.
    const account = position.exnessAccountScope
      ?? /^api:[a-f0-9]{16}:/.exec(position.positionId)?.[0]
      ?? (!position.currency && /^default:\d+$/.test(position.positionId) ? 'csv' : null);
    if (!account) {
      groups.push([position]);
      continue;
    }

    const key = JSON.stringify([account, position.unifiedSymbol, position.side, position.currency || null]);
    const bucket = exnessBuckets.get(key) ?? [];
    bucket.push(position);
    exnessBuckets.set(key, bucket);
  }

  for (const bucket of exnessBuckets.values()) {
    bucket.sort((left, right) => left.entryTimeMs - right.entryTimeMs
      || left.positionId.localeCompare(right.positionId));
    let group: ReviewPosition[] = [];
    for (const position of bucket) {
      if (!group.length || position.entryTimeMs - group[0].entryTimeMs > EXNESS_GROUP_WINDOW_SECONDS * 1000) {
        group = [];
        groups.push(group);
      }
      group.push(position);
    }
  }
  return groups;
}

export function summarizeReviewRow(members: ReviewPosition[]): PositionReviewRow {
  const first = members[0];
  let exitTimeMs: number | null = null;
  let openCount = 0;
  let pnl = 0;
  const tagIds = new Set<number>();

  for (const position of members) {
    if (position.status === 'open') openCount += 1;
    if (position.exitTimeMs != null) exitTimeMs = Math.max(exitTimeMs ?? position.exitTimeMs, position.exitTimeMs);
    pnl += positionPnl(position);
    for (const id of position.tagIds) tagIds.add(id);
  }
  return {
    key: positionKey(first),
    members,
    entryTimeMs: first.entryTimeMs,
    exitTimeMs: openCount > 0 ? null : exitTimeMs,
    openCount,
    pnl,
    tagIds: [...tagIds],
  };
}
