import type { PlayerProfile } from '../types';
import { getAttributeLabel } from '../constants/ratingTiers';
import { cardPath } from './cardPaths';
import { signCard, verifyCardSignature } from './cardSigning';
import { isCardTrusted, markCardTrusted } from './cardTrust';
import { cardEdition, getCardKey, toBasePlayerSlug } from './dossierCards';
import type { GlobalHubDossierItem } from './dossierCache';

/**
 * Explicit public card serialization and card-reference resolution.
 *
 * - `toPublicCard` strips internal calibration metadata (`peerComparisons`, `peerBenchmark`,
 *   `calibration`, `calibrationVersion`, `ratingCase`, `filledGaps`, `genuineFlaws`, `shareLine`)
 *   and unknown keys before signing and sending a full card to a browser. Signing happens AFTER projection so
 *   a returned card verifies byte-for-byte.
 * - `toCardOutline` projects a card down to only what Hub, Explore, Scout suggestions, Welcome
 *   and Mentions draw (no full bio, full attributes, strengths, weaknesses or placement).
 */

export interface KeyAttributeOutline {
  key: string;
  label: string;
  value: number;
}

export interface CardOutline {
  key: string;
  path: string | null;
  basicInfo: {
    name: string;
    position: string;
    club: string;
    nationality: string;
    age: number;
  };
  ratings: {
    overall: number;
    potential: number;
  };
  version?: PlayerProfile['version'];
  evaluationDate?: string;
  createdAt?: number;
  rerateAt?: number;
  isCurrentRating: boolean;
  trajectoryDiff?: number;
  previousRatingDate?: string;
  archetype?: string;
  keyAttributes: KeyAttributeOutline[];
  bioExcerpt: string;
}

export type CardRef =
  | { key: string; card?: undefined }
  | { card: PlayerProfile; key?: undefined };

const MAX_EXCERPT_CHARS = 280;

const attributeValue = (profile: PlayerProfile, key: string): number | undefined => {
  const value =
    (profile.attributes as unknown as Record<string, number> | undefined)?.[key] ??
    (profile.goalkeeperAttributes as unknown as Record<string, number> | undefined)?.[key];
  return typeof value === 'number' ? value : undefined;
};

/** Top 3 signature attributes shown on a Hub card tile (matches `HubEntries.tsx`). */
export function pickKeyAttributes(profile: PlayerProfile): KeyAttributeOutline[] {
  const named = (profile.signatureSpikes ?? [])
    .map((key) => ({ key, label: getAttributeLabel(key), value: attributeValue(profile, key) }))
    .filter((a): a is KeyAttributeOutline => typeof a.value === 'number');
  if (named.length >= 3) return named.slice(0, 3);
  const pool = (profile.goalkeeperAttributes ?? profile.attributes) as unknown as Record<string, number> | undefined;
  const ranked = Object.entries(pool ?? {})
    .filter(([key, value]) => typeof value === 'number' && !named.some((n) => n.key === key))
    .sort((a, b) => b[1] - a[1])
    .map(([key, value]) => ({ key, label: getAttributeLabel(key), value }));
  return [...named, ...ranked].slice(0, 3);
}

/** First two plain-text sentences of `shortBio` for Explore's Spotlight (capped). */
export function bioExcerpt(text: string | undefined): string {
  const plain = (text ?? '').replace(/\*\*|__|[*_`#>]/g, '').replace(/\s+/g, ' ').trim();
  if (!plain) return '';
  const sentences = plain.split(/(?<=[.!?])\s+(?=[A-Z\u00C0-\u00DE"“‘])/);
  const joined = sentences.slice(0, 2).join(' ').trim();
  return joined.length <= MAX_EXCERPT_CHARS ? joined : `${joined.slice(0, MAX_EXCERPT_CHARS - 1).trimEnd()}…`;
}

/** Projects a Hub item into a compact public outline for `GET /api/cards`. */
export function toCardOutline(item: GlobalHubDossierItem, nowMs = Date.now()): CardOutline {
  const p = item.profile;
  return {
    key: getCardKey(p),
    path: cardPath(p, { nowMs }),
    basicInfo: {
      name: String(p.basicInfo?.name ?? ''),
      position: String(p.basicInfo?.position ?? ''),
      club: String(p.basicInfo?.club ?? ''),
      nationality: String(p.basicInfo?.nationality ?? ''),
      age: Number(p.basicInfo?.age ?? 0),
    },
    ratings: {
      overall: Number(p.ratings?.overall ?? 0),
      potential: Number(p.ratings?.potential ?? 0),
    },
    ...(p.version ? { version: p.version } : {}),
    ...(p.evaluationDate ? { evaluationDate: p.evaluationDate } : {}),
    ...(typeof p.createdAt === 'number' ? { createdAt: p.createdAt } : {}),
    ...(typeof p.rerateAt === 'number' ? { rerateAt: p.rerateAt } : {}),
    isCurrentRating: item.isCurrentRating,
    ...(typeof item.trajectoryDiff === 'number' ? { trajectoryDiff: item.trajectoryDiff } : {}),
    ...(item.previousRatingDate ? { previousRatingDate: item.previousRatingDate } : {}),
    ...(p.playstyleAndRole?.playstyle?.archetype ? { archetype: p.playstyleAndRole.playstyle.archetype } : {}),
    keyAttributes: pickKeyAttributes(p),
    bioExcerpt: bioExcerpt(p.shortBio),
  };
}

/**
 * Copies only the fields the interface draws from `PlayerProfile`, stripping internal calibration
 * metadata (`peerComparisons`, `calibration`, `calibrationVersion`, `ratingCase`, `filledGaps`,
 * `genuineFlaws`, `shareLine`) and unknown keys.
 */
export function toPublicCard(card: PlayerProfile): PlayerProfile {
  const out: PlayerProfile = {
    basicInfo: {
      name: card.basicInfo.name,
      age: card.basicInfo.age,
      nationality: card.basicInfo.nationality,
      club: card.basicInfo.club,
      position: card.basicInfo.position,
      ...(card.basicInfo.preferredFoot ? { preferredFoot: card.basicInfo.preferredFoot } : {}),
      ...(card.basicInfo.height !== undefined ? { height: card.basicInfo.height } : {}),
      ...(card.basicInfo.weight !== undefined ? { weight: card.basicInfo.weight } : {}),
    },
    ratings: {
      overall: card.ratings.overall,
      potential: card.ratings.potential,
    },
    strengths: Array.isArray(card.strengths) ? [...card.strengths] : [],
    weaknesses: Array.isArray(card.weaknesses) ? [...card.weaknesses] : [],
    attributes: { ...card.attributes },
    shortBio: card.shortBio,
    playstyleAndRole: {
      playstyle: {
        archetype: card.playstyleAndRole?.playstyle?.archetype ?? '',
        description: card.playstyleAndRole?.playstyle?.description ?? '',
      },
      bestRoles: Array.isArray(card.playstyleAndRole?.bestRoles) ? [...card.playstyleAndRole.bestRoles] : [],
    },
    latestUpdate: card.latestUpdate,
  };

  if (typeof card.leadMoment === 'string' && card.leadMoment.trim()) {
    out.leadMoment = card.leadMoment.trim();
  }
  if (card.goalkeeperAttributes) out.goalkeeperAttributes = { ...card.goalkeeperAttributes };
  if (card.latestUpdateAsOf !== undefined) out.latestUpdateAsOf = card.latestUpdateAsOf;
  if (card.createdAt !== undefined) out.createdAt = card.createdAt;
  if (card.rerateAt !== undefined) out.rerateAt = card.rerateAt;
  if (card.revision) out.revision = { baseCardKey: card.revision.baseCardKey, revisedAt: card.revision.revisedAt };
  if (card.version) out.version = { ...card.version };
  if (card.evaluationDate !== undefined) out.evaluationDate = card.evaluationDate;
  if (Array.isArray(card.signatureSpikes)) out.signatureSpikes = [...card.signatureSpikes];
  if (card.peerPlacement) {
    out.peerPlacement = {
      betterThan: [...(card.peerPlacement.betterThan ?? [])],
      levelWith: [...(card.peerPlacement.levelWith ?? [])],
      notAsGoodAs: [...(card.peerPlacement.notAsGoodAs ?? [])],
    };
  }
  if (card.confidence) {
    out.confidence = {
      grade: card.confidence.grade,
      sampleSize: card.confidence.sampleSize,
      dataGaps: [...(card.confidence.dataGaps ?? [])],
      verdict: card.confidence.verdict,
    };
  }
  if (card.scoutingDebate) {
    out.scoutingDebate = {
      caseForHigher: card.scoutingDebate.caseForHigher,
      caseForLower: card.scoutingDebate.caseForLower,
    };
  }
  if (card.archetypeAnalysis) {
    out.archetypeAnalysis = {
      ...(card.archetypeAnalysis.playsLikeBlend ? { playsLikeBlend: card.archetypeAnalysis.playsLikeBlend } : {}),
      ...(card.archetypeAnalysis.holisticProjection ? { holisticProjection: card.archetypeAnalysis.holisticProjection } : {}),
      ...(Array.isArray(card.archetypeAnalysis.playstyleTags) && card.archetypeAnalysis.playstyleTags.length > 0
        ? { playstyleTags: [...card.archetypeAnalysis.playstyleTags] }
        : {}),
      tacticalSynergy: card.archetypeAnalysis.tacticalSynergy,
      tacticalKryptonite: card.archetypeAnalysis.tacticalKryptonite,
    };
  }
  if (card.ageCurve) {
    out.ageCurve = {
      phase: card.ageCurve.phase,
      trajectoryNote: card.ageCurve.trajectoryNote,
    };
  }
  if (Array.isArray(card.definingMoments)) {
    out.definingMoments = card.definingMoments.map((m) => ({
      year: m.year,
      title: m.title,
      description: m.description,
    }));
  }
  if (card.outputSummary && Array.isArray(card.outputSummary.metrics)) {
    out.outputSummary = {
      windowLabel: card.outputSummary.windowLabel,
      metrics: card.outputSummary.metrics.map((m) => ({ label: m.label, value: m.value })),
      ...(Array.isArray(card.outputSummary.honours) && card.outputSummary.honours.length > 0
        ? { honours: [...card.outputSummary.honours] }
        : {}),
      ...(card.outputSummary.asOf ? { asOf: card.outputSummary.asOf } : {}),
    };
  }
  if (typeof card.cardVersion === 'number') {
    out.cardVersion = card.cardVersion;
  }
  if (card.clubManager) {
    out.clubManager = {
      name: card.clubManager.name,
      verifiedOn: card.clubManager.verifiedOn,
      ...(card.clubManager.sourceUrl !== undefined ? { sourceUrl: card.clubManager.sourceUrl } : {}),
    };
  }
  return out;
}

/**
 * Projects a card through the public field list and signs it ONLY when the specific card object
 * is server-trusted (`isCardTrusted(card)`) or the caller explicitly passes `forceSign: true`
 * (for freshly synthesized/server-loaded objects). Never mints a signature for an untrusted card.
 */
export function prepareOutgoingCard(
  card: PlayerProfile,
  options: { sign?: boolean; forceSign?: boolean; secret?: string } = {},
): PlayerProfile {
  const pub = toPublicCard(card);
  const shouldSign = options.sign !== false && (options.forceSign === true || isCardTrusted(card));
  return shouldSign ? signCard(pub, options.secret) : pub;
}

const VALID_KEY_RE = /^[a-z0-9-]+:[a-z_]+:[a-z0-9-]+$/i;

/** Converts a `getCardKey` string (`<base>:<edition>:<moment>`) into its archive row slug (`<base>--<edition>--<moment>`). */
export function cardKeyToArchiveSlug(key: string): string | null {
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 120 || !VALID_KEY_RE.test(trimmed)) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 3) return null;
  return `${parts[0]}--${parts[1]}--${parts[2]}`;
}

/** Basic structural validation for a browser-supplied card (keeps `signature` intact for verification). */
export function sanitizeIncomingCard(raw: unknown): PlayerProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, any>;
  if (!c.basicInfo || typeof c.basicInfo !== 'object' || typeof c.basicInfo.name !== 'string' || !c.basicInfo.name.trim()) {
    return null;
  }
  if (!c.ratings || typeof c.ratings !== 'object' || typeof c.ratings.overall !== 'number') {
    return null;
  }
  if (!c.attributes || typeof c.attributes !== 'object') return null;
  if (typeof c.shortBio !== 'string') return null;
  if (JSON.stringify(c).length > 48_000) return null;
  const pub = toPublicCard(c as PlayerProfile);
  if (typeof c.signature === 'string' && c.signature.length > 0 && c.signature.length <= 128) {
    pub.signature = c.signature;
  }
  return pub;
}

export interface ResolvedCardRefs {
  cards: PlayerProfile[];
}

/**
 * Resolves a single browser-supplied inline card object:
 * - If it has no `revision` and matches a server-stored card, returns the server's OWN stored
 *   object marked trusted.
 * - Otherwise returns the sanitized object, marked trusted ONLY if its incoming signature verifies.
 * - Untrusted inline cards keep working as owner-only chat context and are NEVER marked trusted.
 */
export function resolveInlineCardObject(
  rawCard: unknown,
  poolByKey: Map<string, PlayerProfile>,
  signingSecret?: string,
): PlayerProfile | null {
  const sanitized = sanitizeIncomingCard(rawCard);
  if (!sanitized) return null;
  const key = getCardKey(sanitized);
  const stored = !sanitized.revision ? poolByKey.get(key) : undefined;
  if (stored) return markCardTrusted(stored);
  if (verifyCardSignature(sanitized, signingSecret)) {
    return markCardTrusted(sanitized);
  }
  return sanitized;
}

/**
 * Resolves a list of card references (`{ key }` or `{ card }`) against the server's calibrated
 * pool and batched archive lookups. Trust is tracked strictly per returned object instance
 * (`markCardTrusted`), never merged into a shared key set.
 */
export async function resolveCardRefs(
  rawRefs: unknown,
  deps: {
    pool: () => Promise<PlayerProfile[]>;
    readSlug: (slug: string) => Promise<PlayerProfile | null>;
    signingSecret?: string;
  },
  maxCount: number,
): Promise<ResolvedCardRefs> {
  if (!Array.isArray(rawRefs) || rawRefs.length === 0) {
    return { cards: [] };
  }
  const slice = rawRefs.slice(0, maxCount);
  const poolCards = await deps.pool().catch(() => [] as PlayerProfile[]);
  const poolByKey = new Map<string, PlayerProfile>();
  for (const p of poolCards) poolByKey.set(getCardKey(p), markCardTrusted(p));

  const cards: PlayerProfile[] = [];
  const seen = new Set<string>();
  const missingArchiveKeys: string[] = [];

  for (const item of slice) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.key === 'string') {
      const k = entry.key.trim();
      if (!k || k.length > 120 || seen.has(k)) continue;
      const fromPool = poolByKey.get(k);
      if (fromPool) {
        seen.add(k);
        cards.push(markCardTrusted(fromPool));
      } else if (missingArchiveKeys.length < 30 && cardKeyToArchiveSlug(k)) {
        seen.add(k);
        missingArchiveKeys.push(k);
      }
      continue;
    }
    if (entry.card && typeof entry.card === 'object') {
      const resolved = resolveInlineCardObject(entry.card, poolByKey, deps.signingSecret);
      if (!resolved) continue;
      const key = getCardKey(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      cards.push(resolved);
    }
  }

  if (missingArchiveKeys.length > 0) {
    const fetched = await Promise.all(
      missingArchiveKeys.map(async (key) => {
        const slug = cardKeyToArchiveSlug(key);
        if (!slug) return null;
        return deps.readSlug(slug).catch(() => null);
      }),
    );
    for (const card of fetched) {
      if (!card) continue;
      cards.push(markCardTrusted(card));
    }
  }

  return { cards };
}

/** Resolves a single card by exact card key or exact pointer/archive slug (no wildcards). */
export async function lookupSingleStoredCard(
  keyOrSlug: string,
  deps: {
    pool: () => Promise<PlayerProfile[]>;
    readSlug: (slug: string) => Promise<PlayerProfile | null>;
  },
): Promise<PlayerProfile | null> {
  const clean = keyOrSlug.trim();
  if (!clean || clean.length > 120 || /[%*,?\s]/.test(clean)) return null;

  // Card key format `<base>:<edition>:<moment>`
  if (clean.includes(':')) {
    const pool = await deps.pool().catch(() => [] as PlayerProfile[]);
    const inPool = pool.find((p) => getCardKey(p) === clean);
    if (inPool) return markCardTrusted(inPool);
    const archiveSlug = cardKeyToArchiveSlug(clean);
    if (!archiveSlug) return null;
    const archived = await deps.readSlug(archiveSlug).catch(() => null);
    if (archived) return markCardTrusted(archived);
    // Fallback to pointer slug for current/prime keys whose archive row may not exist for legacy cards.
    const [base, edition] = clean.split(':');
    if (edition === 'current') {
      const ptr = await deps.readSlug(base).catch(() => null);
      return ptr && getCardKey(ptr) === clean ? markCardTrusted(ptr) : null;
    }
    if (edition === 'prime') {
      const ptr = await deps.readSlug(`prime-${base}`).catch(() => null);
      return ptr && getCardKey(ptr) === clean ? markCardTrusted(ptr) : null;
    }
    return null;
  }

  // Exact slug format (`<slug>`, `prime-<slug>`, `<base>--<edition>--<moment>`)
  if (!/^[a-z0-9-]+(?:--[a-z_]+--[a-z0-9-]+(?:--rev-[a-z0-9]+)?)?$/i.test(clean)) return null;
  const found = await deps.readSlug(clean).catch(() => null);
  return found ? markCardTrusted(found) : null;
}

/** Checks if a card matches an unrevised server-stored copy by key (for sharing / trusted checks). */
export async function findStoredMatch(
  card: PlayerProfile,
  deps: {
    pool: () => Promise<PlayerProfile[]>;
    readSlug: (slug: string) => Promise<PlayerProfile | null>;
  },
): Promise<PlayerProfile | null> {
  if (card.revision) return null;
  const key = getCardKey(card);
  const byKey = await lookupSingleStoredCard(key, deps);
  if (byKey) return markCardTrusted(byKey);
  const base = toBasePlayerSlug(card.basicInfo.name);
  const edition = cardEdition(card);
  if (edition === 'current' || edition === 'prime') {
    const ptr = await deps.readSlug(edition === 'prime' ? `prime-${base}` : base).catch(() => null);
    if (ptr && getCardKey(ptr) === key) return markCardTrusted(ptr);
  }
  return null;
}
