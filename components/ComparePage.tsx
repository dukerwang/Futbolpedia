import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PlayerProfile } from '../types';
import { ATTRIBUTE_CATEGORIES, GK_ATTRIBUTE_CATEGORIES, positionCodes } from '../constants/ratingTiers';
import {
  addressPath,
  comparePathFromCardPaths,
  parsePath,
} from '../services/cardPaths';
import {
  fetchCardOutlines,
  fetchCardPageFromApi,
  type CardOutline,
  type CardPage as ResolvedCardPage,
} from '../services/cardClient';
import { getCardKey } from '../services/dossierCards';
import { BUILD_ID_HEADER, getClientBuildId } from '../services/buildId';
import type { ComparisonAnalysis, ComparisonMode } from '../services/compareAnalysis';
import {
  comparisonSideLabel,
  isSamePlayerPair,
  scenariosForPair,
  type CompareScenario,
} from '../services/compareScenarios';
import { saveComparisonJudgment, snapshotSide, type SavedJudgment } from '../services/scoutMemory';
import { ComparisonView } from './views/ComparisonView';
import { toChatDossierRef } from './DossierChatCard';
import { EditionLabel } from './EditionLabel';
import { overallText } from './hub/editionInk';

/**
 * Standalone Compare (`/compare/<specA>/vs/<specB>`):
 *   - Opens instantaneously with zero silent model calls.
 *   - Compact sticky dual header with in-place Swap, edition switcher, and optional Hide Ratings.
 *   - Question-driven rating-blind tactical analysis (selection / stylistic / evolution modes).
 *   - Collapsible Attributes panel (By Category or Biggest Gaps, omitting mismatched GK/outfield).
 *   - Phase 3 Save Judgment (`localStorage`) + clean Share preview (strips private context).
 */

interface ComparePageProps {
  /** Path for Side A (`/p/...`). */
  pathA: string;
  /** Optional path for Side B (`/p/...`); omitted opens the inline Side B picker. */
  pathB?: string | null;
  /** Optional pre-selected predefined scenario ID from URL or action link. */
  initialScenarioId?: string;
  /** Optional saved judgment being reopened directly. */
  initialJudgment?: SavedJudgment | null;
  backLabel?: string;
  onBack?: () => void;
  /** Updates the pair in URL/App state when swapping players or switching editions. */
  onChangePair: (nextPathA: string, nextPathB?: string, scenarioId?: string) => void;
  /** Opens a player's full card page. */
  onOpenCard: (path: string) => void;
  /** Continues this comparison in Ask with both cards and the reading attached. */
  onContinueInChat: (cardA: PlayerProfile, cardB: PlayerProfile, question: string, analysis?: ComparisonAnalysis) => void;
  /** True when launched from a Gaffa-attached conversation (blocks public snapshot sharing). */
  isPersonalized?: boolean;
}

const LINING: React.CSSProperties = { fontVariantNumeric: 'lining-nums tabular-nums' };

const Icon: React.FC<{ name: string; className?: string }> = ({ name, className = 'text-[18px]' }) => (
  <span className={`material-symbols-outlined leading-none ${className}`} aria-hidden="true">
    {name}
  </span>
);

function buildComparisonViewData(a: PlayerProfile, b: PlayerProfile) {
  return {
    a: {
      dossier: toChatDossierRef(a),
      attributes: a.goalkeeperAttributes ? undefined : a.attributes,
      goalkeeperAttributes: a.goalkeeperAttributes,
    },
    b: {
      dossier: toChatDossierRef(b),
      attributes: b.goalkeeperAttributes ? undefined : b.attributes,
      goalkeeperAttributes: b.goalkeeperAttributes,
    },
  };
}

/** Biggest Gaps attribute list (explicitly opt-in, never auto-dictating the comparison subject). */
const BiggestGapsTable: React.FC<{ a: PlayerProfile; b: PlayerProfile }> = ({ a, b }) => {
  const bothGk = Boolean(a.goalkeeperAttributes && b.goalkeeperAttributes);
  const categories = bothGk ? GK_ATTRIBUTE_CATEGORIES : ATTRIBUTE_CATEGORIES;
  const mapA = (bothGk ? a.goalkeeperAttributes : a.attributes) as unknown as Record<string, number>;
  const mapB = (bothGk ? b.goalkeeperAttributes : b.attributes) as unknown as Record<string, number>;

  const rows = Object.values(categories)
    .flat()
    .map((item) => {
      const va = typeof mapA?.[item.key] === 'number' ? mapA[item.key] : 0;
      const vb = typeof mapB?.[item.key] === 'number' ? mapB[item.key] : 0;
      return { ...item, va, vb, gap: Math.abs(va - vb) };
    })
    .filter((r) => r.va > 0 && r.vb > 0)
    .sort((x, y) => y.gap - x.gap)
    .slice(0, 10);

  return (
    <div className="rounded-xl border border-charcoal/[0.1] dark:border-white/[0.08] bg-cream-50/70 dark:bg-charcoal-surface/70 p-4">
      <div className="flex items-center justify-between text-[11px] font-sans uppercase tracking-wider text-charcoal/50 dark:text-cream-400 pb-2 mb-2 border-b border-charcoal/[0.08] dark:border-white/[0.07]">
        <span>{a.basicInfo.name}</span>
        <span>Largest Attribute Gaps</span>
        <span>{b.basicInfo.name}</span>
      </div>
      <div className="divide-y divide-charcoal/[0.06] dark:divide-white/[0.05]">
        {rows.map((r) => (
          <div key={r.key} className="grid grid-cols-[2.5rem_1fr_2.5rem] items-center py-2 text-[13px]">
            <span
              className={`font-mono font-bold tabular-nums ${
                r.va > r.vb ? 'text-emerald-700 dark:text-emerald-400' : 'text-charcoal/55 dark:text-cream-400'
              }`}
            >
              {r.va}
            </span>
            <span className="text-center text-charcoal/80 dark:text-cream-200 font-sans text-[12.5px]">
              {r.label}
              <span className="ml-1.5 font-mono text-[11px] text-charcoal/40 dark:text-cream-400/60">+{r.gap}</span>
            </span>
            <span
              className={`font-mono font-bold tabular-nums text-right ${
                r.vb > r.va ? 'text-emerald-700 dark:text-emerald-400' : 'text-charcoal/55 dark:text-cream-400'
              }`}
            >
              {r.vb}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

/** Modal picker for swapping either side or picking Side B from live library outlines. */
const PlayerSwapModal: React.FC<{
  title: string;
  outlines: CardOutline[];
  excludePath?: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}> = ({ title, outlines, excludePath, onSelect, onClose }) => {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const usable = outlines.filter((o) => Boolean(o.path) && o.path !== excludePath);
    if (!q) return usable.sort((a, b) => b.ratings.overall - a.ratings.overall).slice(0, 18);
    return usable
      .filter(
        (o) =>
          o.basicInfo.name.toLowerCase().includes(q) ||
          o.basicInfo.club.toLowerCase().includes(q) ||
          o.basicInfo.position.toLowerCase().includes(q),
      )
      .sort((a, b) => b.ratings.overall - a.ratings.overall)
      .slice(0, 24);
  }, [outlines, query, excludePath]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-charcoal/45 backdrop-blur-[2px] p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-lg max-h-[82dvh] flex flex-col rounded-t-2xl sm:rounded-2xl border border-charcoal/[0.12] dark:border-white/[0.1] bg-cream-50 dark:bg-charcoal-surface shadow-float overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-4 py-3.5 border-b border-charcoal/[0.08] dark:border-white/[0.08]">
          <h2 className="font-serif font-bold text-[18px] text-charcoal dark:text-cream-50">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close picker"
            className="size-8 rounded-full flex items-center justify-center text-charcoal/55 dark:text-cream-400 hover:bg-charcoal/[0.06] dark:hover:bg-white/[0.08]"
          >
            <Icon name="close" className="text-[19px]" />
          </button>
        </div>

        <div className="p-3 border-b border-charcoal/[0.08] dark:border-white/[0.08]">
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search any player or club in the library…"
            className="w-full h-10 px-3.5 rounded-xl border border-charcoal/15 dark:border-white/15 bg-white dark:bg-charcoal text-[14px] text-charcoal dark:text-cream-100 placeholder:text-charcoal/40 dark:placeholder:text-cream-400/50 outline-none focus:border-emerald-600/60"
          />
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-charcoal/[0.06] dark:divide-white/[0.06]">
          {filtered.length === 0 ? (
            <p className="p-6 text-center text-[13.5px] text-charcoal/55 dark:text-cream-400">
              No matching cards found in the library.
            </p>
          ) : (
            filtered.map((o) => (
              <button
                key={o.key}
                type="button"
                onClick={() => o.path && onSelect(o.path)}
                className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-charcoal/[0.04] dark:hover:bg-white/[0.05] transition-colors"
              >
                <div className="min-w-0">
                  <div className="font-serif font-bold text-[15.5px] text-charcoal dark:text-cream-50 truncate">
                    {o.basicInfo.name}
                  </div>
                  <div className="text-[12px] text-charcoal/55 dark:text-cream-400 truncate">
                    {[o.version?.label ?? 'Current Form', positionCodes(o.basicInfo.position), o.basicInfo.club]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
                <span
                  className={`shrink-0 font-serif font-extrabold text-[22px] leading-none ${overallText(o.ratings.overall)}`}
                  style={LINING}
                >
                  {o.ratings.overall}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};

/** Compact header card for Side A or Side B inside Compare. */
const CompareSideSlot: React.FC<{
  side: 'A' | 'B';
  page: Extract<ResolvedCardPage, { kind: 'card' }>;
  hideRatings: boolean;
  onSwap: () => void;
  onSwitchEdition: (path: string) => void;
  onOpenCard: () => void;
}> = ({ side, page, hideRatings, onSwap, onSwitchEdition, onOpenCard }) => {
  const { card, versions } = page;
  return (
    <div className={`min-w-0 flex flex-col ${side === 'B' ? 'items-end text-right' : 'items-start text-left'}`}>
      <div className={`flex items-center gap-2 ${side === 'B' ? 'flex-row-reverse' : ''}`}>
        <button
          type="button"
          onClick={onOpenCard}
          className="font-serif font-extrabold text-[20px] @lg:text-[26px] leading-tight text-charcoal dark:text-cream-50 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors truncate"
        >
          {card.basicInfo.name}
        </button>
        {!hideRatings && (
          <span
            className={`shrink-0 font-serif font-extrabold text-[22px] @lg:text-[28px] leading-none ${overallText(card.ratings.overall)}`}
            style={LINING}
          >
            {card.ratings.overall}
          </span>
        )}
      </div>

      <div className={`mt-1 w-full max-w-full flex flex-col @lg:flex-row @lg:flex-wrap @lg:items-center gap-y-1 gap-x-2 ${side === 'B' ? 'items-end @lg:justify-end' : 'items-start @lg:justify-start'}`}>
        {versions.length >= 2 ? (
          <select
            aria-label={`Edition for ${card.basicInfo.name}`}
            value={page.canonical}
            onChange={(e) => onSwitchEdition(e.target.value)}
            className="min-w-0 max-w-full truncate text-[11.5px] font-sans font-medium rounded-md border border-charcoal/15 dark:border-white/15 bg-cream-50 dark:bg-charcoal-surface px-1.5 py-0.5 text-charcoal/80 dark:text-cream-200 outline-none focus:border-emerald-600/60"
          >
            {versions.map((v) => (
              <option key={v.path} value={v.path}>
                {v.label}
              </option>
            ))}
          </select>
        ) : (
          <div className="min-w-0 max-w-full">
            <EditionLabel profile={card} size="xs" />
          </div>
        )}

        <button
          type="button"
          onClick={onSwap}
          className="shrink-0 inline-flex items-center gap-0.5 text-[11.5px] font-sans font-medium text-emerald-700 dark:text-emerald-400 hover:underline"
        >
          <Icon name="swap_horiz" className="text-[15px]" />
          <span>Swap</span>
        </button>
      </div>
    </div>
  );
};

export const ComparePage: React.FC<ComparePageProps> = ({
  pathA,
  pathB,
  initialScenarioId,
  initialJudgment,
  backLabel,
  onBack,
  onChangePair,
  onOpenCard,
  onContinueInChat,
  isPersonalized = false,
}) => {
  const [pageA, setPageA] = useState<ResolvedCardPage | null>(null);
  const [pageB, setPageB] = useState<ResolvedCardPage | null>(null);
  const [outlines, setOutlines] = useState<CardOutline[]>([]);
  const [swapTarget, setSwapTarget] = useState<'A' | 'B' | null>(null);

  const [question, setQuestion] = useState(initialJudgment?.question ?? '');
  const [activeScenarioId, setActiveScenarioId] = useState<string | undefined>(initialScenarioId);
  const [analysis, setAnalysis] = useState<ComparisonAnalysis | null>(initialJudgment?.cachedAnalysis ?? null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [hideRatings, setHideRatings] = useState(false);

  const [showAttributes, setShowAttributes] = useState(false);
  const [attrMode, setAttrMode] = useState<'category' | 'gaps'>('category');

  const [savingOpen, setSavingOpen] = useState(false);
  const [judgmentNote, setJudgmentNote] = useState(initialJudgment?.verdictNote ?? '');
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);

  // Load library outlines for fast in-place Swap / Side B pickers.
  useEffect(() => {
    let active = true;
    void fetchCardOutlines()
      .then((list) => {
        if (active) setOutlines(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Load Card A & Card B cleanly (zero model calls).
  useEffect(() => {
    let cancelled = false;
    setPageA(null);
    void fetchCardPageFromApi(pathA).then((res) => {
      if (!cancelled) setPageA(res);
    });
    return () => {
      cancelled = true;
    };
  }, [pathA]);

  useEffect(() => {
    let cancelled = false;
    if (!pathB) {
      setPageB(null);
      return;
    }
    setPageB(null);
    void fetchCardPageFromApi(pathB).then((res) => {
      if (!cancelled) setPageB(res);
    });
    return () => {
      cancelled = true;
    };
  }, [pathB]);

  const cardA = pageA?.kind === 'card' ? pageA.card : null;
  const cardB = pageB?.kind === 'card' ? pageB.card : null;
  const samePlayer = Boolean(cardA && cardB && isSamePlayerPair(cardA, cardB));

  const scenarios = useMemo<CompareScenario[]>(() => {
    if (!cardA || !cardB) return [];
    return scenariosForPair(cardA, cardB);
  }, [cardA, cardB]);

  // Pre-fill question from initialScenarioId or the first scenario when pair loads (without calling the model!).
  useEffect(() => {
    if (!cardA || !cardB) return;
    if (initialJudgment && cardA && cardB) return;
    const matched = initialScenarioId ? scenarios.find((s) => s.id === initialScenarioId) : scenarios[0];
    if (matched && !question.trim()) {
      setQuestion(matched.question);
      setActiveScenarioId(matched.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardA ? getCardKey(cardA) : '', cardB ? getCardKey(cardB) : '']);

  // Clear previous reading when pair changes (keeping the question so swapping Xavi -> Iniesta preserves it!).
  const pairKey = `${pathA}|${pathB ?? ''}`;
  const prevPairKeyRef = useRef(pairKey);
  useEffect(() => {
    if (prevPairKeyRef.current !== pairKey) {
      prevPairKeyRef.current = pairKey;
      setAnalysis(null);
      setAnalyzeError(null);
      setSavedNotice(null);
    }
  }, [pairKey]);

  const runAnalysis = async (
    nextQuestion: string,
    opts?: { scenarioId?: string; mode?: ComparisonMode; isFollowUp?: boolean },
  ) => {
    if (!pageA || pageA.kind !== 'card' || !pageB || pageB.kind !== 'card') return;
    const trimmed = nextQuestion.trim();
    if (!trimmed) return;
    setQuestion(trimmed);
    setActiveScenarioId(opts?.scenarioId);
    setAnalyzing(true);
    setAnalyzeError(null);

    try {
      const res = await fetch('/api/compare/analyze', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          [BUILD_ID_HEADER]: getClientBuildId(),
        },
        body: JSON.stringify({
          pathA: pageA.canonical,
          pathB: pageB.canonical,
          ...(opts?.scenarioId && !opts?.isFollowUp && !isPersonalized
            ? { scenarioId: opts.scenarioId }
            : { question: trimmed, mode: opts?.mode }),
        }),
      });
      const body = (await res.json()) as { analysis?: ComparisonAnalysis; message?: string };
      if (!res.ok || !body.analysis) {
        throw new Error(body.message || 'Could not analyze this matchup right now.');
      }
      setAnalysis(body.analysis);
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Could not analyze this matchup right now.');
    } finally {
      setAnalyzing(false);
    }
  };

  const handleSaveJudgment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!cardA || !cardB || pageA?.kind !== 'card' || pageB?.kind !== 'card') return;
    const note = judgmentNote.trim();
    if (!note) return;
    saveComparisonJudgment({
      question: question.trim() || `${cardA.basicInfo.name} vs ${cardB.basicInfo.name}`,
      mode: analysis?.mode ?? (samePlayer ? 'evolution' : 'stylistic'),
      verdictNote: note,
      sideA: snapshotSide(cardA, pageA.canonical),
      sideB: snapshotSide(cardB, pageB.canonical),
      ...(analysis ? { cachedAnalysis: analysis } : {}),
    });
    setSavingOpen(false);
    setSavedNotice('Judgment saved · Saved in this browser');
    window.setTimeout(() => setSavedNotice(null), 3200);
  };

  const cleanShareUrl = useMemo(() => {
    if (pageA?.kind !== 'card' || pageB?.kind !== 'card') return '';
    const rel = comparePathFromCardPaths(
      pageA.canonical,
      pageB.canonical,
      !isPersonalized ? activeScenarioId : undefined,
    );
    return rel ? `${window.location.origin}${rel}` : '';
  }, [pageA, pageB, activeScenarioId, isPersonalized]);

  const copyShareLink = async () => {
    if (!cleanShareUrl) return;
    try {
      await navigator.clipboard.writeText(cleanShareUrl);
      setShareCopied(true);
      window.setTimeout(() => setShareCopied(false), 2000);
    } catch {
      /* clipboard blocked */
    }
  };

  const bothReady = pageA?.kind === 'card' && pageB?.kind === 'card';
  const mixedScale = Boolean(cardA && cardB && Boolean(cardA.goalkeeperAttributes) !== Boolean(cardB.goalkeeperAttributes));
  const labelA = cardA ? comparisonSideLabel(cardA, samePlayer) : '';
  const labelB = cardB ? comparisonSideLabel(cardB, samePlayer) : '';

  return (
    <div className="@container h-full overflow-y-auto bg-cream-100 dark:bg-charcoal">
      <main className="mx-auto max-w-[880px] px-4 @lg:px-8 py-5 @lg:py-8 pb-[calc(3rem+env(safe-area-inset-bottom))]">
        {/* Top bar: Back + Hide Ratings toggle */}
        <div className="flex items-center justify-between gap-3 mb-4">
          {onBack && backLabel ? (
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1 text-[12.5px] font-sans font-medium text-charcoal/60 dark:text-cream-400 hover:text-charcoal dark:hover:text-cream-50 transition-colors"
            >
              <Icon name="arrow_back" className="text-[16px]" />
              <span>Back to {backLabel}</span>
            </button>
          ) : (
            <span className="text-[12px] font-sans font-semibold uppercase tracking-wider text-charcoal/45 dark:text-cream-400">
              Compare Players
            </span>
          )}

          {bothReady && (
            <button
              type="button"
              onClick={() => setHideRatings((prev) => !prev)}
              aria-pressed={hideRatings}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-sans font-medium border transition-colors ${
                hideRatings
                  ? 'border-emerald-600/50 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                  : 'border-charcoal/15 dark:border-white/15 text-charcoal/65 dark:text-cream-300 hover:text-charcoal dark:hover:text-cream-50'
              }`}
            >
              <Icon name={hideRatings ? 'visibility_off' : 'visibility'} className="text-[15px]" />
              <span>{hideRatings ? 'Ratings Hidden' : 'Hide Ratings'}</span>
            </button>
          )}
        </div>

        {/* Sticky Dual Header */}
        <section className="sticky top-0 z-20 -mx-4 @lg:-mx-8 px-4 @lg:px-8 py-3.5 bg-cream-100 dark:bg-charcoal border-y border-charcoal/[0.1] dark:border-white/[0.08]">
          {samePlayer && (
            <p className="text-[11px] font-sans font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 mb-2">
              Same Player · Across Editions
            </p>
          )}
          <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-start gap-3">
            {pageA?.kind === 'card' ? (
              <CompareSideSlot
                side="A"
                page={pageA}
                hideRatings={hideRatings}
                onSwap={() => setSwapTarget('A')}
                onSwitchEdition={(next) => onChangePair(next, pathB ?? undefined, activeScenarioId)}
                onOpenCard={() => onOpenCard(pageA.canonical)}
              />
            ) : pageA?.kind === 'not_found' || pageA?.kind === 'unavailable' ? (
              <div className="text-left">
                <p className="text-[13px] font-medium text-amber-800 dark:text-amber-300">Edition unavailable</p>
                <button
                  type="button"
                  onClick={() => setSwapTarget('A')}
                  className="mt-1 text-[12px] font-medium text-emerald-700 dark:text-emerald-400 hover:underline"
                >
                  Choose another player →
                </button>
              </div>
            ) : (
              <div className="h-12 rounded-lg bg-cream-200/80 dark:bg-charcoal-surface animate-pulse" />
            )}

            <span className="self-center font-serif italic text-[14px] text-charcoal/40 dark:text-cream-400/60 px-1">
              vs
            </span>

            {!pathB ? (
              <button
                type="button"
                onClick={() => setSwapTarget('B')}
                className="justify-self-end inline-flex items-center gap-1.5 h-10 px-3.5 rounded-xl border border-dashed border-emerald-600/60 text-[13px] font-medium text-emerald-800 dark:text-emerald-300 hover:bg-emerald-500/[0.06] transition-colors"
              >
                <Icon name="person_add" className="text-[17px]" />
                <span>Pick Player</span>
              </button>
            ) : pageB?.kind === 'card' ? (
              <CompareSideSlot
                side="B"
                page={pageB}
                hideRatings={hideRatings}
                onSwap={() => setSwapTarget('B')}
                onSwitchEdition={(next) => onChangePair(pathA, next, activeScenarioId)}
                onOpenCard={() => onOpenCard(pageB.canonical)}
              />
            ) : pageB?.kind === 'not_found' || pageB?.kind === 'unavailable' ? (
              <div className="text-right">
                <p className="text-[13px] font-medium text-amber-800 dark:text-amber-300">Edition unavailable</p>
                <button
                  type="button"
                  onClick={() => setSwapTarget('B')}
                  className="mt-1 text-[12px] font-medium text-emerald-700 dark:text-emerald-400 hover:underline"
                >
                  Choose replacement →
                </button>
              </div>
            ) : (
              <div className="h-12 rounded-lg bg-cream-200/80 dark:bg-charcoal-surface animate-pulse" />
            )}
          </div>
        </section>

        {/* Prompt to choose Side B when opened from a single card */}
        {!pathB && pageA?.kind === 'card' && (
          <section className="mt-8 rounded-2xl border border-charcoal/[0.1] dark:border-white/[0.08] bg-cream-50 dark:bg-charcoal-surface p-6 text-center">
            <h2 className="font-serif font-bold text-[22px] text-charcoal dark:text-cream-50">
              Who do you want to put beside {pageA.card.basicInfo.name}?
            </h2>
            <p className="mt-2 text-[14px] text-charcoal/65 dark:text-cream-400 max-w-md mx-auto">
              Pick any player or edition from the library to compare them on a real match situation.
            </p>
            <button
              type="button"
              onClick={() => setSwapTarget('B')}
              className="mt-5 inline-flex items-center gap-2 h-10 px-5 rounded-xl bg-charcoal text-cream-50 dark:bg-cream-100 dark:text-charcoal text-[13.5px] font-medium hover:bg-charcoal/90 dark:hover:bg-white transition-colors"
            >
              <Icon name="search" className="text-[18px]" />
              <span>Choose Second Player</span>
            </button>
          </section>
        )}

        {/* Full-Width Situation & Question Area */}
        {bothReady && (
          <div className="mt-6 space-y-6">
            <section className="rounded-2xl border border-charcoal/[0.1] dark:border-white/[0.08] bg-cream-50/90 dark:bg-charcoal-surface p-4 @lg:p-5 space-y-3.5">
              <div className="flex flex-wrap gap-1.5">
                {scenarios.map((s) => {
                  const selected = activeScenarioId === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        setQuestion(s.question);
                        setActiveScenarioId(s.id);
                      }}
                      className={`px-3 py-1.5 rounded-full text-[12px] font-sans font-medium border transition-colors ${
                        selected
                          ? 'bg-emerald-600 border-emerald-600 text-white'
                          : 'border-charcoal/15 dark:border-white/15 bg-white/70 dark:bg-charcoal text-charcoal/80 dark:text-cream-200 hover:border-emerald-600/50'
                      }`}
                    >
                      {s.label}
                    </button>
                  );
                })}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const matchedScenario = scenarios.find((s) => s.question.trim() === question.trim());
                  void runAnalysis(question, {
                    scenarioId: matchedScenario?.id,
                    mode: matchedScenario?.mode,
                  });
                }}
                className="flex flex-col @xl:flex-row gap-2"
              >
                <textarea
                  rows={3}
                  value={question}
                  onChange={(e) => {
                    setQuestion(e.target.value);
                    setActiveScenarioId(undefined);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      const matchedScenario = scenarios.find((s) => s.question.trim() === question.trim());
                      void runAnalysis(question, {
                        scenarioId: matchedScenario?.id,
                        mode: matchedScenario?.mode,
                      });
                    }
                  }}
                  placeholder="Ask about a match situation…"
                  aria-label="Comparison question"
                  className="w-full @xl:flex-1 min-w-0 px-3.5 py-2.5 rounded-xl border border-charcoal/15 dark:border-white/15 bg-white dark:bg-charcoal text-[14px] leading-snug text-charcoal dark:text-cream-100 placeholder:text-charcoal/40 dark:placeholder:text-cream-400/50 outline-none focus:border-emerald-600/60 resize-none"
                />
                <button
                  type="submit"
                  disabled={analyzing || !question.trim()}
                  className="shrink-0 w-full @xl:w-auto @xl:self-stretch inline-flex items-center justify-center gap-1.5 min-h-11 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-charcoal/15 disabled:text-charcoal/40 dark:disabled:bg-white/10 dark:disabled:text-cream-400/40 text-white text-[13.5px] font-semibold transition-colors"
                >
                  <Icon name={analyzing ? 'hourglass_top' : 'compare_arrows'} className="text-[18px]" />
                  <span>{analyzing ? 'Reading Matchup…' : 'Ask About This Matchup'}</span>
                </button>
              </form>

              {analyzeError && (
                <p role="alert" className="text-[13px] text-red-700 dark:text-red-400">
                  {analyzeError}
                </p>
              )}
            </section>

            {/* Tactical Reading Output */}
            {analyzing && (
              <section aria-busy="true" className="space-y-4 py-4">
                <div className="h-5 w-40 rounded bg-cream-200 dark:bg-charcoal-surface animate-pulse" />
                <div className="space-y-2.5">
                  {[95, 100, 82].map((w) => (
                    <div key={w} className="h-3.5 rounded bg-cream-200 dark:bg-charcoal-surface animate-pulse" style={{ width: `${w}%` }} />
                  ))}
                </div>
              </section>
            )}

            {analysis && !analyzing && (
              <article className="space-y-6">
                {/* Direct Opening Answer */}
                {analysis.verdict.trim() && (
                  <div className="border-l-2 border-emerald-600/70 dark:border-emerald-400/60 pl-4 py-0.5">
                    <p className="text-[11px] font-sans font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 mb-1.5">
                      {analysis.mode === 'selection'
                        ? 'The Call'
                        : analysis.mode === 'evolution'
                          ? 'Evolution'
                          : 'The Difference'}
                    </p>
                    <p className="text-[16.5px] @lg:text-[18px] leading-[1.68] text-charcoal dark:text-cream-50 max-w-[66ch]">
                      {analysis.verdict}
                    </p>
                  </div>
                )}

                {/* Flexible Sections (alternating mobile-friendly beats or unified prose) */}
                {analysis.sections.map((sec, idx) => (
                  <section
                    key={`${sec.heading}-${idx}`}
                    className="rounded-2xl border border-charcoal/[0.08] dark:border-white/[0.08] bg-cream-50/75 dark:bg-charcoal-surface/75 p-4 @lg:p-6 space-y-3"
                  >
                    <h3 className="font-serif font-bold text-[19px] text-charcoal dark:text-cream-50">
                      {sec.heading}
                    </h3>
                    {sec.prose ? (
                      <p className="text-[15px] leading-[1.72] text-charcoal/90 dark:text-cream-100 max-w-[66ch]">
                        {sec.prose}
                      </p>
                    ) : (
                      <div className="space-y-3.5">
                        {sec.sideA && (
                          <div className="pl-3.5 border-l-2 border-charcoal/20 dark:border-cream-300/25">
                            <p className="text-[12.5px] font-sans font-semibold text-charcoal dark:text-cream-50 mb-0.5">
                              {labelA}
                            </p>
                            <p className="text-[14.5px] leading-[1.68] text-charcoal/85 dark:text-cream-200">
                              {sec.sideA}
                            </p>
                          </div>
                        )}
                        {sec.sideB && (
                          <div className="pl-3.5 border-l-2 border-emerald-600/45 dark:border-emerald-400/45">
                            <p className="text-[12.5px] font-sans font-semibold text-charcoal dark:text-cream-50 mb-0.5">
                              {labelB}
                            </p>
                            <p className="text-[14.5px] leading-[1.68] text-charcoal/85 dark:text-cream-200">
                              {sec.sideB}
                            </p>
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                ))}

                {/* Mode-Matched Closing */}
                {analysis.closing.summary.trim() && (
                  <section className="rounded-2xl border border-emerald-600/25 bg-emerald-500/[0.06] p-4 @lg:p-5">
                    <div className="flex flex-wrap items-baseline gap-2 mb-1.5">
                      <h3 className="font-serif font-bold text-[17.5px] text-charcoal dark:text-cream-50">
                        {analysis.closing.heading}
                      </h3>
                      {analysis.mode === 'selection' && typeof analysis.closing.flipsPick === 'boolean' && (
                        <span className="text-[11px] font-sans font-semibold uppercase tracking-wider px-2 py-0.5 rounded-full bg-cream-50 dark:bg-charcoal text-charcoal/70 dark:text-cream-300 border border-charcoal/10 dark:border-white/10">
                          {analysis.closing.flipsPick ? 'Flips the pick' : 'Same pick holds'}
                        </span>
                      )}
                    </div>
                    <p className="text-[14.5px] leading-[1.68] text-charcoal/90 dark:text-cream-100 max-w-[66ch]">
                      {analysis.closing.summary}
                    </p>
                  </section>
                )}

                {/* Conversational Next Conditions */}
                {analysis.nextConditions.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11.5px] font-sans font-semibold uppercase tracking-wider text-charcoal/45 dark:text-cream-400">
                      Test Another Condition
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {analysis.nextConditions.map((nextQ) => (
                        <button
                          key={nextQ}
                          type="button"
                          onClick={() => void runAnalysis(nextQ, { isFollowUp: true })}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-charcoal/15 dark:border-white/15 bg-cream-50 dark:bg-charcoal-surface hover:border-emerald-600/55 text-left text-[13px] text-charcoal dark:text-cream-100 transition-colors"
                        >
                          <span>{nextQ}</span>
                          <Icon name="arrow_forward" className="text-[15px] text-emerald-600 shrink-0" />
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Phase 3 Actions: Save Judgment, Continue in Chat, Share */}
                <div className="pt-2 border-t border-charcoal/[0.08] dark:border-white/[0.08] space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSavingOpen((prev) => !prev)}
                      className="inline-flex items-center gap-1.5 h-10 px-4 rounded-xl bg-charcoal text-cream-50 dark:bg-cream-100 dark:text-charcoal hover:bg-charcoal/90 dark:hover:bg-white text-[13px] font-medium transition-colors"
                    >
                      <Icon name="bookmark_add" className="text-[17px]" />
                      <span>Save Judgment</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => cardA && cardB && onContinueInChat(cardA, cardB, question, analysis)}
                      className="inline-flex items-center gap-1.5 h-10 px-4 rounded-xl border border-charcoal/15 dark:border-white/15 bg-cream-50 dark:bg-charcoal-surface hover:border-emerald-600/50 text-[13px] font-medium text-charcoal dark:text-cream-100 transition-colors"
                    >
                      <Icon name="forum" className="text-[17px]" />
                      <span>Continue in Ask</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setShareOpen(true)}
                      className="inline-flex items-center gap-1.5 h-10 px-3.5 rounded-xl border border-charcoal/15 dark:border-white/15 bg-cream-50 dark:bg-charcoal-surface hover:border-emerald-600/50 text-[13px] font-medium text-charcoal dark:text-cream-100 transition-colors"
                    >
                      <Icon name="ios_share" className="text-[17px]" />
                      <span>Share</span>
                    </button>

                    {savedNotice && (
                      <span role="status" className="text-[12.5px] font-sans text-emerald-700 dark:text-emerald-400">
                        {savedNotice}
                      </span>
                    )}
                  </div>

                  {savingOpen && (
                    <form
                      onSubmit={handleSaveJudgment}
                      className="rounded-xl border border-charcoal/[0.12] dark:border-white/[0.1] bg-cream-50 dark:bg-charcoal-surface p-3.5 space-y-2.5"
                    >
                      <label className="block text-[12.5px] font-medium text-charcoal/75 dark:text-cream-300">
                        Your takeaway (saved beside these exact editions in this browser)
                      </label>
                      <div className="flex flex-col @lg:flex-row gap-2">
                        <input
                          value={judgmentNote}
                          onChange={(e) => setJudgmentNote(e.target.value)}
                          placeholder="e.g. I’d take Pedri if he has a quick wall-pass option"
                          className="w-full @lg:flex-1 min-w-0 h-10 px-3 rounded-lg border border-charcoal/15 dark:border-white/15 bg-white dark:bg-charcoal text-[13.5px] text-charcoal dark:text-cream-100 outline-none focus:border-emerald-600/60"
                        />
                        <button
                          type="submit"
                          disabled={!judgmentNote.trim()}
                          className="h-10 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-charcoal/15 text-white text-[13px] font-semibold"
                        >
                          Save
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </article>
            )}

            {/* Collapsible Attributes Panel (Zero Cost, Always Opt-In) */}
            <section className="pt-2 border-t border-charcoal/[0.08] dark:border-white/[0.08]">
              <div className="flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setShowAttributes((prev) => !prev)}
                  aria-expanded={showAttributes}
                  className="inline-flex items-center gap-2 py-2 text-[14px] font-serif font-bold text-charcoal dark:text-cream-50 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors"
                >
                  <Icon name={showAttributes ? 'expand_less' : 'expand_more'} className="text-[20px]" />
                  <span>{showAttributes ? 'Hide Attributes' : 'Compare Attributes'}</span>
                </button>

                {showAttributes && !mixedScale && (
                  <div className="inline-flex items-center rounded-lg border border-charcoal/15 dark:border-white/15 p-0.5 text-[11.5px] font-sans">
                    <button
                      type="button"
                      onClick={() => setAttrMode('category')}
                      className={`px-2.5 py-1 rounded-md transition-colors ${
                        attrMode === 'category'
                          ? 'bg-charcoal text-cream-50 dark:bg-cream-100 dark:text-charcoal font-semibold'
                          : 'text-charcoal/65 dark:text-cream-300'
                      }`}
                    >
                      By Category
                    </button>
                    <button
                      type="button"
                      onClick={() => setAttrMode('gaps')}
                      className={`px-2.5 py-1 rounded-md transition-colors ${
                        attrMode === 'gaps'
                          ? 'bg-charcoal text-cream-50 dark:bg-cream-100 dark:text-charcoal font-semibold'
                          : 'text-charcoal/65 dark:text-cream-300'
                      }`}
                    >
                      Biggest Gaps
                    </button>
                  </div>
                )}
              </div>

              {showAttributes && cardA && cardB && (
                <div className="mt-3">
                  {mixedScale ? (
                    <p className="text-[13.5px] text-charcoal/65 dark:text-cream-400 leading-relaxed">
                      Goalkeeper and outfield attributes are rated on different scales, so side-by-side bars are omitted here.
                    </p>
                  ) : attrMode === 'gaps' ? (
                    <BiggestGapsTable a={cardA} b={cardB} />
                  ) : (
                    <ComparisonView
                      data={buildComparisonViewData(cardA, cardB)}
                      onOpenDossier={(ref) => {
                        const target = ref.cardKey === getCardKey(cardA) ? pageA.canonical : pageB.canonical;
                        onOpenCard(target);
                      }}
                    />
                  )}
                </div>
              )}
            </section>
          </div>
        )}
      </main>

      {/* Player Swap / Side B Picker Modal */}
      {swapTarget && (
        <PlayerSwapModal
          title={swapTarget === 'A' ? 'Swap First Player' : pathB ? 'Swap Second Player' : 'Choose Second Player'}
          outlines={outlines}
          excludePath={swapTarget === 'A' ? pathB ?? undefined : pathA}
          onSelect={(selectedPath) => {
            setSwapTarget(null);
            if (swapTarget === 'A') {
              onChangePair(selectedPath, pathB ?? undefined, activeScenarioId);
            } else {
              onChangePair(pathA, selectedPath, activeScenarioId);
            }
          }}
          onClose={() => setSwapTarget(null)}
        />
      )}

      {/* Share Preview Dialog (guarantees private notes/questions stay out of public links) */}
      {shareOpen && bothReady && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Share comparison"
          className="fixed inset-0 z-[70] flex items-center justify-center bg-charcoal/45 backdrop-blur-[2px] p-4"
          onClick={() => setShareOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-charcoal/[0.12] dark:border-white/[0.1] bg-cream-50 dark:bg-charcoal-surface shadow-float p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="font-serif font-bold text-[19px] text-charcoal dark:text-cream-50">Share Comparison</h2>
              <button
                type="button"
                onClick={() => setShareOpen(false)}
                aria-label="Close share preview"
                className="size-8 rounded-full flex items-center justify-center text-charcoal/55 dark:text-cream-400 hover:bg-charcoal/[0.06] dark:hover:bg-white/[0.08]"
              >
                <Icon name="close" className="text-[19px]" />
              </button>
            </div>
            <div className="rounded-xl border border-charcoal/[0.1] dark:border-white/[0.08] bg-white/70 dark:bg-charcoal p-3.5 text-[13px] space-y-1.5">
              <p className="font-serif font-bold text-[15px] text-charcoal dark:text-cream-50">
                {cardA.basicInfo.name} vs. {cardB.basicInfo.name}
              </p>
              <p className="text-charcoal/60 dark:text-cream-400 text-[12px]">
                {cardA.version?.label ?? 'Current Form'} · {cardB.version?.label ?? 'Current Form'}
              </p>
              <p className="text-[12px] text-charcoal/65 dark:text-cream-300 pt-1">
                {isPersonalized
                  ? 'Personalized Gaffa context and custom questions are kept private and excluded from this link.'
                  : 'Private notes, custom questions, and chat history stay in your browser and are never included in this link.'}
              </p>
            </div>
            <button
              type="button"
              onClick={copyShareLink}
              className="w-full h-10 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[13.5px] font-semibold inline-flex items-center justify-center gap-2"
            >
              <Icon name={shareCopied ? 'check' : 'content_copy'} className="text-[17px]" />
              <span>{shareCopied ? 'Link Copied' : 'Copy Comparison Link'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

/** Helper to derive `(pathA, pathB, scenario)` from a `/compare/.../vs/...` URL. */
export function parseCompareUrl(pathname: string, search: string): { pathA: string; pathB: string; scenarioId?: string } | null {
  const parsed = parsePath(pathname);
  if (parsed?.kind !== 'compare') return null;
  const params = new URLSearchParams(search);
  const scenarioId = params.get('scenario') || undefined;
  return {
    pathA: addressPath(parsed.a),
    pathB: addressPath(parsed.b),
    scenarioId,
  };
}
