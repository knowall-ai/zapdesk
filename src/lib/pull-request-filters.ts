import type { OpenPullRequest, PullRequestAttention } from '@/types';

/** The Pull requests page's tabs. */
export type PullRequestView = 'attention' | 'mine' | 'all';
export const PULL_REQUEST_VIEWS: readonly PullRequestView[] = ['attention', 'mine', 'all'];

export function parsePullRequestView(value: string | null): PullRequestView {
  return PULL_REQUEST_VIEWS.includes(value as PullRequestView)
    ? (value as PullRequestView)
    : 'attention';
}

export interface PullRequestFilters {
  view: PullRequestView;
  /** A project name, or empty for every project. */
  project: string;
  /** Free text: title, repository, author or `#number`. */
  query: string;
  showDrafts: boolean;
}

/** Most pressing first: someone is waiting on you to review before your own work. */
const ATTENTION_ORDER: Record<PullRequestAttention, number> = {
  review: 0,
  'changes-requested': 1,
  approved: 2,
};

function inView(pr: OpenPullRequest, view: PullRequestView): boolean {
  if (view === 'attention') return pr.attention !== undefined;
  if (view === 'mine') return pr.mine;
  return true;
}

function matchesText(pr: OpenPullRequest, query: string): boolean {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  const number = /^#?(\d+)$/.exec(text);
  if (number) return pr.id === Number(number[1]);
  return [pr.title, pr.repository, pr.project, pr.author.displayName].some((value) =>
    value.toLowerCase().includes(text)
  );
}

/** Everything but the tab, so the tab counts follow the other filters. */
function matchesFilters(pr: OpenPullRequest, filters: Omit<PullRequestFilters, 'view'>): boolean {
  if (filters.project && pr.project.toLowerCase() !== filters.project.toLowerCase()) return false;
  if (!filters.showDrafts && pr.isDraft) return false;
  return matchesText(pr, filters.query);
}

/**
 * The pull requests to list. "Needs my attention" puts review requests first,
 * then your own pull requests with changes asked for, then those ready to
 * merge; each group, and every other view, newest first.
 */
export function filterPullRequests(
  pullRequests: OpenPullRequest[],
  filters: PullRequestFilters
): OpenPullRequest[] {
  const shown = pullRequests.filter(
    (pr) => inView(pr, filters.view) && matchesFilters(pr, filters)
  );
  return shown.sort((a, b) => {
    if (filters.view === 'attention') {
      const order = ATTENTION_ORDER[a.attention!] - ATTENTION_ORDER[b.attention!];
      if (order !== 0) return order;
    }
    return b.createdAt.localeCompare(a.createdAt);
  });
}

/** How many each tab would list with the other filters as they are. */
export function countPullRequestViews(
  pullRequests: OpenPullRequest[],
  filters: Omit<PullRequestFilters, 'view'>
): Record<PullRequestView, number> {
  const matching = pullRequests.filter((pr) => matchesFilters(pr, filters));
  return {
    attention: matching.filter((pr) => inView(pr, 'attention')).length,
    mine: matching.filter((pr) => inView(pr, 'mine')).length,
    all: matching.length,
  };
}

/** Open pull requests per project, by lower-cased project name, for the Projects page. */
export function openPullRequestCounts(pullRequests: OpenPullRequest[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const pr of pullRequests) {
    const key = pr.project.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
