import React from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import type { PlayerProfile } from '../types';
import {
  ATTRIBUTE_CATEGORIES,
  ATTRIBUTE_LABELS,
  GK_ATTRIBUTE_CATEGORIES,
  GK_ATTRIBUTE_LABELS,
} from '../constants/ratingTiers';
import { cardEdition } from '../services/dossierCards';
import { latestUpdateLabel } from './pills';

/** Shared Card v2 body sections used by both CardPage and SidePanel. */

const LINING: React.CSSProperties = { fontVariantNumeric: 'lining-nums tabular-nums' };

export const renderCardMarkdown = (text: string | undefined) => {
  if (!text) return { __html: '' };
  const raw = marked.parse(text) as string;
  const clean = typeof DOMPurify?.sanitize === 'function' ? DOMPurify.sanitize(raw) : raw;
  return { __html: clean };
};

/**
 * Splits a trait line (`**Title:** Description` or `Title: Description`) into a distinct heading
 * and body text. Returns `{ title: null, body }` for legacy bullets without a short title prefix.
 */
export function parseTraitLine(line: string): { title: string | null; body: string } {
  const trimmed = (line ?? '').trim();
  if (!trimmed) return { title: null, body: '' };

  // Pattern 1: **Title:** body  OR  **Title**: body
  const boldMatch = trimmed.match(/^\*\*([^*]+?):?\*\*:?\s+([\s\S]+)$/);
  if (boldMatch) {
    const title = boldMatch[1].replace(/:+\s*$/, '').trim();
    const body = boldMatch[2].trim();
    if (title && body) return { title, body };
  }

  // Pattern 2: Plain Title: body (1 to 8 words before the colon, no sentence-ending punctuation)
  const plainMatch = trimmed.match(/^([^.!?:]{2,72}):\s+([\s\S]+)$/);
  if (plainMatch) {
    const candidate = plainMatch[1].replace(/\*\*/g, '').trim();
    const wordCount = candidate.split(/\s+/).filter(Boolean).length;
    if (wordCount >= 1 && wordCount <= 8) {
      return { title: candidate, body: plainMatch[2].trim() };
    }
  }

  return { title: null, body: trimmed.replace(/\*\*/g, '') };
}

const attributeBarClass = (rating: number) => {
  if (rating >= 90) return 'bg-emerald-500';
  if (rating >= 80) return 'bg-emerald-400';
  if (rating >= 70) return 'bg-charcoal/50 dark:bg-gray-400';
  return 'bg-gray-200 dark:bg-gray-700';
};

export const AttributeLine: React.FC<{ label: string; rating: number }> = ({ label, rating }) => (
  <div className="group">
    <div className="flex justify-between text-xs mb-1.5 items-end">
      <span className="text-charcoal/70 dark:text-cream-200 font-medium">{label}</span>
      <span
        className={`font-mono text-sm leading-none font-bold ${rating >= 90 ? 'text-emerald-600 dark:text-emerald-400' : 'text-charcoal dark:text-cream-100'}`}
        style={LINING}
      >
        {rating}
      </span>
    </div>
    <div className="h-[3px] w-full bg-cream-400/30 dark:bg-charcoal-light/50 rounded-full overflow-hidden">
      <div
        className={`h-full relative transition-all duration-1000 rounded-full ${attributeBarClass(rating)}`}
        style={{ width: `${rating}%` }}
      />
    </div>
  </div>
);

/** A card section's serif heading. */
export const CardSectionTitle: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className = 'mb-3',
}) => (
  <h3 className={`font-serif font-bold text-[22px] leading-tight tracking-[-0.01em] text-charcoal dark:text-cream-50 ${className}`}>
    {children}
  </h3>
);

const CardProse: React.FC<{ text: string }> = ({ text }) => (
  <div
    className="text-[15px] leading-[1.75] font-light text-charcoal dark:text-cream-100 max-w-[68ch] [&_p]:mb-3 last:[&_p]:mb-0"
    dangerouslySetInnerHTML={renderCardMarkdown(text)}
  />
);

/** Strengths or weaknesses rendered with a distinct bold title line above the description. */
export const TraitList: React.FC<{ title: string; items: string[]; tone: 'good' | 'bad' }> = ({
  title,
  items,
  tone,
}) => (
  <div>
    <h4
      className={`font-serif font-bold text-[17px] mb-3.5 ${
        tone === 'good' ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'
      }`}
    >
      {title}
    </h4>
    <ul className="space-y-4 list-none pl-0">
      {items.map((line, i) => {
        const parsed = parseTraitLine(line);
        return (
          <li key={i} className="flex items-start gap-2.5">
            <span
              className={`mt-1.5 size-1.5 shrink-0 rounded-full ${
                tone === 'good' ? 'bg-emerald-500' : 'bg-red-500'
              }`}
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              {parsed.title && (
                <p className="text-[13.5px] font-semibold leading-snug text-charcoal dark:text-cream-50">
                  {parsed.title}
                </p>
              )}
              <div
                className={`text-[13.5px] leading-relaxed text-charcoal/80 dark:text-cream-200 [&_p]:m-0 ${
                  parsed.title ? 'mt-0.5' : ''
                }`}
                dangerouslySetInnerHTML={renderCardMarkdown(parsed.body)}
              />
            </div>
          </li>
        );
      })}
    </ul>
  </div>
);

/** Compact code-derived stats & honours strip. Hidden cleanly when no structured record exists. */
export const OutputStrip: React.FC<{ card: PlayerProfile }> = ({ card }) => {
  const summary = card.outputSummary;
  if (!summary) return null;
  const metrics = Array.isArray(summary.metrics) ? summary.metrics.filter((m) => m.label && m.value) : [];
  const honours = Array.isArray(summary.honours) ? summary.honours.filter(Boolean) : [];
  if (metrics.length === 0 && honours.length === 0) return null;

  return (
    <section
      aria-label="Verified output"
      className="rounded-xl border border-charcoal/[0.1] dark:border-white/[0.08] bg-white/60 dark:bg-charcoal-surface/60 px-4 py-3.5"
    >
      {summary.windowLabel && (
        <p className="text-[11px] font-sans font-medium uppercase tracking-[0.06em] text-charcoal/50 dark:text-cream-400/80 mb-2.5">
          {summary.windowLabel}
        </p>
      )}
      {metrics.length > 0 && (
        <dl className="grid grid-cols-2 @md:flex @md:flex-wrap gap-x-8 gap-y-2.5">
          {metrics.map((m) => (
            <div key={m.label} className="min-w-0">
              <dd
                className="font-serif font-extrabold text-[22px] leading-none text-charcoal dark:text-cream-50"
                style={LINING}
              >
                {m.value}
              </dd>
              <dt className="mt-1 text-[11.5px] font-sans text-charcoal/55 dark:text-cream-400/80">
                {m.label}
              </dt>
            </div>
          ))}
        </dl>
      )}
      {honours.length > 0 && (
        <div
          className={`flex flex-wrap gap-1.5 ${
            metrics.length > 0 ? 'mt-3 pt-2.5 border-t border-charcoal/[0.08] dark:border-white/[0.07]' : ''
          }`}
        >
          {honours.map((h) => (
            <span
              key={h}
              className="px-2.5 py-0.5 rounded-full text-[11.5px] font-sans font-medium bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/20"
            >
              {h}
            </span>
          ))}
        </div>
      )}
    </section>
  );
};

/** Highlights the player's 3-4 signature attribute spikes above the full 25-attribute matrix. */
export const StandoutAttributes: React.FC<{ card: PlayerProfile }> = ({ card }) => {
  const spikes = card.signatureSpikes ?? [];
  if (spikes.length === 0) return null;
  const isGk = Boolean(card.goalkeeperAttributes);
  const labels: Record<string, string> = isGk ? GK_ATTRIBUTE_LABELS : ATTRIBUTE_LABELS;
  const attrs = (isGk ? card.goalkeeperAttributes : card.attributes) as unknown as Record<string, number> | undefined;
  if (!attrs) return null;

  const resolved = spikes
    .filter((k) => k in labels && typeof attrs[k] === 'number' && attrs[k] > 0)
    .map((k) => ({ key: k, label: labels[k], rating: attrs[k] }))
    .sort((a, b) => b.rating - a.rating)
    .slice(0, 4);

  if (resolved.length < 2) return null;

  return (
    <div className="mb-6">
      <p className="text-[11.5px] font-sans font-medium uppercase tracking-[0.06em] text-charcoal/50 dark:text-cream-400/80 mb-2.5">
        Standout Attributes
      </p>
      <div className="flex flex-wrap gap-2">
        {resolved.map((item) => (
          <span
            key={item.key}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-white dark:bg-charcoal-surface border border-charcoal/[0.1] dark:border-white/[0.09] text-xs font-sans"
          >
            <span className="font-medium text-charcoal/80 dark:text-cream-200">{item.label}</span>
            <span
              className={`font-mono font-bold ${
                item.rating >= 90 ? 'text-emerald-600 dark:text-emerald-400' : 'text-charcoal dark:text-cream-50'
              }`}
              style={LINING}
            >
              {item.rating}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
};

/** Tactical Brief: playstyle description, role chips, optional stylistic comp, and Best System / Weak Spot. */
export const TacticalBriefSection: React.FC<{ card: PlayerProfile; isHistorical: boolean }> = ({
  card,
  isHistorical,
}) => {
  const description = card.playstyleAndRole?.playstyle?.description?.trim();
  const roles = card.playstyleAndRole?.bestRoles ?? [];
  const blend = card.archetypeAnalysis?.playsLikeBlend?.trim() || null;
  const synergy = card.archetypeAnalysis?.tacticalSynergy?.trim() || '';
  const kryptonite = card.archetypeAnalysis?.tacticalKryptonite?.trim() || '';

  if (!description && roles.length === 0 && !blend && !synergy && !kryptonite) return null;

  return (
    <section className="space-y-5">
      <CardSectionTitle>Tactical Brief</CardSectionTitle>
      {description && <CardProse text={description} />}

      {roles.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {roles.map((role) => (
            <span
              key={role}
              className="px-3 py-1 bg-white dark:bg-charcoal-light border border-cream-300 dark:border-charcoal-border rounded-full text-xs font-bold text-charcoal/80 dark:text-cream-200 font-sans"
            >
              {role}
            </span>
          ))}
        </div>
      )}

      {blend && (
        <div className="border-l-2 border-emerald-500/50 pl-3.5 py-0.5 text-[13.5px] leading-relaxed font-sans text-charcoal/85 dark:text-cream-200">
          <span className="font-semibold text-charcoal dark:text-cream-50">
            {isHistorical ? 'Modern touchpoint: ' : 'Plays like: '}
          </span>
          {blend}
        </div>
      )}

      {(synergy || kryptonite) && (
        <div className="grid grid-cols-1 @lg:grid-cols-2 gap-3.5 pt-1">
          {synergy && (
            <div className="p-4 rounded-xl bg-emerald-500/[0.05] border border-emerald-500/20">
              <p className="text-[11px] font-sans font-semibold uppercase tracking-[0.06em] text-emerald-700 dark:text-emerald-400 mb-1.5">
                Best System
              </p>
              <p className="text-[13px] leading-relaxed font-sans text-charcoal/85 dark:text-cream-200">
                {synergy}
              </p>
            </div>
          )}
          {kryptonite && (
            <div className="p-4 rounded-xl bg-red-500/[0.04] border border-red-500/20">
              <p className="text-[11px] font-sans font-semibold uppercase tracking-[0.06em] text-red-700 dark:text-red-400 mb-1.5">
                Tactical Weak Spot
              </p>
              <p className="text-[13px] leading-relaxed font-sans text-charcoal/85 dark:text-cream-200">
                {kryptonite}
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
};

/** Historical-only season-level highlights strictly inside the card's evaluated window. */
export const DefiningSeasonsSection: React.FC<{ card: PlayerProfile }> = ({ card }) => {
  const moments = (card.definingMoments ?? []).filter((m) => m && (m.title || m.description));
  if (moments.length === 0) return null;

  return (
    <section>
      <CardSectionTitle className="mb-4">Defining Seasons</CardSectionTitle>
      <div className="grid grid-cols-1 @xl:grid-cols-3 gap-3.5">
        {moments.map((m, idx) => (
          <div
            key={`${m.year}-${idx}`}
            className="p-4 rounded-xl bg-white/70 dark:bg-charcoal-surface/70 border border-charcoal/[0.09] dark:border-white/[0.08] space-y-1.5"
          >
            {m.year && (
              <span
                className="inline-block px-2 py-0.5 rounded text-[11px] font-mono font-bold bg-amber-500/12 text-amber-800 dark:text-amber-300 border border-amber-500/25"
                style={LINING}
              >
                {m.year}
              </span>
            )}
            {m.title && (
              <h4 className="font-serif font-bold text-[15px] leading-snug text-charcoal dark:text-cream-50">
                {m.title}
              </h4>
            )}
            {m.description && (
              <p className="text-[13px] leading-relaxed font-sans text-charcoal/75 dark:text-cream-300">
                {m.description}
              </p>
            )}
          </div>
        ))}
      </div>
    </section>
  );
};

/**
 * Full Card v2 body shared by CardPage and SidePanel. Tailors section order and visibility cleanly
 * between Current and Historical (Prime / Era / Season) editions.
 */
export const CardBody: React.FC<{ card: PlayerProfile; className?: string }> = ({ card, className = '' }) => {
  const edition = cardEdition(card);
  const isHistorical = edition !== 'current';
  const categories = card.goalkeeperAttributes ? GK_ATTRIBUTE_CATEGORIES : ATTRIBUTE_CATEGORIES;
  const attrs = (card.goalkeeperAttributes ?? card.attributes) as unknown as Record<string, number>;
  const update = latestUpdateLabel(card);
  const showCeilingPath =
    !isHistorical &&
    (card.ratings?.potential ?? 0) > (card.ratings?.overall ?? 0) &&
    Boolean(card.ceilingPath?.trim());

  return (
    <div className={`space-y-10 ${className}`}>
      <OutputStrip card={card} />

      {isHistorical && card.version?.peakContext && (
        <section>
          <CardSectionTitle>{edition === 'prime' ? 'Peak Context' : 'Era Context'}</CardSectionTitle>
          <CardProse text={card.version.peakContext} />
        </section>
      )}

      {card.shortBio && (
        <section>
          <CardSectionTitle>Scout Summary</CardSectionTitle>
          <CardProse text={card.shortBio} />
        </section>
      )}

      {((card.strengths?.length ?? 0) > 0 || (card.weaknesses?.length ?? 0) > 0) && (
        <section className="grid grid-cols-1 @2xl:grid-cols-2 gap-8 rounded-2xl border border-cream-300/70 dark:border-charcoal-border bg-white/50 dark:bg-charcoal-surface/50 p-5 @lg:p-6">
          <TraitList title="Key Strengths" items={card.strengths ?? []} tone="good" />
          <TraitList title="Areas to Improve" items={card.weaknesses ?? []} tone="bad" />
        </section>
      )}

      {isHistorical && <DefiningSeasonsSection card={card} />}

      <TacticalBriefSection card={card} isHistorical={isHistorical} />

      {showCeilingPath && (
        <section className="rounded-2xl border border-emerald-500/20 bg-emerald-500/[0.04] p-5">
          <CardSectionTitle className="mb-2 text-[19px]">Path to Ceiling</CardSectionTitle>
          <CardProse text={card.ceilingPath!} />
        </section>
      )}

      <section>
        <CardSectionTitle className="mb-6">Technical Profile</CardSectionTitle>
        <StandoutAttributes card={card} />
        <div className="grid grid-cols-1 @xl:grid-cols-2 gap-x-10 gap-y-8">
          {Object.entries(categories).map(([category, list]) => (
            <div key={category}>
              <h4 className="text-[13px] font-medium text-charcoal/55 dark:text-cream-400/80 mb-4">
                {category}
              </h4>
              <div className="space-y-4">
                {list.map((a) => (
                  <AttributeLine key={a.key} label={a.label} rating={attrs?.[a.key] || 0} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>

      {!isHistorical && card.latestUpdate && (
        <section className="bg-cream-50 dark:bg-charcoal-surface p-5 rounded-xl border border-charcoal/[0.1] dark:border-white/[0.08]">
          <h3 className="font-serif font-bold text-[17px] text-charcoal dark:text-cream-50 mb-2">
            Current Form &amp; Status
            {update && (
              <span className="font-sans font-normal text-[13px] text-charcoal/50 dark:text-cream-400/80">
                {' '}· {update}
              </span>
            )}
          </h3>
          <div
            className="text-[13px] text-charcoal dark:text-cream-200 leading-relaxed font-sans"
            dangerouslySetInnerHTML={renderCardMarkdown(card.latestUpdate)}
          />
        </section>
      )}
    </div>
  );
};
