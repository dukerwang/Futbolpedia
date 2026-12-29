import React from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import type { PlayerProfile } from '../types';
import {
  ATTRIBUTE_CATEGORIES,
  GK_ATTRIBUTE_CATEGORIES,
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

/** Quiet, unboxed editorial stats & honours band. Hidden cleanly when no structured record exists. */
export const OutputStrip: React.FC<{ card: PlayerProfile }> = ({ card }) => {
  const summary = card.outputSummary;
  if (!summary) return null;
  const metrics = Array.isArray(summary.metrics) ? summary.metrics.filter((m) => m.label && m.value) : [];
  const honours = Array.isArray(summary.honours) ? summary.honours.filter(Boolean) : [];
  if (metrics.length === 0 && honours.length === 0) return null;

  return (
    <section
      aria-label="Verified output"
      className="pb-6 border-b border-charcoal/[0.08] dark:border-white/[0.07]"
    >
      {summary.windowLabel && (
        <p className="text-[11px] font-sans font-medium uppercase tracking-[0.07em] text-charcoal/45 dark:text-cream-400/70 mb-3">
          {summary.windowLabel}
        </p>
      )}
      {metrics.length > 0 && (
        <dl className="grid grid-cols-2 @md:flex @md:flex-wrap gap-x-10 gap-y-3">
          {metrics.map((m) => (
            <div key={m.label} className="min-w-0">
              <dd
                className="font-serif font-bold text-[24px] leading-none text-charcoal dark:text-cream-50"
                style={LINING}
              >
                {m.value}
              </dd>
              <dt className="mt-1.5 text-[11.5px] font-sans text-charcoal/50 dark:text-cream-400/75">
                {m.label}
              </dt>
            </div>
          ))}
        </dl>
      )}
      {honours.length > 0 && (
        <p
          className={`text-[13px] font-sans text-charcoal/65 dark:text-cream-300/80 ${
            metrics.length > 0 ? 'mt-3.5' : ''
          }`}
        >
          {honours.join(' · ')}
        </p>
      )}
    </section>
  );
};

/** Tactical Brief: editorial playstyle description and role pills. */
export const TacticalBriefSection: React.FC<{ card: PlayerProfile }> = ({ card }) => {
  const description = card.playstyleAndRole?.playstyle?.description?.trim();
  const roles = card.playstyleAndRole?.bestRoles ?? [];

  if (!description && roles.length === 0) return null;

  return (
    <section>
      <CardSectionTitle>Tactical Brief</CardSectionTitle>
      {description && <CardProse text={description} />}
      {roles.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-5">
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
    </section>
  );
};

/** Historical-only season-level highlights rendered as a quiet, unboxed editorial timeline. */
export const DefiningSeasonsSection: React.FC<{ card: PlayerProfile }> = ({ card }) => {
  const moments = (card.definingMoments ?? []).filter((m) => m && (m.title || m.description));
  if (moments.length === 0) return null;

  return (
    <section>
      <CardSectionTitle className="mb-4">Defining Seasons</CardSectionTitle>
      <ol className="divide-y divide-charcoal/[0.08] dark:divide-white/[0.07] border-t border-charcoal/[0.08] dark:border-white/[0.07] list-none pl-0">
        {moments.map((m, idx) => (
          <li
            key={`${m.year}-${idx}`}
            className="py-4 first:pt-4 last:pb-0 grid grid-cols-1 @md:grid-cols-[88px_minmax(0,1fr)] gap-1.5 @md:gap-6 items-baseline"
          >
            {m.year && (
              <span
                className="font-mono text-[12px] font-medium text-charcoal/50 dark:text-cream-400/75"
                style={LINING}
              >
                {m.year}
              </span>
            )}
            <div className="min-w-0 max-w-[62ch]">
              {m.title && (
                <h4 className="font-serif font-bold text-[16px] leading-snug text-charcoal dark:text-cream-50">
                  {m.title}
                </h4>
              )}
              {m.description && (
                <p className="mt-1 text-[14.5px] leading-[1.7] font-light font-sans text-charcoal/85 dark:text-cream-200">
                  {m.description}
                </p>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
};

/**
 * Full Card v2 body shared by CardPage and SidePanel. Preserves Card v1's open editorial design
 * while adding stacked trait headers, an unboxed verified output band, and unboxed Defining Seasons
 * on historical editions.
 */
export const CardBody: React.FC<{ card: PlayerProfile; className?: string }> = ({ card, className = '' }) => {
  const edition = cardEdition(card);
  const isHistorical = edition !== 'current';
  const categories = card.goalkeeperAttributes ? GK_ATTRIBUTE_CATEGORIES : ATTRIBUTE_CATEGORIES;
  const attrs = (card.goalkeeperAttributes ?? card.attributes) as unknown as Record<string, number>;
  const update = latestUpdateLabel(card);

  return (
    <div className={`space-y-10 ${className}`}>
      <div id="card-sec-output">
        <OutputStrip card={card} />
      </div>

      {card.shortBio && (
        <section id="card-sec-bio">
          <CardSectionTitle>Biography</CardSectionTitle>
          <CardProse text={card.shortBio} />
        </section>
      )}

      {isHistorical && card.version?.peakContext && (
        <section id="card-sec-context">
          <CardSectionTitle>{edition === 'prime' ? 'Peak Context' : 'Era Context'}</CardSectionTitle>
          <CardProse text={card.version.peakContext} />
        </section>
      )}

      {((card.strengths?.length ?? 0) > 0 || (card.weaknesses?.length ?? 0) > 0) && (
        <section id="card-sec-traits" className="grid grid-cols-1 @2xl:grid-cols-2 gap-8 rounded-2xl border border-cream-300/70 dark:border-charcoal-border bg-white/50 dark:bg-charcoal-surface/50 p-5 @lg:p-6">
          <TraitList title="Key Strengths" items={card.strengths ?? []} tone="good" />
          <TraitList title="Areas to Improve" items={card.weaknesses ?? []} tone="bad" />
        </section>
      )}

      {isHistorical && (
        <div id="card-sec-moments">
          <DefiningSeasonsSection card={card} />
        </div>
      )}

      <div id="card-sec-tactics">
        <TacticalBriefSection card={card} />
      </div>

      <section id="card-sec-attributes">
        <CardSectionTitle className="mb-6">Technical Profile</CardSectionTitle>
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
        <section id="card-sec-latest" className="bg-cream-50 dark:bg-charcoal-surface p-5 rounded-xl border border-charcoal/[0.1] dark:border-white/[0.08]">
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
