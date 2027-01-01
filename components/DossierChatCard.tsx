import React from 'react';
import type { ChatDossierRef } from '../types';
import { getLegacyDossierRef, toChatDossierRef } from '../services/dossierRefs';
import { getShortTierLabel, positionCodes } from '../constants/ratingTiers';
import { overallText } from './hub/editionInk';
import { VersionLabel } from './views/viewParts';

export { toChatDossierRef, getLegacyDossierRef };

/**
 * A card in a reply, drawn like the library's: the Overall large in its tier's colour, the name,
 * the archetype in italics and the version in its ink. The whole card opens the dossier.
 */
export const DossierChatCard: React.FC<{
  dossier: ChatDossierRef;
  onOpen?: (dossier: ChatDossierRef) => void;
}> = ({ dossier, onOpen }) => {
  const overall = typeof dossier.overall === 'number' && dossier.overall > 0 ? dossier.overall : null;
  const potential = typeof dossier.potential === 'number' && dossier.potential > 0 ? dossier.potential : null;
  const facts = [positionCodes(dossier.position ?? ''), dossier.club, dossier.nationality, dossier.age ? `Age ${dossier.age}` : null]
    .filter(Boolean)
    .join(' · ');

  const body = (
    <>
      {overall !== null && (
        // Playfair's default figures are old-style, which sit at different heights: ratings use lining figures.
        <span className={`shrink-0 min-w-[3.4rem] font-serif font-extrabold text-[46px] leading-[0.82] tracking-[-0.03em] pt-1 [font-variant-numeric:lining-nums_tabular-nums] ${overallText(overall)}`}>
          {overall}
        </span>
      )}
      <span className="min-w-0 flex-1 grid gap-x-4 sm:grid-cols-[minmax(0,1fr)_auto]">
        <span className="min-w-0 block">
          <span className="block font-serif font-bold text-[20px] leading-[1.15] tracking-[-0.012em] text-charcoal dark:text-cream-50 break-words">
            {dossier.name}
          </span>
          {dossier.archetype && (
            <span className="block mt-1 font-serif italic text-[14px] leading-snug text-emerald-700 dark:text-emerald-400">{dossier.archetype}</span>
          )}
          {dossier.versionLabel && (
            <span className="flex mt-2 min-w-0">
              <VersionLabel label={dossier.versionLabel} />
            </span>
          )}
          {facts && <span className="block mt-1 text-[12px] font-sans leading-snug text-charcoal/65 dark:text-cream-400/80">{facts}</span>}
        </span>
        {overall !== null && (
          <span className="mt-1 sm:mt-0.5 flex flex-wrap gap-x-2 sm:block sm:text-right text-[12px] font-sans leading-snug">
            <span className="sm:block font-medium text-charcoal dark:text-cream-100">{getShortTierLabel(overall)}</span>
            {potential !== null && (
              <span className="sm:block sm:mt-0.5 text-charcoal/65 dark:text-cream-400/80">
                Potential <span className="font-semibold tabular-nums text-charcoal dark:text-cream-100">{potential}</span>
              </span>
            )}
          </span>
        )}
      </span>
      {onOpen && (
        <span aria-hidden="true" className="material-symbols-outlined shrink-0 self-center text-[20px] text-charcoal/45 dark:text-cream-400/70 can-hover:group-hover/card:translate-x-0.5 transition-transform duration-150">
          chevron_right
        </span>
      )}
    </>
  );

  const frame = 'w-full flex items-start gap-4 px-4 sm:px-5 py-4 rounded-[14px] border border-charcoal/[0.07] dark:border-white/[0.06] bg-cream-50 dark:bg-charcoal-surface shadow-card dark:shadow-none text-left';
  if (!onOpen) return <div className={frame}>{body}</div>;
  return (
    <button
      type="button"
      onClick={() => onOpen(dossier)}
      aria-label={`${dossier.name}${overall !== null ? `, ${overall}` : ''}. Open dossier`}
      className={`${frame} group/card transition-[border-color,transform] duration-150 can-hover:hover:border-charcoal/[0.2] dark:can-hover:hover:border-white/[0.2] active:scale-[0.995] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60`}
    >
      {body}
    </button>
  );
};
