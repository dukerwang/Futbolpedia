/**
 * robots.txt, read the way RFC 9309 describes, for the observations fetcher. A path is allowed when
 * the most specific group for our agent (else `*`) allows it: the longest matching rule wins, an
 * Allow beats a Disallow of the same length, and `*` and `$` are wildcards.
 *
 * Observations feed an AI tool, so a site that tells AI agents to keep out is left alone even though
 * our own agent isn't named: a group for a known AI crawler that disallows the whole site, a
 * `__usage_ai-*` group that does, or a `Content-Signal` line with `ai-input=no` all count as the
 * publisher saying no. Pure.
 */

/** The token our agent matches in robots.txt groups. */
export const OBSERVATIONS_AGENT_TOKEN = 'futbolpediabot';
/** The User-Agent the fetcher sends: who we are and where to read more. No personal details. */
export const OBSERVATIONS_USER_AGENT = 'FutbolpediaBot/1.0 (+https://futbolpedia.org)';

/** Crawlers that fetch for AI use. A site disallowing any of them at its root has said no to AI use of its pages. */
export const AI_AGENTS = [
  'gptbot', 'chatgpt-user', 'oai-searchbot', 'google-extended', 'ccbot', 'claudebot', 'claude-web', 'claude-user', 'claude-searchbot',
  'anthropic-ai', 'perplexitybot', 'perplexity-user', 'bytespider', 'applebot-extended', 'meta-externalagent', 'meta-externalfetcher',
  'amazonbot', 'cohere-ai', 'cohere-training-data-crawler', 'diffbot', 'omgili', 'omgilibot', 'mistralai-user', 'deepseekbot', 'ai2bot',
  'facebookbot', 'imagesiftbot', 'youbot', 'timpibot', 'duckassistbot',
];

interface Rule {
  allow: boolean;
  path: string;
}
interface Group {
  agents: string[];
  rules: Rule[];
  crawlDelay: number | null;
}

export interface RobotsPolicy {
  /** Whether our agent may fetch the path (with its query). */
  allows(pathAndQuery: string): boolean;
  /** The site tells AI agents to keep out. */
  aiOptOut: boolean;
  /** Seconds the site asks a crawler to wait between requests, for our group or `*`. */
  crawlDelay: number | null;
}

export function parseRobots(text: string): RobotsPolicy {
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  let contentSignalNo = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (field === 'content-signal' && /\bai-input\s*=\s*no\b/i.test(value)) contentSignalNo = true;
    if (!current) continue;
    if (field === 'allow' || field === 'disallow') {
      // An empty Disallow allows everything; it adds no rule.
      if (value) current.rules.push({ allow: field === 'allow', path: value });
    } else if (field === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelay = n;
    }
  }

  const matchesAgent = (agent: string, token: string) => agent !== '*' && (token.includes(agent) || agent.includes(token));
  const ours = groups.filter((g) => g.agents.some((a) => matchesAgent(a, OBSERVATIONS_AGENT_TOKEN)));
  const chosen = ours.length ? ours : groups.filter((g) => g.agents.includes('*'));
  const rules = chosen.flatMap((g) => g.rules);
  const delays = chosen.map((g) => g.crawlDelay).filter((d): d is number => d !== null);

  const disallowsRoot = (g: Group) => g.rules.some((r) => !r.allow && (r.path === '/' || r.path === '/*')) && !g.rules.some((r) => r.allow && (r.path === '/' || r.path === '/*'));
  const aiOptOut =
    contentSignalNo ||
    groups.some((g) => disallowsRoot(g) && g.agents.some((a) => AI_AGENTS.includes(a) || /^__usage_ai/.test(a)));

  return {
    aiOptOut,
    crawlDelay: delays.length ? Math.max(...delays) : null,
    allows(pathAndQuery: string) {
      let best: Rule | null = null;
      for (const rule of rules) {
        if (!pathMatches(rule.path, pathAndQuery)) continue;
        if (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow && !best.allow)) best = rule;
      }
      return best ? best.allow : true;
    },
  };
}

function pathMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  const decoded = (() => {
    try {
      return decodeURI(path);
    } catch {
      return path;
    }
  })();
  const re = new RegExp(`^${escaped}${anchored ? '$' : ''}`);
  return re.test(path) || re.test(decoded);
}

/** What a robots.txt request's answer means. Anything unreadable keeps us out, as RFC 9309 asks for an unreachable file. */
export function policyFromResponse(res: { status: number; contentType?: string; body?: string } | null): RobotsPolicy | 'disallow_all' {
  if (!res) return 'disallow_all';
  if (res.status === 404 || res.status === 410) return parseRobots('');
  if (res.status !== 200) return 'disallow_all';
  const body = res.body ?? '';
  // A challenge or error page served as robots.txt (HTML) says nothing we can follow.
  if (/html/i.test(res.contentType ?? '') || /^\s*<(!doctype|html)/i.test(body)) return 'disallow_all';
  return parseRobots(body);
}
