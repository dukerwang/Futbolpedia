import { Type } from '@google/genai';
import type { PlayerProfile } from '../types';
import { generateStructured, getCurrentSeasonInfo } from './aiClient';
import { getClubManager } from './clubManagers';
import { formatDossierResearch, researchCurrentPlayer } from './dossierResearch';
import {
  getCachedDossier,
  getCardKey,
  getLatestUpdateDate,
  needsLatestUpdateRefresh,
  publishLatestUpdate,
  toDossierCardSlug,
  todayIso,
} from './dossierStore';
import { fetchApiFootballPlayer, formatApiFootballFactSheetBlock } from './groundingService';
import { attachVerifiedManager } from './profileManagerGrounding';
import { deriveCurrentOutputSummary } from './cardOutput';
import { scrubSourceNames } from './cardSources';
import { addEvidence } from './evidenceLedger';
import { readSeasonRecord } from './kb/seasonRecord';
import { scrubUnverifiedManagerText } from '../packages/engine/src/gates/managerMentions.ts';
import { exitTurnContext, getTurnContext } from './turnContext';

/**
 * A shared current card holds its ratings for a month (CARD_REFRESH_DAYS), but its Latest
 * Update is rewritten weekly from fresh facts. Only that line changes; the ratings, attributes
 * and the rest of the card stay as rated.
 */

const LATEST_UPDATE_SCHEMA = {
  type: Type.OBJECT,
  properties: { latestUpdate: { type: Type.STRING } },
  required: ['latestUpdate'],
};

export async function rewriteLatestUpdate(card: PlayerProfile): Promise<PlayerProfile> {
  const { year, month, currentSeason } = getCurrentSeasonInfo();
  const name = card.basicInfo.name;
  const [gathered, apiPlayer, manager, seasonRecord] = await Promise.all([
    researchCurrentPlayer({
      name,
      searches: [
        `${name} (${card.basicInfo.club}) latest news as of ${month} ${year}: recent match appearances and performances, ${currentSeason} season stats, injury or fitness status, transfer or loan news`,
      ],
      registeredClub: Promise.resolve(card.basicInfo.club === 'N/A' ? null : card.basicInfo.club),
    }),
    fetchApiFootballPlayer(name).catch(() => null),
    getClubManager(card.basicInfo.club).catch(() => null),
    readSeasonRecord({ name, club: card.basicInfo.club, season: currentSeason }),
  ]);
  // The new line and the headline figures are read from the same record, so they can't disagree.
  const research = seasonRecord ? { ...gathered, ledger: addEvidence(gathered.ledger, seasonRecord) } : gathered;

  const { latestUpdate } = await generateStructured<{ latestUpdate: string }>({
    task: 'grounding',
    schema: LATEST_UPDATE_SCHEMA,
    prompt: `<context>System Date: ${month} ${year} (${todayIso()}). Season: ${currentSeason}</context>
<factual_foundation>
${formatDossierResearch(research, { current: true })}
${formatApiFootballFactSheetBlock(apiPlayer)}
</factual_foundation>
<previous_latest_update as_of="${getLatestUpdateDate(card) ?? 'unknown'}">
${card.latestUpdate}
</previous_latest_update>
Rewrite the Latest Update for ${name}'s scouting card (${card.basicInfo.position}, ${card.basicInfo.club}): 2–4 sentences on where the player stands now, covering recent appearances and output, fitness or injury status, and any transfer or loan news.
- Use only facts in <factual_foundation>. Never cite a statistic without its verified number, and never invent a match event.
- The live season record and the club's live data settle his club, starts, minutes and output this season and whether he has started recently; a web entry that contradicts them is out of date. Lookups listed as not found, not covered or failed are unknowns.
- His match record settles this season's appearances, minutes, goals and assists; where the live season record differs, give the match record's number and don't mention the other. Never name the data feed or record a figure came from.
- Never name a head coach or manager.
- Don't rate the player or restate the scouting profile; this line is news, not evaluation.
- If the foundation has nothing newer than the previous update, keep its facts and say so plainly.`,
  });

  const text = scrubSourceNames(latestUpdate?.trim() ?? '');
  if (!text) return card;
  const isGoalkeeper = /\bgoalkeeper\b/i.test(card.basicInfo.position ?? '') || Boolean(card.goalkeeperAttributes);
  const isDefender = /\b(centre-?back|center-?back|full-?back|wing-?back|left back|right back|defender|libero)\b/i.test(card.basicInfo.position ?? '');
  const refreshedOutput = deriveCurrentOutputSummary({
    ledger: research.ledger,
    currentSeason,
    isGoalkeeper,
    isDefender,
    asOf: todayIso(),
    player: { name, club: card.basicInfo.club },
  });
  const updated: PlayerProfile = {
    ...card,
    latestUpdate: text,
    latestUpdateAsOf: todayIso(),
    ...(refreshedOutput ? { outputSummary: refreshedOutput } : {}),
  };
  if (manager?.coach) return attachVerifiedManager(updated, manager);
  // No confirmed coach today (often a failed search): keep the card's verified manager and
  // hold the new line to it.
  return {
    ...updated,
    latestUpdate: scrubUnverifiedManagerText(text, {
      verifiedFacts: [],
      currentHeadCoach: card.clubManager?.name ?? null,
      currentClub: card.basicInfo.club,
      strictCurrentCoach: true,
    }),
  };
}

const inFlight = new Map<string, Promise<PlayerProfile>>();

/**
 * The card to serve, with its Latest Update brought up to date when it's a week old. Another
 * user may already have refreshed the shared card, so that copy is checked first. Any failure
 * serves the card as it was.
 */
export async function withFreshLatestUpdate(
  card: PlayerProfile,
  onStageChange?: (stage: string) => void,
): Promise<PlayerProfile> {
  if (!needsLatestUpdateRefresh(card)) return card;
  const key = getCardKey(card);
  const trustedServer = Boolean(getTurnContext()?.trustedServer);
  const flightKey = trustedServer ? `server:${key}` : key;
  const pending = inFlight.get(flightKey);
  if (pending) return pending;

  const job = exitTurnContext(() =>
    (async () => {
      const shared = await getCachedDossier(toDossierCardSlug(card.basicInfo.name)).catch(() => null);
      if (shared && getCardKey(shared) === key && !needsLatestUpdateRefresh(shared)) return shared;

      // On a shared server, never rewrite or publish a card object a browser sent when the shared
      // store doesn't hold that card.
      if (trustedServer && (!shared || getCardKey(shared) !== key)) return card;

      onStageChange?.(`Bringing ${card.basicInfo.name}'s card up to date...`);
      try {
        const refreshed = await rewriteLatestUpdate(shared && getCardKey(shared) === key ? shared : card);
        if (refreshed.latestUpdateAsOf) {
          if (trustedServer) await publishLatestUpdate(refreshed);
          else void publishLatestUpdate(refreshed);
        }
        return refreshed;
      } catch (e) {
        console.warn('[LatestUpdate] Refresh failed:', e);
        return card;
      }
    })(),
  ).finally(() => inFlight.delete(flightKey));

  inFlight.set(flightKey, job);
  return job;
}
