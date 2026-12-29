import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import type { PlayerProfile } from '../types';
import { parsePath } from './cardPaths';
import { resolveCardPage, storeReads, type ShareReads } from './sharePages';
import {
  COMPARE_ANALYSIS_VERSION,
  inferComparisonMode,
  runBlindCompare,
  toBlindTacticalDossier,
  type ComparisonAnalysis,
  type ComparisonMode,
} from './compareAnalysis';
import { scenariosForPair } from './compareScenarios';
import { getCardKey } from './dossierCards';
import { effectiveRequestHost, originAllowed, SITE_ORIGIN_HOSTS } from './corsPolicy';
import { isLimitRefusal, type UsageLimiter } from './usageLimits';
import { resolveVisitor } from './visitorIdentity';

export const COMPARE_BODY_LIMIT = 16 * 1024; // 16 KB
const MAX_QUESTION_CHARS = 320;
const MAX_CACHE_ENTRIES = 200;

export interface CompareApiDeps {
  limiter: UsageLimiter;
  visitorSecret: string;
  siteOrigins?: readonly string[];
  reads?: ShareReads;
  runCompare?: typeof runBlindCompare;
}

/**
 * Reusable in-memory cache strictly for server-defined predefined tactical scenarios (`scenarioId`
 * verified against `scenariosForPair`). Canonicalized by ordered card pair and content hash of
 * each card's blind tactical dossier, so edits invalidate immediately and A vs B shares B vs A.
 */
interface CachedScenarioEntry {
  analysis: ComparisonAnalysis;
  /** The first card key in the ordered pair used when generating `analysis`. */
  firstKey: string;
}

function dossierContentHash(card: PlayerProfile): string {
  return createHash('sha256')
    .update(JSON.stringify(toBlindTacticalDossier(card)))
    .digest('hex')
    .slice(0, 16);
}

function orderedScenarioKey(cardA: PlayerProfile, cardB: PlayerProfile, scenarioId: string): {
  cacheKey: string;
  firstKey: string;
  reversed: boolean;
} {
  const keyA = getCardKey(cardA);
  const keyB = getCardKey(cardB);
  const hashA = dossierContentHash(cardA);
  const hashB = dossierContentHash(cardB);
  const reversed = keyA > keyB;
  const [first, second] = reversed
    ? [`${keyB}@${hashB}`, `${keyA}@${hashA}`]
    : [`${keyA}@${hashA}`, `${keyB}@${hashB}`];
  return {
    cacheKey: `${first}|${second}|${scenarioId}|${COMPARE_ANALYSIS_VERSION}`,
    firstKey: reversed ? keyB : keyA,
    reversed,
  };
}

/** Swaps `sideA` and `sideB` on contrasting sections when serving a reversed ordered pair. */
function flipSides(analysis: ComparisonAnalysis): ComparisonAnalysis {
  return {
    ...analysis,
    sections: analysis.sections.map((s) =>
      s.prose
        ? s
        : {
            heading: s.heading,
            ...(s.sideB ? { sideA: s.sideB } : {}),
            ...(s.sideA ? { sideB: s.sideA } : {}),
          },
    ),
  };
}

export function createCompareApiHandlers(deps: CompareApiDeps) {
  const reads = deps.reads ?? storeReads();
  const runCompare = deps.runCompare ?? runBlindCompare;
  const siteOrigins = deps.siteOrigins ?? SITE_ORIGIN_HOSTS;
  const scenarioCache = new Map<string, CachedScenarioEntry>();

  const analyze = async (req: Request, res: Response): Promise<void> => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const host = effectiveRequestHost({
      host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
      'x-forwarded-host': req.headers['x-forwarded-host'],
    });
    if (!originAllowed(origin, host, siteOrigins)) {
      res.status(403).json({ code: 'FORBIDDEN_ORIGIN', message: 'Request origin is not allowed.' });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const pathA = typeof body.pathA === 'string' ? body.pathA.trim() : '';
    const pathB = typeof body.pathB === 'string' ? body.pathB.trim() : '';
    const rawQuestion = typeof body.question === 'string' ? body.question.trim().slice(0, MAX_QUESTION_CHARS) : '';
    const rawScenarioId = typeof body.scenarioId === 'string' ? body.scenarioId.trim() : '';
    const rawMode = typeof body.mode === 'string' ? body.mode : undefined;
    const clientMode: ComparisonMode | undefined =
      rawMode === 'selection' || rawMode === 'stylistic' || rawMode === 'evolution' ? rawMode : undefined;

    const parsedA = parsePath(pathA);
    const parsedB = parsePath(pathB);
    if (parsedA?.kind !== 'card' || parsedB?.kind !== 'card') {
      res.status(400).json({ code: 'INVALID_COMPARE_REQUEST', message: 'Two valid player cards are required.' });
      return;
    }

    const [resolvedA, resolvedB] = await Promise.all([
      resolveCardPage(parsedA.address, reads),
      resolveCardPage(parsedB.address, reads),
    ]);
    if (resolvedA.kind !== 'card' || resolvedB.kind !== 'card') {
      res.status(404).json({ code: 'CARD_NOT_FOUND', message: 'One of the requested player editions is unavailable.' });
      return;
    }

    const cardA = resolvedA.card;
    const cardB = resolvedB.card;
    const keyA = getCardKey(cardA);
    const keyB = getCardKey(cardB);
    if (keyA === keyB) {
      res.status(400).json({ code: 'SAME_CARD', message: 'Choose two different cards to compare.' });
      return;
    }

    // Server-locked predefined scenario resolution: when scenarioId is passed, validate against
    // `scenariosForPair` and take question + mode strictly from the server definition.
    let question = rawQuestion;
    let mode: ComparisonMode;
    let cacheMeta: { cacheKey: string; firstKey: string; reversed: boolean } | null = null;

    if (rawScenarioId) {
      const validScenarios = scenariosForPair(cardA, cardB);
      const matched = validScenarios.find((s) => s.id === rawScenarioId);
      if (!matched) {
        res.status(400).json({
          code: 'INVALID_SCENARIO',
          message: 'That comparison scenario does not apply to this pair.',
        });
        return;
      }
      question = matched.question;
      mode = matched.mode;
      cacheMeta = orderedScenarioKey(cardA, cardB, matched.id);
    } else {
      if (!question) {
        res.status(400).json({ code: 'INVALID_COMPARE_REQUEST', message: 'A comparison question is required.' });
        return;
      }
      mode = clientMode ?? inferComparisonMode(cardA, cardB, question);
    }

    if (cacheMeta && scenarioCache.has(cacheMeta.cacheKey)) {
      const hit = scenarioCache.get(cacheMeta.cacheKey)!;
      const analysis = hit.firstKey === keyA ? hit.analysis : flipSides(hit.analysis);
      res.json({ analysis, cached: true });
      return;
    }

    const visitor = resolveVisitor(req, res, deps.visitorSecret);
    const reservation = await deps.limiter.reserveChatTurn(visitor);
    if (isLimitRefusal(reservation)) {
      res.status(reservation.status).json({
        code: reservation.code,
        message: reservation.message,
      });
      return;
    }

    try {
      // Generate in canonical order when caching so stored sideA/sideB always aligns with `firstKey`.
      const orderedA = cacheMeta?.reversed ? cardB : cardA;
      const orderedB = cacheMeta?.reversed ? cardA : cardB;
      const generated = await runCompare(orderedA, orderedB, question, { mode });
      if (!generated.verdict?.trim() || !generated.closing?.summary?.trim()) {
        throw new Error('Comparison output was incomplete after verification.');
      }
      if (cacheMeta) {
        if (scenarioCache.size >= MAX_CACHE_ENTRIES) {
          const oldest = scenarioCache.keys().next().value;
          if (oldest) scenarioCache.delete(oldest);
        }
        scenarioCache.set(cacheMeta.cacheKey, { analysis: generated, firstKey: cacheMeta.firstKey });
      }
      const analysis = cacheMeta?.reversed ? flipSides(generated) : generated;
      res.json({ analysis, cached: false });
    } catch (err) {
      await reservation.refund().catch(() => {});
      console.error('[compare/analyze] failed:', err);
      res.status(502).json({
        code: 'COMPARE_FAILED',
        message: 'Could not complete this comparison right now. Try again in a moment.',
      });
    } finally {
      reservation.release();
    }
  };

  return { analyze };
}
