import React, { useEffect, useRef, useState } from 'react';

/** The primary app views: Ask (`chat`), Explore (`hub`), a Player Card (`/p/…`), or Compare (`/compare/…`). */
export type AppView = 'chat' | 'hub' | 'card' | 'compare';

interface HeaderProps {
  /** Opens or closes the Scout desk. */
  onOpenScout: () => void;
  isScoutOpen: boolean;
  /** Ratings Scout is working on. */
  scoutBusy: number;
  onNewChat: () => void;
  toggleTheme: () => void;
  isDarkMode: boolean;
  dossierCount: number;
  view: AppView;
  onViewChange: (view: AppView) => void;
  onToggleConversations: () => void;
  isConversationsOpen: boolean;
  /** Reopens the welcome walkthrough. */
  onOpenGuide: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  onOpenScout,
  isScoutOpen,
  scoutBusy,
  onNewChat,
  toggleTheme,
  isDarkMode,
  view,
  onViewChange,
  onToggleConversations,
  isConversationsOpen,
  onOpenGuide,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const isAsk = view === 'chat';
  const isExplore = view === 'hub';

  return (
    <header className="sticky top-0 w-full flex items-center justify-between gap-2 sm:gap-4 px-3.5 sm:px-8 pt-[calc(0.625rem+env(safe-area-inset-top))] sm:pt-[calc(1rem+env(safe-area-inset-top))] pb-2.5 sm:pb-4 bg-cream-200 dark:bg-charcoal z-50 shrink-0 border-b border-cream-300 dark:border-charcoal-border select-none transition-colors duration-300">
      {/* Brand + Primary Navigation (Ask & Explore equal visibility) */}
      <div className="flex items-center gap-2.5 sm:gap-6 min-w-0">
        <button
          type="button"
          onClick={() => onViewChange('chat')}
          className="flex items-center gap-3 min-w-0 text-left rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
          title="Futbolpedia — Ask"
          aria-label="Futbolpedia, go to Ask"
        >
          <div className="size-9 sm:size-10 shrink-0 flex items-center justify-center text-charcoal dark:text-cream-50 border-2 border-charcoal dark:border-cream-50 rounded-full">
            {/* Size 24's shape, which favicon.svg copies; the font would otherwise redraw the ball for 22px. */}
            <span className="material-symbols-outlined text-[20px] sm:text-[22px] [font-variation-settings:'opsz'_24]">sports_soccer</span>
          </div>
          <div className="hidden md:flex flex-col">
            <h1 className="text-charcoal dark:text-cream-50 text-xl font-serif font-bold tracking-tight leading-none">Futbolpedia</h1>
            <span className="text-[10px] text-cream-800 dark:text-cream-400 uppercase tracking-[0.2em] mt-0.5">Football Scouting</span>
          </div>
        </button>

        <nav aria-label="Primary" className="flex items-center gap-1 p-0.5 rounded-full bg-charcoal/[0.05] dark:bg-white/[0.06] border border-charcoal/[0.08] dark:border-white/[0.08]">
          <button
            type="button"
            onClick={() => onViewChange('chat')}
            aria-current={isAsk ? 'page' : undefined}
            className={`px-3 sm:px-4 h-8 rounded-full text-[12.5px] sm:text-[13px] font-sans transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
              isAsk
                ? 'bg-cream-50 dark:bg-charcoal-surface text-charcoal dark:text-cream-50 font-semibold shadow-sm ring-1 ring-charcoal/10 dark:ring-white/10'
                : 'text-charcoal/65 dark:text-cream-300/80 font-medium hover:text-charcoal dark:hover:text-cream-50'
            }`}
          >
            Ask
          </button>
          <button
            type="button"
            onClick={() => onViewChange('hub')}
            aria-current={isExplore ? 'page' : undefined}
            className={`px-3 sm:px-4 h-8 rounded-full text-[12.5px] sm:text-[13px] font-sans transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
              isExplore
                ? 'bg-cream-50 dark:bg-charcoal-surface text-charcoal dark:text-cream-50 font-semibold shadow-sm ring-1 ring-charcoal/10 dark:ring-white/10'
                : 'text-charcoal/65 dark:text-cream-300/80 font-medium hover:text-charcoal dark:hover:text-cream-50'
            }`}
          >
            Explore
          </button>
        </nav>
      </div>

      {/* Right actions: Scout always one tap away; utilities inline on desktop, overflow menu on phones */}
      <div className="flex items-center gap-1 sm:gap-2 shrink-0">
        <button
          type="button"
          onClick={onOpenScout}
          aria-pressed={isScoutOpen}
          className={`relative flex items-center gap-1.5 h-9 pl-2.5 pr-3 rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
            isScoutOpen
              ? 'bg-emerald-600 border-emerald-600 text-white hover:bg-emerald-700'
              : 'border-charcoal/75 dark:border-cream-300/65 text-charcoal dark:text-cream-100 hover:bg-charcoal hover:text-cream-50 dark:hover:bg-cream-100 dark:hover:text-charcoal'
          }`}
          title={`Scout: rate a player or resume saved work (${typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+'}K)`}
          aria-label={scoutBusy > 0 ? `Scout, rating ${scoutBusy}` : 'Scout'}
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[18px] block">person_search</span>
          <span aria-hidden="true" className="text-[11px] font-sans font-bold uppercase tracking-widest">Scout</span>
          {scoutBusy > 0 && (
            <span className="absolute -top-1.5 -right-1.5 flex size-[18px] items-center justify-center">
              <span aria-hidden="true" className="absolute inset-0 rounded-full border-2 border-emerald-500/30 border-t-emerald-500 motion-safe:animate-spin" />
              <span className="relative text-[9px] font-mono font-bold text-emerald-700 dark:text-emerald-300 bg-cream-200 dark:bg-charcoal rounded-full size-[14px] flex items-center justify-center">
                {scoutBusy}
              </span>
            </span>
          )}
        </button>

        {/* Desktop utility buttons */}
        <div className="hidden sm:flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleConversations}
            aria-pressed={isConversationsOpen}
            className={`p-2 rounded-full transition-colors ${
              isConversationsOpen
                ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                : 'text-charcoal dark:text-cream-400 hover:bg-cream-300 dark:hover:bg-charcoal-light'
            }`}
            title={isConversationsOpen ? 'Close past chats' : 'Past chats'}
            aria-label={isConversationsOpen ? 'Close past chats' : 'Past chats'}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">forum</span>
          </button>

          <button
            type="button"
            onClick={onOpenGuide}
            className="p-2 text-charcoal dark:text-cream-400 hover:bg-cream-300 dark:hover:bg-charcoal-light rounded-full transition-colors"
            title="How Futbolpedia works"
            aria-label="How Futbolpedia works"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">help</span>
          </button>

          <button
            type="button"
            onClick={toggleTheme}
            className="p-2 text-charcoal dark:text-cream-400 hover:bg-cream-300 dark:hover:bg-charcoal-light rounded-full transition-colors"
            title={isDarkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            aria-label={isDarkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[20px] block">{isDarkMode ? 'light_mode' : 'dark_mode'}</span>
          </button>

          <button
            type="button"
            onClick={onNewChat}
            className="btn-new-chat p-2 text-charcoal dark:text-cream-400 hover:bg-cream-300 dark:hover:bg-charcoal-light rounded-full"
            title="New chat"
            aria-label="New chat"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[20px] block btn-new-chat-icon">add_comment</span>
          </button>
        </div>

        {/* Mobile overflow menu: keeps 375px header clean and uncrowded */}
        <div ref={menuWrapRef} className="relative sm:hidden">
          <button
            type="button"
            onClick={() => setMenuOpen((prev) => !prev)}
            aria-expanded={menuOpen}
            aria-controls="header-mobile-menu"
            aria-label="More options"
            className={`p-2 rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
              menuOpen
                ? 'bg-charcoal/10 dark:bg-white/10 text-charcoal dark:text-cream-50'
                : 'text-charcoal dark:text-cream-300 hover:bg-cream-300 dark:hover:bg-charcoal-light'
            }`}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[21px] block">more_horiz</span>
          </button>

          {menuOpen && (
            <div
              id="header-mobile-menu"
              className="absolute right-0 mt-2 w-52 rounded-xl border border-charcoal/[0.12] dark:border-white/[0.1] bg-cream-50 dark:bg-charcoal-surface shadow-float py-1.5 z-50"
            >
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onNewChat();
                  onViewChange('chat');
                }}
                className="w-full flex items-center gap-3 px-3.5 py-2.5 text-left text-[13.5px] font-sans text-charcoal dark:text-cream-100 hover:bg-charcoal/[0.05] dark:hover:bg-white/[0.06]"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-charcoal/65 dark:text-cream-400">add_comment</span>
                <span>New Chat</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onToggleConversations();
                }}
                className="w-full flex items-center gap-3 px-3.5 py-2.5 text-left text-[13.5px] font-sans text-charcoal dark:text-cream-100 hover:bg-charcoal/[0.05] dark:hover:bg-white/[0.06]"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-charcoal/65 dark:text-cream-400">forum</span>
                <span>Past Chats</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  toggleTheme();
                }}
                className="w-full flex items-center gap-3 px-3.5 py-2.5 text-left text-[13.5px] font-sans text-charcoal dark:text-cream-100 hover:bg-charcoal/[0.05] dark:hover:bg-white/[0.06]"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-charcoal/65 dark:text-cream-400">{isDarkMode ? 'light_mode' : 'dark_mode'}</span>
                <span>{isDarkMode ? 'Light Mode' : 'Dark Mode'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenGuide();
                }}
                className="w-full flex items-center gap-3 px-3.5 py-2.5 text-left text-[13.5px] font-sans text-charcoal dark:text-cream-100 hover:bg-charcoal/[0.05] dark:hover:bg-white/[0.06]"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-charcoal/65 dark:text-cream-400">help</span>
                <span>How It Works</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
