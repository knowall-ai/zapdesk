/**
 * The warning shown when some GitHub issues could not be loaded (#735).
 *
 * Most failures are GitHub being slow or unreachable, and pass on their own.
 * A ZapDesk GitHub App that was uninstalled or suspended on GitHub does not:
 * every Tickets and Kanban load fails the same way until someone acts, so for
 * those the warning says what happened and what to do, instead of a bare
 * "Could not load GitHub issues from owner/*".
 *
 * Kept apart from `github-app` so the client pages can use it without pulling
 * in the server-side App code.
 */

import type { GitHubAppProblem } from '@/types';

/** `contoso/*` reads better as `contoso` in a sentence about the account. */
function accountName(name: string): string {
  return name.endsWith('/*') ? name.slice(0, -2) : name;
}

function list(names: string[]): string {
  return names.map(accountName).join(', ');
}

/** The message for the failed reads, or null when nothing failed. */
export function gitHubLoadWarning(
  failedRepos: readonly string[],
  problems: readonly GitHubAppProblem[] = []
): string | null {
  if (failedRepos.length === 0) return null;
  const reasonFor = new Map(problems.map((p) => [p.name.toLowerCase(), p.reason]));
  const removed: string[] = [];
  const suspended: string[] = [];
  const other: string[] = [];
  for (const name of failedRepos) {
    const reason = reasonFor.get(name.toLowerCase());
    if (reason === 'removed') removed.push(name);
    else if (reason === 'suspended') suspended.push(name);
    else other.push(name);
  }

  const parts: string[] = [];
  if (removed.length > 0) {
    parts.push(
      `The ZapDesk GitHub App is no longer installed on ${list(removed)}, so those issues are not shown. ` +
        'Install it again on GitHub, or remove it from ZapDesk on the GitHub page.'
    );
  }
  if (suspended.length > 0) {
    parts.push(
      `The ZapDesk GitHub App is suspended on ${list(suspended)}, so those issues are not shown. ` +
        'An owner of the account can unsuspend it in its GitHub settings.'
    );
  }
  if (other.length > 0) {
    parts.push(`Could not load GitHub issues from ${other.join(', ')}. Try again in a moment.`);
  }
  return parts.join(' ');
}
