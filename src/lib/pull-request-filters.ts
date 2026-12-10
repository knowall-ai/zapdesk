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
  /** One GitHub repository, from its row on the Projects page. */
  repository?: RepositoryFilter;
}

/**
 * A GitHub repository row's pull requests: `owner/repo` exactly, or for
 * `owner/*` every repository of that owner except the ones in `except`, which
 * have rows of their own. Matches what the row counts.
 */
export interface RepositoryFilter {
  repo: string;
  except: string[];
}

/** The repository filter from the URL (`repo`, `except`), or undefined. */
export function parseRepositoryFilter(
  repo: string | null,
  except: string | null
): RepositoryFilter | undefined {
  const name = repo?.trim();
  if (!name) return undefined;
  return {
    repo: name,
    except: (except ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  };
}

function matchesRepository(pr: OpenPullRequest, filter: RepositoryFilter): boolean {
  if (pr.source !== 'github') return false;
  const repo = pr.repository.toLowerCase();
  const wanted = filter.repo.toLowerCase();
  if (!wanted.endsWith('/*')) return repo === wanted;
  if (!repo.startsWith(wanted.slice(0, -1))) return false;
  return !filter.except.some((entry) => entry.toLowerCase() === repo);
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
  if (filters.repository && !matchesRepository(pr, filters.repository)) return false;
  return matchesText(pr, filters.query);
}

/**
 * The pull requests to list. "Needs my attention" puts review requests first,
 * then your own pull requests with changes asked for, then your own
 * approved ones; each group, and every other view, newest first.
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
