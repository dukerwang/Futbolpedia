import type { Attributes, PlayerProfile } from '../types';
import { ATTRIBUTE_LABELS } from '../constants/ratingTiers';
import { cardEdition, getCardKey, getDossierEvaluationDate, isConfidentDossier, isPrimeCard, latestCardPerPlayer, toBasePlayerSlug } from './dossierCards';
import { CALIBRATION_EPOCH_MS, CURRENT_FORM_RULES_EPOCH_MS, getSupabaseCalibratedPool } from './dossierCache';
import { findReferencedDossiers, formatTopAttributes, serializePeerCard } from './dossierContext';

/**
 * Calibrated-pool queries: the grep_saved_dossiers tool and the positional peer ledger that
 * anchors every new rating against already-rated peers.
 */

export interface DossierGrepParams {
  query?: string;
  position?: string;
  club?: string;
  minOverall?: number;
  maxOverall?: number;
  minPotential?: number;
  attributeKey?: string;
  minAttributeValue?: number;
  sortBy?: string;
  limit?: number;
}

const matchesPositionalFilter = (playerPos: string, filterPos: string): boolean => {
  const p = playerPos.toLowerCase();
  const f = filterPos.toLowerCase().trim();
  if (!f) return true;
  if (p.includes(f)) return true;
  if ((f === 'cb' || f.includes('center back') || f.includes('centre back')) && (p.includes('centre-back') || p.includes('libero'))) return true;
  if ((f.includes('libero') || f.includes('sweeper')) && (p.includes('libero') || p.includes('centre-back'))) return true;
  if ((f === 'lb' || f === 'rb' || f.includes('fullback') || f.includes('full-back')) && p.includes('back') && !p.includes('centre-back')) return true;
  if (f.includes('defend') && (p.includes('back') || p.includes('libero') || p.includes('defensive midfielder'))) return true;
  if (f.includes('midfield') && p.includes('midfielder')) return true;
  if (f.includes('wing') && (p.includes('winger') || p.includes('wide'))) return true;
  if ((f === 'st' || f === 'cf' || f.includes('striker') || f.includes('forward') || f.includes('attack')) && (p.includes('striker') || p.includes('forward') || p.includes('winger'))) return true;
  if ((f === 'gk' || f.includes('keeper')) && p.includes('goalkeeper')) return true;
  return false;
};

/**
 * Instant (<1ms) in-memory grep and structured attribute query over all saved/active dossiers.
 * Replaces upfront regex guessing with deterministic agent-callable search.
 */
export function grepDossiers(
  dossiers: PlayerProfile[],
  params: DossierGrepParams = {},
): {
  totalMatches: number;
  results: Array<{
    name: string;
    club: string;
    position: string;
    age: number;
    overall: number;
    potential: number;
    archetype: string;
    bestRoles: string[];
    topAttributes: Record<string, number>;
    queriedAttribute?: { key: string; value: number };
    strengths: string[];
    weaknesses: string[];
  }>;
} {
  let pool = latestCardPerPlayer(
    [...getSupabaseCalibratedPool(), ...dossiers].filter(isConfidentDossier),
  );

  if (params.position) {
    pool = pool.filter((p) => matchesPositionalFilter(p.basicInfo.position, params.position!));
  }
  if (params.club) {
    const clubLower = params.club.toLowerCase().trim();
    pool = pool.filter((p) => p.basicInfo.club.toLowerCase().includes(clubLower));
  }
  if (typeof params.minOverall === 'number') {
    pool = pool.filter((p) => p.ratings.overall >= params.minOverall!);
  }
  if (typeof params.maxOverall === 'number') {
    pool = pool.filter((p) => p.ratings.overall <= params.maxOverall!);
  }
  if (typeof params.minPotential === 'number') {
    pool = pool.filter((p) => p.ratings.potential >= params.minPotential!);
  }
  if (params.attributeKey && typeof params.minAttributeValue === 'number') {
    const key = params.attributeKey as keyof Attributes;
    pool = pool.filter((p) => {
      const val = p.attributes?.[key];
      return typeof val === 'number' && val >= params.minAttributeValue!;
    });
  }
  if (params.query && params.query.trim()) {
    const tokens = params.query
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    pool = pool.filter((p) => {
      const haystack = [
        p.basicInfo.name,
        p.basicInfo.club,
        p.basicInfo.nationality,
        p.basicInfo.position,
        p.playstyleAndRole?.playstyle?.archetype ?? '',
        p.playstyleAndRole?.playstyle?.description ?? '',
        ...(p.playstyleAndRole?.bestRoles ?? []),
        ...(p.strengths ?? []),
        ...(p.weaknesses ?? []),
        p.shortBio ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return tokens.every((t) => haystack.includes(t));
    });
  }

  const sortKey = params.sortBy?.trim() || 'overall';
  pool.sort((a, b) => {
    if (sortKey === 'potential') return b.ratings.potential - a.ratings.potential;
    if (sortKey === 'age') return a.basicInfo.age - b.basicInfo.age;
    if (sortKey in (a.attributes || {})) {
      const ak = a.attributes[sortKey as keyof Attributes] ?? 0;
      const bk = b.attributes[sortKey as keyof Attributes] ?? 0;
      return bk - ak;
    }
    return b.ratings.overall - a.ratings.overall;
  });

  const limit = Math.max(1, Math.min(25, params.limit ?? 10));
  const sliced = pool.slice(0, limit);

  return {
    totalMatches: pool.length,
    results: sliced.map((p) => {
      const sortedAttrs = Object.entries(p.attributes || {})
        .filter(([, v]) => typeof v === 'number' && v > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5);
      const topAttributes: Record<string, number> = {};
      for (const [k, v] of sortedAttrs) topAttributes[k] = v;

      const attrKey = params.attributeKey as keyof Attributes | undefined;
      const queriedVal = attrKey && p.attributes ? p.attributes[attrKey] : undefined;

      return {
        name: p.basicInfo.name,
        club: p.basicInfo.club,
        position: p.basicInfo.position,
        age: p.basicInfo.age,
        overall: p.ratings.overall,
        potential: p.ratings.potential,
        archetype: p.playstyleAndRole?.playstyle?.archetype || 'N/A',
        bestRoles: p.playstyleAndRole?.bestRoles || [],
        topAttributes,
        ...(attrKey && typeof queriedVal === 'number'
          ? { queriedAttribute: { key: attrKey, value: queriedVal } }
          : {}),
        strengths: p.strengths || [],
        weaknesses: p.weaknesses || [],
      };
    }),
  };
}

export function mergeAllCalibratedDossiers(
  savedDossiers: PlayerProfile[],
  conversationDossiers: PlayerProfile[],
): PlayerProfile[] {
  // Order from broadest (Supabase pool) to most local (savedDossiers -> conversationDossiers)
  return latestCardPerPlayer(
    [...getSupabaseCalibratedPool(), ...savedDossiers, ...conversationDossiers].filter(
      (d) => isConfidentDossier(d) && !!d.createdAt && d.createdAt >= CALIBRATION_EPOCH_MS,
    ),
  );
}

const CURRENT_FORM_RULES_DAY = new Date(CURRENT_FORM_RULES_EPOCH_MS).toISOString().slice(0, 10);

/**
 * A current card rated before the current form rules (`CURRENT_FORM_RULES_EPOCH_MS`), which no
 * rating reads as a peer. A challenge stamps a new `createdAt` on a personal revision without
 * rating the player again, so a revision also goes by the evaluation date it kept. That is a day,
 * so a revision of a card dated the day the rules changed counts as rated before them.
 */
export const isQuarantinedCurrentCard = (p: PlayerProfile): boolean =>
  !isPrimeCard(p) &&
  (!((p.createdAt ?? 0) >= CURRENT_FORM_RULES_EPOCH_MS) ||
    (Boolean(p.revision) && (getDossierEvaluationDate(p) ?? '') <= CURRENT_FORM_RULES_DAY));

/**
 * The cards a rating may be placed against. A prime, era or season rating (`historical`) reads only
 * prime, era and season cards, however few there are; a current rating reads every card that isn't
 * quarantined.
 */
export const ratingPeers = (cards: PlayerProfile[], historical: boolean): PlayerProfile[] =>
  cards.filter((p) => (historical ? isPrimeCard(p) : !isQuarantinedCurrentCard(p)));

export interface PeerLedgerOptions {
  targetPlayers?: string[];
  positionHint?: string;
  message?: string;
  /** Cards never to include, such as the player's own on a re-rating. */
  exclude?: (p: PlayerProfile) => boolean;
  /**
   * A rating: every card a rating may read (`ratingPeers`) is in the ledger, so a new card is placed
   * against the whole of the one all-era scale rather than a sample of it (`exclude` still applies).
   */
  wholeLibrary?: boolean;
  /** With `wholeLibrary`: the version being rated is a prime, an era or a season. */
  historical?: boolean;
}

const inferPositionalFilterFromText = (text: string): string | null => {
  const lower = text.toLowerCase();
  if (/\b(centre[- ]?backs?|center[- ]?backs?|\bcbs?\b)\b/.test(lower)) return 'Centre-Back';
  if (/\b(full[- ]?backs?|wing[- ]?backs?|\blbs?\b|\brbs?\b|\blwbs?\b|\brwbs?\b|left[- ]backs?|right[- ]backs?)\b/.test(lower))
    return 'Full-Back';
  if (/\b(defensive midfielders?|\bcdms?\b|\bdms?\b|holding midfielders?|#6|number 6)\b/.test(lower))
    return 'Defensive Midfielder';
  if (/\b(attacking midfielders?|\bcams?\b|\bams?\b|#10|number 10|playmakers?)\b/.test(lower))
    return 'Attacking Midfielder';
  if (/\b(midfielders?|\bcms?\b|#8|number 8)\b/.test(lower)) return 'Midfielder';
  if (/\b(wingers?|\brws?\b|\blws?\b|wide forwards?)\b/.test(lower)) return 'Winger';
  if (/\b(strikers?|centre[- ]?forwards?|center[- ]?forwards?|\bsts?\b|\bcfs?\b|#9|number 9|forwards?)\b/.test(lower))
    return 'Centre Forward';
  if (/\b(goalkeepers?|keepers?|\bgks?\b)\b/.test(lower)) return 'Goalkeeper';
  return null;
};

const inferQueriedAttributesFromText = (text: string): Array<keyof Attributes> => {
  if (!text) return [];
  const lower = text.toLowerCase();
  const out: Array<keyof Attributes> = [];
  const checks: Array<[RegExp, keyof Attributes]> = [
    [/\bfinishing\b|\bclinical\b|\bgoalscoring\b/, 'finishing'],
    [/\bfirst\s*touch\b/, 'firstTouch'],
    [/\bdribbl(?:e|ing|er)\b|\b1v1\b|\bball[- ]?carrying\b/, 'dribbling'],
    [/\bvision\b|\bcreativ(?:e|ity)\b/, 'vision'],
    [/\bretention\b|\bpress[- ]?resistan(?:ce|t)\b/, 'retention'],
    [/\bcombination\b|\blink[- ]?up\b/, 'combinationPlay'],
    [/\bdelivery\b|\bcross(?:ing|es)?\b|\bset[- ]?pieces?\b/, 'delivery'],
    [/\bprogressive\s*passing\b|\bpassing\b|\bline[- ]?breaking\b/, 'progressivePassing'],
    [/\bfootball\s*iq\b|\biq\b|\bintelligence\b/, 'footballIQ'],
    [/\boffensive\s*positioning\b|\bmovement\b/, 'offensivePositioning'],
    [/\bdefensive\s*positioning\b|\bpositioning\b/, 'defensivePositioning'],
    [/\btackl(?:e|es|ing)\b/, 'tackling'],
    [/\binterceptions?\b/, 'interceptions'],
    [/\bpressing\b|\bwork[- ]?rate\b/, 'pressingIntensity'],
    [/\bspeed\b|\bpace\b|\brecovery\s*pace\b/, 'speed'],
    [/\bacceleration\b|\bburst\b/, 'acceleration'],
    [/\bagility\b|\bbalance\b/, 'agility'],
    [/\bstrength\b|\bphysical(?:ity)?\b/, 'strength'],
    [/\baerial\b|\bheading\b|\bheaders?\b/, 'aerialProwess'],
    [/\bstamina\b|\bendurance\b/, 'stamina'],
    [/\bcomposure\b|\bcalm(?:ness)?\b/, 'composure'],
    [/\bclutch\b|\bbig[- ]?game\b/, 'clutch'],
    [/\bleadership\b|\bcaptain\b/, 'leadership'],
    [/\bconsisten(?:cy|t)\b/, 'consistency'],
    [/\bflair\b/, 'flair'],
  ];
  for (const [re, key] of checks) {
    if (re.test(lower)) out.push(key);
  }
  return out.slice(0, 3);
};

/**
 * Picks a compact, position-aware peer calibration ledger from the user's freshly calibrated dossiers
 * (across Supabase global pool, local saved archive, and active conversation): the target's own
 * cards, up to 10 same-position peers, then the top-rated anchors, 18 cards in all. A rating asks
 * for the whole library instead (`wholeLibrary`), less what it may not read (`ratingPeers`).
 */
export function selectPositionalPeerLedger(
  savedDossiers: PlayerProfile[],
  conversationDossiers: PlayerProfile[],
  options?: PeerLedgerOptions,
): PlayerProfile[] {
  const exclude = options?.exclude;
  const allCalibrated = mergeAllCalibratedDossiers(savedDossiers, conversationDossiers).filter(
    (p) => !exclude?.(p),
  );
  if (allCalibrated.length === 0) return [];

  const matchedTargets = findReferencedDossiers(
    options?.message ?? '',
    allCalibrated,
    options?.targetPlayers ?? [],
  );

  const detectedPos =
    options?.positionHint ||
    matchedTargets[0]?.basicInfo.position.split('/')[0] ||
    (options?.message ? inferPositionalFilterFromText(options.message) : null);

  const sortedAll = [...allCalibrated].sort((a, b) => b.ratings.overall - a.ratings.overall);
  if (options?.wholeLibrary) return ratingPeers(sortedAll, Boolean(options.historical));
  const selectedBySlug = new Map<string, PlayerProfile>();

  // 1. Prioritize direct target matches so their exact ratings are always visible
  for (const t of matchedTargets) {
    selectedBySlug.set(getCardKey(t), t);
  }

  // 2. Prioritize same-position calibrated peers across all rating tiers (up to 10)
  if (detectedPos) {
    const positionalPeers = sortedAll.filter((p) =>
      matchesPositionalFilter(p.basicInfo.position, detectedPos),
    );
    for (const p of positionalPeers.slice(0, 10)) {
      selectedBySlug.set(getCardKey(p), p);
    }
  }

  // 3. Fill remaining slots up to 18 with global top-rated anchors
  for (const p of sortedAll) {
    if (selectedBySlug.size >= 18) break;
    selectedBySlug.set(getCardKey(p), p);
  }

  return [...selectedBySlug.values()].sort((a, b) => b.ratings.overall - a.ratings.overall);
}

/**
 * The peer ledger as a prompt block, so every new synthesis and debate anchors against
 * same-position peers first. Pass `ledger` when the caller already selected it.
 */
/** How the ledger tags a historical card, so the model can tell a prime from a season or an era. */
const HISTORICAL_EDITION_TAGS: Record<string, string> = {
  prime: 'Prime',
  season_snapshot: 'Season',
  era: 'Era',
};

export function buildPositionalPeerLedgerBlock(
  savedDossiers: PlayerProfile[],
  conversationDossiers: PlayerProfile[],
  options?: PeerLedgerOptions,
  ledger: PlayerProfile[] = selectPositionalPeerLedger(savedDossiers, conversationDossiers, options),
): string {
  if (ledger.length === 0) return '';
  const queriedAttrs = options?.message ? inferQueriedAttributesFromText(options.message) : [];

  const lines = ledger.map((p) => {
    const topSpikes = formatTopAttributes(p.attributes, 3);
    const queriedSlice =
      queriedAttrs.length > 0
        ? queriedAttrs
            .map((k) => {
              const val = p.attributes?.[k];
              return typeof val === 'number' && val > 0
                ? `${ATTRIBUTE_LABELS[k] || k} ${val}`
                : null;
            })
            .filter(Boolean)
            .join(', ')
        : '';
    const editionTag = isPrimeCard(p)
      ? ` [${HISTORICAL_EDITION_TAGS[cardEdition(p)] ?? 'Prime'} ${p.version?.seasonOrEra ?? ''}]`.replace(' ]', ']')
      : '';
    return `- ${p.basicInfo.name}${editionTag} (${p.basicInfo.position}, ${p.basicInfo.club}): ${p.ratings.overall} OVR / ${p.ratings.potential} POT${topSpikes ? ` [Spikes: ${topSpikes}]` : ''}${queriedSlice ? ` [Queried: ${queriedSlice}]` : ''}`;
  });

  const header = options?.wholeLibrary
    ? 'Every card already rated on the one all-era scale. Place this version among them by how good a footballer he was compared with each; their ratings stay as they are.'
    : "Active peer benchmarks already rated on this user's calibrated Futbolpedia ledger (maintain strict relative consistency with these ratings):";
  return `
<calibrated_peer_ledger>
${header}
${lines.join('\n')}
</calibrated_peer_ledger>`;
}

/** How many peers' full cards a rating reads beside the one-line ledger. */
export const CLOSEST_PEER_CARDS = 6;

/**
 * The broad groups a position belongs to, so a right-back is compared with full-backs and wing-backs
 * on both flanks. API-Football's broad positions ("Defender", "Midfielder", "Attacker") cover every
 * group they could mean.
 */
export function positionGroups(position: string | undefined | null): Set<string> {
  const p = (position ?? '').split('/')[0].toLowerCase().trim();
  if (!p) return new Set();
  if (p.includes('goalkeeper') || p === 'gk') return new Set(['gk']);
  if (p.includes('libero') || p.includes('centre-back') || p.includes('center back') || p.includes('centre back')) return new Set(['cb']);
  if (p.includes('back')) return new Set(['fb']);
  if (p.includes('defensive midfielder')) return new Set(['dm']);
  if (p.includes('central midfielder')) return new Set(['cm']);
  if (p.includes('attacking midfielder') || p.includes('second striker')) return new Set(['am']);
  if (p.includes('winger') || p.includes('left midfielder') || p.includes('right midfielder')) return new Set(['wide']);
  if (p.includes('forward') || p.includes('striker')) return new Set(['cf']);
  if (p.includes('defender')) return new Set(['cb', 'fb']);
  if (p.includes('midfielder')) return new Set(['dm', 'cm', 'am', 'wide']);
  if (p.includes('attacker')) return new Set(['wide', 'cf', 'am']);
  return new Set();
}

/** How far from the centre a peer can sit and still count as near (Overall points). */
const NEAR_PEER_RANGE = 4;

/**
 * The peers whose full cards a rating reads: cards at the player's position, one per player, the
 * ones nearest `centre` (the Overall of the card this rating replaces) when there is one, else
 * spread across the range of Overalls at the position so the model can find his level among them.
 * Prime, era and season cards come first: a player's historical card stands for him over his
 * current one, and near historical cards are taken before near current ones, so the scale a new
 * card is read against is the one the historical cards set. `exclude` drops the player's own cards,
 * and a quarantined current card is never a peer. For a historical rating the ledger passed in
 * already holds no current card, so with too few peers it picks fewer.
 */
export function selectClosestPeers(
  ledger: PlayerProfile[],
  options: { position?: string | null; centre?: number | null; exclude?: (p: PlayerProfile) => boolean; limit?: number },
): PlayerProfile[] {
  // A player listed at two positions in different groups ("Left Back/Centre-Back") meets peers from
  // both, half each: judged only against one group, his level in the other is never tested.
  const parts = (options.position ?? '')
    .split('/')
    .map((part) => positionGroups(part))
    .filter((g) => g.size > 0);
  const groupSets = parts.filter((g, i) => parts.findIndex((o) => [...o].join() === [...g].join()) === i);
  if (groupSets.length === 0) return [];
  const limit = options.limit ?? CLOSEST_PEER_CARDS;
  const byOverall = (a: PlayerProfile, b: PlayerProfile) => b.ratings.overall - a.ratings.overall;
  const onePerPlayer = new Map<string, PlayerProfile>();
  for (const p of ledger) {
    if (options.exclude?.(p) || isQuarantinedCurrentCard(p)) continue;
    const key = toBasePlayerSlug(p.basicInfo.name);
    const held = onePerPlayer.get(key);
    if (!held || (isPrimeCard(p) && !isPrimeCard(held))) onePerPlayer.set(key, p);
  }
  const inGroups = (groups: Set<string>) =>
    [...onePerPlayer.values()].filter((p) => [...positionGroups(p.basicInfo?.position)].some((g) => groups.has(g))).sort(byOverall);
  if (groupSets.length === 1) return pickPeers(inGroups(groupSets[0]), limit, options.centre);

  const [first, second] = groupSets;
  const firstPool = inGroups(first);
  const secondPool = inGroups(second).filter((p) => !firstPool.includes(p));
  const firstShare = Math.min(firstPool.length, Math.max(Math.ceil(limit / 2), limit - secondPool.length));
  const firstPicked = pickPeers(firstPool, firstShare, options.centre);
  const secondPicked = pickPeers(secondPool, limit - firstPicked.length, options.centre);
  return [...firstPicked, ...secondPicked].sort(byOverall);
}

/** Up to `limit` of `atPosition` (best first): the nearest `centre` when there is one, else spread across its range. */
function pickPeers(atPosition: PlayerProfile[], limit: number, centre: number | null | undefined): PlayerProfile[] {
  if (limit <= 0) return [];
  if (atPosition.length <= limit) return atPosition;
  const byOverall = (a: PlayerProfile, b: PlayerProfile) => b.ratings.overall - a.ratings.overall;
  if (typeof centre === 'number') {
    const distance = (p: PlayerProfile) => Math.abs(p.ratings.overall - centre);
    const rank = (p: PlayerProfile) => (distance(p) <= NEAR_PEER_RANGE ? (isPrimeCard(p) ? 0 : 1) : 2);
    return [...atPosition]
      .sort((a, b) => rank(a) - rank(b) || distance(a) - distance(b) || byOverall(a, b))
      .slice(0, limit)
      .sort(byOverall);
  }
  if (limit === 1) return [atPosition[0]];
  const step = (atPosition.length - 1) / (limit - 1);
  const picked = new Set<number>();
  for (let i = 0; i < limit; i++) picked.add(Math.round(i * step));
  return [...picked].map((i) => atPosition[i]);
}

/**
 * The closest peers in full, after the one-line ledger: the rating judges the new card against
 * each of them, footballer against footballer, before it fills the placement.
 */
export function buildClosestPeersBlock(peers: PlayerProfile[]): string {
  if (peers.length === 0) return '';
  return `
<closest_peers>
The rated cards closest to this player at his position, in full. Before you fill \`peerPlacement\`, judge him against each of them as footballers: what each did on the pitch in his version, his technique, decisions, physical and mental qualities, and how he shaped matches, with his strengths and weaknesses read against each other's. A peer's Overall is where that card was placed, not a level to fit beneath; place this player above, level with or below each by your own comparison. Matches missed, appearance totals, durability and the trophies his team won count for neither side.
${peers.map(serializePeerCard).join('\n\n')}
</closest_peers>`;
}
