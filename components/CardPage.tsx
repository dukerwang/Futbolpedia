import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PlayerProfile } from '../types';
import { getShortTierLabel, positionCodes } from '../constants/ratingTiers';
import { CardBody } from './cardParts';
import { comparePathFromCardPaths, parsePath } from '../services/cardPaths';
import { cardEdition, getDossierEvaluationDate } from '../services/dossierCards';
import { fetchCardPageFromApi, type CardPage as ResolvedCardPage } from '../services/cardClient';
import type { CardChange } from '../services/cardTypes';
import { cardTitle } from '../services/shareMeta';
import { shortName, starterQuestions } from '../services/starterQuestions';
import { getActionComparisonLinks, type ActionComparisonLink } from '../services/actionRelations';
import { isFollowingPlayer, recordRecentCard, toggleFollowPlayer } from '../services/scoutMemory';
import { EditionLabel, InkLabel } from './EditionLabel';
import { overallText, type EditionInk } from './hub/editionInk';

/**
 * A player card's own page (`/p/<player>…`):
 * Leads with the player's name, edition, Overall, one-line bio, and a concrete opening scouting
 * passage (`leadMoment` -> playstyle description -> shortBio) before actions, related comparisons,
 * full scouting sections, attributes, and history. Switching editions on the same player preserves
 * the active reading section instead of jumping back to the top.
 */

interface CardPageProps {
  path: string;
  /** Contextual Back label from the view stack (e.g., "Explore" or a conversation title). */
  backLabel?: string;
  onBack?: () => void;
  /** Topic of the conversation this card was opened from, if any. */
  threadTopic?: string;
  /** Goes to another `/p/...` card address. */
  onNavigate: (path: string, options?: { replace?: boolean }) => void;
  /** Opens standalone `/compare/...` for a pair (or with just Side A when `pathB` is omitted). */
  onCompare: (pathA: string, pathB?: string, scenarioId?: string) => void;
  /** Takes the card into a conversation; with a question, sends it. */
  onAsk: (card: PlayerProfile, question?: string) => void;
  onSave: (card: PlayerProfile) => void;
  isSaved: (card: PlayerProfile) => boolean;
  /** Opens Scout, with a player's name when the page has one. */
  onScout: (name?: string) => void;
  onOpenLibrary: () => void;
}

const LINING: React.CSSProperties = { fontVariantNumeric: 'lining-nums tabular-nums' };

const SECTION_ANCHORS = [
  'card-sec-lead',
  'card-sec-compare',
  'card-sec-output',
  'card-sec-bio',
  'card-sec-context',
  'card-sec-traits',
  'card-sec-moments',
  'card-sec-tactics',
  'card-sec-attributes',
  'card-sec-latest',
  'card-sec-history',
] as const;

const fmtDay = (iso: string | null | undefined): string =>
  iso
    ? new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    : '';

const fmtMonth = (iso: string): string =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });

const unslug = (slug: string): string =>
  slug
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

function ratedOn(card: PlayerProfile): string | null {
  if (cardEdition(card) === 'current') return getDossierEvaluationDate(card);
  const at = card.rerateAt || card.createdAt;
  return at ? new Date(at).toISOString().slice(0, 10) : getDossierEvaluationDate(card);
}

/** First 2 plain-text sentences of an existing prose field, used only when `leadMoment` is absent. */
function openingSentences(text: string | undefined, count = 2): string {
  const plain = (text ?? '').replace(/\*\*|__|[*_`#>]/g, '').replace(/\s+/g, ' ').trim();
  if (!plain) return '';
  const sentences = plain.split(/(?<=[.!?])\s+(?=[A-Z\u00C0-\u00DE"“‘])/);
  return sentences.slice(0, count).join(' ').trim();
}

/** Fallback order from the spec: `leadMoment` -> `playstyle.description` -> `shortBio`. */
function resolveLeadPassage(card: PlayerProfile): { text: string; isDedicated: boolean } {
  const dedicated = card.leadMoment?.trim();
  if (dedicated) return { text: dedicated, isDedicated: true };
  const tactical = openingSentences(card.playstyleAndRole?.playstyle?.description, 2);
  if (tactical) return { text: tactical, isDedicated: false };
  return { text: openingSentences(card.shortBio, 2), isDedicated: false };
}

const Icon: React.FC<{ name: string; className?: string }> = ({ name, className = 'text-[18px]' }) => (
  <span className={`material-symbols-outlined leading-none ${className}`} aria-hidden="true">
    {name}
  </span>
);

const VERSION_INK: Record<string, EditionInk> = {
  current: 'current',
  prime: 'prime',
  era: 'era',
  season_snapshot: 'season',
  season: 'season',
};

/** Single edition switcher above the masthead, with a direct "Compare Editions" link when >= 2 exist. */
const VersionBar: React.FC<{
  page: Extract<ResolvedCardPage, { kind: 'card' }>;
  onSwitchEdition: (nextPath: string) => void;
  onCompareEditions: (otherPath: string) => void;
}> = ({ page, onSwitchEdition, onCompareEditions }) => {
  if (page.versions.length < 2) return null;
  const other = page.versions.find((v) => !v.current);
  return (
    <div className="flex items-center justify-between gap-2 border-b border-charcoal/[0.08] dark:border-white/[0.07]">
      <nav aria-label="Player editions" className="-mx-1 flex items-stretch gap-1 overflow-x-auto scrollbar-hide min-w-0">
        {page.versions.map((v) => {
          const [name, when] = v.label.split(' · ');
          return (
            <button
              key={v.path}
              type="button"
              aria-current={v.current ? 'page' : undefined}
              onClick={() => !v.current && onSwitchEdition(v.path)}
              className={`group relative shrink-0 flex items-center gap-2.5 px-2.5 pt-1.5 pb-2.5 rounded-t-md transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60 ${
                v.current ? '' : 'opacity-65 hover:opacity-100'
              }`}
            >
              <InkLabel ink={VERSION_INK[v.edition] ?? 'prime'} name={name} when={when} size="sm" />
              <span className="font-mono text-[12.5px] font-bold text-charcoal dark:text-cream-50 [font-variant-numeric:tabular-nums]">
                {v.overall}
              </span>
              <span
                aria-hidden="true"
                className={`absolute inset-x-2 -bottom-px h-[2px] rounded-full bg-charcoal dark:bg-cream-50 origin-center transition-transform duration-300 ease-out-expo ${
                  v.current ? 'scale-x-100' : 'scale-x-0'
                }`}
              />
            </button>
          );
        })}
      </nav>
      {other && (
        <button
          type="button"
          onClick={() => onCompareEditions(other.path)}
          className="shrink-0 hidden @md:inline-flex items-center gap-1.5 px-2.5 py-1.5 mb-1 rounded-lg text-[12px] font-medium text-charcoal/70 dark:text-cream-300 hover:text-charcoal dark:hover:text-cream-50 hover:bg-charcoal/[0.05] dark:hover:bg-white/[0.06] transition-colors"
        >
          <Icon name="compare_arrows" className="text-[16px]" />
          <span>Compare Editions</span>
        </button>
      )}
    </div>
  );
};

/**
 * Compact editorial masthead: omits the redundant edition label when the switcher above already
 * names the active edition, and collapses metadata to one quiet line so the scouting passage lands
 * above the fold on a 375 px phone.
 */
const CardHeader: React.FC<{ card: PlayerProfile; showEditionLabel: boolean }> = ({ card, showEditionLabel }) => {
  const type = cardEdition(card);
  const { overall, potential } = card.ratings;
  const metaBits: string[] = [card.basicInfo.club, positionCodes(card.basicInfo.position)];
  if (type === 'current' && card.basicInfo.age) metaBits.push(`Age ${card.basicInfo.age}`);
  if (card.basicInfo.preferredFoot) metaBits.push(card.basicInfo.preferredFoot);
  const rated = fmtDay(ratedOn(card));
  if (rated) metaBits.push(`Rated ${rated}`);

  return (
    <header className="px-0.5 @lg:px-1">
      <div className="flex items-end justify-between gap-4 @lg:gap-8">
        <div className="min-w-0 flex-1">
          {showEditionLabel && <EditionLabel profile={card} size="md" />}
          <h1
            className={`${showEditionLabel ? 'mt-2.5' : ''} font-serif font-extrabold text-charcoal dark:text-cream-50 leading-[0.98] tracking-[-0.02em] text-[34px] @lg:text-[54px] [text-wrap:balance]`}
          >
            {card.basicInfo.name}
          </h1>
          {card.playstyleAndRole?.playstyle?.archetype && (
            <p className="mt-2 font-serif italic text-emerald-700 dark:text-emerald-400 text-[16px] @lg:text-[21px] leading-snug [text-wrap:pretty]">
              {card.playstyleAndRole.playstyle.archetype}
            </p>
          )}
        </div>
        <div className="shrink-0 flex flex-col items-end text-right pb-0.5">
          <span
            className={`block font-serif font-extrabold leading-[0.82] tracking-[-0.04em] text-[64px] @lg:text-[104px] ${overallText(overall)}`}
            style={LINING}
          >
            {overall}
          </span>
          <span className="mt-2.5 text-[12px] @lg:text-[13.5px] font-medium leading-none text-charcoal/80 dark:text-cream-200 whitespace-nowrap">
            {getShortTierLabel(overall)}
          </span>
          {type === 'current' && potential > overall && (
            <span className="mt-1 text-[11.5px] @lg:text-[12.5px] leading-none text-charcoal/50 dark:text-cream-400/80">
              Pot <span className="font-semibold text-charcoal/75 dark:text-cream-200" style={LINING}>{potential}</span>
            </span>
          )}
        </div>
      </div>

      <p className="mt-3.5 text-[13px] @lg:text-[13.5px] font-sans text-charcoal/60 dark:text-cream-400 leading-snug">
        {metaBits.filter(Boolean).join(' · ')}
      </p>
    </header>
  );
};

/** Primary scouting moment right below the masthead. */
const LeadPassage: React.FC<{ card: PlayerProfile }> = ({ card }) => {
  const { text } = useMemo(() => resolveLeadPassage(card), [card]);
  if (!text) return null;
  return (
    <section id="card-sec-lead" aria-label="How he plays" className="px-0.5 @lg:px-1">
      <p className="border-l-2 border-emerald-600/60 dark:border-emerald-400/50 pl-4 py-0.5 text-[16px] @lg:text-[18px] leading-[1.68] font-normal text-charcoal dark:text-cream-50 max-w-[64ch] [text-wrap:pretty]">
        {text}
      </p>
    </section>
  );
};

/** Compact action strip + expandable Ask composer (never blocks the scouting passage on mobile). */
const CardActionStrip: React.FC<{
  card: PlayerProfile;
  canonical: string;
  otherEditionPath?: string;
  threadTopic?: string;
  onCompare: () => void;
  onCompareEditions?: () => void;
  onAsk: CardPageProps['onAsk'];
  onSave: (card: PlayerProfile) => void;
  isSaved: boolean;
}> = ({ card, canonical, otherEditionPath, threadTopic, onCompare, onCompareEditions, onAsk, onSave, isSaved }) => {
  const [askExpanded, setAskExpanded] = useState(false);
  const [draft, setDraft] = useState('');
  const [saveMenuOpen, setSaveMenuOpen] = useState(false);
  const [following, setFollowing] = useState(() => isFollowingPlayer(card.basicInfo.name));
  const [copied, setCopied] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const saveMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setFollowing(isFollowingPlayer(card.basicInfo.name));
  }, [card.basicInfo.name]);

  useEffect(() => {
    if (!saveMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (saveMenuRef.current && !saveMenuRef.current.contains(e.target as Node)) setSaveMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSaveMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [saveMenuOpen]);

  const questions = useMemo(() => starterQuestions(card), [card]);
  const playerShort = shortName(card.basicInfo.name);

  const handleShare = async () => {
    const url = `${window.location.origin}${canonical}`;
    try {
      if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
        await navigator.share({ title: cardTitle(card), url });
        return;
      }
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* share sheet dismissed */
    }
  };

  const flashNotice = (msg: string) => {
    setSavedNotice(msg);
    window.setTimeout(() => setSavedNotice(null), 2600);
  };

  const submitAsk = (e: React.FormEvent) => {
    e.preventDefault();
    const q = draft.trim();
    if (!q) return;
    onAsk(card, q);
    setDraft('');
  };

  return (
    <section className="px-0.5 @lg:px-1 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onCompare}
          className="inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-xl bg-charcoal text-cream-50 dark:bg-cream-100 dark:text-charcoal hover:bg-charcoal/90 dark:hover:bg-white text-[13.5px] font-medium transition-colors"
        >
          <Icon name="compare_arrows" className="text-[18px]" />
          <span>Compare</span>
        </button>

        {otherEditionPath && onCompareEditions && (
          <button
            type="button"
            onClick={onCompareEditions}
            className="@md:hidden inline-flex items-center justify-center gap-1.5 h-10 px-3.5 rounded-xl border border-charcoal/15 dark:border-white/15 bg-cream-50/70 dark:bg-charcoal-surface text-[13px] font-medium text-charcoal dark:text-cream-100 hover:border-emerald-500/50 transition-colors"
          >
            <Icon name="history" className="text-[17px]" />
            <span>Compare Editions</span>
          </button>
        )}

        {/* Distinct Follow vs Save menu */}
        <div ref={saveMenuRef} className="relative">
          <button
            type="button"
            onClick={() => setSaveMenuOpen((prev) => !prev)}
            aria-expanded={saveMenuOpen}
            className={`inline-flex items-center justify-center gap-1.5 h-10 px-3.5 rounded-xl border text-[13px] font-medium transition-colors ${
              following || isSaved
                ? 'border-emerald-600/40 bg-emerald-500/[0.08] text-emerald-800 dark:text-emerald-300'
                : 'border-charcoal/15 dark:border-white/15 bg-cream-50/70 dark:bg-charcoal-surface text-charcoal dark:text-cream-100 hover:border-charcoal/30 dark:hover:border-white/30'
            }`}
          >
            <Icon name={following || isSaved ? 'bookmark_added' : 'bookmark_add'} className="text-[17px]" />
            <span>{following ? 'Following' : isSaved ? 'Saved' : 'Save'}</span>
          </button>

          {saveMenuOpen && (
            <div className="absolute left-1/2 -translate-x-1/2 @sm:left-0 @sm:translate-x-0 mt-2 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-charcoal/[0.12] dark:border-white/[0.1] bg-cream-50 dark:bg-charcoal-surface shadow-float p-1.5 z-40">
              <button
                type="button"
                onClick={() => {
                  const res = toggleFollowPlayer(card);
                  setFollowing(res.following);
                  setSaveMenuOpen(false);
                  flashNotice(res.following ? `Following ${playerShort} · Saved in this browser` : `Unfollowed ${playerShort}`);
                }}
                className="w-full text-left px-3 py-2.5 rounded-lg hover:bg-charcoal/[0.05] dark:hover:bg-white/[0.06] transition-colors"
              >
                <div className="flex items-center justify-between gap-2 text-[13px] font-semibold text-charcoal dark:text-cream-50">
                  <span>{following ? `Unfollow ${playerShort}` : `Follow ${playerShort}`}</span>
                  {following && <Icon name="check" className="text-[16px] text-emerald-600 dark:text-emerald-400" />}
                </div>
                <p className="mt-0.5 text-[11.5px] text-charcoal/55 dark:text-cream-400 leading-snug">
                  Show me when {playerShort}’s published cards change.
                </p>
              </button>
              <button
                type="button"
                onClick={() => {
                  onSave(card);
                  setSaveMenuOpen(false);
                  flashNotice('Edition saved · Saved in this browser');
                }}
                className="w-full text-left px-3 py-2.5 rounded-lg hover:bg-charcoal/[0.05] dark:hover:bg-white/[0.06] transition-colors"
              >
                <div className="flex items-center justify-between gap-2 text-[13px] font-semibold text-charcoal dark:text-cream-50">
                  <span>{isSaved ? 'Saved in Scout' : 'Save This Edition'}</span>
                  {isSaved && <Icon name="check" className="text-[16px] text-emerald-600 dark:text-emerald-400" />}
                </div>
                <p className="mt-0.5 text-[11.5px] text-charcoal/55 dark:text-cream-400 leading-snug">
                  Keep this card ready in Scout and chat mentions.
                </p>
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={handleShare}
          className="inline-flex items-center justify-center gap-1.5 h-10 px-3.5 rounded-xl border border-charcoal/15 dark:border-white/15 bg-cream-50/70 dark:bg-charcoal-surface text-[13px] font-medium text-charcoal dark:text-cream-100 hover:border-charcoal/30 dark:hover:border-white/30 transition-colors"
        >
          <Icon name={copied ? 'check' : 'ios_share'} className="text-[17px]" />
          <span>{copied ? 'Copied' : 'Share'}</span>
        </button>

        {savedNotice && (
          <span role="status" className="text-[12px] font-sans text-emerald-700 dark:text-emerald-400 ml-1">
            {savedNotice}
          </span>
        )}
      </div>

      {/* Single compact expandable Ask input */}
      <div className="rounded-xl border border-charcoal/[0.12] dark:border-white/[0.1] bg-cream-50/90 dark:bg-charcoal-surface transition-colors focus-within:border-emerald-600/60">
        {threadTopic && (
          <div className="px-3.5 pt-2 text-[11.5px] text-charcoal/55 dark:text-cream-400 truncate">
            Continuing from: <span className="font-medium text-charcoal/80 dark:text-cream-200">{threadTopic}</span>
          </div>
        )}
        <form onSubmit={submitAsk} className="flex items-center gap-2 pl-3.5 pr-1.5 py-1.5">
          <input
            value={draft}
            onFocus={() => setAskExpanded(true)}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={`Ask about ${playerShort}…`}
            aria-label={`Ask about ${card.basicInfo.name}`}
            className="flex-1 min-w-0 bg-transparent text-[13.5px] text-charcoal dark:text-cream-100 placeholder:text-charcoal/45 dark:placeholder:text-cream-400/60 outline-none py-1"
          />
          <button
            type="button"
            onClick={() => setAskExpanded((prev) => !prev)}
            aria-expanded={askExpanded}
            className="px-2 py-1 rounded-md text-[11.5px] font-medium text-charcoal/55 dark:text-cream-400 hover:text-charcoal dark:hover:text-cream-100"
          >
            {askExpanded ? 'Hide' : 'Ideas'}
          </button>
          <button
            type="submit"
            disabled={!draft.trim()}
            aria-label={`Ask about ${card.basicInfo.name}`}
            className="size-8 shrink-0 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:bg-charcoal/10 disabled:text-charcoal/30 dark:disabled:bg-white/10 dark:disabled:text-cream-400/40 text-white flex items-center justify-center transition-colors"
          >
            <Icon name="arrow_upward" className="text-[17px]" />
          </button>
        </form>
        {askExpanded && (
          <div className="px-3 pb-3 pt-1 border-t border-charcoal/[0.06] dark:border-white/[0.06] space-y-1.5">
            {questions.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => onAsk(card, q)}
                className="group w-full text-left flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] leading-snug text-charcoal/80 dark:text-cream-200 hover:bg-emerald-500/[0.07] hover:text-charcoal dark:hover:text-white transition-colors"
              >
                <span className="flex-1">{q}</span>
                <Icon name="arrow_forward" className="text-[15px] text-charcoal/30 dark:text-cream-400/50 group-hover:text-emerald-600 shrink-0" />
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};

/** Action-based "Players Worth Comparing" links — hidden completely when no validated links exist. */
const PlayersWorthComparing: React.FC<{
  links: ActionComparisonLink[];
  onOpenCompare: (link: ActionComparisonLink) => void;
}> = ({ links, onOpenCompare }) => {
  if (links.length === 0) return null;
  return (
    <section id="card-sec-compare" className="px-0.5 @lg:px-1 pt-2">
      <div className="flex items-baseline justify-between gap-2 mb-3">
        <h2 className="font-serif font-bold text-[20px] tracking-[-0.01em] text-charcoal dark:text-cream-50">
          Players Worth Comparing
        </h2>
      </div>
      <div className="grid grid-cols-1 @xl:grid-cols-2 gap-3">
        {links.map((link) => (
          <button
            key={link.targetPath}
            type="button"
            onClick={() => onOpenCompare(link)}
            className="group text-left rounded-xl border border-charcoal/[0.1] dark:border-white/[0.08] bg-cream-50/80 dark:bg-charcoal-surface/80 hover:border-emerald-600/45 dark:hover:border-emerald-400/45 p-4 transition-colors"
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="min-w-0">
                <span className="font-serif font-bold text-[16.5px] text-charcoal dark:text-cream-50 group-hover:text-emerald-700 dark:group-hover:text-emerald-400 transition-colors">
                  {link.targetName}
                </span>
                <span className="ml-2 text-[12px] text-charcoal/50 dark:text-cream-400">{link.targetEditionLabel}</span>
              </div>
              <Icon
                name="arrow_forward"
                className="text-[16px] text-charcoal/30 dark:text-cream-400/50 group-hover:text-emerald-600 shrink-0 transition-transform group-hover:translate-x-0.5"
              />
            </div>
            <p className="mt-1 text-[12.5px] font-serif italic text-emerald-700 dark:text-emerald-400">{link.action}</p>
            <p className="mt-2 text-[13.5px] leading-relaxed text-charcoal/80 dark:text-cream-200">{link.contrast}</p>
          </button>
        ))}
      </div>
    </section>
  );
};

const ChangeList: React.FC<{ changes: CardChange[] }> = ({ changes }) => (
  <div className="mt-4 pt-4 border-t border-charcoal/[0.08] dark:border-white/[0.07]">
    <h3 className="text-[13px] font-semibold text-charcoal dark:text-white">Changed by New Facts</h3>
    <ol className="mt-2 space-y-4">
      {changes.map((c) => {
        const moves = [
          { label: 'Overall', from: c.from.overall, to: c.to.overall },
          { label: 'Potential', from: c.from.potential, to: c.to.potential },
        ].filter(
          (m) =>
            m.from !== m.to &&
            !(m.label === 'Potential' && c.from.overall === c.from.potential && c.to.overall === c.to.potential),
        );
        return (
          <li key={`${c.date} ${c.fact}`} className="text-[13px] leading-relaxed text-charcoal/75 dark:text-cream-300">
            <p className="flex flex-wrap items-baseline gap-x-3">
              <span className="text-[12px] text-charcoal/60 dark:text-cream-400">{fmtDay(c.date)}</span>
              {moves.map((m) => (
                <span key={m.label} className="font-semibold text-charcoal dark:text-cream-100" style={LINING}>
                  {m.label} {m.from} to {m.to}
                </span>
              ))}
            </p>
            <p className="mt-1">{c.fact}</p>
            {c.why && <p className="mt-1">{c.why}</p>}
          </li>
        );
      })}
    </ol>
  </div>
);

const HistoryBlock: React.FC<{
  page: Extract<ResolvedCardPage, { kind: 'card' }>;
  onNavigate: CardPageProps['onNavigate'];
}> = ({ page, onNavigate }) => {
  const { card, history, banner } = page;
  const type = cardEdition(card);
  const evaluation = getDossierEvaluationDate(card);

  let body: React.ReactNode;
  if (type === 'current' && history.length > 0 && evaluation) {
    const rows = [
      { date: evaluation, overall: card.ratings.overall, path: '', now: true },
      ...history.map((h) => ({ ...h, now: false })),
    ];
    const max = Math.max(...rows.map((r) => r.overall));
    const min = Math.min(...rows.map((r) => r.overall)) - 2;
    body = (
      <ol className="space-y-1">
        {rows.map((r, i) => {
          const prev = rows[i + 1];
          const diff = prev ? r.overall - prev.overall : 0;
          const inner = (
            <>
              <span className={`w-20 text-[12px] ${r.now ? 'font-semibold text-charcoal dark:text-white' : 'text-charcoal/60 dark:text-cream-400'}`}>
                {fmtMonth(r.date)}
              </span>
              <span className="flex-1 h-[3px] rounded-full bg-cream-300/70 dark:bg-charcoal-light">
                <span
                  className={`block h-full rounded-full ${r.now ? 'bg-emerald-500' : 'bg-charcoal/30 dark:bg-cream-400/40'}`}
                  style={{ width: `${max === min ? 100 : ((r.overall - min) / (max - min)) * 100}%` }}
                />
              </span>
              <span className={`font-mono font-bold text-sm w-6 text-right ${r.now ? 'text-emerald-600 dark:text-emerald-400' : 'text-charcoal/70 dark:text-cream-200'}`}>
                {r.overall}
              </span>
              <span
                className={`w-6 text-[10px] font-mono ${
                  diff > 0 ? 'text-emerald-600 dark:text-emerald-400' : diff < 0 ? 'text-red-600 dark:text-red-400' : 'text-charcoal/30 dark:text-cream-400/40'
                }`}
              >
                {prev ? (diff > 0 ? `+${diff}` : diff < 0 ? diff : '=') : ''}
              </span>
            </>
          );
          return (
            <li key={r.date}>
              {r.now ? (
                <div className="flex items-center gap-3 px-2 py-1.5 -mx-2">{inner}</div>
              ) : (
                <button
                  type="button"
                  onClick={() => onNavigate(r.path, { replace: true })}
                  className="w-full flex items-center gap-3 rounded-lg px-2 py-1.5 -mx-2 hover:bg-cream-200/60 dark:hover:bg-charcoal-light/40 text-left"
                >
                  {inner}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    );
  } else if (type === 'current') {
    body = `This is ${card.basicInfo.name}'s first rating. Current form is re-rated every month, and each earlier rating stays here with its own link.`;
  } else if (type === 'era') {
    body = `An era card rates one chapter of a career, ${(card.version?.seasonOrEra ?? '').replace('-', '–')}. It doesn't change.`;
  } else if (type === 'season_snapshot') {
    body = 'A season card rates one season. It doesn’t change.';
  } else if (banner?.kind === 'superseded_prime') {
    body = 'This prime was later re-rated over a different window, so it no longer answers for the player’s prime. It stays here, with its own link, as a record.';
  } else {
    body = 'A prime rates the player at their best, over a window of up to three seasons. It changes only when it’s re-rated or a new fact changes the case for it.';
  }

  return (
    <section id="card-sec-history" className="rounded-2xl border border-cream-300/80 dark:border-charcoal-border bg-white/80 dark:bg-charcoal-surface p-5">
      <h2 className="font-serif font-bold text-[17px] text-charcoal dark:text-white mb-2">
        {type === 'current' ? 'Rating History' : 'About This Card'}
      </h2>
      {typeof body === 'string' ? <p className="text-[13px] leading-relaxed text-charcoal/70 dark:text-cream-300">{body}</p> : body}
      {page.changes?.length ? <ChangeList changes={page.changes} /> : null}
    </section>
  );
};

const Banner: React.FC<{
  page: Extract<ResolvedCardPage, { kind: 'card' }>;
  onNavigate: CardPageProps['onNavigate'];
}> = ({ page, onNavigate }) => {
  const { banner, card } = page;
  if (!banner) return null;
  if (banner.kind === 'superseded_prime') {
    const current = page.versions.find((v) => v.edition === 'prime');
    return (
      <div className="flex flex-col @lg:flex-row @lg:items-center gap-2 @lg:gap-3 rounded-xl border border-amber-500/30 bg-amber-500/[0.07] px-4 py-3 text-sm text-charcoal dark:text-cream-100">
        <div className="flex items-start gap-3 flex-1">
          <Icon name="update" className="text-[20px] text-amber-600 dark:text-amber-300 mt-px" />
          <p>
            <span className="font-semibold">This prime was re-rated.</span> {card.basicInfo.name}'s prime is now rated
            {current ? ` over ${current.label.replace(/^Prime · /, '')}, at ${current.overall}` : ' over a different window'}. This is the earlier card, kept for the record.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate(banner.to, { replace: true })}
          className="self-start @lg:self-auto shrink-0 font-semibold text-emerald-700 dark:text-emerald-400 hover:underline whitespace-nowrap"
        >
          See the current prime →
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-col @lg:flex-row @lg:items-center gap-2 @lg:gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-4 py-3 text-sm text-charcoal dark:text-cream-100">
      <div className="flex items-start gap-3 flex-1">
        <Icon name="directions_run" className="text-[20px] text-emerald-600 dark:text-emerald-400 mt-px" />
        <p>
          <span className="font-semibold">Still playing.</span> This prime was rated{banner.ratedOn ? ` on ${fmtDay(banner.ratedOn)}` : ''}; {card.basicInfo.name}'s current form has its own card.
        </p>
      </div>
      <button
        type="button"
        onClick={() => onNavigate(banner.currentPath, { replace: true })}
        className="self-start @lg:self-auto shrink-0 font-semibold text-emerald-700 dark:text-emerald-400 hover:underline whitespace-nowrap"
      >
        Current form →
      </button>
    </div>
  );
};

const NotFound: React.FC<{ player: string; onScout: CardPageProps['onScout']; onOpenLibrary: () => void }> = ({
  player,
  onScout,
  onOpenLibrary,
}) => {
  const name = unslug(player);
  return (
    <div className="max-w-xl mx-auto px-5 py-16 @lg:py-24 text-center">
      <div className="mx-auto mb-6 size-14 rounded-full border border-cream-300 dark:border-charcoal-border bg-white dark:bg-charcoal-surface flex items-center justify-center">
        <Icon name="person_search" className="text-[26px] text-emerald-600 dark:text-emerald-400" />
      </div>
      <p className="text-[10px] font-bold uppercase tracking-widest text-charcoal/45 dark:text-cream-400 mb-3">Not Rated Yet</p>
      <h1 className="font-serif font-bold text-[32px] @lg:text-[40px] leading-tight text-charcoal dark:text-white">{name}</h1>
      <p className="mt-4 text-[15px] leading-relaxed text-charcoal/70 dark:text-cream-300">
        Nobody has scouted {name} yet. Scout them and the card joins the library everyone shares, on the same all-time scale as every other player.
      </p>
      <div className="mt-8 flex flex-col @sm:flex-row gap-3 justify-center">
        <button
          type="button"
          onClick={() => onScout(name)}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 px-5 py-3 text-sm font-semibold text-white"
        >
          <Icon name="person_search" />
          Scout {name}
        </button>
        <button
          type="button"
          onClick={onOpenLibrary}
          className="inline-flex items-center justify-center gap-2 rounded-xl border border-cream-300 dark:border-charcoal-border bg-white dark:bg-charcoal-surface px-5 py-3 text-sm font-medium text-charcoal dark:text-cream-100"
        >
          <Icon name="grid_view" />
          Browse Explore
        </button>
      </div>
    </div>
  );
};

export const CardPage: React.FC<CardPageProps> = ({
  path,
  backLabel,
  onBack,
  threadTopic,
  onNavigate,
  onCompare,
  onAsk,
  onSave,
  isSaved,
  onScout,
  onOpenLibrary,
}) => {
  const [page, setPage] = useState<ResolvedCardPage | null>(null);
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [relatedLinks, setRelatedLinks] = useState<ActionComparisonLink[]>([]);
  const [editionNote, setEditionNote] = useState<string | null>(null);

  const prevPlayerRef = useRef<string | null>(null);
  const pendingAnchorRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const parsed = parsePath(path);
    if (!parsed || parsed.kind !== 'card') {
      setPage({ kind: 'not_found', player: path.split('/')[2] ?? '' });
      setLoadedPath(path);
      return;
    }
    fetchCardPageFromApi(path).then((result) => {
      if (cancelled) return;
      if (result.kind === 'redirect') {
        onNavigate(result.to, { replace: true });
        return;
      }
      setPage(result);
      setLoadedPath(path);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, attempt]);

  // Record viewed card into Recent (separated from explicit Saved/Following) and load verified action links.
  useEffect(() => {
    if (page?.kind !== 'card') {
      setRelatedLinks([]);
      return;
    }
    document.title = cardTitle(page.card);
    recordRecentCard(page.card, page.canonical);
    let active = true;
    void getActionComparisonLinks(page.card).then((links) => {
      if (active) setRelatedLinks(links);
    });
    return () => {
      active = false;
      document.title = 'Futbolpedia';
    };
  }, [page]);

  // Preserve reading section when switching editions of the same player; scroll to top for a new player.
  useEffect(() => {
    if (!loadedPath) return;
    const parsed = parsePath(loadedPath);
    const currentPlayer = parsed?.kind === 'card' ? parsed.address.player : null;
    const scroller = document.getElementById('card-page-scroll');
    if (currentPlayer && currentPlayer === prevPlayerRef.current && pendingAnchorRef.current) {
      const targetId = pendingAnchorRef.current;
      pendingAnchorRef.current = null;
      requestAnimationFrame(() => {
        const el = document.getElementById(targetId);
        if (el) {
          el.scrollIntoView({ behavior: 'instant' as ScrollBehavior, block: 'start' });
          setEditionNote(null);
        } else if (targetId === 'card-sec-latest') {
          setEditionNote('Current Form & Status applies to Current Form editions only.');
        }
      });
    } else {
      pendingAnchorRef.current = null;
      setEditionNote(null);
      scroller?.scrollTo({ top: 0 });
    }
    prevPlayerRef.current = currentPlayer;
  }, [loadedPath]);

  const handleSwitchEdition = (nextPath: string) => {
    const scroller = document.getElementById('card-page-scroll');
    if (scroller && scroller.scrollTop > 120) {
      const top = scroller.getBoundingClientRect().top + 96;
      let activeId: string | null = null;
      for (const id of SECTION_ANCHORS) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= top) activeId = id;
      }
      pendingAnchorRef.current = activeId;
    }
    onNavigate(nextPath, { replace: true });
  };

  const loading = !page || loadedPath !== path;
  const otherEdition = page?.kind === 'card' ? page.versions.find((v) => !v.current) : undefined;

  return (
    <div id="card-page-scroll" className="@container h-full overflow-y-auto bg-cream-100 dark:bg-charcoal">
      {loading ? (
        <div className="mx-auto max-w-[1100px] px-4 @lg:px-8 py-8" aria-busy="true">
          <div className="h-32 rounded-2xl bg-cream-200/80 dark:bg-charcoal-surface animate-pulse" />
          <div className="mt-6 space-y-3 max-w-[64ch]">
            {[92, 100, 78].map((w) => (
              <div key={w} className="h-3.5 rounded bg-cream-200/80 dark:bg-charcoal-surface animate-pulse" style={{ width: `${w}%` }} />
            ))}
          </div>
        </div>
      ) : page.kind === 'not_found' ? (
        <NotFound player={page.player} onScout={onScout} onOpenLibrary={onOpenLibrary} />
      ) : page.kind === 'unavailable' ? (
        <div className="max-w-xl mx-auto px-5 py-24 text-center">
          <h1 className="font-serif font-bold text-[28px] text-charcoal dark:text-white">
            {page.message ? 'Card Unavailable' : "The Library Can't Be Reached"}
          </h1>
          <p className="mt-3 text-[15px] text-charcoal/70 dark:text-cream-300">
            {page.message ?? "This card couldn't be loaded just now. Try again in a moment."}
          </p>
          <button
            type="button"
            onClick={() => {
              setLoadedPath(null);
              setAttempt((n) => n + 1);
            }}
            className="mt-6 rounded-xl border border-cream-300 dark:border-charcoal-border px-5 py-2.5 text-sm font-medium"
          >
            Try again
          </button>
        </div>
      ) : page.kind === 'card' ? (
        <main className="mx-auto max-w-[1100px] px-4 @lg:px-8 py-5 @lg:py-9 pb-[calc(2.5rem+env(safe-area-inset-bottom))]">
          {onBack && backLabel && (
            <button
              type="button"
              onClick={onBack}
              className="mb-3 inline-flex items-center gap-1 text-[12.5px] font-sans font-medium text-charcoal/60 dark:text-cream-400 hover:text-charcoal dark:hover:text-cream-50 transition-colors"
            >
              <Icon name="arrow_back" className="text-[16px]" />
              <span>Back to {backLabel}</span>
            </button>
          )}

          <div className="mb-4 empty:hidden">
            <VersionBar
              page={page}
              onSwitchEdition={handleSwitchEdition}
              onCompareEditions={(otherPath) => onCompare(page.canonical, otherPath, 'same_evolution')}
            />
          </div>

          {editionNote && (
            <p role="status" className="mb-4 text-[12.5px] font-sans text-charcoal/60 dark:text-cream-400">
              {editionNote}
            </p>
          )}

          <div className="grid grid-cols-1 @5xl:grid-cols-[minmax(0,1fr)_320px] gap-8 @5xl:gap-12 items-start">
            <div className="space-y-6 min-w-0">
              <Banner page={page} onNavigate={onNavigate} />
              <CardHeader card={page.card} showEditionLabel={page.versions.length < 2} />
              <LeadPassage card={page.card} />
              <CardActionStrip
                card={page.card}
                canonical={page.canonical}
                otherEditionPath={otherEdition?.path}
                threadTopic={threadTopic}
                onCompare={() => onCompare(page.canonical)}
                onCompareEditions={
                  otherEdition
                    ? () => {
                        const target = comparePathFromCardPaths(page.canonical, otherEdition.path, 'same_evolution');
                        if (target) onCompare(page.canonical, otherEdition.path, 'same_evolution');
                      }
                    : undefined
                }
                onAsk={onAsk}
                onSave={onSave}
                isSaved={isSaved(page.card)}
              />
              <PlayersWorthComparing
                links={relatedLinks}
                onOpenCompare={(link) => onCompare(page.canonical, link.targetPath, link.scenarioId)}
              />
              <div className="pt-2 border-t border-charcoal/[0.08] dark:border-white/[0.07]">
                <CardBody card={page.card} className="px-0.5 @lg:px-1" />
              </div>
              <div className="@5xl:hidden">
                <HistoryBlock page={page} onNavigate={onNavigate} />
              </div>
            </div>

            <aside className="hidden @5xl:block sticky top-6 space-y-4">
              <HistoryBlock page={page} onNavigate={onNavigate} />
            </aside>
          </div>
        </main>
      ) : null}
    </div>
  );
};
