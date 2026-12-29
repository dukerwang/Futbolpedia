export interface NavOrigin {
  label: string;
  threadTopic?: string;
  canHistoryBack?: boolean;
}

export interface HistoryTransitionInput {
  currentUrl: string;
  targetUrl: string;
  replace?: boolean;
  currentOrigin: NavOrigin | null;
  leavingViewOrigin: NavOrigin;
}

export interface HistoryTransition {
  method: 'push' | 'replace';
  origin: NavOrigin | null;
}

/**
 * Keeps the 1-step-back invariant between `history.state` and the visible "Back to ..." button:
 * - Replacing the current entry (edition switch, player swap, redirect, or same URL) preserves
 *   the existing origin so one `history.back()` still lands on the page the button names.
 * - Pushing a new entry records the view we are leaving as the origin of the new entry.
 */
export function resolveHistoryTransition(input: HistoryTransitionInput): HistoryTransition {
  const shouldReplace = Boolean(input.replace || input.currentUrl === input.targetUrl);
  return {
    method: shouldReplace ? 'replace' : 'push',
    origin: shouldReplace ? input.currentOrigin : input.leavingViewOrigin,
  };
}
