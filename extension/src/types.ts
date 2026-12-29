/**
 * Extension-local types mirroring Futbolpedia's public `/api/cards` and `/api/cards/card`
 * responses. Kept standalone so the extension never pulls server modules into its bundle.
 */

export type DossierVersionType = 'current' | 'prime' | 'season_snapshot' | 'era' | 'retro';

export interface DossierVersion {
  id: string;
  type: DossierVersionType;
  label: string;
  evaluationDate: string;
  seasonOrEra: string;
  qualifier?: string | null;
  formWindow?: { from: string; to: string };
}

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
  version?: DossierVersion;
  evaluationDate?: string;
  createdAt?: number;
  isCurrentRating: boolean;
  archetype?: string;
  keyAttributes: KeyAttributeOutline[];
  bioExcerpt: string;
}

export interface PublicPlayerCard {
  basicInfo: {
    name: string;
    age: number;
    nationality: string;
    club: string;
    position: string;
    preferredFoot?: string;
    height?: string;
    weight?: string;
  };
  ratings: {
    overall: number;
    potential: number;
  };
  strengths: string[];
  weaknesses: string[];
  attributes: Record<string, number>;
  goalkeeperAttributes?: Record<string, number>;
  shortBio: string;
  playstyleAndRole?: {
    playstyle?: {
      archetype?: string;
      description?: string;
    };
    bestRoles?: string[];
  };
  latestUpdate?: string;
  latestUpdateAsOf?: string;
  evaluationDate?: string;
  version?: DossierVersion;
  signatureSpikes?: string[];
  outputSummary?: {
    windowLabel: string;
    metrics: { label: string; value: string }[];
    honours?: string[];
    asOf?: string;
  };
  ageCurve?: {
    phase: string;
    trajectoryNote: string;
  };
}

export interface RecentLookup {
  key: string;
  name: string;
  overall: number;
  position: string;
  club: string;
  editionLabel: string;
  path: string | null;
  viewedAt: number;
}

export interface PendingLookup {
  query: string;
  requestedAt: number;
}

export type ExtensionMessage =
  | { type: 'SCOUT_SELECTION'; query: string }
  | { type: 'CLEAR_BADGE' };
