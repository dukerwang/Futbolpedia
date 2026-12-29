import type { PlayerProfile } from '../types';
import type { ComparisonAnalysis, ComparisonMode } from './compareAnalysis';
import { cardEdition, getCardKey, getDossierEvaluationDate, toBasePlayerSlug } from './dossierCards';
import { cardPath } from './cardPaths';

/**
 * Browser-local personal memory for Scout, Player Card, and Compare:
 *   - Recent viewed cards (separated from explicit saves/follows)
 *   - Followed players (tracks a player across editions)
 *   - Dated Saved Judgments from Compare
 */

export const RECENT_CARDS_KEY = 'futbolpedia-recent-cards';
export const FOLLOWING_KEY = 'futbolpedia-following';
export const SAVED_JUDGMENTS_KEY = 'futbolpedia-judgments';

const MAX_RECENT = 20;
const MAX_JUDGMENTS = 60;

export interface RecentCardEntry {
  cardKey: string;
  path: string;
  name: string;
  editionLabel: string;
  overall: number;
  viewedAt: number;
}

export interface FollowedPlayer {
  playerSlug: string;
  name: string;
  followedAt: number;
  baseline: Record<
    string,
    {
      overall: number;
      club: string;
      edition: string;
      evaluationDate: string;
    }
  >;
}

export interface JudgmentSideSnapshot {
  cardKey: string;
  path: string;
  name: string;
  club: string;
  editionLabel: string;
  overall: number;
  evaluationDate: string;
}

export interface SavedJudgment {
  id: string;
  createdAt: number;
  question: string;
  mode: ComparisonMode;
  verdictNote: string;
  sideA: JudgmentSideSnapshot;
  sideB: JudgmentSideSnapshot;
  cachedAnalysis?: ComparisonAnalysis;
}

function readJson<T>(key: string, fallback: T): T {
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage blocked or full */
  }
}

// --- Recent viewed cards ---------------------------------------------------------------------

export function loadRecentCards(): RecentCardEntry[] {
  const list = readJson<RecentCardEntry[]>(RECENT_CARDS_KEY, []);
  return Array.isArray(list) ? list : [];
}

export function recordRecentCard(card: PlayerProfile, explicitPath?: string | null): RecentCardEntry[] {
  const cardKey = getCardKey(card);
  const path = explicitPath || cardPath(card) || `/p/${toBasePlayerSlug(card.basicInfo.name)}`;
  const entry: RecentCardEntry = {
    cardKey,
    path,
    name: card.basicInfo.name,
    editionLabel: card.version?.label ?? 'Current Form',
    overall: card.ratings.overall,
    viewedAt: Date.now(),
  };
  const next = [entry, ...loadRecentCards().filter((r) => r.cardKey !== cardKey)].slice(0, MAX_RECENT);
  writeJson(RECENT_CARDS_KEY, next);
  return next;
}

// --- Following (player-level across editions) ------------------------------------------------

export function loadFollowedPlayers(): FollowedPlayer[] {
  const list = readJson<FollowedPlayer[]>(FOLLOWING_KEY, []);
  return Array.isArray(list) ? list : [];
}

export function isFollowingPlayer(playerNameOrSlug: string): boolean {
  const slug = toBasePlayerSlug(playerNameOrSlug);
  return loadFollowedPlayers().some((f) => f.playerSlug === slug);
}

export function toggleFollowPlayer(card: PlayerProfile): { following: boolean; list: FollowedPlayer[] } {
  const slug = toBasePlayerSlug(card.basicInfo.name);
  const current = loadFollowedPlayers();
  const exists = current.some((f) => f.playerSlug === slug);
  if (exists) {
    const next = current.filter((f) => f.playerSlug !== slug);
    writeJson(FOLLOWING_KEY, next);
    return { following: false, list: next };
  }
  const key = getCardKey(card);
  const entry: FollowedPlayer = {
    playerSlug: slug,
    name: card.basicInfo.name,
    followedAt: Date.now(),
    baseline: {
      [key]: {
        overall: card.ratings.overall,
        club: card.basicInfo.club,
        edition: cardEdition(card),
        evaluationDate: getDossierEvaluationDate(card) ?? '',
      },
    },
  };
  const next = [entry, ...current];
  writeJson(FOLLOWING_KEY, next);
  return { following: true, list: next };
}

// --- Saved Judgments (dated conclusions from Compare) ----------------------------------------

export function snapshotSide(card: PlayerProfile, explicitPath?: string | null): JudgmentSideSnapshot {
  return {
    cardKey: getCardKey(card),
    path: explicitPath || cardPath(card) || `/p/${toBasePlayerSlug(card.basicInfo.name)}`,
    name: card.basicInfo.name,
    club: card.basicInfo.club,
    editionLabel: card.version?.label ?? 'Current Form',
    overall: card.ratings.overall,
    evaluationDate: getDossierEvaluationDate(card) ?? '',
  };
}

export function loadSavedJudgments(): SavedJudgment[] {
  const list = readJson<SavedJudgment[]>(SAVED_JUDGMENTS_KEY, []);
  return Array.isArray(list) ? list : [];
}

export function saveComparisonJudgment(input: Omit<SavedJudgment, 'id' | 'createdAt'>): SavedJudgment {
  const item: SavedJudgment = {
    ...input,
    id: `jdg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now(),
  };
  const next = [item, ...loadSavedJudgments()].slice(0, MAX_JUDGMENTS);
  writeJson(SAVED_JUDGMENTS_KEY, next);
  return item;
}

export function deleteSavedJudgment(id: string): SavedJudgment[] {
  const next = loadSavedJudgments().filter((j) => j.id !== id);
  writeJson(SAVED_JUDGMENTS_KEY, next);
  return next;
}
