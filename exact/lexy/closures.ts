import type { Result, SQLCommand } from './app.contract.d.ts';

export type Section = Result<'status'>['sections'][number];

/** The newest reading of one thing that a section reports */
export interface Seen {
  value: string;
  at: number;
}

export interface HeldClosure {
  category: string;
  section: string;
  order: number;
  position?: Seen;
  lock?: Seen;
}

/**
 * Folds a snapshot's doors, windows and openings over what earlier ones said of the car. Lexus also sends sparse
 * snapshots, which right after a drive may report only the locks, so each section keeps the newest position and the
 * newest lock seen. `staleMs` is the oldest reading shown when the snapshot did not repeat it, else 0. `commands` keep
 * the fold, for the transaction that keeps the snapshot.
 */
export function mergeClosures(
  vin: string,
  prior: HeldClosure[],
  at: number,
  reported: Section[],
): { rows: HeldClosure[]; sections: Section[]; staleMs: number; commands: SQLCommand[] } {
  const held = new Map<string, HeldClosure>();
  let order = 0;
  for (const row of prior) {
    held.set(`${row.category}/${row.section}`, row);
    if (row.order >= order) {
      order = row.order + 1;
    }
  }
  const others: Section[] = [];
  for (const { category, section, values } of reported) {
    const position = values.find(value => value === 'Open' || value === 'Closed');
    const lock = values.find(value => value === 'Locked' || value === 'Unlocked');
    if (category === 'Trip Details' || (!position && !lock)) {
      others.push({ category, section, values, at });
      continue;
    }
    const key = `${category}/${section}`, row = held.get(key) ?? { category, section, order: order++ };
    held.set(key, { ...row, position: newest(row.position, position, at), lock: newest(row.lock, lock, at) });
  }

  const rows = [...held.values()];
  const folded = rows.map(({ category, section, position, lock }): Section => {
    const seen = [position, lock].filter(reading => reading !== undefined);
    return { category, section, values: seen.map(({ value }) => value), at: Math.min(...seen.map(reading => reading.at)) };
  });
  const stale = folded.map(section => section.at).filter(seenAt => seenAt > 0 && seenAt < at);
  return {
    rows,
    sections: [...folded, ...others],
    staleMs: stale.length ? Math.min(...stale) : 0,
    commands: rows.map(row => ({
      sql: 'INSERT OR REPLACE INTO closures VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      params: [vin, row.category, row.section, row.order, row.position?.value ?? null, row.position?.at ?? null, row.lock?.value ?? null, row.lock?.at ?? null],
    })),
  };
}

function newest(seen: Seen | undefined, value: string | undefined, at: number): Seen | undefined {
  return value && (!seen || at >= seen.at) ? { value, at } : seen;
}
