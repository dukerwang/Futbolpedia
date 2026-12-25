import type { Content, Part } from '@google/genai';
import type { Attributes, ChatMessage, GoalkeeperAttributes, PlayerProfile } from '../types';
import { ATTRIBUTE_LABELS, GK_ATTRIBUTE_LABELS } from '../constants/ratingTiers';
import { RATING_REASONS_RULE } from '../prompts/chatPrompt';
import { dataUrlToInlinePart } from './aiClient';
import { blockHistory } from './replyBlocks/registry';
import { formatComparisonLines } from './peerComparisonText';
import {
  currentRatingCase,
  formatIsoDate,
  foldPlayerName,
  getCardKey,
  getDossierEvaluationDate,
  isConfidentDossier,
  isDossierDated,
  isPlayerProfile,
  isPrimeCard,
  latestCardPerPlayer,
  toBasePlayerSlug,
} from './dossierCards';

/**
 * Dossiers as prompt context: serializing cards into chat history, finding the cards a message
 * refers to, and the locked / saved-archive / prior-rating blocks.
 */

/** "Finishing 97, Speed 92" for a card's highest attributes (above zero, or at least `min`). */
export const formatTopAttributes = (
  attributes: Partial<Attributes> | undefined,
  limit: number,
  min?: number,
): string =>
  Object.entries(attributes || {})
    .filter(([, v]) => typeof v === 'number' && (min === undefined ? v > 0 : v >= min))
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k, v]) => `${ATTRIBUTE_LABELS[k as keyof Attributes] || k} ${v}`)
    .join(', ');

export const isLegacyComparisonContent = (
  content: unknown,
): content is { summary?: string; players?: PlayerProfile[] } =>
  typeof content === 'object' &&
  content !== null &&
  'summary' in content &&
  'players' in content &&
  Array.isArray((content as { players?: unknown }).players);

const AUTHORED_DOSSIER_HEADER =
  '[DOSSIER YOU (Futbolpedia) PREVIOUSLY GENERATED — this is your authored analysis; stay consistent with it unless you explicitly revise a value and say so]';
const SAVED_DOSSIER_HEADER =
  "[USER'S SAVED DOSSIER — from their archive (generated in another conversation). Treat as authoritative when they ask you to reference saved/archived profiles.]";
export const REFERENCE_CARD_HEADER =
  '[CARD ON FILE — stored Futbolpedia card for reference; quote its figures accurately when citing it]';
export const CHALLENGE_CARD_HEADER =
  '[CARD UNDER REVIEW — stored Futbolpedia card the user is challenging]';
const SAVED_REFERENCE_HEADER =
  "[USER'S SAVED CARD — from their saved archive (generated in another conversation). Quote its figures accurately when citing it.]";

const CONFIDENCE_TEXT = { settled: 'settled', close: 'a close call' } as const;

/** The reasons behind a rating, as chat and Challenge read them; empty once the numbers have moved. */
const formatRatingCase = (p: PlayerProfile): string => {
  const c = currentRatingCase(p);
  if (!c) return '';
  const sure = [
    c.overallConfidence ? `Overall ${CONFIDENCE_TEXT[c.overallConfidence]}` : '',
    c.potentialConfidence ? `Potential ${CONFIDENCE_TEXT[c.potentialConfidence]}` : '',
  ].filter(Boolean);
  return [
    'Reasons behind this rating, from the day it was rated:',
    `- Overall: ${c.overall}`,
    c.potential ? `- Potential: ${c.potential}` : '',
    sure.length ? `- How sure: ${sure.join('; ')}${c.doubt ? `. ${c.doubt}` : ''}` : '',
    c.weighed.length ? `- Already weighed: ${c.weighed.join('; ')}` : '',
    c.wouldRaise ? `- Would raise it: ${c.wouldRaise}` : '',
    c.wouldLower ? `- Would lower it: ${c.wouldLower}` : '',
  ]
    .filter(Boolean)
    .join('\n');
};

const serializeCard = (p: PlayerProfile, header: string, compact = false, neutralRevision = false): string => {
  const bi = p.basicInfo;
  const attrs = p.goalkeeperAttributes
    ? Object.entries(p.goalkeeperAttributes)
        .map(([k, v]) => `${GK_ATTRIBUTE_LABELS[k as keyof GoalkeeperAttributes] ?? k} ${v}`)
        .join(', ')
    : Object.entries(p.attributes)
        .map(([k, v]) => `${ATTRIBUTE_LABELS[k as keyof Attributes] ?? k} ${v}`)
        .join(', ');
  const roles = p.playstyleAndRole?.bestRoles?.join(', ') || 'N/A';
  return [
    header,
    `Name: ${bi?.name} | Age: ${bi?.age} | Nationality: ${bi?.nationality} | Club: ${bi?.club} | Position: ${bi?.position}`,
    p.clubManager && !compact
      ? `Club manager (verified by live search on ${p.clubManager.verifiedOn}): ${p.clubManager.name}`
      : '',
    p.version
      ? `Edition: ${p.version.label} | Evaluated: ${getDossierEvaluationDate(p) ?? 'undated'}`
      : '',
    p.revision && !compact
      ? neutralRevision
        ? `Revision: this user's accepted challenge of the shared card in this conversation; the shared card is unchanged.`
        : `Revision: this user's accepted challenge of the shared card. Stay consistent with it in this conversation; the shared card is unchanged.`
      : '',
    `Overall: ${p.ratings?.overall} | Potential: ${p.ratings?.potential}`,
    neutralRevision ? formatRatingCase(p) : '',
    p.peerPlacement
      ? [
          p.peerPlacement.betterThan.length ? `Rated above: ${p.peerPlacement.betterThan.join(', ')}` : '',
          p.peerPlacement.levelWith.length ? `Level with: ${p.peerPlacement.levelWith.join(', ')}` : '',
          p.peerPlacement.notAsGoodAs.length ? `Rated below: ${p.peerPlacement.notAsGoodAs.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' | ')
      : '',
    p.peerComparisons?.length && !compact
      ? `Head to head, before any rating was set: ${formatComparisonLines(p.peerComparisons).join('; ')}`
      : '',
    `Archetype: ${p.playstyleAndRole?.playstyle?.archetype} | Best Roles: ${roles}`,
    `${p.goalkeeperAttributes ? 'Goalkeeper Attributes' : 'Attributes'} (0-99): ${attrs}`,
    p.strengths?.length ? `Strengths: ${p.strengths.join(' ')}` : '',
    p.weaknesses?.length ? `Weaknesses: ${p.weaknesses.join(' ')}` : '',
    p.playstyleAndRole?.playstyle?.description && !compact
      ? `Playstyle: ${p.playstyleAndRole.playstyle.description}`
      : '',
    p.shortBio && !compact ? `Bio: ${p.shortBio}` : '',
    p.latestUpdate && !compact ? `Latest Update: ${p.latestUpdate}` : '',
  ]
    .filter(Boolean)
    .join('\n');
};

export const serializeProfileForHistory = (p: PlayerProfile): string =>
  serializeCard(p, AUTHORED_DOSSIER_HEADER);

/** A stored card serialized as a neutral reference record for chat turns and `look_up_dossier`. */
export const serializeCardForReference = (p: PlayerProfile): string =>
  serializeCard(p, REFERENCE_CARD_HEADER, false, true);

/** A stored card serialized as the target card under review in Challenge mode. */
export const serializeCardForChallenge = (p: PlayerProfile): string =>
  serializeCard(p, CHALLENGE_CARD_HEADER, false, true);

/**
 * A peer's card for a rating to judge a new card against: who he is, the version, Overall and
 * placement, archetype and roles, every attribute, and his strengths and weaknesses. The bio,
 * Latest Update, playstyle prose and manager are left out to keep the prompt short.
 */
export const serializePeerCard = (p: PlayerProfile): string => serializeCard(p, '[PEER CARD]', true);

export const serializeLegacyComparisonForHistory = (content: {
  summary?: string;
  players?: PlayerProfile[];
}): string => {
  const players = (content.players || []).map(serializeProfileForHistory).join('\n\n');
  return [
    `[COMPARISON YOU (Futbolpedia) PREVIOUSLY GENERATED — stay consistent with these ratings unless you explicitly revise them]`,
    content.summary ? `Summary: ${content.summary}` : '',
    players,
  ]
    .filter(Boolean)
    .join('\n\n');
};

/** Every card the AI posted in this history, including players inside legacy comparisons. */
const historyCards = (history: ChatMessage[]): PlayerProfile[] => {
  const out: PlayerProfile[] = [];
  for (const msg of history) {
    if (msg.sender !== 'ai') continue;
    if (isPlayerProfile(msg.content)) {
      out.push(msg.content);
    } else if (isLegacyComparisonContent(msg.content)) {
      out.push(...(msg.content.players || []));
    }
  }
  return out;
};

const ANNOUNCED_DOSSIER_RE = /^Dossier generated for \*\*(.+?)\*\*/;

/**
 * The card an AI message announced. The chat shows a one-line stub for a new dossier while the
 * card lives in the conversation's profiles; the stub carries the card key (older stubs only the
 * name, which resolves to that player's newest card).
 */
export const announcedCard = (
  msg: ChatMessage,
  cards: PlayerProfile[],
): PlayerProfile | undefined => {
  if (msg.sender !== 'ai' || typeof msg.content !== 'string') return undefined;
  if (msg.dossierKey) {
    const hit = cards.find((p) => getCardKey(p) === msg.dossierKey);
    if (hit) return hit;
  }
  const name = msg.content.match(ANNOUNCED_DOSSIER_RE)?.[1];
  if (!name) return undefined;
  const folded = foldPlayerName(name);
  return cards.filter((p) => foldPlayerName(p.basicInfo.name) === folded).at(-1);
};

export const collectDossiersFromHistory = (history: ChatMessage[]): PlayerProfile[] =>
  historyCards(history).filter(isConfidentDossier);

export const mergeConversationDossiers = (
  history: ChatMessage[],
  conversationProfiles: PlayerProfile[] = [],
): PlayerProfile[] =>
  latestCardPerPlayer([
    ...collectDossiersFromHistory(history),
    ...conversationProfiles.filter(isConfidentDossier),
  ]);

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const findReferencedDossiers = (
  message: string,
  dossiers: PlayerProfile[],
  explicitNames: string[] = [],
): PlayerProfile[] => {
  if (dossiers.length === 0) return [];
  const matched = new Map<string, PlayerProfile>();

  // Accent-folded on both sides: "joao pedro" must find "João Pedro", and \b never matches
  // next to an accented letter.
  const checkText = [message, ...explicitNames].map(foldPlayerName).join(' ');

  for (const d of dossiers) {
    const name = foldPlayerName(d.basicInfo.name);
    const tokens = name.split(/\s+/).filter((t) => t.length >= 4);
    const hit =
      checkText.includes(name) ||
      tokens.some((t) => new RegExp(`\\b${escapeRegExp(t)}\\b`).test(checkText));
    if (hit) matched.set(getCardKey(d), d);
  }

  if (matched.size === 0 && /\b(he|him|his|they|them|their)\b/i.test(message)) {
    const latest = dossiers[dossiers.length - 1];
    matched.set(getCardKey(latest), latest);
  }

  return [...matched.values()];
};

/**
 * One card per player for a turn, so a player's current and prime cards never both get locked
 * and the wrong one can't win by list order. A current-form turn prefers the current card and a
 * historical turn the prime card; a player with only the other edition keeps it (Pelé has no
 * current card, an active player in a peak comparison has no prime card). Within the preferred
 * edition the later card wins, so list sources from broadest to most local.
 */
export const pickCardPerPlayer = (cards: PlayerProfile[], isHistorical: boolean): PlayerProfile[] => {
  const wanted = (p: PlayerProfile): boolean => isPrimeCard(p) === isHistorical;
  const byPlayer = new Map<string, PlayerProfile>();
  for (const p of cards) {
    const key = toBasePlayerSlug(p.basicInfo.name);
    const existing = byPlayer.get(key);
    if (!existing || wanted(p) || !wanted(existing)) byPlayer.set(key, p);
  }
  return [...byPlayer.values()];
};

/** The candidate card the user was most recently shown in this conversation, if any. */
export const mostRecentlyShownCard = (
  history: ChatMessage[],
  candidates: PlayerProfile[],
): PlayerProfile | undefined => {
  const byKey = new Map(candidates.map((p) => [getCardKey(p), p]));
  for (let i = history.length - 1; i >= 0; i--) {
    const content = history[i].content;
    if (history[i].sender === 'ai' && isPlayerProfile(content)) {
      const hit = byKey.get(getCardKey(content));
      if (hit) return hit;
    }
    const announced = announcedCard(history[i], candidates);
    if (announced) return announced;
  }
  return undefined;
};

export const buildLockedDossiersBlock = (dossiers: PlayerProfile[]): string => {
  if (dossiers.length === 0) return '';
  const body = dossiers.map(serializeProfileForHistory).join('\n\n');
  return `
    <locked_dossiers>
    The player(s) below were ALREADY rated earlier in this conversation. They are your settled analysis: any Overall, Potential or attribute value you state must match them exactly, never recomputed or drifted. They constrain what you say, not what you bring up: quote their numbers only where they help the reader, for the version under discussion. Only a player NOT listed here may be rated fresh from the factual foundation.
    ${body}
    </locked_dossiers>`;
};

export const REFERENCE_CARDS_INTRO =
  `Stored Futbolpedia card(s) in play for this conversation. Any Overall, Potential, or attribute number you state as the card's must match the card below exactly. ${RATING_REASONS_RULE} For a card without them, facts written on the card are that card's own case: when the user asks whether it is right, give the same answer you would to a neutral question after checking something outside the card (the player's current record or comparable cards), and say whether it looks high or low and why when this turn's evidence gives a concrete football reason. Give a number other than the card's, or name a higher or lower tier band, only when the user asks for one. Quote card numbers only where they help the reader, for the version under discussion.`;

/**
 * Chat's reference card block on the user turn side. Deduplicates by card key so every card
 * appears at most once. Separate from `buildLockedDossiersBlock`, which the rating path keeps
 * byte-identical.
 */
export const buildReferenceCardsBlock = (dossiers: PlayerProfile[]): string => {
  const seen = new Set<string>();
  const unique: PlayerProfile[] = [];
  for (const d of dossiers) {
    if (!d?.basicInfo?.name) continue;
    const key = getCardKey(d);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(d);
  }
  if (unique.length === 0) return '';
  const body = unique.map(serializeCardForReference).join('\n\n');
  return `
    <reference_cards>
    ${REFERENCE_CARDS_INTRO}
    ${body}
    </reference_cards>`;
};

export const wantsSavedDossierAccess = (message: string): boolean =>
  /\b(my|saved|archived|other|previous)\s+(dossiers?|profiles?|scouts?|ratings?)\b/i.test(
    message,
  ) ||
  /\bdossiers?\s+(i|I've|I have|I've got)\b/i.test(message) ||
  /\b(from|in)\s+my\s+(saved|archive|dossiers?|library|collection)\b/i.test(message) ||
  /\b(pull up|look up|check|use|reference|show|open|view|load)\s+(my|a|the)\s+(saved|archived)\b/i.test(
    message,
  ) ||
  (/\b(what|which|list|show)\b[\s\S]{0,40}\b(dossiers?|profiles?)\b/i.test(message) &&
    /\b(have|saved|got|my|archive)\b/i.test(message)) ||
  /\blist\s+(my\s+)?(saved\s+)?dossiers\b/i.test(message);

export const wantsSavedDossierInventory = (message: string): boolean =>
  /\b(what|which|list|show)\b/i.test(message) &&
  /\b(dossiers?|profiles?)\b/i.test(message) &&
  /\b(have|saved|got|my|archive|collection)\b/i.test(message) &&
  !/\b(rate|scout|profile|evaluate|analyze|breakdown|dossier)\s+(for|on|of)\b/i.test(message);

export const buildSavedDossiersBlock = (
  dossiers: PlayerProfile[],
  inventoryOnly: boolean,
): string => {
  const confident = dossiers.filter(isConfidentDossier);
  if (confident.length === 0) return '';
  if (inventoryOnly) {
    const rows = confident
      .map(
        (p) =>
          `- ${p.basicInfo.name}: ${p.ratings.overall} OVR (Pot ${p.ratings.potential}), ${p.basicInfo.club}, ${p.basicInfo.position}`,
      )
      .join('\n');
    return `
    <saved_dossier_archive>
    The user asked about dossiers they have saved on file (${confident.length} total). Index only — summarize this list conversationally if they want an overview; if they name a player, use their full saved dossier when provided.
    ${rows}
    </saved_dossier_archive>`;
  }
  const body = confident.map((p) => serializeCard(p, SAVED_DOSSIER_HEADER)).join('\n\n');
  return `
    <saved_dossiers>
    The user explicitly asked you to reference dossier(s) from their saved archive (profiles generated in other conversations). Use these exact ratings and attributes — do NOT regenerate or contradict them unless they ask for a fresh rating.
    ${body}
    </saved_dossiers>`;
};

/** Chat's saved-archive block: neutral reference framing for full cards, identical index for archive lists. */
export const buildChatSavedDossiersBlock = (
  dossiers: PlayerProfile[],
  inventoryOnly: boolean,
): string => {
  if (inventoryOnly) return buildSavedDossiersBlock(dossiers, true);
  const confident = dossiers.filter(isConfidentDossier);
  if (confident.length === 0) return '';
  const body = confident.map((p) => serializeCard(p, SAVED_REFERENCE_HEADER, false, true)).join('\n\n');
  return `
    <saved_dossiers>
    The user explicitly asked you to reference card(s) from their saved archive (cards from other conversations). Quote any Overall, Potential, or attribute from these cards accurately when citing them; they are reference cards on file, not verdicts you must defend.
    ${body}
    </saved_dossiers>`;
};

export const resolveSavedDossiersForRequest = (
  message: string,
  savedDossiers: PlayerProfile[],
  conversationDossiers: PlayerProfile[],
  explicitNames: string[] = [],
): { dossiers: PlayerProfile[]; inventoryOnly: boolean } => {
  const confident = latestCardPerPlayer(savedDossiers.filter(isConfidentDossier));
  if (confident.length === 0 || !wantsSavedDossierAccess(message)) {
    return { dossiers: [], inventoryOnly: false };
  }

  const referenced = findReferencedDossiers(message, confident, explicitNames);
  const inventoryOnly = wantsSavedDossierInventory(message) && referenced.length === 0;

  if (inventoryOnly || referenced.length === 0) return { dossiers: confident, inventoryOnly: true };

  const convKeys = new Set(conversationDossiers.map(getCardKey));
  const notInConversation = referenced.filter((p) => !convKeys.has(getCardKey(p)));
  return {
    dossiers: notInConversation.length > 0 ? notInConversation : referenced,
    inventoryOnly: false,
  };
};

const MAX_HISTORY_TURNS = 12;

/** Short neutral stub kept in `role: 'model'` history where a card appeared, matching `BLOCK_TEXT.card.toHistory`. */
export const formatCardHistoryStub = (p: PlayerProfile): string => {
  const versionLabel = p.version?.label || (p.version?.type === 'prime' ? 'prime' : 'current form');
  const overall = p.ratings?.overall;
  return `[shown: dossier card, ${p.basicInfo.name}${versionLabel ? ` (${versionLabel})` : ''}${overall != null ? `, Overall ${overall}` : ''}]`;
};

/**
 * Collects every card that should travel in chat's `<reference_cards>` block on the user turn:
 * explicitly referenced cards, every card shown in the history window (`MAX_HISTORY_TURNS`,
 * including announced cards, raw profile messages, and legacy comparisons), and every unposted
 * confident card held by the conversation. Deduplicated by `getCardKey` so each card appears once.
 */
export const collectChatReferenceCards = (args: {
  referenced?: PlayerProfile[];
  history: ChatMessage[];
  conversationProfiles?: PlayerProfile[];
}): PlayerProfile[] => {
  const seen = new Set<string>();
  const out: PlayerProfile[] = [];
  const add = (p: PlayerProfile | undefined) => {
    if (!p?.basicInfo?.name) return;
    const key = getCardKey(p);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };

  for (const p of args.referenced ?? []) add(p);

  const confidentConv = (args.conversationProfiles ?? []).filter(isConfidentDossier);
  for (const msg of args.history.slice(-MAX_HISTORY_TURNS)) {
    const isUser = msg.sender === 'user';
    const announced = announcedCard(msg, confidentConv);
    if (announced) {
      add(announced);
    } else if (isPlayerProfile(msg.content) && !isUser) {
      add(msg.content);
    } else if (isLegacyComparisonContent(msg.content) && !isUser) {
      for (const player of msg.content.players ?? []) add(player);
    }
  }

  for (const p of confidentConv) add(p);

  return out;
};

export const buildHistoryContents = (
  history: ChatMessage[],
  conversationProfiles: PlayerProfile[] = [],
): Content[] => {
  const geminiHistory: Content[] = [];
  const confidentConv = conversationProfiles.filter(isConfidentDossier);
  for (const msg of history.slice(-MAX_HISTORY_TURNS)) {
    const isUser = msg.sender === 'user';
    const parts: Part[] = [];
    // Keep only a short neutral stub in model history; full cards travel in `<reference_cards>`
    // on the user turn side so the chat analyst never reads a card as its own prior output.
    const announced = announcedCard(msg, confidentConv);

    if (announced) {
      parts.push({ text: formatCardHistoryStub(announced) });
    } else if (msg.blocks && !isUser) {
      // A reply stored as blocks is read in the order the reader saw it: each view as its stub.
      for (const block of msg.blocks) {
        const text = blockHistory(block);
        if (text) parts.push({ text });
      }
    } else if (typeof msg.content === 'string') {
      parts.push({ text: msg.content });
    } else if (isPlayerProfile(msg.content) && !isUser) {
      parts.push({ text: formatCardHistoryStub(msg.content) });
    } else if (isLegacyComparisonContent(msg.content) && !isUser) {
      if (msg.content.summary?.trim()) parts.push({ text: msg.content.summary.trim() });
      for (const player of msg.content.players ?? []) {
        if (player?.basicInfo?.name) parts.push({ text: formatCardHistoryStub(player) });
      }
    }

    if (msg.image && isUser) parts.push(dataUrlToInlinePart(msg.image));

    if (parts.length > 0) geminiHistory.push({ role: isUser ? 'user' : 'model', parts });
  }

  return geminiHistory;
};

/**
 * Formats prior authored ratings into a structured prompt block so Futbolpedia weighs
 * previous ratings and evaluation dates when generating a new rating for this player.
 */
export function buildPriorDossierTrajectoryBlock(
  priorDossiers: PlayerProfile[],
  targetPlayer: string,
): string {
  const datedPriors = priorDossiers.filter(isDossierDated);
  if (datedPriors.length === 0) return '';

  const entries = datedPriors.map((p) => {
    const date = p.evaluationDate || formatIsoDate(p.createdAt) || 'Previous Date';
    const edition = p.version?.label || (p.version?.type === 'prime' ? 'Prime Zenith' : 'Current Form');
    const topAttrs = formatTopAttributes(p.attributes, 4, 85);

    return `- [${edition} · Evaluated ${date}]: Overall ${p.ratings.overall} / Potential ${p.ratings.potential} (${p.basicInfo.club}, ${p.basicInfo.position})
  Archetype: ${p.playstyleAndRole?.playstyle?.archetype || 'N/A'}${topAttrs ? ` | Key Spikes: ${topAttrs}` : ''}`;
  });

  return `
<prior_authored_dossiers>
Futbolpedia previously authored the following dated dossier card(s) for ${targetPlayer}:
${entries.join('\n')}

TRAJECTORY & RATING MEMORY PROTOCOL:
You are authoring a new evaluation for this player. Factor in this authored historical baseline:
1. Explain or reflect what has changed since that evaluation date (form progression, tactical role change, trophy triumph, age decline, or steady consistency) rather than making arbitrary, ungrounded rating swings.
2. Maintain thoughtful longitudinal consistency while honoring verified recent trajectory.
</prior_authored_dossiers>`;
}
