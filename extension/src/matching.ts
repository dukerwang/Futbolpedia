import type { CardOutline } from './types';

/**
 * Normalizes and matches highlighted player names or search queries against Futbolpedia's
 * published card outlines. Pure and DOM-free so it can be unit tested directly.
 */

const CHAR_REPLACEMENTS: Record<string, string> = {
  ø: 'o',
  Ø: 'o',
  ł: 'l',
  Ł: 'l',
  đ: 'd',
  Đ: 'd',
  ß: 'ss',
  æ: 'ae',
  Æ: 'ae',
  œ: 'oe',
  Œ: 'oe',
  ı: 'i',
};

/** Strips diacritics, punctuation, and extra whitespace for forgiving player matching. */
export function normalizeQuery(raw: string): string {
  const mapped = raw.replace(/[øØłŁđĐßæÆœŒı]/g, (ch) => CHAR_REPLACEMENTS[ch] ?? ch);
  return mapped
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Cleans highlighted text from web pages (strips surrounding quotes, bracketed shirt numbers or
 * footnotes like "[1]", and trailing punctuation) while preserving readable casing for Scout.
 */
export function cleanSelectionText(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/^[\s"'“”‘’()[\].,;:!?]+|[\s"'“”‘’()[\].,;:!?]+$/g, '')
    .replace(/^(?:#\d{1,2}\s+|\d{1,2}\s*[.)\-–—]\s*)+/, '')
    .replace(/^[\s"'“”‘’()[\].,;:!?]+|[\s"'“”‘’()[\].,;:!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

const EDITION_PRIORITY: Record<string, number> = {
  current: 0,
  prime: 1,
  era: 2,
  season_snapshot: 3,
  retro: 4,
};

export function editionPriority(card: CardOutline): number {
  const type = card.version?.type;
  if (!type) return card.isCurrentRating ? 0 : 5;
  return EDITION_PRIORITY[type] ?? 5;
}

/** Groups cards belonging to the same player name (normalized), ordered Current → Prime → Era. */
export function versionsForPlayer(cards: CardOutline[], playerName: string): CardOutline[] {
  const target = normalizeQuery(playerName);
  if (!target) return [];
  return cards
    .filter((c) => normalizeQuery(c.basicInfo.name) === target)
    .sort((a, b) => editionPriority(a) - editionPriority(b) || b.ratings.overall - a.ratings.overall);
}

export interface SearchMatch {
  card: CardOutline;
  versionsCount: number;
  score: number;
}

/**
 * Searches published card outlines and collapses multiple versions of the same player to their
 * primary card (Current Form first, then Prime, then highest Overall), returning ranked matches.
 */
export function searchCards(cards: CardOutline[], rawQuery: string, limit = 30): SearchMatch[] {
  const q = normalizeQuery(rawQuery);

  // Deduplicate by player name so the browse list shows one row per player with a version count.
  const grouped = new Map<string, CardOutline[]>();
  for (const card of cards) {
    const playerKey = normalizeQuery(card.basicInfo.name);
    if (!playerKey) continue;
    const list = grouped.get(playerKey);
    if (list) list.push(card);
    else grouped.set(playerKey, [card]);
  }

  const scored: SearchMatch[] = [];
  for (const [playerKey, versions] of grouped.entries()) {
    versions.sort((a, b) => editionPriority(a) - editionPriority(b) || b.ratings.overall - a.ratings.overall);
    const primary = versions[0];

    if (!q) {
      scored.push({ card: primary, versionsCount: versions.length, score: primary.ratings.overall });
      continue;
    }

    const nameTokens = playerKey.split(' ').filter(Boolean);
    const queryTokens = q.split(' ').filter(Boolean);
    const clubNorm = normalizeQuery(primary.basicInfo.club);
    const posNorm = normalizeQuery(primary.basicInfo.position);
    const archetypeNorm = normalizeQuery(primary.archetype ?? '');

    let score = 0;
    if (playerKey === q) {
      score = 1000;
    } else if (nameTokens.some((tok) => tok === q)) {
      // Exact surname or mononym match ("Saka" -> "Bukayo Saka", "Pedri" -> "Pedri").
      score = 880;
    } else if (playerKey.startsWith(q)) {
      score = 820;
    } else if (queryTokens.every((qt) => nameTokens.some((nt) => nt.startsWith(qt)))) {
      score = 760;
    } else if (queryTokens.every((qt) => playerKey.includes(qt))) {
      score = 680;
    } else if (clubNorm && clubNorm.includes(q) && q.length >= 3) {
      score = 420;
    } else if ((posNorm === q || (archetypeNorm && archetypeNorm.includes(q))) && q.length >= 2) {
      score = 320;
    }

    if (score > 0) {
      // Tie-break by Overall rating and prefer current-form cards slightly.
      score += primary.ratings.overall * 0.5 + (primary.isCurrentRating ? 2 : 0);
      scored.push({ card: primary, versionsCount: versions.length, score });
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.card.ratings.overall - a.card.ratings.overall ||
      a.card.basicInfo.name.localeCompare(b.card.basicInfo.name),
  );

  return scored.slice(0, limit);
}

/**
 * Picks a single auto-open match for a right-click highlighted selection. Only auto-opens when
 * the selection strongly identifies one player (exact name, exact surname, or unambiguous token
 * match), otherwise leaves the search list visible so the user can choose.
 */
export function pickSelectionAutoMatch(cards: CardOutline[], rawSelection: string): CardOutline | null {
  const cleaned = cleanSelectionText(rawSelection);
  if (!cleaned) return null;
  const matches = searchCards(cards, cleaned, 5);
  if (matches.length === 0) return null;

  const top = matches[0];
  if (top.score >= 1000) return top.card; // Exact full-name match
  if (matches.length === 1 && top.score >= 760) return top.card; // Only strong match
  if (top.score >= 880 && matches[1] && top.score - matches[1].score >= 80) return top.card;
  return null;
}
