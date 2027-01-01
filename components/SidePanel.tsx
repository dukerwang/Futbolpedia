import React, { useState, useEffect } from 'react';
import type { PlayerProfile } from '../types';
import { getShortTierLabel, positionCodes } from '../constants/ratingTiers';
import { CardBody } from './cardParts';
import { EditionLabel, RevisionNote } from './EditionLabel';
import { overallText } from './hub/editionInk';
import { getCardKey, isPrimeCard } from '../services/dossierCards';
import { formatHeight } from '../services/height';
import {
  isUnshareableRevision,
  shareCardViaApi,
  UNSIGNED_REVISION_SHARE_MESSAGE,
} from '../services/cardClient';

interface SidePanelProps {
  isOpen: boolean;
  onClose: () => void;
  profile: PlayerProfile | null;
  allProfiles: PlayerProfile[];
  onSelectProfile: (profile: PlayerProfile) => void;
  /** Shows the dossier hub; omitted while the hub is already the main view. */
  onOpenHub?: () => void;
  /** The panel shows the Scout desk instead of a dossier. */
  mode?: 'scout' | 'dossier';
  scout?: React.ReactNode;
  /** Goes back from a dossier to the Scout desk. */
  onBack?: () => void;
  /** Starts a challenge of this card's rating in the chat. */
  onChallenge?: (profile: PlayerProfile) => void;
}

const ACTION_CLASS =
  'h-9 shrink-0 flex items-center gap-1.5 px-2 rounded-lg text-[12.5px] font-sans font-medium whitespace-nowrap text-charcoal/65 dark:text-cream-400 can-hover:hover:text-charcoal dark:can-hover:hover:text-cream-50 can-hover:hover:bg-charcoal/[0.05] dark:can-hover:hover:bg-white/[0.06] transition-colors';

const ICON_BUTTON_CLASS =
  'h-9 w-9 shrink-0 flex items-center justify-center rounded-lg text-charcoal/65 dark:text-cream-400 can-hover:hover:text-charcoal dark:can-hover:hover:text-cream-50 can-hover:hover:bg-charcoal/[0.05] dark:can-hover:hover:bg-white/[0.06] disabled:opacity-25 disabled:pointer-events-none transition-colors';

/** A fact after the first, with the hairline that separates it from the one before. */
const FACT_CLASS = 'ml-2 pl-2 border-l border-charcoal/20 dark:border-cream-400/20 leading-[1.1]';

export const SidePanel: React.FC<SidePanelProps> = ({ 
  isOpen, 
  onClose, 
  profile,
  allProfiles = [],
  onSelectProfile,
  onOpenHub,
  mode = 'dossier',
  scout,
  onBack,
  onChallenge,
}) => {
  const [shareStatus, setShareStatus] = useState<'idle' | 'saving' | 'copied'>('idle');
  const [isDesktop, setIsDesktop] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-width: 768px)').matches);
  const [isVisible, setIsVisible] = useState(false);

  const profileKey = profile ? getCardKey(profile) : null;
  const currentIndex = profileKey ? allProfiles.findIndex(p => getCardKey(p) === profileKey) : -1;
  const showPager = allProfiles.length > 1 && currentIndex !== -1;
  
  // Mobile Gesture State
  const [touchStart, setTouchStart] = useState<number | null>(null);
  const [currentTouch, setCurrentTouch] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    const checkDesktop = () => setIsDesktop(window.matchMedia('(min-width: 768px)').matches);
    checkDesktop();
    window.addEventListener('resize', checkDesktop);
    return () => window.removeEventListener('resize', checkDesktop);
  }, []);

  // Animation Trigger (now based on isOpen state to support home page transitions too)
  useEffect(() => {
    if (isOpen) {
        const timer = setTimeout(() => setIsVisible(true), 50);
        return () => clearTimeout(timer);
    } else {
        setIsVisible(false);
    }
  }, [isOpen]);

  const [shareNote, setShareNote] = useState<string | null>(null);
  const revisionUnshareable = isUnshareableRevision(profile);

  useEffect(() => {
    setShareNote(null);
  }, [profile]);

  const handleShare = async () => {
    if (!profile) return;
    if (isUnshareableRevision(profile)) {
      setShareNote(UNSIGNED_REVISION_SHARE_MESSAGE);
      return;
    }
    setShareNote(null);
    setShareStatus('saving');
    try {
        const { path } = await shareCardViaApi(profile);
        const shareUrl = `${window.location.origin}${path}`;
        await navigator.clipboard.writeText(shareUrl);
        setShareStatus('copied');
        setTimeout(() => setShareStatus('idle'), 2000);
    } catch (err) {
        console.error(err);
        setShareStatus('idle');
        if (err instanceof Error) setShareNote(err.message);
    }
  };

  // --- NATIVE SWIPE LOGIC ---
  const handleTouchStart = (e: React.TouchEvent) => {
    if (isDesktop) return;
    setTouchStart(e.targetTouches[0].clientY);
    setIsDragging(true);
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (isDesktop || !isDragging || touchStart === null) return;
    const y = e.targetTouches[0].clientY;
    if (y > touchStart) {
      setCurrentTouch(y);
    }
  };

  const handleTouchEnd = () => {
    if (isDesktop || !isDragging || touchStart === null) {
        setIsDragging(false);
        setTouchStart(null);
        setCurrentTouch(null);
        return;
    }
    
    if (currentTouch) {
      const diff = currentTouch - touchStart;
      if (diff > 100) {
        onClose();
      }
    }
    
    setTouchStart(null);
    setCurrentTouch(null);
    setIsDragging(false);
  };

  const getPanelStyle = (): React.CSSProperties => {
      if (!isVisible) {
          return isDesktop 
            ? { transform: 'translateX(-100%)' } 
            : { transform: 'translateY(100%)' };
      }

      if (isDesktop) {
          return {
              transform: isOpen ? 'translateX(0)' : 'translateX(-100%)',
          };
      } else {
          if (isDragging && currentTouch && touchStart) {
              const diff = Math.max(0, currentTouch - touchStart);
              return { 
                  transform: `translateY(${diff}px)`, 
                  transition: 'none'
              };
          }
          return {
              transform: isOpen ? 'translateY(0)' : 'translateY(100%)',
          };
      }
  };

  // Prevent render if not open and not visible. The panel shows the Scout desk or one dossier.
  const showScout = mode === 'scout' && Boolean(scout);
  if ((!isOpen && !isVisible) || (!showScout && !profile)) return null;

  const height = formatHeight(profile?.basicInfo.height);

  return (
    <>
        {!isDesktop && isOpen && (
            <div 
                className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 md:hidden animate-fade-in"
                onClick={onClose}
            />
        )}

        <div 
            style={getPanelStyle()}
            className={`fixed z-[60] bg-cream-100 dark:bg-charcoal border-r border-cream-300 dark:border-charcoal-border shadow-right-depth dark:shadow-dark-float flex flex-col
                inset-x-0 bottom-0 h-[92vh] rounded-t-2xl transition-transform duration-500 ease-ios-ease will-change-transform
                md:inset-y-0 md:left-0 md:h-full md:w-[450px] md:rounded-none
            `}
        >
            {/* Visual Handle: drag the sheet down to close it on phones */}
            <div
                className="w-full h-8 shrink-0 flex items-center justify-center md:hidden cursor-grab active:cursor-grabbing bg-cream-50 dark:bg-charcoal-surface rounded-t-2xl touch-none"
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
            >
                <div className="w-16 h-1.5 bg-charcoal/20 dark:bg-cream-400/20 rounded-full"></div>
            </div>

            {showScout ? scout : profile && (<>
            {/* Header Area */}
            <div 
                className="flex flex-col border-b border-cream-300 dark:border-charcoal-border bg-cream-50 dark:bg-charcoal-surface sticky top-0 z-50 touch-none"
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
            >

                {/* Navigation: back to Scout, step through the cards, close */}
                <div className="flex items-center justify-between gap-2 px-5 sm:px-8 md:pt-4">
                    {onBack ? (
                        <button onClick={onBack} className={`${ACTION_CLASS} -ml-2`} title="Back to Scout">
                            <span aria-hidden="true" className="material-symbols-outlined text-[18px] block">arrow_back</span>
                            Scout
                        </button>
                    ) : <span />}
                    <div className="-mr-2 flex items-center">
                        {showPager && (
                            <div className="mr-1 flex items-center select-none">
                                <button
                                    disabled={currentIndex === 0}
                                    onClick={() => onSelectProfile(allProfiles[currentIndex - 1])}
                                    className={ICON_BUTTON_CLASS}
                                    title="Previous Dossier"
                                    aria-label="Previous Dossier"
                                >
                                    <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">chevron_left</span>
                                </button>
                                <span className="px-0.5 text-[12.5px] font-sans whitespace-nowrap text-charcoal/60 dark:text-cream-400 [font-variant-numeric:lining-nums_tabular-nums]">
                                    {currentIndex + 1} of {allProfiles.length}
                                </span>
                                <button
                                    disabled={currentIndex === allProfiles.length - 1}
                                    onClick={() => onSelectProfile(allProfiles[currentIndex + 1])}
                                    className={ICON_BUTTON_CLASS}
                                    title="Next Dossier"
                                    aria-label="Next Dossier"
                                >
                                    <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">chevron_right</span>
                                </button>
                            </div>
                        )}
                        <button onClick={onClose} className={ICON_BUTTON_CLASS} title="Close" aria-label="Close">
                            <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">close</span>
                        </button>
                    </div>
                </div>

                <div className="px-5 sm:px-8 pt-3 pb-3">
                    <div className="flex justify-between items-start gap-4">
                        <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5 mb-2">
                                <EditionLabel profile={profile} size="sm" />
                                {profile.revision && <RevisionNote />}
                            </div>
                            <h2 className="text-[28px] font-serif font-extrabold tracking-[-0.015em] text-charcoal dark:text-cream-50 leading-[1.05] [text-wrap:balance]">{profile.basicInfo.name}</h2>
                            {profile.playstyleAndRole?.playstyle?.archetype && (
                                <p className="text-emerald-700 dark:text-emerald-400 font-serif italic text-[16px] leading-snug mt-2.5 [text-wrap:balance]">
                                    {profile.playstyleAndRole.playstyle.archetype}
                                </p>
                            )}
                        </div>
                        <div className="flex flex-col items-end text-right shrink-0">
                            <span
                                className={`block font-serif font-extrabold leading-[0.8] tracking-[-0.04em] text-[56px] [font-variant-numeric:lining-nums_tabular-nums] ${overallText(profile.ratings.overall)}`}
                            >
                                {profile.ratings.overall}
                            </span>
                            <span className="mt-2 text-[12.5px] font-medium leading-none text-charcoal/80 dark:text-cream-200 whitespace-nowrap">{getShortTierLabel(profile.ratings.overall)}</span>
                            {!isPrimeCard(profile) && profile.ratings.potential > profile.ratings.overall && (
                                <span className="mt-1.5 text-[12px] leading-none text-charcoal/50 dark:text-cream-400/80">
                                    Potential <span className="font-semibold text-charcoal/75 dark:text-cream-200 [font-variant-numeric:lining-nums]">{profile.ratings.potential}</span>
                                </span>
                            )}
                        </div>
                    </div>
                    {/* One row at any width: only the club gives way. */}
                    <div className="flex items-center mt-3 text-[13px] text-charcoal/60 dark:text-cream-400 font-sans whitespace-nowrap">
                        <span className="shrink-0 font-semibold text-charcoal dark:text-cream-200">{positionCodes(profile.basicInfo.position)}</span>
                        <span className={`${FACT_CLASS} min-w-0 truncate`} title={profile.basicInfo.club}>{profile.basicInfo.club}</span>
                        {profile.basicInfo.preferredFoot && <span className={`${FACT_CLASS} shrink-0`}>{profile.basicInfo.preferredFoot}</span>}
                        {!isPrimeCard(profile) && profile.basicInfo.age != null && <span className={`${FACT_CLASS} shrink-0`}>{profile.basicInfo.age}</span>}
                        {height && <span className={`${FACT_CLASS} shrink-0`}>{height}</span>}
                    </div>
                </div>

                {/* Actions on this card */}
                <div className="flex items-center gap-1 px-5 sm:px-8 pb-3 sm:pb-4">
                    <div className="-ml-2 flex items-center gap-1 min-w-0">
                        {onChallenge && (
                            <button
                                onClick={() => onChallenge(profile)}
                                className={ACTION_CLASS}
                                title="Think the rating is off? Make your case in the chat"
                            >
                                <span aria-hidden="true" className="material-symbols-outlined text-[18px] block">rate_review</span>
                                Challenge
                            </button>
                        )}
                        <button
                            onClick={handleShare}
                            className={`${ACTION_CLASS} ${revisionUnshareable ? 'opacity-50' : ''}`}
                            title={revisionUnshareable ? UNSIGNED_REVISION_SHARE_MESSAGE : 'Copy a link to this card'}
                        >
                            <span aria-hidden="true" className="material-symbols-outlined text-[18px] block">{shareStatus === 'copied' ? 'check' : 'share'}</span>
                            <span aria-live="polite">{shareStatus === 'copied' ? 'Copied' : 'Share'}</span>
                        </button>
                    </div>
                    {onOpenHub && (
                        <button onClick={onOpenHub} className={`${ACTION_CLASS} -mr-2 ml-auto`} title="Browse all dossiers">
                            <span aria-hidden="true" className="material-symbols-outlined text-[18px] block">grid_view</span>
                            All Dossiers
                        </button>
                    )}
                </div>
                {shareNote && (
                    <p
                        role="status"
                        className="px-5 sm:px-8 pb-3 text-xs font-sans text-amber-800 dark:text-amber-300"
                    >
                        {shareNote}
                    </p>
                )}
            </div>

            {/* Content Scroll Area */}
            <div 
                className="@container flex-1 overflow-y-auto px-5 sm:px-8 py-6 sm:py-8 scrollbar-hide bg-cream-100 dark:bg-charcoal" 
                onPointerDownCapture={e => e.stopPropagation()} 
                onTouchStart={e => e.stopPropagation()} 
            >
                <CardBody card={profile} />

                {/* Bottom Spacer */}
                <div className="h-10"></div>
            </div>
            </>)}
        </div>
    </>
  );
};
