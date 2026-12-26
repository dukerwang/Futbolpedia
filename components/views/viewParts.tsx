import React, { useState } from 'react';
import { InkLabel } from '../EditionLabel';
import type { EditionInk } from '../hub/editionInk';
import { clubKey } from './viewData';

/** Small pieces the views share. Pure: nothing here reads a service. */

/** "2013-14" and "2013/14" as "2013–14", and "December 2026" as "Dec 2026", the way cards write them. */
export const formatWindow = (text: string): string =>
  text
    .replace(/(\d{4})\s*[-/–]\s*(\d{2,4})/g, '$1–$2')
    .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?= \d{4}\b)/g, '$1');

/**
 * A card's `version.label` ("Current Form (Nov 2026)", "Prime Zenith (2003-06)", "Season (2015-16)",
 * "PSG era (2017-20)") read into the parts the library's edition label draws: its ink, the
 * version's name and the window it covers.
 */
export function versionPartsOf(label: string | undefined | null): { ink: EditionInk; name: string; when: string } | null {
  const raw = label?.trim();
  if (!raw) return null;
  const match = raw.match(/^(.*?)\s*\((.*)\)\s*$/);
  const name = (match ? match[1] : raw).trim();
  const when = match ? formatWindow(match[2].trim()) : '';
  if (/^current\b/i.test(name)) return { ink: 'current', name: 'Current Form', when };
  if (/^prime\b/i.test(name)) return { ink: 'prime', name: 'Prime', when };
  if (/^season\b/i.test(name)) return { ink: 'season', name: 'Season', when };
  if (/\bera\b/i.test(name)) return { ink: 'era', name: name.replace(/\bera$/, 'Era'), when };
  return { ink: 'older', name, when };
}

/** A card's version, written the way the library writes it. */
export const VersionLabel: React.FC<{ label: string | undefined | null; className?: string }> = ({ label, className }) => {
  const parts = versionPartsOf(label);
  return parts ? <InkLabel {...parts} size="xs" className={className} /> : null;
};

export { clubKey };

/** A signed number in the table's style: "+12", "−3", "0"; "–" when the feed left it out. */
export const signed = (n: number | null): string => (n === null ? '–' : n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0');

export const plain = (n: number | null): string => (n === null ? '–' : String(n));

/**
 * The Scout action on a player nobody has rated: one tap queues him, the same way a Scout offer
 * does. The label settles to "On the desk" and the button stops taking taps.
 */
export const ScoutAction: React.FC<{ name: string; onScoutName?: (name: string) => void }> = ({ name, onScoutName }) => {
  const [sent, setSent] = useState(false);
  if (!onScoutName) return <span className="shrink-0 text-[11px] font-sans text-charcoal/45 dark:text-cream-400/55">No card</span>;
  return (
    <button
      type="button"
      disabled={sent}
      aria-label={sent ? `${name} is on the Scout desk` : `Scout ${name}`}
      onClick={() => {
        setSent(true);
        onScoutName(name);
      }}
      className="group/scout shrink-0 inline-flex items-center gap-1 min-h-9 pl-2 pr-1 -mr-1 text-[13px] font-sans font-semibold text-emerald-700 dark:text-emerald-400 disabled:text-charcoal/65 dark:disabled:text-cream-400/80"
    >
      {sent ? 'On the desk' : 'Scout'}
      <span
        aria-hidden="true"
        className="material-symbols-outlined text-[16px] leading-none transition-transform duration-150 ease-out group-enabled/scout:group-hover/scout:translate-x-0.5"
      >
        {sent ? 'check' : 'arrow_forward'}
      </span>
    </button>
  );
};
