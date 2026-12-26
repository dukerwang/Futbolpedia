import type { PlayerProfile } from '../types';

/**
 * Pure TypeScript types shared between the browser clients (`cardClient.ts`, `turnClient.ts`)
 * and server routes (`cardApi.ts`, `publicCard.ts`, `sharePages.ts`).
 *
 * Must stay free of Node builtins, Supabase, and AI pipeline imports.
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

export interface GlobalHubDossierItem {
  profile: PlayerProfile;
  isCurrentRating: boolean;
  trajectoryDiff?: number;
  previousRatingDate?: string;
}

export interface CardHistoryEntry {
  date: string;
  overall: number;
  path: string;
}

export interface CardVersionLink {
  edition: string;
  label: string;
  path: string;
  overall: number;
  current: boolean;
}

/** A change a new fact made to a card since it was rated (services/ratingReopen.ts). */
export interface CardChange {
  date: string;
  /** The fact, in plain words. */
  fact: string;
  /** What it changed about his football. */
  why: string;
  from: { overall: number; potential: number };
  to: { overall: number; potential: number };
}

export type CardBanner =
  | { kind: 'superseded_prime'; to: string }
  | { kind: 'active_prime'; currentPath: string; ratedOn: string | null };

export type CardPage =
  | {
      kind: 'card';
      card: PlayerProfile;
      canonical: string;
      history: CardHistoryEntry[];
      versions: CardVersionLink[];
      changes?: CardChange[];
      banner?: CardBanner;
    }
  | { kind: 'redirect'; to: string }
  | { kind: 'not_found'; player: string }
  | { kind: 'unavailable'; message?: string };
