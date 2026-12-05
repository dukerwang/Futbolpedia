/**
 * The owner's board page (`/admin/boards`): build a position group's board as a preview, read what
 * would move, then publish it or discard it. Only a browser signed in at `/admin` reaches any of it;
 * everyone else gets a 404. A build runs in the background (three model calls over the whole
 * board), and the page polls for it.
 */
import type { Express, Request, RequestHandler, Response } from 'express';
import type { PlayerProfile } from '../types';
import {
  BOARD_GROUP_NAMES,
  BOARD_GROUPS,
  boardCards,
  previewBuild,
  publishBuild,
  REBUILD_DUE_AFTER,
  type BoardBuild,
  type BoardGroup,
  type BoardStore,
  type CardRows,
  type StructuredCall,
} from './positionBoard';

export interface BoardAdminDeps {
  /** True for a browser signed in at `/admin`. */
  isAdmin: (req: Request) => boolean;
  store: BoardStore;
  /** Card rows to write on publish; null when the server has no secret key. */
  rows: CardRows | null;
  /** Every served prime, era and season card; `force` skips the cache. */
  cards: (force?: boolean) => Promise<PlayerProfile[]>;
  generate?: StructuredCall;
  model?: string | null;
  now?: () => Date;
  log?: (line: string) => void;
}

const isGroup = (g: unknown): g is BoardGroup => typeof g === 'string' && (BOARD_GROUPS as readonly string[]).includes(g);

/** When a card last got a rating of its own: a new card or a re-rate, never a board publish. */
const ratedAt = (c: PlayerProfile): number => Math.max(Number(c.createdAt) || 0, Number(c.rerateAt) || 0);

export interface GroupStatus {
  group: BoardGroup;
  name: string;
  cards: number;
  lastPublished: { id: string; publishedAt: string } | null;
  /** Cards rated since the last publish (placed on the board, not built with it). */
  placedSince: number;
  due: boolean;
  preview: { id: string; builtAt: string; moves: number } | null;
  building: boolean;
  error: string | null;
}

/** Each group's state for the page. */
export async function boardStatuses(
  deps: Pick<BoardAdminDeps, 'store' | 'cards'>,
  building: Map<BoardGroup, { error: string | null; running: boolean }>,
): Promise<GroupStatus[]> {
  const cards = await deps.cards();
  return Promise.all(
    BOARD_GROUPS.map(async (group) => {
      const inGroup = boardCards(cards, group);
      const [published, preview] = await Promise.all([deps.store.latest(group, 'published'), deps.store.latest(group, 'preview')]);
      const since = published?.publishedAt ? Date.parse(published.publishedAt) : null;
      const placedSince = since === null ? 0 : inGroup.filter((c) => ratedAt(c) > since).length;
      const state = building.get(group);
      return {
        group,
        name: BOARD_GROUP_NAMES[group],
        cards: inGroup.length,
        lastPublished: published?.publishedAt ? { id: published.id, publishedAt: published.publishedAt } : null,
        placedSince,
        due: since === null ? inGroup.length >= 3 : placedSince > REBUILD_DUE_AFTER,
        preview: preview ? { id: preview.id, builtAt: preview.builtAt, moves: preview.rows.filter((r) => r.after !== r.before).length } : null,
        building: Boolean(state?.running),
        error: state?.error ?? null,
      };
    }),
  );
}

const noStore = (res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
};

/** Registers the page and its routes. Call before the API's 404 handler. */
export function registerBoardAdminRoutes(app: Express, deps: BoardAdminDeps): void {
  const log = deps.log ?? ((line: string) => console.log(line));
  const building = new Map<BoardGroup, { error: string | null; running: boolean }>();

  const admin: RequestHandler = (req, res, next) => {
    noStore(res);
    if (!deps.isAdmin(req)) return res.status(404).json({ code: 'NOT_FOUND' });
    return next();
  };

  app.get('/admin/boards', (req, res) => {
    noStore(res);
    if (!deps.isAdmin(req)) return res.redirect(302, '/admin');
    return res.type('html').send(BOARDS_PAGE);
  });

  app.get('/api/admin/boards', admin, async (_req, res) => {
    try {
      res.json({ groups: await boardStatuses(deps, building), canPublish: Boolean(deps.rows), dueAfter: REBUILD_DUE_AFTER });
    } catch (err) {
      res.status(500).json({ message: (err as Error).message });
    }
  });

  app.post('/api/admin/boards/:group/build', admin, async (req, res) => {
    const group = req.params.group;
    if (!isGroup(group)) return res.status(400).json({ message: 'No such position group.' });
    if (building.get(group)?.running) return res.status(409).json({ message: 'A build is already running for this group.' });
    building.set(group, { running: true, error: null });
    log(`[Board] ${BOARD_GROUP_NAMES[group]}: build started from /admin/boards`);
    void (async () => {
      try {
        const cards = await deps.cards(true);
        // A new preview replaces an open one, so there is only ever one to publish.
        const open = await deps.store.latest(group, 'preview');
        await previewBuild(group, { cards, store: deps.store, generate: deps.generate, model: deps.model ?? null, now: deps.now });
        if (open) await deps.store.update(open.id, { status: 'discarded' });
        building.set(group, { running: false, error: null });
      } catch (err) {
        log(`[Board] ${BOARD_GROUP_NAMES[group]}: build failed: ${(err as Error).message}`);
        building.set(group, { running: false, error: (err as Error).message });
      }
    })();
    return res.status(202).json({ started: true });
  });

  app.get('/api/admin/boards/build/:id', admin, async (req, res) => {
    try {
      const build = await deps.store.get(String(req.params.id));
      if (!build) return res.status(404).json({ message: 'No such build.' });
      return res.json(build);
    } catch (err) {
      return res.status(500).json({ message: (err as Error).message });
    }
  });

  app.post('/api/admin/boards/build/:id/publish', admin, async (req, res) => {
    if (!deps.rows) return res.status(503).json({ message: 'Publishing needs SUPABASE_SECRET_KEY.' });
    try {
      const served = await deps.cards(true);
      const done: BoardBuild = await publishBuild(String(req.params.id), { store: deps.store, rows: deps.rows, served, now: deps.now });
      return res.json(done);
    } catch (err) {
      return res.status(409).json({ message: (err as Error).message });
    }
  });

  app.post('/api/admin/boards/build/:id/discard', admin, async (req, res) => {
    try {
      const build = await deps.store.get(String(req.params.id));
      if (!build) return res.status(404).json({ message: 'No such build.' });
      if (build.status !== 'preview') return res.status(409).json({ message: `This build is ${build.status}.` });
      await deps.store.update(build.id, { status: 'discarded' });
      return res.json({ ...build, status: 'discarded' });
    } catch (err) {
      return res.status(500).json({ message: (err as Error).message });
    }
  });
}

const BOARDS_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Rating Boards</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #1a1d2b; color: #f3efe6; font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: min(64rem, 94vw); margin: 2.5rem auto 4rem; }
  h1 { font: 600 2rem/1.2 "Playfair Display", Georgia, serif; margin: 0 0 .25rem; }
  h2 { font: 600 1.35rem/1.3 "Playfair Display", Georgia, serif; margin: 2rem 0 .5rem; }
  p { color: #a9a79f; margin: 0 0 1rem; }
  a { color: #d9bd6c; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 1rem; }
  th, td { text-align: left; padding: .45rem .6rem; border-bottom: 1px solid #2d3146; vertical-align: top; }
  th { color: #a9a79f; font-weight: 500; font-size: .85rem; }
  td.num { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .up { color: #8fc79a; } .down { color: #e07a72; } .due { color: #d9bd6c; } .quiet { color: #a9a79f; }
  button { padding: .4rem .8rem; border-radius: .4rem; border: 0; background: #d9bd6c; color: #1a1d2b; font: inherit; font-weight: 600; cursor: pointer; }
  button.quiet { background: transparent; color: #a9a79f; border: 1px solid #3a3f55; font-weight: 400; }
  button:disabled { opacity: .5; cursor: default; }
  .reason { color: #a9a79f; font-size: .85rem; }
  .error { color: #e07a72; }
</style></head>
<body><main>
<h1>Rating Boards</h1>
<p>Build a position's board to preview its Overalls, then publish it to the cards or discard it. <a href="/admin">Admin</a></p>
<p class="error" id="err" role="alert"></p>
<table><thead><tr><th>Position</th><th>Cards</th><th>Last Published</th><th>Placed Since</th><th>Preview</th><th></th></tr></thead><tbody id="groups"></tbody></table>
<section id="build"></section>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const day = (iso) => iso ? new Date(iso).toLocaleString() : '';
let canPublish = false;
let timer = null;

async function call(method, url) {
  const r = await fetch(url, { method });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || ('HTTP ' + r.status));
  return j;
}

async function load() {
  $('err').textContent = '';
  try {
    const j = await call('GET', '/api/admin/boards');
    canPublish = j.canPublish;
    $('groups').innerHTML = j.groups.map((g) => '<tr>' +
      '<td>' + esc(g.name) + '</td>' +
      '<td class="num">' + g.cards + '</td>' +
      '<td>' + (g.lastPublished ? esc(day(g.lastPublished.publishedAt)) : '<span class="quiet">Never</span>') + '</td>' +
      '<td class="num' + (g.due ? ' due' : '') + '">' + g.placedSince + (g.due ? ' · Rebuild Due' : '') + '</td>' +
      '<td>' + (g.building ? 'Building…' : g.preview ? '<a href="#" data-open="' + esc(g.preview.id) + '">' + g.preview.moves + ' would move</a>' : (g.error ? '<span class="error">' + esc(g.error) + '</span>' : '<span class="quiet">None</span>')) + '</td>' +
      '<td><button type="button" data-build="' + esc(g.group) + '"' + (g.building || g.cards < 3 ? ' disabled' : '') + '>Build Preview</button></td>' +
      '</tr>').join('');
    clearTimeout(timer);
    if (j.groups.some((g) => g.building)) timer = setTimeout(load, 5000);
  } catch (e) { $('err').textContent = e.message; }
}

async function openBuild(id) {
  $('err').textContent = '';
  try {
    const b = await call('GET', '/api/admin/boards/build/' + encodeURIComponent(id));
    const rows = b.rows.map((r) => {
      const d = r.after - r.before;
      const cls = d > 0 ? 'up' : d < 0 ? 'down' : 'quiet';
      return '<tr><td>' + esc(r.name) + '<div class="reason">' + esc(r.version) + '</div></td>' +
        '<td class="num">' + r.before + ' → <strong>' + r.after + '</strong> <span class="' + cls + '">' + (d > 0 ? '+' + d : d || '') + '</span></td>' +
        '<td class="num quiet">' + esc(r.runs.join(' · ')) + '</td>' +
        '<td class="reason">' + esc(r.reason) + '</td></tr>';
    }).join('');
    const result = b.publishResult ? '<p>Written: ' + b.publishResult.written.length + '. Skipped: ' +
      (b.publishResult.skipped.map((s) => esc(s.name) + ' (' + esc(s.why) + ')').join(', ') || 'none') + '.</p>' : '';
    const actions = b.status === 'preview'
      ? '<p><button type="button" data-publish="' + esc(b.id) + '"' + (canPublish ? '' : ' disabled') + '>Publish to Cards</button> ' +
        '<button type="button" class="quiet" data-discard="' + esc(b.id) + '">Discard</button></p>'
      : '';
    $('build').innerHTML = '<h2>Build of ' + esc(day(b.builtAt)) + '</h2><p>Status: ' + esc(b.status) + (b.model ? ' · ' + esc(b.model) : '') + '</p>' +
      result + actions +
      '<table><thead><tr><th>Card</th><th>Overall</th><th>Runs</th><th>Reason</th></tr></thead><tbody>' + rows + '</tbody></table>';
  } catch (e) { $('err').textContent = e.message; }
}

document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('[data-build],[data-open],[data-publish],[data-discard]');
  if (!t) return;
  ev.preventDefault();
  $('err').textContent = '';
  try {
    if (t.dataset.build) { t.disabled = true; await call('POST', '/api/admin/boards/' + t.dataset.build + '/build'); await load(); }
    else if (t.dataset.open) await openBuild(t.dataset.open);
    else if (t.dataset.publish) {
      if (!confirm('Write these Overalls to every card on this board?')) return;
      t.disabled = true;
      await call('POST', '/api/admin/boards/build/' + encodeURIComponent(t.dataset.publish) + '/publish');
      await openBuild(t.dataset.publish); await load();
    } else if (t.dataset.discard) {
      await call('POST', '/api/admin/boards/build/' + encodeURIComponent(t.dataset.discard) + '/discard');
      $('build').innerHTML = ''; await load();
    }
  } catch (e) { $('err').textContent = e.message; t.disabled = false; }
});
load();
</script></main></body></html>`;
