import type { AppearanceStore } from './appearancesStore';
import { clubSeasonRows } from './appearancesFill';

/**
 * Adds every club season of an open season up again from its stored matches, for
 * `scripts/retotal-open-seasons.ts`. It catches up the totals the hourly fill left behind before it
 * committed its totals with its matches: a server replaced mid-pass had written the matches and
 * not the totals, and the next server took those matches as done. Without `apply` it only counts.
 */
export interface StoredTotal {
  playerKey: string;
  club: string;
  competition: string;
  appearances: number | null;
  minutes: number | null;
}

export interface RetotalSummary {
  label: string;
  clubSeasons: number;
  /** Season rows the totals give; each is written when applied. */
  rows: number;
  /** Rows with no stored row yet. */
  added: number;
  /** Stored rows whose appearances or minutes differ from the totals. */
  changed: number;
  /** Stored rows that already match. */
  same: number;
  /** Rows written: all of them when applied, fewer if the ceiling stopped the writes. */
  written: number;
}

const rowKey = (r: { playerKey: string; club: string; competition: string }) => `${r.playerKey}|${r.club}|${r.competition}`;

export async function retotalSeason(options: {
  store: Pick<AppearanceStore, 'clubSeasonAppearances' | 'writeSeasons'>;
  label: string;
  /** The ESPN ids of the clubs with stored matches that season. */
  clubs: string[];
  /** The stored ESPN season rows of that season. */
  stored: StoredTotal[];
  today: string;
  apply: boolean;
  /** Asked before each club's write; false stops the writes (the database ceiling). */
  mayWrite?: () => Promise<boolean>;
}): Promise<RetotalSummary> {
  const held = new Map(options.stored.map((r) => [rowKey(r), r]));
  const out: RetotalSummary = { label: options.label, clubSeasons: 0, rows: 0, added: 0, changed: 0, same: 0, written: 0 };
  let writing = options.apply;
  for (const clubId of [...new Set(options.clubs)]) {
    const rows = await clubSeasonRows(options.store, clubId, options.label, options.today, false);
    if (!rows.length) continue;
    out.clubSeasons++;
    out.rows += rows.length;
    for (const r of rows) {
      const before = held.get(rowKey(r));
      if (!before) out.added++;
      else if (before.appearances !== (r.stats.appearances?.value ?? null) || before.minutes !== (r.stats.minutes?.value ?? null)) out.changed++;
      else out.same++;
    }
    if (writing && options.mayWrite && !(await options.mayWrite())) writing = false;
    if (writing) {
      await options.store.writeSeasons(rows);
      out.written += rows.length;
    }
  }
  return out;
}
