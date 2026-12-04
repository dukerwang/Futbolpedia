/**
 * Test helpers for the blind comparison step (services/peerComparison.ts). Tests state what each
 * comparison should find from the rated player's side, keyed by peer name; these helpers recognise
 * the step's call in a faked Gemini request and answer it in the step's own shape: one answer per
 * pair naming the better card's shuffled label.
 */

export type PlannedJudgment = { judgment: 'better' | 'level' | 'not_as_good' | string; reason: string };

/** Words only the comparison call's prompt holds. */
export const isBlindComparisonPrompt = (text: string): boolean => text.includes('<pairs>') && text.includes('which was the better footballer');

/** Undoes the escaping a prompt picks up when a request body is stringified. */
const unescape = (text: string): string => text.replace(/\\n/g, '\n').replace(/\\"/g, '"');

/** The cards by label and the pairs in a comparison prompt (the first `<pairs>` block). */
export function readBlindPrompt(raw: string): { names: Map<string, string>; pairs: Array<[string, string]> } {
  const text = unescape(raw);
  const names = new Map([...text.matchAll(/\[(C\d+)\] ([^|]+?) \|/g)].map((m) => [m[1], m[2].trim()]));
  const block = text.slice(text.indexOf('<pairs>'), text.indexOf('</pairs>'));
  const pairs = [...block.matchAll(/Pair \d+: (C\d+) or (C\d+)/g)].map((m) => [m[1], m[2]] as [string, string]);
  return { names, pairs };
}

/**
 * The comparison call's answer for a plan keyed by peer name. In each pair the peer is the card the
 * plan names (or, with `subject`, the card that isn't him); a peer the plan leaves out takes
 * `otherwise`, or is left unanswered.
 */
export function blindReply(
  prompt: string,
  plan: Record<string, PlannedJudgment>,
  options: { subject?: string; otherwise?: PlannedJudgment } = {},
): { pairs: Array<{ pair: string; better: string; reason: string }> } {
  const { names, pairs } = readBlindPrompt(prompt);
  const out: Array<{ pair: string; better: string; reason: string }> = [];
  pairs.forEach(([a, b], i) => {
    const nameA = names.get(a) ?? '';
    const nameB = names.get(b) ?? '';
    const peerIsA = options.subject ? nameA !== options.subject : nameA in plan && !(nameB in plan);
    const [peer, subject] = peerIsA ? [a, b] : [b, a];
    const entry = plan[names.get(peer) ?? ''] ?? options.otherwise;
    if (!entry) return;
    const better = entry.judgment === 'better' ? subject : entry.judgment === 'not_as_good' ? peer : 'level';
    out.push({ pair: `Pair ${i + 1}`, better, reason: entry.reason });
  });
  return { pairs: out };
}
