import type {
  SourceFilter,
  OpenPullRequest,
  PullRequestActivity,
  PullRequestActivityKind,
  PullRequestAttention,
} from '@/types';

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
  person?: string;
  authorIds?: string[];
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

function matchesRepository(
  pr: OpenPullRequest | PullRequestActivity,
  filter: RepositoryFilter
): boolean {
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

function matchesText(pr: OpenPullRequest | PullRequestActivity, query: string): boolean {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  const number = /^#?(\d+)$/.exec(text);
  if (number) return pr.id === Number(number[1]);
  return [pr.title, pr.repository, pr.project, pr.author.displayName].some((value) =>
    value.toLowerCase().includes(text)
  );
}

/** Everything but the tab, so the tab counts follow the other filters. */
function matchesFilters(
  pr: OpenPullRequest | PullRequestActivity,
  filters: Omit<PullRequestFilters, 'view'>
): boolean {
  if (filters.project && pr.project.toLowerCase() !== filters.project.toLowerCase()) return false;
  if (
    filters.person &&
    pr.author.displayName.trim().toLowerCase() !== filters.person.trim().toLowerCase() &&
    !filters.authorIds?.includes(pr.author.id)
  )
    return false;
  if (!filters.showDrafts && 'isDraft' in pr && pr.isDraft) return false;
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

export function parseActivity(value: string | null): PullRequestActivityKind | null {
  return value === 'created' || value === 'updated' || value === 'merged' ? value : null;
}

export function filterActivity(
  rows: PullRequestActivity[],
  kind: PullRequestActivityKind,
  filters: Omit<PullRequestFilters, 'view'>
) {
  return rows
    .filter((pr) => pr.activity.includes(kind) && matchesFilters(pr, filters))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface ActivityScope {
  org: string;
  sources: SourceFilter;
  since: string;
  project?: string | null;
  person?: string;
}

export function activityHref(
  scope: ActivityScope,
  rows: PullRequestActivity[],
  kind: PullRequestActivityKind
) {
  const params = new URLSearchParams({
    view: 'all',
    activity: kind,
    org: scope.org,
    sources: scope.sources,
    since: scope.since,
  });
  if (scope.project) params.set('project', scope.project);
  if (scope.person) {
    params.set('person', scope.person);
    // Kanban can also match by email. Retain those authors across display-name differences.
    // An author with no id has nothing to carry over; one missing altogether
    // threw in the Kanban person view, where these links are built (#792).
    const aliases = rows
      .filter((pr) => pr.author?.id && pr.author.displayName !== scope.person)
      .map((pr) => pr.author.id);
    for (const id of new Set(aliases)) params.append('authorId', id);
  }
  return '/pull-requests?' + params.toString();
}
