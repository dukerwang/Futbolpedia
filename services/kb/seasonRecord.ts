import type { EvidenceEntry } from '../evidenceLedger';
import { getLive } from '../researchTools';
import { lookUpRecord, runRecordTool, type RecordLookUp } from './recordsTool';

/**
 * One player's match record for a season, in every competition, as an evidence entry. A card's
 * headline figures and its Latest Update both read it. Null when the store can't answer; no model
 * call and no lookup spent.
 */
export async function readSeasonRecord(
  args: { name: string; club?: string | null; season: string },
  lookUp: RecordLookUp = (a) => lookUpRecord('player-record', a, getLive),
): Promise<Omit<EvidenceEntry, 'id'> | null> {
  const club = args.club && args.club !== 'N/A' ? args.club : '';
  const read = await runRecordTool('player_record', { player: args.name, club, from: args.season, to: args.season }, lookUp).catch(() => null);
  return read?.evidence ?? null;
}
