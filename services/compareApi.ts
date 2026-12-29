import type { Request, Response } from 'express';
import { parsePath } from './cardPaths';
import { resolveCardPage, storeReads, type ShareReads } from './sharePages';
import {
  COMPARE_ANALYSIS_VERSION,
  inferComparisonMode,
  runBlindCompare,
  type ComparisonAnalysis,
  type ComparisonMode,
} from './compareAnalysis';
import { getCardKey, getDossierEvaluationDate } from './dossierCards';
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
 * Reusable cache strictly for non-personalized predefined tactical scenarios (`scenarioId` set).
 * Custom questions, condition follow-ups, and Gaffa-personalized queries bypass this cache.
 */
const scenarioCache = new Map<string, ComparisonAnalysis>();

function scenarioCacheKey(
  keyA: string,
  evalA: string,
  keyB: string,
  evalB: string,
  scenarioId: string,
): string {
  return `${keyA}@${evalA}|${keyB}@${evalB}|${scenarioId}|${COMPARE_ANALYSIS_VERSION}`;
}

export function createCompareApiHandlers(deps: CompareApiDeps) {
  const reads = deps.reads ?? storeReads();
  const runCompare = deps.runCompare ?? runBlindCompare;
  const siteOrigins = deps.siteOrigins ?? SITE_ORIGIN_HOSTS;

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
    const question = typeof body.question === 'string' ? body.question.trim().slice(0, MAX_QUESTION_CHARS) : '';
    const scenarioId = typeof body.scenarioId === 'string' && /^[a-z0-9_-]{2,48}$/i.test(body.scenarioId)
      ? body.scenarioId.trim()
      : undefined;
    const isFollowUp = Boolean(body.isFollowUp);
    const isPersonalized = Boolean(body.isPersonalized);
    const rawMode = typeof body.mode === 'string' ? body.mode : undefined;
    const explicitMode: ComparisonMode | undefined =
      rawMode === 'selection' || rawMode === 'stylistic' || rawMode === 'evolution' ? rawMode : undefined;

    const parsedA = parsePath(pathA);
    const parsedB = parsePath(pathB);
    if (parsedA?.kind !== 'card' || parsedB?.kind !== 'card' || !question) {
      res.status(400).json({ code: 'INVALID_COMPARE_REQUEST', message: 'Two valid player cards and a question are required.' });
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
    const evalA = getDossierEvaluationDate(cardA) ?? '';
    const evalB = getDossierEvaluationDate(cardB) ?? '';

    const cacheable = Boolean(scenarioId) && !isFollowUp && !isPersonalized;
    const cacheKey = cacheable ? scenarioCacheKey(keyA, evalA, keyB, evalB, scenarioId!) : null;
    if (cacheKey && scenarioCache.has(cacheKey)) {
      res.json({ analysis: scenarioCache.get(cacheKey), cached: true });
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
      const mode = explicitMode ?? inferComparisonMode(cardA, cardB, question);
      const analysis = await runCompare(cardA, cardB, question, { mode });
      if (cacheKey) {
        if (scenarioCache.size >= MAX_CACHE_ENTRIES) {
          const oldest = scenarioCache.keys().next().value;
          if (oldest) scenarioCache.delete(oldest);
        }
        scenarioCache.set(cacheKey, analysis);
      }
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
