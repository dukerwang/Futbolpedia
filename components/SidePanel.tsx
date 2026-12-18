import React, { useState, useEffect } from 'react';
import type { PlayerProfile } from '../types';
import { getShortTierLabel, positionCodes } from '../constants/ratingTiers';
import { CardBody } from './cardParts';
import { EditionLabel, RevisionNote } from './EditionLabel';
import { overallText } from './hub/editionInk';
import { getCardKey, isPrimeCard } from '../services/dossierCards';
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

                <div className="px-5 sm:px-8 pt-2 md:pt-6 pb-4">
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
                            <div className="flex flex-wrap items-center gap-1.5 mt-2 text-xs text-charcoal/60 dark:text-cream-400 font-sans">
                                <span className="font-semibold text-charcoal dark:text-cream-200">{positionCodes(profile.basicInfo.position)}</span>
                                <span className="w-px h-3 bg-charcoal/20 dark:bg-cream-400/20"></span>
                                <span className="line-clamp-1">{profile.basicInfo.club}</span>
                                {profile.basicInfo.preferredFoot && (
                                    <>
                                        <span className="w-px h-3 bg-charcoal/20 dark:bg-cream-400/20"></span>
                                        <span>{profile.basicInfo.preferredFoot}</span>
                                    </>
                                )}
                                {!isPrimeCard(profile) && profile.basicInfo.age != null && (
                                    <>
                                        <span className="w-px h-3 bg-charcoal/20 dark:bg-cream-400/20"></span>
                                        <span>{profile.basicInfo.age}</span>
                                    </>
                                )}
                                {profile.basicInfo.height && profile.basicInfo.height !== 'N/A' && (
                                    <>
                                        <span className="w-px h-3 bg-charcoal/20 dark:bg-cream-400/20"></span>
                                        <span>{profile.basicInfo.height}</span>
                                    </>
                                )}
                            </div>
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
                </div>

                {/* Toolbar / All dossiers, Share and Close */}
                <div className="flex justify-between items-center gap-2 px-5 sm:px-8 pb-4 sm:pb-5">
                    <div className="flex items-center gap-1 min-w-0">
                        {onBack ? (
                            <button
                                onClick={onBack}
                                className="-ml-2 flex items-center gap-1 px-2 py-1 rounded-lg text-charcoal/60 dark:text-cream-400 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-cream-200/50 dark:hover:bg-charcoal-light/30 transition-colors"
                                title="Back to Scout"
                            >
                                <span className="material-symbols-outlined text-[18px] block">arrow_back</span>
                                <span className="text-[12.5px] font-sans font-medium">Scout</span>
                            </button>
                        ) : null}
                    {showPager && (
                        <div className="flex items-center bg-cream-200/60 dark:bg-charcoal-light/35 rounded-lg p-0.5 border border-cream-300/60 dark:border-charcoal-border select-none ml-1">
                            <button 
                                disabled={currentIndex === 0}
                                onClick={() => onSelectProfile(allProfiles[currentIndex - 1])}
                                className="p-1 rounded text-charcoal/60 dark:text-cream-400 hover:text-charcoal dark:hover:text-white hover:bg-cream-200 dark:hover:bg-charcoal-light disabled:opacity-20 disabled:pointer-events-none transition-all active:scale-95"
                                title="Previous Dossier"
                            >
                                <span className="material-symbols-outlined text-[15px] font-bold block">arrow_back</span>
                            </button>
                            
                            <span className="text-[10px] font-mono font-bold px-1.5 text-charcoal/70 dark:text-cream-300">
                                {currentIndex + 1}/{allProfiles.length}
                            </span>

                            <button 
                                disabled={currentIndex === allProfiles.length - 1}
                                onClick={() => onSelectProfile(allProfiles[currentIndex + 1])}
                                className="p-1 rounded text-charcoal/60 dark:text-cream-400 hover:text-charcoal dark:hover:text-white hover:bg-cream-200 dark:hover:bg-charcoal-light disabled:opacity-20 disabled:pointer-events-none transition-all active:scale-95"
                                title="Next Dossier"
                            >
                                <span className="material-symbols-outlined text-[15px] font-bold block">arrow_forward</span>
                            </button>
                        </div>
                    )}
                    </div>
                    
                    <div className="flex items-center gap-0.5 shrink-0">
                        {onOpenHub && (
                            <button 
                                onClick={onOpenHub}
                                className="p-1.5 text-charcoal/60 dark:text-cream-400 hover:text-emerald-600 dark:hover:text-emerald-400 transition-all flex items-center gap-1 rounded-lg hover:bg-cream-200/50 dark:hover:bg-charcoal-light/30 px-2 py-1"
                                title="Browse all dossiers"
                                aria-label="All Dossiers"
                            >
                                <span className="material-symbols-outlined text-[18px] block">grid_view</span>
                                {/* The 450px panel can't fit this label beside the pager. */}
                                {!showPager && (
                                    <span className="max-sm:hidden text-[12.5px] font-sans font-medium whitespace-nowrap">All Dossiers</span>
                                )}
                            </button>
                        )}

                        {onChallenge && (
                            <button
                                onClick={() => onChallenge(profile)}
                                className="p-1.5 text-charcoal/60 dark:text-cream-400 hover:text-emerald-600 dark:hover:text-emerald-400 transition-all flex items-center gap-1 rounded-lg hover:bg-cream-200/50 dark:hover:bg-charcoal-light/30 px-2 py-1"
                                title="Think the rating is off? Make your case in the chat"
                                aria-label="Challenge"
                            >
                                <span className="material-symbols-outlined text-[18px] block">rate_review</span>
                                <span className={`text-[12.5px] font-sans font-medium whitespace-nowrap ${showPager ? 'max-sm:hidden' : ''}`}>Challenge</span>
                            </button>
                        )}

                        <button 
                            onClick={handleShare} 
                            className={`p-1.5 rounded-lg transition-colors ${
                              revisionUnshareable
                                ? 'text-charcoal/30 dark:text-cream-400/35 hover:bg-cream-200/40 dark:hover:bg-charcoal-light/20'
                                : 'text-charcoal/60 dark:text-cream-400 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-cream-200/50 dark:hover:bg-charcoal-light/30'
                            }`}
                            title={revisionUnshareable ? UNSIGNED_REVISION_SHARE_MESSAGE : 'Share Profile'}
                            aria-label={revisionUnshareable ? UNSIGNED_REVISION_SHARE_MESSAGE : 'Share Profile'}
                        >
                            <span className="material-symbols-outlined text-[18px] block">{shareStatus === 'copied' ? 'check' : 'share'}</span>
                        </button>
                        <button 
                            onClick={onClose} 
                            className="p-1.5 text-charcoal/60 dark:text-cream-400 hover:text-red-500 transition-colors rounded-lg hover:bg-cream-200/50 dark:hover:bg-charcoal-light/30" 
                            title="Close"
                        >
                            <span className="material-symbols-outlined text-[18px] block">close</span>
                        </button>
                    </div>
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
