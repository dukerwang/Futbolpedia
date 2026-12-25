import React, { useEffect, useMemo, useState } from 'react';
import type { ChatMessage } from '../types';
import { fetchCardOutlines, type CardOutline } from '../services/cardClient';
import { sharedPlayers, sharedTopic, sharedIsGaffa, relatedQuestions } from '../services/sharedExplore';
import { positionCodes } from '../constants/ratingTiers';

interface Props {
  messages: ChatMessage[];
  gaffa?: boolean;
  onOpenCard: (path: string) => void;
  onAsk: (question: string) => void;
}

function PlayerLink({ card, onOpenCard, compact }: {
  card: CardOutline; onOpenCard: Props['onOpenCard']; compact: boolean;
}) {
  const { basicInfo: player, ratings, version, path } = card;
  if (!path) return null;
  const current = version?.type === 'current' || card.isCurrentRating;
  const edition = current ? 'Current form' : version?.label || 'Player card';
  return (
    <a href={path}
      aria-label={`Open ${player.name}’s player card, ${edition}, ${ratings.overall} overall`}
      onClick={event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpenCard(path);
      }}
      className="group block bg-cream-50 dark:bg-charcoal-surface text-charcoal dark:text-cream-50 rounded-2xl border border-charcoal/15 dark:border-charcoal-border px-4 py-3 @[960px]:px-5 @[960px]:py-4 transition-colors hover:border-emerald-700 dark:hover:border-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-700 dark:focus-visible:outline-emerald-400">
      <div className="flex items-center justify-between gap-2 mb-2">
        <span className="font-mono uppercase tracking-[.14em] text-[10px] font-medium text-emerald-700 dark:text-emerald-400">{edition}</span>
        <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-emerald-700 dark:text-emerald-400 group-hover:translate-x-0.5 transition-transform">arrow_outward</span>
      </div>
      <div className="flex items-center gap-4">
        <div className="text-center shrink-0">
          <div className="font-serif font-bold text-[38px] leading-none text-emerald-700 dark:text-emerald-400 [font-variant-numeric:lining-nums]">{ratings.overall}</div>
          <div className="mt-1 font-mono text-[10px] tracking-[.12em] text-charcoal/70 dark:text-cream-400">OVR</div>
        </div>
        <div className="min-w-0">
          <h3 className="font-serif text-[22px] leading-tight font-bold break-words">{player.name}</h3>
          <p className="text-xs mt-1 text-charcoal/70 dark:text-cream-400">{[player.club, positionCodes(player.position), current && ratings.potential > 0 && ratings.potential + ' POT'].filter(Boolean).join(' · ')}</p>
        </div>
      </div>
      {card.archetype && <p className="text-[13px] text-emerald-700 dark:text-emerald-400 mt-2 leading-snug">{card.archetype}</p>}
      {!compact && card.keyAttributes.length > 0 && (
        <dl className="hidden @[960px]:grid gap-1.5 mt-3 pt-3 border-t border-charcoal/15 dark:border-charcoal-border text-[13px]">
          {card.keyAttributes.slice(0, 3).map(a => (
            <div key={a.key} className="flex justify-between items-baseline gap-2">
              <dt className="text-charcoal/80 dark:text-cream-100/85">{a.label}</dt>
              <dd className="font-mono font-bold tabular-nums">{a.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </a>
  );
}

export function SharedExplore({ messages, gaffa, onOpenCard, onAsk }: Props) {
  const [library, setLibrary] = useState<CardOutline[] | null>(null);
  useEffect(() => {
    let active = true;
    fetchCardOutlines().then(cards => { if (active) setLibrary(cards); })
      .catch(() => { if (active) setLibrary([]); });
    return () => { active = false; };
  }, []);
  const { question, answer } = useMemo(() => sharedTopic(messages), [messages]);
  const cards = useMemo(() => sharedPlayers(question, answer, library ?? []), [question, answer, library]);
  const inferredGaffa = useMemo(() => sharedIsGaffa(messages), [messages]);
  const isGaffa = Boolean(gaffa) || inferredGaffa;
  const questions = relatedQuestions(question, answer, cards, { gaffa: isGaffa });
  return (
    <aside aria-label="Explore this conversation" className="contents @[960px]:block @[960px]:col-start-2 @[960px]:row-start-1 @[960px]:row-span-2">
      {cards.length > 0 && (
        <div className="order-2 grid gap-3 my-4 @[960px]:mt-0 @[960px]:mb-6">
          {cards.map(card => <PlayerLink key={card.key} card={card} onOpenCard={onOpenCard} compact={cards.length > 1} />)}
        </div>
      )}
      {library && questions.length > 0 && (
        <section className="order-4 min-w-0">
          <h2 className="text-[11px] font-bold tracking-[.16em] uppercase text-emerald-700 dark:text-emerald-400 mb-2">Related questions</h2>
          {questions.map(q => (
            <button type="button" key={q} onClick={() => onAsk(q)}
              className="flex items-center gap-3 py-3 text-left text-[14px] leading-snug border-t border-charcoal/15 dark:border-charcoal-border w-full hover:text-emerald-700 dark:hover:text-emerald-400 focus-visible:outline-emerald-500">
              <span className="flex-1">{q}</span>
              <span aria-hidden="true" className="material-symbols-outlined text-[17px] text-emerald-700 dark:text-emerald-400">arrow_forward</span>
            </button>
          ))}
        </section>
      )}
    </aside>
  );
}
