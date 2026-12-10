/**
 * Open GitHub pull requests, with who is reviewing them, for the Pull requests
 * page. Reads the repositories mapped to the user's projects, with the same
 * credentials as GitHub issues, and shows each author and reviewer as the
 * DevOps person they are.
 *
 * Server-only.
 */

import {
  gitHubUserToPerson,
  isOrgWildcard,
  type GitHubPeople,
  type GitHubUser,
} from '@/lib/github-issues';
import {
  gitHubGet,
  pullRequestTargets,
  repoFromUrl,
  skipForWildcard,
  type GitHubPullRequestSource,
} from '@/lib/github-pr-activity';
import type { DevOpsProject, OpenPullRequest, PullRequestReviewer, User } from '@/types';

const GITHUB_API_URL = 'https://api.github.com';
const PAGE_SIZE = 100;
/** Ceiling on pages of open pull requests read per repository or organisation. */
const MAX_PAGES = 3;
/** Ceiling on pages of one pull request's reviews; beyond it the history is unknown. */
const MAX_REVIEW_PAGES = 3;
/**
 * Ceiling on pull requests whose reviews are read, newest first: one request
 * each, so a repository with hundreds open cannot spend the rate limit.
 */
export const MAX_REVIEWED_PULL_REQUESTS = 100;
const REVIEW_BATCH_SIZE = 8;

/** An open pull request as the pulls and search endpoints describe it. */
export interface GitHubOpenPullRequest {
  number: number;
  title: string;
  html_url: string;
  user: GitHubUser | null;
  created_at: string;
  draft?: boolean;
  /** Pulls endpoint only: people asked to review who have not answered since. */
  requested_reviewers?: GitHubUser[];
  /** Pulls endpoint only. */
  requested_teams?: Array<{ id: number; name: string; slug: string }>;
  /** Search endpoint only: `https://api.github.com/repos/owner/name`. */
  repository_url?: string;
}

export interface GitHubReview {
  user: GitHubUser | null;
  /** APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED or PENDING. */
  state: string;
  submitted_at?: string;
}

/**
 * Where each reviewer stands.
 *
 * A reviewer's latest approval or request for changes counts; a comment does
 * not change it, and a dismissed review clears it. Someone asked to review
 * again is `requested`, whatever they said before: GitHub lists them as
 * requested only until they answer. The author's own reviews are left out.
 */
/**
 * A GitHub account as a person on a pull request. Like `gitHubUserToPerson`,
 * but an account linked on someone's profile keeps that profile's address:
 * the shared mapping may take a same-named DevOps user's, which would let a
 * name decide who counts as "you" for review requests and "Mine".
 */
export function prPerson(user: GitHubUser, people: GitHubPeople): User {
  const person = gitHubUserToPerson(user, people);
  const login = user.login.toLowerCase();
  const linked = people.linkedAccounts?.[login];
  if (!linked || people.userMap[login]) return person;
  return person.email.toLowerCase() === linked.email.toLowerCase()
    ? person
    : { ...person, email: linked.email };
}

export function gitHubReviewers(
  pr: Pick<GitHubOpenPullRequest, 'user' | 'requested_reviewers' | 'requested_teams'>,
  reviews: GitHubReview[],
  people: GitHubPeople
): PullRequestReviewer[] {
  const author = pr.user?.login.toLowerCase();
  const latest = new Map<string, { user: GitHubUser; state: string }>();
  const ordered = [...reviews].sort((a, b) =>
    (a.submitted_at ?? '').localeCompare(b.submitted_at ?? '')
  );
  for (const review of ordered) {
    if (!review.user) continue;
    const key = review.user.login.toLowerCase();
    if (key === author) continue;
    if (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED') {
      latest.set(key, { user: review.user, state: review.state });
    } else if (review.state === 'DISMISSED') {
      latest.delete(key);
    }
  }

  const reviewers = new Map<string, PullRequestReviewer>();
  for (const [key, { user, state }] of latest) {
    reviewers.set(key, {
      person: prPerson(user, people),
      state: state === 'APPROVED' ? 'approved' : 'changes-requested',
    });
  }
  for (const user of pr.requested_reviewers ?? []) {
    reviewers.set(user.login.toLowerCase(), {
      person: prPerson(user, people),
      state: 'requested',
    });
  }

  const teams = (pr.requested_teams ?? []).map(
    (team): PullRequestReviewer => ({
      person: { id: `github-team:${team.id}`, displayName: team.name, email: '' },
      state: 'requested',
      isGroup: true,
    })
  );
  return [...reviewers.values(), ...teams];
}

/** Open pull requests read, and whether there were more than the page ceiling allows. */
interface Listing {
  items: GitHubOpenPullRequest[];
  truncated: boolean;
}

async function openInRepo(repo: string, token: string): Promise<Listing> {
  const items: GitHubOpenPullRequest[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await gitHubGet<GitHubOpenPullRequest[]>(
      `${GITHUB_API_URL}/repos/${repo}/pulls?state=open&sort=created&direction=desc&per_page=${PAGE_SIZE}&page=${page}`,
      token,
      repo
    );
    items.push(...batch);
    if (batch.length < PAGE_SIZE) return { items, truncated: false };
  }
  return { items, truncated: true };
}

/**
 * Every open pull request in an organisation (an `owner/*` mapping), through
 * search. Search leaves out who was asked to review; see `withDetails`.
 */
async function openInOrg(wildcard: string, token: string): Promise<Listing> {
  const query = encodeURIComponent(`org:${wildcard.slice(0, -2)} is:pr is:open`);
  const items: GitHubOpenPullRequest[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await gitHubGet<{ items?: GitHubOpenPullRequest[] }>(
      `${GITHUB_API_URL}/search/issues?q=${query}&sort=created&order=desc&per_page=${PAGE_SIZE}&page=${page}`,
      token,
      wildcard
    );
    const batch = data.items ?? [];
    items.push(...batch);
    if (batch.length < PAGE_SIZE) return { items, truncated: false };
  }
  return { items, truncated: true };
}

interface Found {
  pr: GitHubOpenPullRequest;
  repo: string;
  project: string;
  token: string;
  /** Found through search, which does not say who was asked to review. */
  fromSearch: boolean;
}

export interface GitHubOpenPullRequestOptions {
  /**
   * Read who is reviewing each one (the newest `MAX_REVIEWED_PULL_REQUESTS`).
   * Off for a count, which needs only the listing: reviews cost a request per
   * pull request against the same rate limit as issues.
   */
  withReviews?: boolean;
}

export interface GitHubOpenPullRequests {
  pullRequests: OpenPullRequest[];
  /** Projects with a repository that could not be read. */
  failedProjects: string[];
  /** Projects with a repository holding more open than were read. */
  truncatedProjects: string[];
}

/**
 * Open pull requests in the GitHub repositories mapped to these projects.
 * A pull request whose reviews cannot be read still shows, with the reviewers
 * GitHub listed as requested.
 */
export async function getGitHubOpenPullRequests(
  projects: DevOpsProject[],
  source: GitHubPullRequestSource,
  people: GitHubPeople,
  { withReviews = true }: GitHubOpenPullRequestOptions = {}
): Promise<GitHubOpenPullRequests> {
  const plan = pullRequestTargets(projects, source.projectRepos);
  const tokenFor = (repo: string) => source.credentialFor?.(repo)?.token ?? source.token;
  const settled = await Promise.allSettled(
    plan.targets.map(({ repo }) =>
      isOrgWildcard(repo) ? openInOrg(repo, tokenFor(repo)) : openInRepo(repo, tokenFor(repo))
    )
  );

  const found: Found[] = [];
  const failedProjects = new Set<string>();
  const truncatedProjects = new Set<string>();
  settled.forEach((result, index) => {
    const { repo, project } = plan.targets[index];
    if (result.status === 'rejected') {
      console.error(`[GitHub] Failed to read open pull requests from ${repo}:`, result.reason);
      failedProjects.add(project);
      return;
    }
    if (result.value.truncated) truncatedProjects.add(project);
    const wholeOrg = isOrgWildcard(repo);
    for (const pr of result.value.items) {
      const prRepo = wholeOrg ? repoFromUrl(pr.repository_url) : repo;
      if (!prRepo || !pr.user) continue;
      if (wholeOrg && skipForWildcard(prRepo, plan)) continue;
      // The credential that listed it can read its reviews.
      found.push({ pr, repo: prRepo, project, token: tokenFor(repo), fromSearch: wholeOrg });
    }
  });

  // Only those whose reviews were read get an entry, so a missing one means
  // unknown: past the newest read, or the read failed.
  const reviews = new Map<Found, GitHubReview[]>();
  /** Read, but with more reviews than were read: the latest may be missing. */
  const partial = new Set<Found>();
  if (withReviews) await readReviews(found, reviews, partial);

  const pullRequests = found.map(
    (item): OpenPullRequest => ({
      id: item.pr.number,
      title: item.pr.title,
      project: item.project,
      repository: item.repo,
      url: item.pr.html_url,
      source: 'github',
      author: prPerson(item.pr.user as GitHubUser, people),
      createdAt: item.pr.created_at,
      isDraft: item.pr.draft === true,
      reviewers: withReviews ? gitHubReviewers(item.pr, reviews.get(item) ?? [], people) : [],
      ...(withReviews && (!reviews.has(item) || partial.has(item)) ? { reviewsUnknown: true } : {}),
      mine: false,
    })
  );
  return {
    pullRequests,
    failedProjects: [...failedProjects],
    truncatedProjects: [...truncatedProjects],
  };
}

/**
 * Read the reviews of the newest open pull requests, a few at a time. One
 * found through search is read whole first, since search leaves out who was
 * asked to review; its `pr` is replaced with the full one.
 */
async function readReviews(
  found: Found[],
  reviews: Map<Found, GitHubReview[]>,
  partial: Set<Found>
): Promise<void> {
  const newest = [...found]
    .sort((a, b) => b.pr.created_at.localeCompare(a.pr.created_at))
    .slice(0, MAX_REVIEWED_PULL_REQUESTS);
  for (let i = 0; i < newest.length; i += REVIEW_BATCH_SIZE) {
    await Promise.all(
      newest.slice(i, i + REVIEW_BATCH_SIZE).map(async (item) => {
        const scope = `${item.repo}#${item.pr.number}`;
        const path = `${GITHUB_API_URL}/repos/${item.repo}/pulls/${item.pr.number}`;
        try {
          if (item.fromSearch) {
            item.pr = {
              ...item.pr,
              ...(await gitHubGet<GitHubOpenPullRequest>(path, item.token, scope)),
            };
          }
          // Oldest first, so the deciding review can be on a later page.
          const read: GitHubReview[] = [];
          let complete = false;
          for (let page = 1; page <= MAX_REVIEW_PAGES; page++) {
            const batch = await gitHubGet<GitHubReview[]>(
              `${path}/reviews?per_page=${PAGE_SIZE}&page=${page}`,
              item.token,
              scope
            );
            read.push(...batch);
            if (batch.length < PAGE_SIZE) {
              complete = true;
              break;
            }
          }
          reviews.set(item, read);
          if (!complete) partial.add(item);
        } catch (error) {
          console.error(`[GitHub] Failed to read reviews of ${scope}:`, error);
        }
      })
    );
  }
}
