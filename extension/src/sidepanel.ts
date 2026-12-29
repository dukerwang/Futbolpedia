import {
  cardSummaryLine,
  describeEdition,
  describeTier,
  groupCardAttributes,
  parseTraitText,
} from './format';
import {
  cleanSelectionText,
  pickSelectionAutoMatch,
  searchCards,
  versionsForPlayer,
} from './matching';
import {
  clearRecentLookups,
  consumePendingLookup,
  readCachedFullCard,
  readCardsIndexCache,
  readRecentLookups,
  recordRecentLookup,
  writeCachedFullCard,
  writeCardsIndexCache,
} from './storage';
import type { CardOutline, ExtensionMessage, PublicPlayerCard, RecentLookup } from './types';
import { cardPageUrl, cardsIndexUrl, homeUrl, privacyUrl, scoutUrl, singleCardUrl } from './urls';

/**
 * Futbolpedia Scout Side Panel controller.
 * Uses only safe DOM creation APIs (`createElement`, `textContent`) — never `innerHTML`.
 */

const INDEX_SOFT_TTL_MS = 10 * 60 * 1000;

interface PanelState {
  cards: CardOutline[];
  etag: string | null;
  recent: RecentLookup[];
  query: string;
  selectedOutline: CardOutline | null;
  fullCard: PublicPlayerCard | null;
  loadingIndex: boolean;
  loadingFullCard: boolean;
  fullCardError: string | null;
}

const state: PanelState = {
  cards: [],
  etag: null,
  recent: [],
  query: '',
  selectedOutline: null,
  fullCard: null,
  loadingIndex: false,
  loadingFullCard: false,
  fullCardError: null,
};

let activeCardRequestId = 0;

const searchInput = document.getElementById('search-input') as HTMLInputElement;
const clearSearchBtn = document.getElementById('clear-search-btn') as HTMLButtonElement;
const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement;
const statusBanner = document.getElementById('status-banner') as HTMLDivElement;
const mainContent = document.getElementById('main-content') as HTMLElement;
const openSiteLink = document.getElementById('open-site-link') as HTMLAnchorElement;
const footerScoutLink = document.getElementById('footer-scout-link') as HTMLAnchorElement;
const footerPrivacyLink = document.getElementById('footer-privacy-link') as HTMLAnchorElement;

openSiteLink.href = homeUrl();
footerScoutLink.href = scoutUrl('');
footerPrivacyLink.href = privacyUrl();

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setStatus(message: string | null, isError = false): void {
  if (!message) {
    statusBanner.classList.add('hidden');
    statusBanner.classList.remove('error');
    statusBanner.textContent = '';
    return;
  }
  statusBanner.textContent = message;
  statusBanner.classList.toggle('error', isError);
  statusBanner.classList.remove('hidden');
}

function updateClearButton(): void {
  clearSearchBtn.classList.toggle('hidden', state.query.length === 0);
}

async function clearToolbarBadge(): Promise<void> {
  try {
    const msg: ExtensionMessage = { type: 'CLEAR_BADGE' };
    await chrome.runtime.sendMessage(msg);
  } catch {
    // Non-fatal.
  }
}

async function fetchCardsIndex(force = false): Promise<void> {
  const cached = await readCardsIndexCache();
  if (cached && state.cards.length === 0) {
    state.cards = cached.cards;
    state.etag = cached.etag;
    render();
  }

  const isFresh = cached && Date.now() - cached.fetchedAt < INDEX_SOFT_TTL_MS;
  if (!force && isFresh) return;

  state.loadingIndex = true;
  if (state.cards.length === 0) render();

  try {
    const headers: Record<string, string> = {};
    if (state.etag) headers['If-None-Match'] = state.etag;

    const response = await fetch(cardsIndexUrl(), { method: 'GET', headers });
    if (response.status === 304) {
      if (cached) {
        await writeCardsIndexCache({ ...cached, fetchedAt: Date.now() });
      }
      setStatus(null);
      return;
    }
    if (response.status === 409) {
      setStatus('Futbolpedia updated. Open futbolpedia.org directly if cards fail to load.', true);
      return;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = (await response.json()) as { cards?: CardOutline[] };
    const cards = Array.isArray(data.cards) ? data.cards : [];
    const etag = response.headers.get('etag');
    state.cards = cards;
    state.etag = etag;
    await writeCardsIndexCache({ cards, etag, fetchedAt: Date.now() });
    setStatus(null);
  } catch {
    if (state.cards.length === 0) {
      setStatus('Could not reach futbolpedia.org right now. Check your connection and retry.', true);
    } else {
      setStatus('Showing cached dossiers (offline).', false);
    }
  } finally {
    state.loadingIndex = false;
    render();
  }
}

async function openCard(outline: CardOutline): Promise<void> {
  const reqId = ++activeCardRequestId;
  state.selectedOutline = outline;
  state.fullCard = null;
  state.fullCardError = null;
  state.loadingFullCard = true;

  const edition = describeEdition(outline.version, outline.evaluationDate);
  state.recent = await recordRecentLookup({
    key: outline.key,
    name: outline.basicInfo.name,
    overall: outline.ratings.overall,
    position: outline.basicInfo.position,
    club: outline.basicInfo.club,
    editionLabel: edition.shortLabel,
    path: outline.path,
    viewedAt: Date.now(),
  });
  render();
  mainContent.scrollTop = 0;

  const cachedFull = await readCachedFullCard(outline.key);
  if (cachedFull && reqId === activeCardRequestId) {
    state.fullCard = cachedFull;
    state.loadingFullCard = false;
    render();
    return;
  }

  try {
    const response = await fetch(singleCardUrl(outline.key), { method: 'GET' });
    if (reqId !== activeCardRequestId) return;

    if (response.status === 429) {
      state.fullCardError = 'Daily card preview limit reached. Open the full dossier on futbolpedia.org.';
      return;
    }
    if (response.status === 409) {
      state.fullCardError = 'Extension update required for full details. Open the dossier on futbolpedia.org.';
      return;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { card?: PublicPlayerCard };
    if (!payload.card) throw new Error('Missing card payload');
    state.fullCard = payload.card;
    await writeCachedFullCard(outline.key, payload.card);
  } catch {
    if (reqId !== activeCardRequestId) return;
    state.fullCardError = 'Could not load the full attribute breakdown right now.';
  } finally {
    if (reqId === activeCardRequestId) {
      state.loadingFullCard = false;
      render();
    }
  }
}

async function handleIncomingSelection(rawQuery: string): Promise<void> {
  const cleaned = cleanSelectionText(rawQuery);
  if (!cleaned) return;
  await clearToolbarBadge();

  state.query = cleaned;
  searchInput.value = cleaned;
  updateClearButton();
  state.selectedOutline = null;
  state.fullCard = null;

  if (state.cards.length === 0) {
    await fetchCardsIndex(false);
  }

  const autoMatch = pickSelectionAutoMatch(state.cards, cleaned);
  if (autoMatch) {
    await openCard(autoMatch);
  } else {
    render();
  }
}

function renderList(): void {
  const frag = document.createDocumentFragment();

  if (!state.query && state.recent.length > 0) {
    const recentBlock = el('section', 'recent-block');
    const head = el('div', 'section-header');
    head.appendChild(el('h2', 'section-title', 'Recent lookups'));
    const clearBtn = el('button', 'text-btn', 'Clear');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => {
      void (async () => {
        await clearRecentLookups();
        state.recent = [];
        render();
      })();
    });
    head.appendChild(clearBtn);
    recentBlock.appendChild(head);

    const chips = el('div', 'recent-chips');
    for (const item of state.recent) {
      const chip = el('button', 'recent-chip');
      chip.type = 'button';
      chip.appendChild(el('span', 'recent-ovr', String(item.overall)));
      chip.appendChild(el('span', undefined, item.name));
      chip.addEventListener('click', () => {
        const found = state.cards.find((c) => c.key === item.key);
        if (found) {
          void openCard(found);
        } else {
          void chrome.tabs.create({ url: cardPageUrl(item.path) });
        }
      });
      chips.appendChild(chip);
    }
    recentBlock.appendChild(chips);
    frag.appendChild(recentBlock);
  }

  if (state.loadingIndex && state.cards.length === 0) {
    frag.appendChild(el('p', 'loading-note', 'Loading published dossiers from futbolpedia.org…'));
    mainContent.replaceChildren(frag);
    return;
  }

  const matches = searchCards(state.cards, state.query, 40);

  if (matches.length === 0) {
    const empty = el('div', 'empty-card');
    if (state.query) {
      empty.appendChild(el('h2', undefined, `No published card for "${state.query}"`));
      empty.appendChild(
        el(
          'p',
          undefined,
          'Open Scout on futbolpedia.org with this name prefilled to generate an all-era dossier card.',
        ),
      );
      const cta = el('a', 'btn-primary', `Scout "${state.query}" on Futbolpedia ↗`);
      cta.href = scoutUrl(state.query);
      cta.target = '_blank';
      cta.rel = 'noopener';
      empty.appendChild(cta);
    } else {
      empty.appendChild(el('h2', undefined, 'Search any footballer'));
      empty.appendChild(
        el(
          'p',
          undefined,
          'Highlight a player name on any webpage and right-click "Scout on Futbolpedia", or type a name above.',
        ),
      );
    }
    frag.appendChild(empty);
    mainContent.replaceChildren(frag);
    return;
  }

  const sectionHead = el('div', 'section-header');
  const titleText = state.query
    ? `${matches.length} ${matches.length === 1 ? 'match' : 'matches'}`
    : `Published dossiers (${state.cards.length})`;
  sectionHead.appendChild(el('h2', 'section-title', titleText));
  frag.appendChild(sectionHead);

  const list = el('div', 'card-list');
  for (const match of matches) {
    const { card, versionsCount } = match;
    const tier = describeTier(card.ratings.overall);
    const edition = describeEdition(card.version, card.evaluationDate);

    const row = el('button', 'card-row');
    row.type = 'button';

    const ovr = el('div', `row-ovr tier-${tier.tone}`, String(card.ratings.overall));
    row.appendChild(ovr);

    const body = el('div', 'row-body');
    const top = el('div', 'row-top');
    top.appendChild(el('span', 'row-name', card.basicInfo.name));
    body.appendChild(top);

    body.appendChild(el('div', 'row-meta', cardSummaryLine(card.basicInfo)));

    const tags = el('div', 'row-tags');
    tags.appendChild(el('span', `pill tone-${edition.tone}`, edition.shortLabel));
    if (versionsCount > 1) {
      tags.appendChild(el('span', 'pill tone-legacy', `${versionsCount} versions`));
    }
    for (const attr of card.keyAttributes.slice(0, 2)) {
      tags.appendChild(el('span', 'attr-mini', `${attr.label} ${attr.value}`));
    }
    body.appendChild(tags);
    row.appendChild(body);

    row.addEventListener('click', () => {
      void openCard(card);
    });
    list.appendChild(row);
  }
  frag.appendChild(list);

  if (state.query) {
    const footerCta = el('div', 'dossier-section');
    const scoutBtn = el('a', 'btn-secondary', `Rate "${state.query}" or another version on Futbolpedia ↗`);
    scoutBtn.href = scoutUrl(state.query);
    scoutBtn.target = '_blank';
    scoutBtn.rel = 'noopener';
    scoutBtn.style.width = '100%';
    footerCta.appendChild(scoutBtn);
    frag.appendChild(footerCta);
  }

  mainContent.replaceChildren(frag);
}

function renderDetail(outline: CardOutline): void {
  const frag = document.createDocumentFragment();
  const edition = describeEdition(outline.version, outline.evaluationDate);
  const tier = describeTier(outline.ratings.overall);
  const full = state.fullCard;

  const nav = el('div', 'detail-nav');
  const backBtn = el('button', 'back-btn', '← All dossiers');
  backBtn.type = 'button';
  backBtn.addEventListener('click', () => {
    activeCardRequestId++;
    state.selectedOutline = null;
    state.fullCard = null;
    state.fullCardError = null;
    state.loadingFullCard = false;
    render();
  });
  nav.appendChild(backBtn);
  frag.appendChild(nav);

  const sheet = el('article', 'dossier-sheet');

  // Header
  const header = el('div', 'dossier-header');
  const titleGroup = el('div', 'dossier-title-group');
  titleGroup.appendChild(el('span', `pill tone-${edition.tone}`, edition.label));
  titleGroup.appendChild(el('h1', 'dossier-name', outline.basicInfo.name));
  titleGroup.appendChild(el('p', 'dossier-sub', cardSummaryLine(outline.basicInfo)));
  const archetype = full?.playstyleAndRole?.playstyle?.archetype || outline.archetype;
  if (archetype) {
    titleGroup.appendChild(el('p', 'dossier-archetype', archetype));
  }
  header.appendChild(titleGroup);

  const ratingBox = el('div', 'rating-box');
  ratingBox.appendChild(el('div', `ovr-big tier-${tier.tone}`, String(outline.ratings.overall)));
  ratingBox.appendChild(el('div', 'pot-line', `POT ${outline.ratings.potential}`));
  ratingBox.appendChild(el('div', 'tier-label', tier.label));
  header.appendChild(ratingBox);
  sheet.appendChild(header);

  // Version switcher if player has multiple published cards
  const versions = versionsForPlayer(state.cards, outline.basicInfo.name);
  if (versions.length > 1) {
    const tabs = el('div', 'version-tabs');
    for (const ver of versions) {
      const verEd = describeEdition(ver.version, ver.evaluationDate);
      const tab = el(
        'button',
        ver.key === outline.key ? 'version-tab active' : 'version-tab',
        `${verEd.shortLabel} · ${ver.ratings.overall}`,
      );
      tab.type = 'button';
      tab.addEventListener('click', () => {
        if (ver.key !== outline.key) void openCard(ver);
      });
      tabs.appendChild(tab);
    }
    sheet.appendChild(tabs);
  }

  // Primary handoff CTAs to futbolpedia.org
  const actions = el('div', 'dossier-actions');
  const openFull = el('a', 'btn-primary', 'Open full dossier ↗');
  openFull.href = cardPageUrl(outline.path);
  openFull.target = '_blank';
  openFull.rel = 'noopener';
  actions.appendChild(openFull);

  const scoutMore = el('a', 'btn-secondary', 'Scout / Rate ↗');
  scoutMore.href = scoutUrl(outline.basicInfo.name);
  scoutMore.target = '_blank';
  scoutMore.rel = 'noopener';
  actions.appendChild(scoutMore);
  sheet.appendChild(actions);

  // Scout bio (shows outline excerpt immediately, upgrades to full bio once loaded)
  const bioText = full?.shortBio || outline.bioExcerpt;
  if (bioText) {
    const bioSec = el('section', 'dossier-section');
    bioSec.appendChild(el('h3', undefined, 'Scout profile'));
    bioSec.appendChild(el('p', 'bio-text', bioText));
    const roles = full?.playstyleAndRole?.bestRoles ?? [];
    if (roles.length > 0) {
      const rolesList = el('div', 'roles-list');
      for (const role of roles.slice(0, 4)) {
        rolesList.appendChild(el('span', 'role-chip', role));
      }
      bioSec.appendChild(rolesList);
    }
    sheet.appendChild(bioSec);
  }

  // Key spikes before full attributes load
  if (!full && outline.keyAttributes.length > 0) {
    const keySec = el('section', 'dossier-section');
    keySec.appendChild(el('h3', undefined, 'Signature attributes'));
    const grid = el('div', 'attr-grid');
    for (const item of outline.keyAttributes) {
      const row = el('div', 'attr-row');
      const head = el('div', 'attr-row-head');
      head.appendChild(el('span', undefined, item.label));
      head.appendChild(el('span', 'attr-val', String(item.value)));
      row.appendChild(head);
      const track = el('div', 'attr-bar-track');
      const fill = el('div', 'attr-bar-fill');
      fill.style.width = `${Math.max(0, Math.min(99, item.value))}%`;
      track.appendChild(fill);
      row.appendChild(track);
      grid.appendChild(row);
    }
    keySec.appendChild(grid);
    sheet.appendChild(keySec);
  }

  if (state.loadingFullCard && !full) {
    sheet.appendChild(el('p', 'loading-note', 'Loading full attributes and scout breakdown…'));
  } else if (state.fullCardError && !full) {
    sheet.appendChild(el('p', 'loading-note', state.fullCardError));
  }

  // Full strengths, weaknesses, and grouped attributes
  if (full) {
    if (full.strengths?.length) {
      const strSec = el('section', 'dossier-section');
      strSec.appendChild(el('h3', undefined, 'Strengths'));
      const ul = el('ul', 'trait-list');
      for (const s of full.strengths.slice(0, 5)) {
        const parsed = parseTraitText(s);
        const li = el('li');
        if (parsed.title) {
          li.appendChild(el('strong', undefined, `${parsed.title}: `));
        }
        li.appendChild(document.createTextNode(parsed.body));
        ul.appendChild(li);
      }
      strSec.appendChild(ul);
      sheet.appendChild(strSec);
    }

    if (full.weaknesses?.length) {
      const weakSec = el('section', 'dossier-section');
      weakSec.appendChild(el('h3', undefined, 'Weaknesses'));
      const ul = el('ul', 'trait-list');
      for (const w of full.weaknesses.slice(0, 4)) {
        const parsed = parseTraitText(w);
        const li = el('li');
        if (parsed.title) {
          li.appendChild(el('strong', undefined, `${parsed.title}: `));
        }
        li.appendChild(document.createTextNode(parsed.body));
        ul.appendChild(li);
      }
      weakSec.appendChild(ul);
      sheet.appendChild(weakSec);
    }

    const groups = groupCardAttributes(full);
    if (groups.length > 0) {
      const attrSec = el('section', 'dossier-section');
      attrSec.appendChild(el('h3', undefined, 'Attributes'));
      for (const group of groups) {
        const block = el('div', 'attr-group');
        block.appendChild(el('h4', 'attr-group-title', group.title));
        const grid = el('div', 'attr-grid');
        for (const item of group.items) {
          const row = el('div', 'attr-row');
          const head = el('div', 'attr-row-head');
          head.appendChild(el('span', undefined, item.label));
          head.appendChild(el('span', 'attr-val', String(item.value)));
          row.appendChild(head);
          const track = el('div', 'attr-bar-track');
          const fill = el('div', 'attr-bar-fill');
          fill.style.width = `${Math.max(0, Math.min(99, item.value))}%`;
          track.appendChild(fill);
          row.appendChild(track);
          grid.appendChild(row);
        }
        block.appendChild(grid);
        attrSec.appendChild(block);
      }
      sheet.appendChild(attrSec);
    }
  }

  frag.appendChild(sheet);
  mainContent.replaceChildren(frag);
}

function render(): void {
  if (state.selectedOutline) {
    renderDetail(state.selectedOutline);
  } else {
    renderList();
  }
}

// Input & toolbar events
searchInput.addEventListener('input', () => {
  state.query = searchInput.value.trim();
  state.selectedOutline = null;
  state.fullCard = null;
  updateClearButton();
  render();
});

searchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && state.query) {
    const matches = searchCards(state.cards, state.query, 1);
    if (matches.length > 0) {
      void openCard(matches[0].card);
    }
  } else if (event.key === 'Escape' && state.query) {
    state.query = '';
    searchInput.value = '';
    updateClearButton();
    render();
  }
});

clearSearchBtn.addEventListener('click', () => {
  state.query = '';
  searchInput.value = '';
  state.selectedOutline = null;
  state.fullCard = null;
  updateClearButton();
  searchInput.focus();
  render();
});

refreshBtn.addEventListener('click', () => {
  setStatus('Refreshing dossier directory…', false);
  void fetchCardsIndex(true);
});

chrome.runtime.onMessage.addListener((rawMessage, _sender, sendResponse) => {
  const msg = rawMessage as ExtensionMessage | undefined;
  if (msg?.type === 'SCOUT_SELECTION' && typeof msg.query === 'string') {
    void (async () => {
      await handleIncomingSelection(msg.query);
      sendResponse({ ok: true });
    })();
    return true;
  }
  return false;
});

async function bootstrap(): Promise<void> {
  state.recent = await readRecentLookups();
  const pending = await consumePendingLookup();
  if (pending) {
    const cleaned = cleanSelectionText(pending);
    if (cleaned) {
      state.query = cleaned;
      searchInput.value = cleaned;
      updateClearButton();
    }
    await clearToolbarBadge();
  } else {
    await clearToolbarBadge();
  }

  render();
  await fetchCardsIndex(false);

  if (state.query) {
    const autoMatch = pickSelectionAutoMatch(state.cards, state.query);
    if (autoMatch) {
      await openCard(autoMatch);
    } else {
      render();
    }
  }
}

void bootstrap();
