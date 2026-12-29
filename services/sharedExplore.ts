import type { ChatMessage } from '../types';
import type { CardOutline } from './cardTypes';
import { addressPath, parsePath } from './cardPaths';
import { foldPlayerName } from './dossierCards';
import { KNOWN_CLUB_REGEX } from './turnCues';
import { proseTextOf } from './replyBlocks/blocksOf';

const words = (s: string) => ' ' + foldPlayerName(s).replace(/[^a-z0-9]+/g, ' ').trim() + ' ';

/** Only link public editions. A name in the question takes priority over a passing
 * mention in the answer. Never guess between two players sharing a surname. */
export function sharedPlayers(question: string, answer: string, library: CardOutline[]): CardOutline[] {
  const query = words(question);
  const reply = words(answer);
  const prime = /\b(prime|peak|best years)\b/.test(query);
  const currentTopic = /\b(this season|today|currently|right now|this year|this weekend)\b/.test(query);
  const players = new Map<string, CardOutline>();
  const surnames = new Map<string, number>();
  const priority = (card: CardOutline) => {
    if (card.version?.type === 'prime') return prime ? 3 : 1;
    if (card.isCurrentRating) return 2;
    return 0;
  };
  for (const card of library) {
    const path = card.path && parsePath(card.path);
    if (!path || path.kind !== 'card' || card.path !== addressPath(path.address) || !(card.ratings.overall > 0)) continue;
    const key = words(card.basicInfo.name).trim();
    if (!key) continue;
    const previous = players.get(key);
    if (!previous) {
      const last = key.split(' ').at(-1)!;
      surnames.set(last, (surnames.get(last) ?? 0) + 1);
    } else if (priority(previous) > priority(card) ||
        (priority(previous) === priority(card) && (previous.evaluationDate ?? '') >= (card.evaluationDate ?? ''))) continue;
    players.set(key, card);
  }
  const matches: { card: CardOutline; order: number }[] = [];
  for (const [name, card] of players) {
    const last = name.split(' ').at(-1)!;
    let order = query.indexOf(' ' + name + ' ');
    if (order < 0 && (last.length >= 5 || /^(saka|kane|ozil|mane|bale)$/.test(last)) && surnames.get(last) === 1 &&
        !/^(young|white|green|james|silva|jones|henry|torres|ronaldo|mount|walker|stones|palmer|martinez|villa|costa|ramos)$/.test(last)) {
      order = query.indexOf(' ' + last + ' ');
    }
    if (order < 0) {
      // A former player's historical card is often a manager or a passing comparison
      // in a current match report. Keep the sidebar about the players on the pitch.
      if (currentTopic && !card.isCurrentRating) continue;
      const at = reply.indexOf(' ' + name + ' ');
      if (at < 0) continue;
      if (/\b(under|coach|manager|boss|managed by)$/.test(reply.slice(0, at))) continue;
      order = query.length + at;
    }
    matches.push({ card, order });
  }
  return matches.sort((a, b) => a.order - b.order).slice(0, 2).map(m => m.card);
}

/** True when a shared conversation is a Gaffa chat (e.g. contains a trade scorecard). */
export function sharedIsGaffa(messages: ChatMessage[]): boolean {
  return messages.some(
    (m) => Boolean(m.gaffaScorecard) || Boolean(m.blocks?.some((b) => b.kind === 'scorecard')),
  );
}

/** Pick follow-ups locally. Opening a link must never trigger a paid chat turn.
 * Shared Gaffa conversations skip generic historical follow-ups. */
export function relatedQuestions(
  question: string,
  answer: string,
  cards: CardOutline[],
  opts: { gaffa?: boolean } = {},
): string[] {
  if (opts.gaffa) return [];
  const club = question.match(KNOWN_CLUB_REGEX)?.[0] ?? question.match(/\b(?:Lazio|Atalanta|Roma|Fiorentina|Wolves|West Ham|Crystal Palace|Everton|Fulham|Leeds|Sunderland)\b/i)?.[0];
  const [first, second] = cards;
  const name = first?.basicInfo.name;
  const short = name?.split(' ').at(-1);
  let options: string[];
  if (club && /\b(points?|draws?|unbeaten|table|bottom|relegation)\b/i.test(question)) {
    options = /bottom|relegation|surviv/i.test(question) ? [
      'How often have teams in that position stayed up?',
      'Which fixtures matter most in the relegation fight?',
      'What would it take to get out of the bottom three?',
    ] : [
      'How does ' + club + '’s record compare with this stage last season?',
      /\b(behind|losing positions?|comeback)\b/i.test(question)
        ? 'How do ' + club + ' compare with the rest of the league in the last 15 minutes?'
        : 'How many points have ' + club + ' won from losing positions?',
      'Who has made the biggest difference for ' + club + ' this season?',
    ];
  } else if (name && second && words(question).includes(' ' + words(second.basicInfo.name).trim().split(' ').at(-1) + ' ')) {
    options = [
      'What sets ' + name + ' apart from ' + second.basicInfo.name + '?',
      'How would you fit both into the same XI?',
      'Which matches best illustrate the difference between them?',
    ];
  } else if (name && /\b(goals?|scor\w*|finishing|hat tricks?)\b/i.test(question)) {
    options = [
      'Which defenders have given ' + short + ' the most trouble?',
      /premier league/i.test(question) && name !== 'Harry Kane'
        ? 'How does ' + short + '’s Premier League scoring rate compare with Harry Kane’s?'
        : 'How often does ' + short + ' score from outside the box?',
      'How does ' + short + ' find space in a crowded box?',
    ];
  } else if (name) {
    options = [
      'Which match best shows what ' + short + ' does well?',
      'What kind of system brings out the best in ' + short + '?',
      'Who plays most like ' + name + ' today?',
    ];
  } else if (club || /\b(press|tactics?|formation|build.up)\b/i.test(question)) {
    options = [
      'How would you set up against ' + (club ?? 'that system') + '?',
      'Which players are most important to the way they play?',
      'Can you show me their shape in possession?',
    ];
  } else {
    options = [
      'Which match best illustrates this?',
      /\b(19|20)\d\d\b/.test(answer) ? 'How did that change in the following seasons?' : 'How does this compare with last season?',
      'What’s the strongest counterargument?',
    ];
  }
  return options.filter(q => !words(question).includes(words(q)));
}

export function sharedTopic(messages: ChatMessage[]) {
  const question = messages.filter(m => m.sender === 'user').map(m => m.rating?.name ?? proseTextOf(m)).join(' ');
  const answer = messages.filter(m => m.sender === 'ai' && !m.isError).map(proseTextOf).join(' ');
  return { question, answer };
}
