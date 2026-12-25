/**
 * URL builders for Futbolpedia's live site and read-only card APIs.
 */

export const FUTBOLPEDIA_ORIGIN = 'https://futbolpedia.org';

export function cardsIndexUrl(origin = FUTBOLPEDIA_ORIGIN): string {
  return `${origin}/api/cards`;
}

export function singleCardUrl(cardKey: string, origin = FUTBOLPEDIA_ORIGIN): string {
  return `${origin}/api/cards/card?key=${encodeURIComponent(cardKey)}`;
}

export function cardPageUrl(cardPath: string | null | undefined, origin = FUTBOLPEDIA_ORIGIN): string {
  if (!cardPath || !cardPath.startsWith('/')) return `${origin}/`;
  return `${origin}${cardPath}`;
}

export function scoutUrl(playerName: string, origin = FUTBOLPEDIA_ORIGIN): string {
  const clean = playerName.trim().slice(0, 80);
  if (!clean) return `${origin}/#/scout`;
  return `${origin}/#/scout?name=${encodeURIComponent(clean)}`;
}

export function homeUrl(origin = FUTBOLPEDIA_ORIGIN): string {
  return `${origin}/`;
}

export function privacyUrl(origin = FUTBOLPEDIA_ORIGIN): string {
  return `${origin}/privacy`;
}
