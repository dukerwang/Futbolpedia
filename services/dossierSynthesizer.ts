import { Type } from '@google/genai';
import type {
  AgeCurveOutlook,
  AgeCurvePhase,
  ArchetypeAnalysis,
  Attributes,
  DefiningMoment,
  DossierConfidence,
  DossierVersion,
  DossierVersionType,
  GoalkeeperAttributes,
  PeerPlacement,
  PlayerProfile,
  PreferredFoot,
  ScoutingDebate,
} from '../types';
import {
  ATTRIBUTE_KEYS,
  CANONICAL_POSITIONS,
  GK_ATTRIBUTE_LABELS,
  normalizeClub,
  normalizePosition,
  resolveLiberoPosition,
  TIER_BAND_IDS,
  TIER_BAND_MAP,
  TierBandId,
} from '../constants/ratingTiers';
import { DOSSIER_SYNTHESIS_SYSTEM_INSTRUCTION } from '../prompts/dossierPrompt';
import { generateStructured, getCurrentSeasonInfo } from './aiClient';
import {
  STRENGTH_ITEM_SCHEMA,
  WEAKNESS_ITEM_SCHEMA,
  toTraitLines,
  type RawStrength,
  type RawWeakness,
} from './cardTraits';
import {
  findProfileManagerGroundingIssues,
  scrubProfileManagerMentions,
  type FutbolpediaVerifiedFacts,
} from './profileManagerGrounding';
import type { ApiFootballPlayerFactSheet } from './groundingService';
import {
  EDITION_NAME_RE,
  formatEraQualifier,
  formatPrimeWindow,
  formWindowFor,
  isValidEvaluationDate,
  seasonMatches,
  todayIso,
  toBasePlayerSlug,
} from './dossierCards';
import { applyPeerPlacement } from './ratingPlacement';
import { cardFigureIssues, checkCardFigures } from './cardFigures';
import { evidenceConfirmsFoot, filterMomentsToWindow } from './cardOutput';

const OUTFIELD_ATTRIBUTES_SCHEMA = {
  type: Type.OBJECT,
  properties: Object.fromEntries(ATTRIBUTE_KEYS.map((key) => [key, { type: Type.NUMBER }])),
  required: [...ATTRIBUTE_KEYS],
};

const GK_ATTRIBUTES_SCHEMA = {
  type: Type.OBJECT,
  properties: Object.fromEntries(
    Object.keys(GK_ATTRIBUTE_LABELS).map((key) => [key, { type: Type.INTEGER, minimum: 1, maximum: 99 }]),
  ),
  required: Object.keys(GK_ATTRIBUTE_LABELS),
};

/**
 * A goalkeeper attribute the card can show: a whole number from 1 to 99. A missing, non-numeric or
 * runaway value (the model has returned 7e199) becomes 0, which validation sends back for a retry.
 */
const cleanGkAttribute = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value > 100) return 0;
  return Math.max(0, Math.min(99, Math.round(value)));
};

const DOSSIER_VERSION_TYPES: DossierVersionType[] = ['current', 'prime', 'season_snapshot', 'era', 'retro'];

/** Career phases in age order, with the oldest age each one covers when the model's is unusable. */
const AGE_CURVE_PHASES: Array<[AgeCurvePhase, number]> = [
  ['Emergent Runway', 21],
  ['Prime Ascent', 25],
  ['Apex Window', 30],
  ['Post-Peak Adaptation', 34],
  ['Late Career Mastery', Infinity],
];

export const PLAYER_PROFILE_SYNTHESIS_SCHEMA: Record<string, unknown> = {
  type: Type.OBJECT,
  properties: {
    version: {
      type: Type.OBJECT,
      description:
        'Mandatory card edition and temporal dating object. Identifies whether this card represents current form (the level played over the 12 months up to the evaluation date) or a historical version, along with the exact snapshot date.',
      properties: {
        type: {
          type: Type.STRING,
          enum: DOSSIER_VERSION_TYPES,
          description: "Card edition type. 'current' rates the level he has played at over the 12 months up to the evaluation date.",
        },
        label: {
          type: Type.STRING,
          description:
            "Card title label: 'Current Form (<Mon> <Year>)', 'Prime Zenith (<Window>)', 'Season (<Season>)' or '<Era> era (<Window>)'.",
        },
        evaluationDate: {
          type: Type.STRING,
          description:
            'Exact ISO date (YYYY-MM-DD) of this evaluation snapshot (current system date for active players, or a verified date from the last season of the window for prime and era cards).',
        },
        seasonOrEra: {
          type: Type.STRING,
          description:
            'Season formatted YYYY-YY: for a current card, the season in progress (the app records the 12-month window it rates). For a prime or era card, the window from its first season to its last (YYYY-YY for one season).',
        },
        primeWindow: {
          type: Type.OBJECT,
          nullable: true,
          description:
            "Prime and era cards only: the first and last season of the window, each formatted YYYY-YY (YYYY for calendar-year leagues). For a prime, the two or three consecutive seasons when the player was at his best; for an era, the seasons that define the version the user asked for (the same season twice for a one-season era). Null for current and season cards; the app sets a current card's 12-month window itself.",
          properties: {
            startSeason: { type: Type.STRING },
            endSeason: { type: Type.STRING },
          },
          required: ['startSeason', 'endSeason'],
        },
        peakContext: {
          type: Type.STRING,
          nullable: true,
          description:
            'For prime dossiers: concise analytical explanation of why this stretch was the player at his best (his level, role and the evidence for it). For era dossiers: what defined this version of him in those seasons. Argues his football: never matches missed, durability, team trophies or fame. Null for current players.',
        },
      },
      required: ['type', 'label', 'evaluationDate', 'seasonOrEra'],
    },
    calibration: {
      type: Type.OBJECT,
      description:
        'Mandatory pre-rating calibration and grounding verification step. Fix the tier band, peer comparison, top spike attributes, true flaws, and verified head coach BEFORE assigning numbers.',
      properties: {
        tierBand: {
          type: Type.STRING,
          enum: [...TIER_BAND_IDS],
          description: 'Exact tier band ID from Section III.',
        },
        peerBenchmark: {
          type: Type.STRING,
          description:
            '1-2 real-world positional peers (with their approximate ratings) that pin down where this player sits inside the tier.',
        },
        peerPlacement: {
          type: Type.OBJECT,
          description:
            'Who was the better footballer, judged against other players in <calibrated_peer_ledger> (names exactly as listed). Overall must sit above every betterThan peer, equal to every levelWith peer and below every notAsGoodAs peer. Empty arrays when there is no ledger.',
          properties: {
            betterThan: { type: Type.ARRAY, items: { type: Type.STRING } },
            levelWith: { type: Type.ARRAY, items: { type: Type.STRING } },
            notAsGoodAs: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['betterThan', 'levelWith', 'notAsGoodAs'],
        },
        signatureSpikes: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '3-4 attribute keys that define the player’s elite ceiling.',
        },
        genuineFlaws: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '2-3 attribute keys that reflect genuine limitations in his toolkit.',
        },
        verifiedCurrentHeadCoach: {
          type: Type.STRING,
          nullable: true,
          description:
            'Set ONLY if <factual_foundation> explicitly confirms the current head coach of the player’s current club. Set to null if unconfirmed, historical, or if sources conflict.',
        },
        conflictingManagerReports: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'List any former/sacked/conflicting manager names mentioned in search so prose avoids citing them as current.',
        },
      },
      required: [
        'tierBand',
        'peerBenchmark',
        'peerPlacement',
        'signatureSpikes',
        'genuineFlaws',
        'verifiedCurrentHeadCoach',
        'conflictingManagerReports',
      ],
    },
    basicInfo: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING },
        age: { type: Type.NUMBER },
        nationality: { type: Type.STRING },
        club: { type: Type.STRING },
        primaryPosition: {
          type: Type.STRING,
          enum: [...CANONICAL_POSITIONS],
        },
        secondaryPosition: {
          type: Type.STRING,
          enum: ['None', ...CANONICAL_POSITIONS],
        },
        preferredFoot: {
          type: Type.STRING,
          enum: ['Right', 'Left', 'Two-footed'],
          nullable: true,
          description:
            'Preferred foot ONLY when confirmed by the gathered evidence; return null if the evidence does not state it.',
        },
        height: { type: Type.STRING },
        weight: { type: Type.STRING },
      },
      required: [
        'name',
        'age',
        'nationality',
        'club',
        'primaryPosition',
        'secondaryPosition',
        'height',
        'weight',
      ],
    },
    ratings: {
      type: Type.OBJECT,
      properties: {
        overall: { type: Type.NUMBER },
        potential: { type: Type.NUMBER },
      },
      required: ['overall', 'potential'],
    },
    strengths: {
      type: Type.ARRAY,
      description: '3-5 strengths of this player, each one his own rather than his position\'s.',
      items: STRENGTH_ITEM_SCHEMA,
    },
    weaknesses: {
      type: Type.ARRAY,
      description: '2-4 limitations that cost him in the role this card rates, each one his own rather than his position\'s.',
      items: WEAKNESS_ITEM_SCHEMA,
    },
    attributes: OUTFIELD_ATTRIBUTES_SCHEMA,
    goalkeeperAttributes: GK_ATTRIBUTES_SCHEMA,
    shortBio: { type: Type.STRING },
    shareLine: {
      type: Type.STRING,
      description:
        'One sentence, at most 140 characters, saying what this card concludes about the player at this version. Read on its own as a link preview, so it must make sense without the card and quote no numbers.',
    },
    playstyleAndRole: {
      type: Type.OBJECT,
      properties: {
        playstyle: {
          type: Type.OBJECT,
          properties: {
            archetype: { type: Type.STRING },
            description: { type: Type.STRING },
          },
          required: ['archetype', 'description'],
        },
        bestRoles: { type: Type.ARRAY, items: { type: Type.STRING } },
      },
      required: ['playstyle', 'bestRoles'],
    },
    latestUpdate: {
      type: Type.STRING,
      description: 'Current cards: concise current-season form and status grounded in verified facts. Historical cards: may be empty string "".',
    },
    ceilingPath: {
      type: Type.STRING,
      nullable: true,
      description:
        'Current cards with potential > overall ONLY: 2-3 crisp sentences on the specific traits, decisions, or physical/tactical steps required to reach his Potential rating. Return null on historical cards or when potential equals overall.',
    },
    confidence: {
      type: Type.OBJECT,
      description: 'Scouting confidence, evidence grading, and sample reliability.',
      properties: {
        grade: {
          type: Type.STRING,
          enum: ['A', 'B', 'C'],
          description:
            'A = Elite sample (>80 senior starts, multi-season stability), B = Moderate sample (20-80 starts, league transition), C = Limited sample (<20 starts, youth prospect, injury quarantine).',
        },
        sampleSize: {
          type: Type.STRING,
          description: 'The competitive senior sample evaluated, with its size and competitions.',
        },
        dataGaps: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Specific data gaps, small sample anomalies, or unproven competition translations (Protocol P).',
        },
        verdict: {
          type: Type.STRING,
          description:
            '1 concise sentence on how sure the card is of its rating, from the evidence and the sample. A thin sample makes it less sure; it is never an argument for a higher or lower rating.',
        },
      },
      required: ['grade', 'sampleSize', 'dataGaps', 'verdict'],
    },
    archetypeAnalysis: {
      type: Type.OBJECT,
      description: 'Stylistic comparison (optional) and tactical fit analysis.',
      properties: {
        playsLikeBlend: {
          type: Type.STRING,
          nullable: true,
          description:
            'Strictly optional, style-only (never rating level). Current cards: 1-line blend of 1-2 recognizable references matching his mechanics and habits, or null if forced. Historical cards: a Modern Touchpoint linking his style to 1-2 recognizable modern players only when it genuinely helps a reader picture him; return null for singular archetypes rather than forcing a weak comparison.',
        },
        tacticalSynergy: {
          type: Type.STRING,
          description: 'Best System: the optimal tactical setup, formation, and partner dynamic that unlocks his ceiling.',
        },
        tacticalKryptonite: {
          type: Type.STRING,
          description: 'Tactical Weak Spot: the setup, press scheme, or matchup dynamic that isolates and exploits his limitations.',
        },
      },
      required: ['tacticalSynergy', 'tacticalKryptonite'],
    },
    definingMoments: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          year: { type: Type.STRING },
          title: { type: Type.STRING },
          description: { type: Type.STRING },
        },
        required: ['year', 'title', 'description'],
      },
      description:
        'Historical cards ONLY: 2 to 3 season-level Defining Seasons strictly inside version.seasonOrEra, grounded in the career record without inventing match details. Must be empty [] on current cards.',
    },
  },
  required: [
    'version',
    'calibration',
    'basicInfo',
    'ratings',
    'strengths',
    'weaknesses',
    'attributes',
    'shortBio',
    'playstyleAndRole',
    'latestUpdate',
    'confidence',
    'archetypeAnalysis',
    'definingMoments',
  ],
};

export interface RawSynthesizedProfile {
  version?: Partial<Omit<DossierVersion, 'id'>>;
  calibration?: {
    tierBand: TierBandId;
    peerBenchmark: string;
    peerPlacement?: PeerPlacement;
    signatureSpikes: string[];
    genuineFlaws: string[];
    verifiedCurrentHeadCoach?: string | null;
    conflictingManagerReports?: string[];
  };
  basicInfo?: {
    name?: string;
    age?: number;
    nationality?: string;
    club?: string;
    position?: string;
    primaryPosition?: string;
    secondaryPosition?: string;
    preferredFoot?: PreferredFoot | string | null;
    height?: string;
    weight?: string;
  };
  ratings?: { overall?: number; potential?: number };
  strengths?: Array<RawStrength | string>;
  weaknesses?: Array<RawWeakness | string>;
  attributes?: Partial<Attributes>;
  goalkeeperAttributes?: Partial<GoalkeeperAttributes>;
  shortBio?: string;
  shareLine?: string;
  playstyleAndRole?: {
    playstyle?: { archetype?: string; description?: string };
    bestRoles?: string[];
  };
  latestUpdate?: string;
  ceilingPath?: string | null;
  confidence?: Partial<DossierConfidence>;
  scoutingDebate?: Partial<ScoutingDebate>;
  archetypeAnalysis?: Partial<ArchetypeAnalysis>;
  ageCurve?: Partial<AgeCurveOutlook>;
  definingMoments?: Array<Partial<DefiningMoment>>;
}

export const createDefaultProfile = (): PlayerProfile => {
  const defaultAttributes = Object.fromEntries(
    ATTRIBUTE_KEYS.map((key) => [key, 0]),
  ) as Record<keyof Attributes, number>;
  return {
    basicInfo: {
      name: 'N/A',
      age: 0,
      nationality: 'N/A',
      club: 'N/A',
      position: 'N/A',
      height: 'N/A',
      weight: 'N/A',
    },
    ratings: { overall: 0, potential: 0 },
    strengths: [],
    weaknesses: [],
    attributes: defaultAttributes,
    shortBio: 'Bio not available.',
    playstyleAndRole: {
      playstyle: { archetype: 'N/A', description: 'Playstyle not available.' },
      bestRoles: [],
    },
    latestUpdate: 'Update not available.',
  };
};

/** The longest `shareLine` a card keeps; a longer one is dropped rather than cut mid-sentence. */
export const SHARE_LINE_MAX_CHARS = 140;

/** A card's share line, cleaned: no citation marks, wrapping quotes or extra spaces, never too long. */
export const cleanShareLine = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const line = raw
    .replace(/\s*\[[\d\s,]+\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“‘]+|["'”’]+$/g, '')
    .trim();
  return line && line.length <= SHARE_LINE_MAX_CHARS ? line : undefined;
};

export const sanitizeProfileData = (
  raw: RawSynthesizedProfile | Partial<PlayerProfile> | null,
): PlayerProfile => {
  const defaults = createDefaultProfile();
  if (!raw) return defaults;
  const r = raw as RawSynthesizedProfile;

  const rawBasic = r.basicInfo ?? {};
  const primaryPos = rawBasic.primaryPosition;
  const secondaryPos = rawBasic.secondaryPosition;
  const combinedPosition =
    primaryPos && primaryPos !== 'N/A'
      ? secondaryPos && secondaryPos !== 'None' && secondaryPos !== primaryPos
        ? `${primaryPos}/${secondaryPos}`
        : primaryPos
      : rawBasic.position || 'N/A';

  const normalizeFoot = (v: unknown): PreferredFoot | undefined => {
    if (typeof v !== 'string') return undefined;
    const t = v.trim().toLowerCase();
    if (t === 'right' || t === 'right-footed') return 'Right';
    if (t === 'left' || t === 'left-footed') return 'Left';
    if (t === 'two-footed' || t === 'both' || t === 'either' || t === 'ambidextrous') return 'Two-footed';
    return undefined;
  };
  const preferredFoot = normalizeFoot(rawBasic.preferredFoot);

  const sanitized: PlayerProfile = {
    basicInfo: {
      name: rawBasic.name || defaults.basicInfo.name,
      age: typeof rawBasic.age === 'number' ? rawBasic.age : defaults.basicInfo.age,
      nationality: rawBasic.nationality || defaults.basicInfo.nationality,
      club: normalizeClub(rawBasic.club || defaults.basicInfo.club),
      position: normalizePosition(combinedPosition),
      ...(preferredFoot ? { preferredFoot } : {}),
      height: rawBasic.height || 'N/A',
      weight: rawBasic.weight || 'N/A',
    },
    cardVersion: 2,
    ratings: {
      overall: Math.round(raw.ratings?.overall ?? defaults.ratings.overall),
      potential: Math.max(
        Math.round(raw.ratings?.overall ?? defaults.ratings.overall),
        Math.round(raw.ratings?.potential ?? defaults.ratings.potential),
      ),
    },
    attributes: { ...defaults.attributes, ...raw.attributes },
    playstyleAndRole: {
      playstyle: {
        archetype:
          raw.playstyleAndRole?.playstyle?.archetype ||
          defaults.playstyleAndRole.playstyle.archetype,
        description:
          raw.playstyleAndRole?.playstyle?.description ||
          defaults.playstyleAndRole.playstyle.description,
      },
      bestRoles: Array.isArray(raw.playstyleAndRole?.bestRoles)
        ? raw.playstyleAndRole!.bestRoles
        : [],
    },
    strengths: toTraitLines(raw.strengths, 'strength'),
    weaknesses: toTraitLines(raw.weaknesses, 'weakness'),
    shortBio: raw.shortBio || defaults.shortBio,
    latestUpdate: raw.latestUpdate || defaults.latestUpdate,
  };

  const gkAttributes = raw.goalkeeperAttributes;
  const positionLower = sanitized.basicInfo.position.toLowerCase();
  if (
    gkAttributes &&
    Object.keys(gkAttributes).length > 0 &&
    (positionLower.includes('goalkeeper') || positionLower.includes('gk'))
  ) {
    sanitized.goalkeeperAttributes = Object.fromEntries(
      Object.keys(GK_ATTRIBUTE_LABELS).map((key) => [
        key,
        cleanGkAttribute((gkAttributes as Record<string, unknown>)[key]),
      ]),
    ) as unknown as GoalkeeperAttributes;
  } else {
    delete sanitized.goalkeeperAttributes;
  }

  const isZeroMeasurement = (s: string): boolean =>
    /^0['"]?0?['"]?$/.test(s.trim()) || /^0\s*(lbs|kg|cm)?$/i.test(s.trim());

  if (
    !sanitized.basicInfo.height ||
    sanitized.basicInfo.height === 'N/A' ||
    isZeroMeasurement(sanitized.basicInfo.height)
  ) {
    sanitized.basicInfo.height = 'N/A';
  }
  if (
    !sanitized.basicInfo.weight ||
    sanitized.basicInfo.weight === 'N/A' ||
    isZeroMeasurement(sanitized.basicInfo.weight)
  ) {
    sanitized.basicInfo.weight = 'N/A';
  }

  const clean = (str: string): string => (str || '').replace(/\s*\[[\d\s,]+\]\s*/g, ' ').trim();

  sanitized.shortBio = clean(sanitized.shortBio);
  const shareLine = cleanShareLine(raw.shareLine);
  if (shareLine) sanitized.shareLine = shareLine;
  else delete sanitized.shareLine;
  sanitized.latestUpdate = clean(sanitized.latestUpdate);
  const rawCeiling = typeof r.ceilingPath === 'string' ? clean(r.ceilingPath) : '';
  if (rawCeiling && !/^(?:null|none|n\/a)$/i.test(rawCeiling)) {
    sanitized.ceilingPath = rawCeiling;
  }
  sanitized.strengths = sanitized.strengths.map(clean);
  sanitized.weaknesses = sanitized.weaknesses.map(clean);
  sanitized.playstyleAndRole.playstyle.archetype = clean(
    sanitized.playstyleAndRole.playstyle.archetype,
  );
  sanitized.playstyleAndRole.playstyle.description = clean(
    sanitized.playstyleAndRole.playstyle.description,
  );
  sanitized.playstyleAndRole.bestRoles = sanitized.playstyleAndRole.bestRoles.map(clean);

  // Card versioning & temporal dating. Dates are never invented here: a historical card
  // without a valid peak date stays undated and is excluded from the shared database.
  const { year, month, currentSeason } = getCurrentSeasonInfo();

  const rawVersion = r.version;
  const inferredType =
    rawVersion?.type || (EDITION_NAME_RE.test(sanitized.basicInfo.name) ? 'prime' : 'current');
  const rawDate = rawVersion?.evaluationDate;
  const evaluationDate = isValidEvaluationDate(rawDate)
    ? rawDate
    : inferredType === 'current'
      ? todayIso()
      : '';

  // A prime or era card's window comes from its first and last season; one season is a window too.
  const rawSeason = rawVersion?.seasonOrEra?.trim() ?? '';
  const window =
    inferredType === 'prime' || inferredType === 'era'
      ? formatPrimeWindow(rawVersion?.primeWindow?.startSeason, rawVersion?.primeWindow?.endSeason) ??
        formatPrimeWindow(rawSeason, rawSeason)
      : null;
  const seasonOrEra =
    window?.seasonOrEra || rawSeason || (inferredType === 'current' ? currentSeason : '');
  const versionLabel =
    inferredType === 'prime'
      ? seasonOrEra
        ? `Prime Zenith (${seasonOrEra})`
        : 'Prime Zenith'
      : rawVersion?.label?.trim() ||
        (inferredType === 'current' ? `Current Form (${month} ${year})` : 'Prime Zenith');
  const peakContext = rawVersion?.peakContext?.trim() || null;

  sanitized.version = {
    id: `${toBasePlayerSlug(sanitized.basicInfo.name)}-${inferredType}-${evaluationDate || 'undated'}`,
    type: inferredType,
    label: clean(versionLabel),
    evaluationDate,
    seasonOrEra: clean(seasonOrEra),
    peakContext: peakContext ? clean(peakContext) : null,
    ...(window
      ? {
          primeWindow: {
            startSeason: rawVersion?.primeWindow?.startSeason?.trim() || rawSeason,
            endSeason: rawVersion?.primeWindow?.endSeason?.trim() || rawSeason,
          },
        }
      : {}),
  };
  if (evaluationDate) sanitized.evaluationDate = evaluationDate;

  const rawCalib = r.calibration;
  if (Array.isArray(rawCalib?.signatureSpikes) && rawCalib.signatureSpikes.length > 0) {
    sanitized.signatureSpikes = rawCalib.signatureSpikes.map(clean);
  }
  if (Array.isArray(rawCalib?.genuineFlaws) && rawCalib.genuineFlaws.length > 0) {
    sanitized.genuineFlaws = rawCalib.genuineFlaws.map(clean);
  }
  if (rawCalib?.peerBenchmark) {
    sanitized.peerBenchmark = clean(rawCalib.peerBenchmark);
  }

  // Enhanced dossier fields: Confidence & Evidence Grade
  const rawConf = r.confidence;
  if (rawConf) {
    sanitized.confidence = {
      grade: rawConf.grade === 'A' || rawConf.grade === 'C' ? rawConf.grade : 'B',
      sampleSize: clean(rawConf.sampleSize || 'Top-flight competitive sample'),
      dataGaps: Array.isArray(rawConf.dataGaps) ? rawConf.dataGaps.map(clean) : [],
      verdict: clean(rawConf.verdict || 'Evaluation calibrated against position peer baselines.'),
    };
  }

  // Scouting Debate (+2 / -2 OVR)
  const rawDebate = r.scoutingDebate;
  if (rawDebate && (rawDebate.caseForHigher || rawDebate.caseForLower)) {
    sanitized.scoutingDebate = {
      caseForHigher: clean(
        rawDebate.caseForHigher ||
          'Elite underlying metrics and game-breaking gravity point to a higher ceiling.',
      ),
      caseForLower: clean(
        rawDebate.caseForLower ||
          'Defensive exposure or systemic dependencies introduce variance against top opposition.',
      ),
    };
  }

  // Archetype Analysis & Tactical Fit (playsLikeBlend is strictly nullable)
  const rawArch = r.archetypeAnalysis;
  if (rawArch) {
    const rawBlend = typeof rawArch.playsLikeBlend === 'string' ? clean(rawArch.playsLikeBlend) : '';
    const playsLikeBlend = rawBlend && !/^(?:null|none|n\/a)$/i.test(rawBlend) ? rawBlend : null;
    const holisticProjection = typeof rawArch.holisticProjection === 'string' ? clean(rawArch.holisticProjection) : '';
    const playstyleTags = Array.isArray(rawArch.playstyleTags)
      ? rawArch.playstyleTags.map(clean).filter(Boolean).slice(0, 6)
      : [];
    sanitized.archetypeAnalysis = {
      playsLikeBlend,
      ...(holisticProjection ? { holisticProjection } : {}),
      ...(playstyleTags.length > 0 ? { playstyleTags } : {}),
      tacticalSynergy: clean(rawArch.tacticalSynergy || ''),
      tacticalKryptonite: clean(rawArch.tacticalKryptonite || ''),
    };
  }

  // Career Curve
  const rawAge = r.ageCurve;
  if (rawAge) {
    const byAge =
      AGE_CURVE_PHASES.find(([, maxAge]) => sanitized.basicInfo.age <= maxAge) ??
      AGE_CURVE_PHASES[AGE_CURVE_PHASES.length - 1];
    sanitized.ageCurve = {
      phase: AGE_CURVE_PHASES.find(([phase]) => phase === rawAge.phase)?.[0] ?? byAge[0],
      trajectoryNote: clean(rawAge.trajectoryNote || ''),
    };
  }

  // Defining Moments
  const rawMoments = r.definingMoments;
  if (Array.isArray(rawMoments) && rawMoments.length > 0) {
    sanitized.definingMoments = rawMoments
      .filter((m) => m && (m.title || m.year))
      .map((m) => ({
        year: clean(m.year || ''),
        title: clean(m.title || ''),
        description: clean(m.description || ''),
      }));
  }

  return sanitized;
};

function resolveEffectiveVerifiedFacts(
  raw: RawSynthesizedProfile,
  profile: PlayerProfile,
  explicitVerifiedFacts: FutbolpediaVerifiedFacts | null,
  isHistorical: boolean,
  foundationText?: string,
  apiPlayer?: ApiFootballPlayerFactSheet | null,
): FutbolpediaVerifiedFacts | null {
  if (isHistorical) return null;
  const supplementalCorpus = [
    foundationText,
    apiPlayer?.currentClub ?? undefined,
    profile.basicInfo.name,
    profile.basicInfo.club,
  ].filter((v): v is string => Boolean(v));

  if (explicitVerifiedFacts) {
    return {
      ...explicitVerifiedFacts,
      supplementalCorpus: [
        ...(explicitVerifiedFacts.supplementalCorpus ?? []),
        ...supplementalCorpus,
      ],
    };
  }
  if (!raw.calibration) return null;
  return {
    currentClub: profile.basicInfo.club,
    // API-Football's coach record lags managerial changes, so it is never a fallback here.
    currentHeadCoach: raw.calibration.verifiedCurrentHeadCoach ?? null,
    conflictingManagerReports: raw.calibration.conflictingManagerReports ?? [],
    season2526Stats: null,
    recentForm: null,
    injuryStatus: null,
    majorAwards: [],
    tacticalRole: null,
    mobilitySummary: null,
    supplementalCorpus,
  };
}

/**
 * Reconciles outfield attributes against an Overall rating: enforces signature spike floors,
 * elite 88+ max-spike parity, genuine flaw ceilings, and a spiky spread (max - min >= 12).
 * Shared by synthesis (`enforceCalibrationInvariants`) and post-panel calibration (`applyCalibrationResult`).
 */
export function reconcileOutfieldAttributes(
  inputAttrs: Attributes,
  overall: number,
  signatureSpikes: readonly string[] | undefined,
  genuineFlaws: readonly string[] | undefined,
): Attributes {
  const attrs: Attributes = { ...inputAttrs };
  if (overall < 60) return attrs;
  const vals = Object.values(attrs).filter((v): v is number => typeof v === 'number');
  if (vals.length === 0 || vals.some((v) => v <= 0)) return attrs;

  const spikes = (signatureSpikes ?? []).filter((k): k is keyof Attributes => k in attrs);
  const spikeSet = new Set<keyof Attributes>(spikes);
  const flaws = (genuineFlaws ?? []).filter(
    (k): k is keyof Attributes => k in attrs && !spikeSet.has(k as keyof Attributes),
  );

  // 1. Ensure every declared signature spike reaches at least overall - 2
  for (const spikeKey of spikes) {
    const val = attrs[spikeKey];
    if (typeof val === 'number' && val < overall - 2) {
      attrs[spikeKey] = Math.min(99, Math.max(overall - 1, val));
    }
  }

  // 2. For elite cards (overall >= 88), ensure at least one attribute reaches overall
  const currentMax = Math.max(...Object.values(attrs));
  if (overall >= 88 && currentMax < overall - 1) {
    const primarySpike =
      spikes[0] ??
      (Object.entries(attrs).sort((a, b) => b[1] - a[1])[0]?.[0] as keyof Attributes);
    if (primarySpike) {
      attrs[primarySpike] = Math.min(99, overall);
    }
  }

  // 3. Ensure every declared genuine flaw stays below max(82, overall - 2)
  const flawCeiling = Math.max(82, overall - 2) - 2;
  for (const flawKey of flaws) {
    const val = attrs[flawKey];
    if (typeof val === 'number' && val >= Math.max(82, overall - 2)) {
      attrs[flawKey] = Math.max(45, Math.min(78, flawCeiling));
    }
  }

  // 4. Guarantee a spiky attribute spread (max - min >= 12)
  const updatedVals = Object.values(attrs);
  const maxAttr = Math.max(...updatedVals);
  const minAttr = Math.min(...updatedVals);
  if (maxAttr - minAttr < 12) {
    const targetFlawKey =
      flaws[0] ??
      (Object.entries(attrs)
        .filter(([k]) => !spikeSet.has(k as keyof Attributes))
        .sort((a, b) => a[1] - b[1])[0]?.[0] as keyof Attributes);
    if (targetFlawKey) {
      attrs[targetFlawKey] = Math.max(40, maxAttr - 14);
    }
  }

  return attrs;
}

/**
 * Deterministically enforces numerical calibration invariants in 0ms so minor model
 * boundary slips (tierBand vs Overall, spike floor, flaw ceiling, or attribute spread)
 * never trigger a 4-second retry LLM call.
 */
function enforceCalibrationInvariants(
  raw: RawSynthesizedProfile,
  profile: PlayerProfile,
  isHistorical: boolean,
): PlayerProfile {
  const tierBandId = raw.calibration?.tierBand;
  const tierDef = tierBandId ? TIER_BAND_MAP[tierBandId] : undefined;

  if (tierDef && profile.ratings.overall > 0) {
    if (profile.ratings.overall < tierDef.min - 1) {
      profile.ratings.overall = tierDef.min;
    } else if (profile.ratings.overall > tierDef.max + 1) {
      profile.ratings.overall = tierDef.max;
    }
    profile.ratings.potential = isHistorical
      ? profile.ratings.overall
      : Math.max(profile.ratings.overall, profile.ratings.potential);
  }

  const overall = profile.ratings.overall;
  const isGK = profile.basicInfo.position.toLowerCase().includes('goalkeeper');

  if (!isGK && overall >= 60) {
    profile.attributes = reconcileOutfieldAttributes(
      profile.attributes,
      overall,
      raw.calibration?.signatureSpikes,
      raw.calibration?.genuineFlaws,
    );
  }

  return profile;
}

/**
 * Pins the card edition to what the route asked for, regardless of what the model returned.
 * Current cards always carry today's date. Historical cards keep the model's verified peak date
 * and are never relabelled "current".
 */
export function applyVersionRules(
  profile: PlayerProfile,
  isHistorical: boolean,
  requestedSeason?: string | null,
  requestedEra?: string | null,
): PlayerProfile {
  const v = profile.version;
  if (!v) return profile;
  const { month, year, currentSeason } = getCurrentSeasonInfo();
  const base = toBasePlayerSlug(profile.basicInfo.name);

  if (!isHistorical) {
    const today = todayIso();
    return {
      ...profile,
      evaluationDate: today,
      version: {
        ...v,
        primeWindow: undefined,
        id: `${base}-current-${today}`,
        type: 'current',
        evaluationDate: today,
        formWindow: formWindowFor(today),
        seasonOrEra: currentSeason,
        label: `Current Form (${month} ${year})`,
        peakContext: null,
      },
    };
  }

  if (requestedSeason) {
    // A named season is a season card, never the player's prime, even when the model picked
    // a peak edition. An unconfirmed date stays empty so validation asks for it.
    const season = v.type === 'current' ? '' : v.seasonOrEra || '';
    const date = v.type === 'current' ? '' : v.evaluationDate || '';
    const { evaluationDate: _today, ...rest } = profile;
    return {
      ...rest,
      ...(date ? { evaluationDate: date } : {}),
      version: {
        ...v,
        primeWindow: undefined,
        id: `${base}-season_snapshot-${date || 'undated'}`,
        type: 'season_snapshot',
        label: season ? `Season (${season})` : 'Season',
        evaluationDate: date,
        seasonOrEra: season,
        peakContext: v.type === 'current' ? null : v.peakContext ?? null,
      },
    };
  }

  if (requestedEra) {
    // A named version is an era card, whatever edition the model picked. Its window and date
    // come from the model; when it gave none, they stay empty so validation asks for them.
    const fromModel = v.type !== 'current';
    const window = fromModel
      ? formatPrimeWindow(v.primeWindow?.startSeason, v.primeWindow?.endSeason)
      : null;
    const date = fromModel ? v.evaluationDate || '' : '';
    const name = formatEraQualifier(requestedEra);
    const { evaluationDate: _today, ...rest } = profile;
    return {
      ...rest,
      ...(date ? { evaluationDate: date } : {}),
      version: {
        ...v,
        id: `${base}-era-${window?.seasonOrEra || 'undated'}`,
        type: 'era',
        qualifier: requestedEra.trim(),
        label: window ? `${name} era (${window.seasonOrEra})` : `${name} era`,
        evaluationDate: date,
        seasonOrEra: window?.seasonOrEra ?? '',
        primeWindow: window ? v.primeWindow : undefined,
        peakContext: fromModel ? v.peakContext ?? null : null,
      },
    };
  }

  if (v.type === 'current') {
    // The model labelled a peak request as current form, so sanitize dated, seasoned and
    // labelled it as today's card. None of that describes a peak: leave it undated so
    // validation asks for the real peak date.
    const { evaluationDate: _today, ...rest } = profile;
    return {
      ...rest,
      version: {
        ...v,
        id: `${base}-prime-undated`,
        type: 'prime',
        label: 'Prime Zenith',
        evaluationDate: '',
        seasonOrEra: '',
        primeWindow: undefined,
      },
    };
  }

  return {
    ...profile,
    version: {
      ...v,
      id: `${base}-${v.type}-${v.evaluationDate || 'undated'}`,
    },
  };
}

/** A prime window longer than this is a career, not a version. */
const MAX_PRIME_WINDOW_SEASONS = 3;
/** A prime is a level he sustained, so it spans at least this many seasons; one season is a season card. */
export const MIN_PRIME_WINDOW_SEASONS = 2;

function findSynthesisValidationIssues(
  raw: RawSynthesizedProfile,
  profile: PlayerProfile,
  verifiedFacts: FutbolpediaVerifiedFacts | null,
  requestedSeason?: string | null,
): string[] {
  const issues: string[] = [];

  if (requestedSeason && !seasonMatches(profile.version?.seasonOrEra, requestedSeason)) {
    issues.push(
      `The user asked for the player in ${requestedSeason}. Rate that season's version of him: set version.seasonOrEra to that season (YYYY-YY) and version.evaluationDate to a real date from it.`,
    );
  }

  if (verifiedFacts) {
    const managerIssues = findProfileManagerGroundingIssues(profile, verifiedFacts);
    issues.push(...managerIssues);
  }

  const isEra = profile.version?.type === 'era';
  const windowed = profile.version?.type === 'prime' || isEra;
  const primeWindow = windowed
    ? formatPrimeWindow(profile.version?.primeWindow?.startSeason, profile.version?.primeWindow?.endSeason)
    : null;
  if (windowed && !primeWindow) {
    issues.push(
      isEra
        ? 'The era card has no valid window. Set version.primeWindow to the first and last season (YYYY-YY each) of the seasons that define the version of the player the user asked for.'
        : 'The prime card has no valid window. Set version.primeWindow to the first and last season (YYYY-YY each) of the stretch when the player was at his best.',
    );
  }
  if (primeWindow && primeWindow.seasons > MAX_PRIME_WINDOW_SEASONS) {
    issues.push(
      isEra
        ? `An era card rates one version of the player, not a whole spell: the window ${primeWindow.seasonOrEra} covers ${primeWindow.seasons} seasons. Narrow version.primeWindow to the seasons (at most ${MAX_PRIME_WINDOW_SEASONS}) when he was most fully that version and at his best in it, and rate that level.`
        : `A prime is the player's best stretch, not his career: the window ${primeWindow.seasonOrEra} covers ${primeWindow.seasons} seasons. Narrow version.primeWindow to the seasons (at most ${MAX_PRIME_WINDOW_SEASONS}) when he played at his very highest level, and rate that level.`,
    );
  }

  if (primeWindow && !isEra && primeWindow.seasons < MIN_PRIME_WINDOW_SEASONS) {
    issues.push(
      `A prime is a level the player sustained, not one season: the window ${primeWindow.seasonOrEra} covers ${primeWindow.seasons} season. Widen version.primeWindow to the ${MIN_PRIME_WINDOW_SEASONS} or ${MAX_PRIME_WINDOW_SEASONS} consecutive seasons when he played at his highest level, and rate the level he sustained across them.`,
    );
  }

  if (profile.version && profile.version.type !== 'current' && !profile.version.evaluationDate) {
    issues.push(
      'The historical card has no valid date. Set version.evaluationDate to a real YYYY-MM-DD date from the season this card rates and version.seasonOrEra to that season.',
    );
  }

  const isGK = profile.basicInfo.position.toLowerCase().includes('goalkeeper');
  const overall = profile.ratings.overall;
  if (isGK && overall >= 60) {
    const missing = Object.keys(GK_ATTRIBUTE_LABELS).filter(
      (key) => !((profile.goalkeeperAttributes?.[key as keyof GoalkeeperAttributes] ?? 0) > 0),
    );
    if (missing.length > 0) {
      issues.push(
        `Goalkeeper attributes ${missing.join(', ')} are missing, 0 or not a number from 1 to 99. Populate all 7 goalkeeperAttributes with real whole-number ratings.`,
      );
    }
  }
  if (!isGK && overall >= 60) {
    const vals = Object.values(profile.attributes).filter(
      (v): v is number => typeof v === 'number',
    );
    if (vals.some((v) => v <= 0)) {
      issues.push(
        'One or more outfield attributes were set to 0 for an identifiable professional player. Populate all 25 attributes with real values.',
      );
    }
  }

  const isHistoricalCard = profile.version ? profile.version.type !== 'current' : false;
  if (!isHistoricalCard && profile.ratings.potential > profile.ratings.overall && !profile.ceilingPath?.trim()) {
    issues.push(
      'This current card has potential > overall, so ceilingPath is required: write 2 to 3 crisp sentences explaining what traits, decisions, or steps must click for him to reach his ceiling.',
    );
  }

  return issues;
}

export interface SynthesizeDossierParams {
  rawMessage: string;
  isHistorical: boolean;
  foundationText: string;
  verifiedFacts: FutbolpediaVerifiedFacts | null;
  verifiedFactsBlock: string;
  apiPlayer?: ApiFootballPlayerFactSheet | null;
  lockedDossiersBlock: string;
  savedDossiersBlock: string;
  peerLedgerBlock?: string;
  /** The cards behind peerLedgerBlock, which the model's peer placement is checked against. */
  peerLedgerCards?: PlayerProfile[];
  /** Calibrated anchor ladder + optional secondary live peers for the fixed-pipeline fallback. */
  ratingContextBlock?: string;
  priorTrajectoryBlock?: string;
  /** A past season to rate instead of the player's prime ("2005-06" or a bare "2006"). */
  requestedSeason?: string | null;
  /** A named version of the player to rate instead of his prime (see TurnRoute.requestedEra). */
  requestedEra?: string | null;
  /** The name the card goes under: the one football coverage commonly calls him by. */
  cardName?: string | null;
}

/** What a card's version is: the requested season, era, prime, or current form. */
export interface RatingVersionParams {
  isHistorical: boolean;
  requestedSeason?: string | null;
  requestedEra?: string | null;
}

/**
 * The version rules a rating is written under: what the card rates (a season, an era, a prime
 * window, or the 12-month current form window) and how it is dated. Shared by synthesis and the
 * agentic rater (`agenticRater.ts`), so both write the same version of the player.
 */
export function buildTemporalRules(params: RatingVersionParams): string {
  const { year, month, currentSeason } = getCurrentSeasonInfo();
  const currentDateIso = todayIso();
  const formWindow = formWindowFor(currentDateIso);

  return params.requestedSeason
    ? `
    - SEASON DATED CARD EVALUATION (${params.requestedSeason}): Rate the player exactly as he was in the ${params.requestedSeason} season — not his career peak, not his career as a whole, and not who he became later. Wherever he was in his development or decline that season, the card reflects it.
    - DATING REQUIREMENT: Set \`version.type\` = "season_snapshot", \`version.seasonOrEra\` = that season formatted YYYY-YY (for a bare year, the season the grounding shows he is best remembered for in that year), \`version.evaluationDate\` = a verified date from that season (YYYY-MM-DD), \`version.label\` = "Season (<Season>)", and \`version.peakContext\` = 1–2 sentences on his club, role and output that season.
    - basicInfo (club, age) describes him in that season. Set \`ratings.potential\` to the ceiling he projected to from that season, which can exceed Overall for a young player.
    - Disregard his ${year} status (retired, manager, veteran) when rating attributes and Overall.`
    : params.requestedEra
    ? `
    - ERA DATED CARD EVALUATION ("${params.requestedEra}"): The user asked for the version of the player they call "${params.requestedEra}": a stage of his career defined by its years, named after the club, role or phase he is identified with in it. Rate that version of him: not his career as a whole, not his prime unless those seasons are his prime, and not who he became later.
    - THE ERA IS A WINDOW: Identify the consecutive seasons that define that version, at most ${MAX_PRIME_WINDOW_SEASONS}. When that stage of his career lasted longer, choose the stretch when he was most fully that version and at his best in it, judged by his level as a footballer rather than his output, trophies or awards. Rate the level he sustained across the window. The attributes describe him across it (Consistency is how reliably he played at that level through it).
    - ERA DATING REQUIREMENT: Set \`version.type\` = "era", \`version.primeWindow\` = { startSeason, endSeason } (YYYY-YY each, YYYY for calendar-year leagues; the same season twice for a one-season window), \`version.seasonOrEra\` = the window from its first season to its last (YYYY-YY for one season), \`version.evaluationDate\` = a verified date from the window's last season (YYYY-MM-DD), \`version.label\` = "<Era> era (<Window>)", and \`version.peakContext\` = 1–2 sentences on what defined this version of him in those seasons: his club, role and level, and the evidence for it.
    - basicInfo (club, age) describes him in the window's middle season; name the club he played for through most of it.
    - Because an era card rates a level he realized, set \`ratings.potential\` equal to \`ratings.overall\`.
    - Disregard his ${year} status (retired, manager, veteran) when rating attributes and Overall.`
    : params.isHistorical
    ? `
    - HISTORICAL / PRIME DATED CARD EVALUATION: Evaluate the player in his prime on the exact same 1–99 scale as modern players (zero nostalgia inflation, zero conservative underselling).
    - THE PRIME IS A WINDOW: His prime is the stretch of consecutive seasons when he played at his highest level, two or three seasons, never a single season: one outstanding season is a season card, not a prime. Choose it by when he was the best footballer he ever was, not by when his goals, assists, trophies or awards peaked. Rate the level he sustained across that window: his standard as a footballer in those seasons, not one season's spike and not his career, longevity, trophy count or legacy. Honours count only as evidence of how good he was then. The attributes describe him across the window (Consistency is how reliably he played at that level through it).
    - PRIME DATING REQUIREMENT: Set \`version.type\` = "prime", \`version.primeWindow\` = { startSeason, endSeason } (YYYY-YY each, YYYY for calendar-year leagues), \`version.seasonOrEra\` = the window from its first season to its last, \`version.evaluationDate\` = a verified date from the window's last season (YYYY-MM-DD), \`version.label\` = "Prime Zenith (<Window>)", and \`version.peakContext\` = 1–2 sentences on why this stretch was the player at his best: his level, role and the evidence for it.
    - basicInfo (club, age) describes him in the window's middle season; name the club he played for through most of it.
    - Rate the peak at the level of footballer he was, using the whole scale: 96–98 when he was among the greatest footballers the game has produced, weighed by mastery and impact (Section II) as every position is. Being the best at his position does not by itself fix a band, up or down; place him against the calibrated peers instead.
    - Because a prime dossier represents the player's realized peak level, set \`ratings.potential\` equal to \`ratings.overall\`, even when injury or illness cut his career short.
    - Disregard their ${year} status (retired, manager, veteran) when rating attributes and Overall.`
    : `
    - CURRENT FORM DATED CARD EVALUATION (${month} ${year}, Season ${currentSeason}, Date: ${currentDateIso}): Ground basicInfo (club, age, height, weight) and latestUpdate strictly in <deterministic_bio_record> and <factual_foundation>.
    - DATING REQUIREMENT: Set \`version.type\` = "current", \`version.evaluationDate\` = "${currentDateIso}", \`version.seasonOrEra\` = "${currentSeason}", \`version.label\` = "Current Form (${month} ${year})", and \`version.peakContext\` = null.
    - THE FORM WINDOW (${formWindow.from} to ${formWindow.to}): Rate the level he has played at over these 12 months, in the matches he played: the end of last season and this season so far. Matches within the window count equally, wherever in it they fall. Neither a few recent weeks nor his reputation from before the window moves the rating; only a lasting change the evidence shows does (age-related decline, an injury that changed how he plays, a new role), and then the card says so. The attributes describe him across the window.
    - EVIDENCE FOR THE WINDOW: His career record covers the seasons before this one, including the part of the window that falls in them; where it and the live season record differ on this season, the live record is the newer. A search point marked older than the current season still counts when it is dated inside the window.
    - NO REPUTATION LAG OR CARRY: Neither sets the band. Rate a level he has reached in the window in full in his current Overall, never holding part of it back in Potential, and add nothing for a standing the window's football doesn't support.
    - Individual awards, rankings and team campaigns from the window are evidence of how he played; none of them sets a band.
    - Set \`calibration.verifiedCurrentHeadCoach\` ONLY if <factual_foundation> explicitly confirms the current head coach of the player's current club as of ${month} ${year}. Never name a head coach or manager anywhere in the card's prose; the app attaches the verified manager separately.
    - If grounding shows the player started a recent match, treat them as match fit.
    - Never write a stat-based qualifier in latestUpdate without a specific verified number from the grounding data.`;
}

/** What a draft is finished against: its version, its name, and the facts that hold it. */
export type FinishDraftParams = RatingVersionParams &
  Pick<SynthesizeDossierParams, 'cardName' | 'apiPlayer' | 'peerLedgerCards' | 'verifiedFacts' | 'foundationText'>;

/**
 * Turns a model's draft into a card under the code rules, in 0ms: the name, the version rules, the
 * API-Football bio backfill, the calibration invariants, the comparisons (or else the model's
 * placement), and the manager scrub. Returns the card and what validation still finds wrong with
 * it, which synthesis sends back for one retry and the agentic rater returns with `submit_card`.
 */
export function finishSynthesisDraft(
  raw: RawSynthesizedProfile,
  params: FinishDraftParams,
): { profile: PlayerProfile; issues: string[]; figureIssues: string[] } {
  // One player, one name: the card always goes under the name he is commonly known by, so a
  // request by his full name or a nickname never publishes a second card for him.
  const named =
    params.cardName && raw.basicInfo
      ? { ...raw, basicInfo: { ...raw.basicInfo, name: params.cardName } }
      : raw;
  let profile = applyVersionRules(
    sanitizeProfileData(named),
    params.isHistorical,
    params.requestedSeason,
    params.requestedEra,
  );
  profile.basicInfo.position = resolveLiberoPosition(profile.basicInfo.position, params.isHistorical);

  // Deterministically backfill missing bio fields from API-Football on active players
  if (!params.isHistorical && params.apiPlayer) {
    const api = params.apiPlayer;
    if ((!profile.basicInfo.age || profile.basicInfo.age <= 0) && api.age) {
      profile.basicInfo.age = api.age;
    }
    if (profile.basicInfo.nationality === 'N/A' && api.nationality) {
      profile.basicInfo.nationality = api.nationality;
    }
    if (profile.basicInfo.height === 'N/A' && api.height) {
      profile.basicInfo.height = api.height;
    }
    if (profile.basicInfo.weight === 'N/A' && api.weight) {
      profile.basicInfo.weight = api.weight;
    }
    if (profile.basicInfo.club === 'N/A' && api.currentClub) {
      profile.basicInfo.club = normalizeClub(api.currentClub);
    }
  }

  // Enforce calibration invariants deterministically in 0ms
  profile = enforceCalibrationInvariants(raw, profile, params.isHistorical);
  if (
    profile.basicInfo.preferredFoot &&
    params.foundationText !== undefined &&
    !evidenceConfirmsFoot(params.foundationText, profile.basicInfo.preferredFoot, profile.basicInfo.name)
  ) {
    delete profile.basicInfo.preferredFoot;
  }
  if (params.isHistorical) {
    delete profile.ceilingPath;
    profile.definingMoments = filterMomentsToWindow(profile.definingMoments, profile.version?.seasonOrEra);
  } else {
    profile.definingMoments = [];
    if (profile.ratings.potential <= profile.ratings.overall) {
      delete profile.ceilingPath;
    }
  }
  if ((params.peerLedgerCards ?? []).length > 0) {
    profile = applyPeerPlacement(profile, raw.calibration?.peerPlacement, params.peerLedgerCards ?? [], params.isHistorical);
  }

  const effectiveVerifiedFacts = resolveEffectiveVerifiedFacts(
    raw,
    profile,
    params.verifiedFacts,
    params.isHistorical,
    params.foundationText,
    params.apiPlayer,
  );

  // Surgically scrub any unverified manager mention in 0ms rather than firing a second 4s LLM call
  if (effectiveVerifiedFacts) {
    const managerIssues = findProfileManagerGroundingIssues(profile, effectiveVerifiedFacts);
    if (managerIssues.length > 0) {
      profile = scrubProfileManagerMentions(profile, effectiveVerifiedFacts);
    }
  }

  const issues = findSynthesisValidationIssues(raw, profile, effectiveVerifiedFacts, params.requestedSeason);
  // Every figure in the card's prose is held to what the rating read (services/cardFigures.ts): the
  // card comes back with those sentences removed, and the findings let a rater rewrite them once.
  const figures = checkCardFigures(profile, params.foundationText, { historical: params.isHistorical });
  return { profile: figures.profile, issues, figureIssues: cardFigureIssues(figures.findings) };
}

export async function synthesizePlayerDossier(
  params: SynthesizeDossierParams,
): Promise<PlayerProfile> {
  const { year, month, currentSeason } = getCurrentSeasonInfo();
  const currentDateIso = todayIso();
  const temporalRules = buildTemporalRules(params);

  const basePrompt = `<context>System Date: ${month} ${year} (${currentDateIso}). Season: ${currentSeason}</context>
<factual_foundation>
${params.foundationText}
</factual_foundation>
${params.verifiedFactsBlock}
${params.priorTrajectoryBlock ?? ''}
${params.ratingContextBlock ?? ''}${params.peerLedgerBlock ?? ''}
${params.lockedDossiersBlock}
${params.savedDossiersBlock}
<synthesis_instructions>
${temporalRules}
- In <factual_foundation>, the live feed entries (his live season record, his club's live data and the club situation worked out from it) and his career record settle the facts they cover: his club, how often and where he has played, his numbers and his honours. A web entry that contradicts them describes another time. Lookups listed as not found, not covered or failed are unknowns: never fill them from memory, and list the ones the rating depends on in \`confidence.dataGaps\`.
- Those records settle facts, not how good he is. The tier, Overall, peer placement and every attribute are your scouting judgment of his football: his technique, decisions, movement, physical and mental qualities, and how he shapes matches, as an expert watching him play would judge them. Numbers and honours are evidence for that judgment, read against his role, team, league and minutes, never a formula for it, and a fuller record is no reason to lean on figures more. Where the figures and the football point different ways, the football decides, and the card says why. For a prime or era window, the record shows when he played and what he produced; choose the seasons when he played his best football, which his output may or may not track.
- Complete the \`calibration\` block first: choose the exact \`tierBand\` from Section III by how good a footballer this version of the player is (positional rank and honours are evidence, not the criterion), calibrated against <calibrated_anchor_ladder> when present, name 1-2 positional peers in \`peerBenchmark\`, fill \`peerPlacement\`, and identify \`signatureSpikes\` and \`genuineFlaws\`.
- Both \`weaknesses\` entries must describe genuine on-pitch football limitations (tactical, technical, physical, or decision-making trade-offs when he plays); never spend a weakness slot on injury history or availability.
- Ensure \`ratings.overall\` sits inside the integer range of your chosen \`calibration.tierBand\` and agrees with \`calibration.peerPlacement\`.
- \`version.peakContext\` and \`confidence.verdict\` argue his football. Matches or minutes missed, injuries, durability, the trophies and results his team won, and fame are never a case for a higher or lower rating; a thin sample belongs in \`confidence.grade\` and \`confidence.sampleSize\`.
- Make the 25 attributes reflect a realistic, spiky scouting profile where \`signatureSpikes\` are high and \`genuineFlaws\` stay low.${
    params.cardName ? `\n- Set \`basicInfo.name\` = "${params.cardName}", the name football coverage commonly calls him by.` : ''
  }
</synthesis_instructions>
<task>${params.rawMessage}</task>`;

  let lastIssues: string[] = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const attemptPrompt =
      attempt === 0 || lastIssues.length === 0
        ? basePrompt
        : `${basePrompt}\n\n<validation_retry>\nPrevious draft failed quality verification:\n- ${lastIssues.join('\n- ')}\nFix every listed issue while preserving accurate grounding.\n</validation_retry>`;

    const raw = await generateStructured<RawSynthesizedProfile>({
      task: 'synthesis',
      prompt: attemptPrompt,
      systemInstruction: DOSSIER_SYNTHESIS_SYSTEM_INSTRUCTION,
      schema: PLAYER_PROFILE_SYNTHESIS_SCHEMA,
    });

    const finished = finishSynthesisDraft(raw, params);
    const profile = finished.profile;
    // A blocking issue earns the retry, and the retry hears about unsupported figures too; figures
    // alone don't (the card is already gated), so the fallback pays no second synthesis for them.
    lastIssues = finished.issues.length ? [...finished.issues, ...finished.figureIssues] : [];

    if (lastIssues.length === 0) {
      return profile;
    }

    console.warn(`[DossierSynthesizer] Validation attempt ${attempt + 1} issues:`, lastIssues);

    if (attempt === 1) {
      return profile;
    }
  }

  throw new Error(`Dossier synthesis validation failed after retry: ${lastIssues.join('; ')}`);
}
