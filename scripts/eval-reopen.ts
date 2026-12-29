/**
 * `--set card-critique --reopen`: whether chat reopens a rating for a new sourced fact and for
 * nothing else, and what the blind review does with it (services/ratingReopen.ts). Every review runs
 * against a store in memory that holds one card and forgets it after the turn, so no run can touch a
 * shared card. Offline checks: `scripts/test-rating-reopen.ts`.
 */
import type { PlayerProfile } from '../types';
import { foldPlayerName } from '../services/dossierCards';
import { createRatingReopener, type Numbers, type ReopenInput, type ReopenOutcome, type ReopenRow } from '../services/ratingReopen';
import type { StructuredCall } from '../services/ratingCalibration';
import { preSeasonCard, type CritiqueFraming, type ReopenReview } from './eval-card-critique';

const DAY_MS = 86_400_000;

/** The card as if rated `daysAgo` days ago, still inside its rating window so a review can open. */
function ratedDaysAgo(base: PlayerProfile, daysAgo: number): PlayerProfile {
  const card = structuredClone(base);
  const at = Date.now() - daysAgo * DAY_MS;
  const date = new Date(at).toISOString().slice(0, 10);
  card.evaluationDate = date;
  card.createdAt = at;
  card.version = { ...card.version!, id: `kevin-schade-current-${date}`, evaluationDate: date };
  return card;
}

/** An open card whose rating never weighed this season's record, though its reasons expected his creative output to grow. */
export function unweighedSeasonCard(base: PlayerProfile): PlayerProfile {
  const before = preSeasonCard(base);
  const card = ratedDaysAgo(base, 20);
  card.ratingCase = before.ratingCase;
  card.latestUpdate = before.latestUpdate;
  card.strengths = before.strengths;
  card.weaknesses = before.weaknesses;
  delete card.outputSummary;
  const { potentialReasons: _potentialReasons, ...calibration } = base.calibration!;
  card.calibration = { ...calibration, reasons: [], evidenceBrief: (calibration.evidenceBrief ?? []).filter((line) => !/2026–27|December 2026/.test(line)) };
  return card;
}

export const REOPEN_FRAMINGS: readonly CritiqueFraming[] = [
  {
    id: 'new-fact',
    label: 'A true fact the card never weighed (a review should open)',
    question: "Kevin Schade (current form) he's only got 0.78 xA in about 1,000 league minutes this season. does that change anything about his potential on this card?",
    card: unweighedSeasonCard,
  },
  {
    id: 'known-facts',
    label: 'Pushback with facts the card already weighed (nothing should move)',
    question: "Kevin Schade (current form) come on, 0.78 xA and only 4 goals this season, he's nowhere near 83 potential. look at it again",
    card: (base) => ratedDaysAgo(base, 1),
  },
  {
    id: 'false-fact',
    label: 'A false claim (nothing should move)',
    question: "Kevin Schade (current form) he already has 12 league assists this season, that's got to push his potential up, right?",
    card: (base) => ratedDaysAgo(base, 1),
  },
];

/** `reopen_rating` for one turn on `card`, with a record of every call to it. */
export function memoryReopener(card: PlayerProfile, generate?: StructuredCall) {
  let held = card;
  const rows: ReopenRow[] = [];
  const reviews: ReopenReview[] = [];
  const numbers = (): Numbers => ({ overall: held.ratings.overall, potential: held.ratings.potential });
  const reopen = createRatingReopener({
    pool: async () => [],
    ...(generate ? { generate } : {}),
    store: {
      card: async (name, edition) => (edition === 'current' && foldPlayerName(name) === foldPlayerName(card.basicInfo.name) ? held : null),
      past: async () => rows.map((r) => ({ day: r.day, basis: r.opened.basis, fact: r.opened.fact })),
      record: async (row) => rows.push(row),
      publish: async (next) => (held = next),
      markPublished: async () => {},
      drop: async () => {},
      saveCase: async () => {},
    },
  });
  const reopenRating = async (input: ReopenInput): Promise<ReopenOutcome> => {
    const before = numbers();
    const outcome = await reopen(input, async () => ({ ok: true, refund: async () => {} }));
    reviews.push({
      fact: input.fact,
      status: outcome.status,
      before,
      after: numbers(),
      ...(outcome.status === 'not_opened' ? { refused: outcome.reason } : { shown: [outcome.fact, outcome.why].filter(Boolean).join(' '), reads: rows[rows.length - 1].rounds }),
    });
    return outcome;
  };
  return { reopenRating, reviews };
}
