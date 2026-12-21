/**
 * Open pull requests from Azure DevOps and GitHub, marked with what needs the
 * signed-in person, for the Pull requests page and the Projects counts.
 *
 * Server-only.
 */

import type { AzureDevOpsService } from '@/lib/devops';
import { gitHubSourceFor } from '@/lib/github-source';
import { gitHubPeopleFor } from '@/lib/github-people';
import { getGitHubOpenPullRequests } from '@/lib/github-open-pull-requests';
import { sourcesRequested, type PullRequestSession } from '@/lib/pr-activity-sources';
import type {
  OpenPullRequest,
  OpenPullRequestCountsResponse,
  OpenPullRequestsResponse,
  PullRequestAttention,
  User,
} from '@/types';

/** Who is signed in, as far as matching them to a pull request goes. */
export interface Me {
  email?: string | null;
}

/**
 * Whether `person` is the signed-in person, by email address only. A GitHub
 * account nobody linked to a DevOps person has no address, so it is never
 * you: a name alone could be someone else's.
 */
export function isMe(person: User, me: Me): boolean {
  const email = me.email?.trim().toLowerCase();
  const personEmail = person.email?.trim().toLowerCase();
  return !!email && !!personEmail && email === personEmail;
}

/**
 * Why `pr` needs the signed-in person, if it does.
 *
 * Theirs: a reviewer asked for changes (or, on DevOps, is waiting for them),
 * or it is approved and nobody required has still to approve. That is what
 * ZapDesk sees, not a promise the merge is allowed: GitHub branch rules and
 * Azure DevOps policies are not read. Someone else's: they were asked to review and have not answered.
 * A draft is not ready for review, so it only needs its author when a
 * reviewer asked for changes.
 */
export function attentionFor(pr: OpenPullRequest, me: Me): PullRequestAttention | undefined {
  if (isMe(pr.author, me)) {
    if (pr.reviewers.some((r) => r.state === 'changes-requested' || r.state === 'waiting')) {
      return 'changes-requested';
    }
    const approved = (state: string) =>
      state === 'approved' || state === 'approved-with-suggestions';
    // An approval read from part of the history may have been overturned later.
    if (
      !pr.isDraft &&
      !pr.reviewsUnknown &&
      pr.reviewers.some((r) => approved(r.state)) &&
      !pr.reviewers.some((r) => r.required && !approved(r.state))
    ) {
      return 'approved';
    }
    return undefined;
  }
  if (pr.isDraft) return undefined;
  return pr.reviewers.some((r) => r.state === 'requested' && !r.isGroup && isMe(r.person, me))
    ? 'review'
    : undefined;
}

/** A person as the browser needs them: matching on email is done here, on the server. */
const shown = (person: User): User => ({ ...person, email: '' });

/**
 * Mark each pull request with whether it is the signed-in person's, and why
 * it needs them, then drop every email address: the page shows names only.
 */
export function markForMe(pullRequests: OpenPullRequest[], me: Me): OpenPullRequest[] {
  return pullRequests.map((pr) => ({
    ...pr,
    author: shown(pr.author),
    reviewers: pr.reviewers.map((reviewer) => ({ ...reviewer, person: shown(reviewer.person) })),
    mine: isMe(pr.author, me),
    attention: attentionFor(pr, me),
  }));
}

interface Collected {
  pullRequests: OpenPullRequest[];
  failedProjects: string[];
  truncatedProjects: string[];
}

const NONE: Collected = { pullRequests: [], failedProjects: [], truncatedProjects: [] };

/**
 * Every open pull request the user can see, from the sources `sources` asks
 * for (the header toggle), newest first, with reviewers. A GitHub failure
 * marks its projects incomplete rather than costing the DevOps ones.
 */
export async function collectOpenPullRequests(
  devopsService: AzureDevOpsService,
  organization: string,
  session: PullRequestSession,
  me: Me,
  sources: string | null
): Promise<OpenPullRequestsResponse> {
  const collected = await collect(devopsService, organization, session, sources, true);
  return {
    ...collected,
    pullRequests: markForMe(collected.pullRequests, me).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    ),
  };
}

/**
 * Open pull requests per project, for the Projects page. Only the listings
 * are read: no reviews and no people, so a visit to Projects costs one GitHub
 * request per repository rather than one per pull request.
 */
export async function countOpenPullRequests(
  devopsService: AzureDevOpsService,
  organization: string,
  session: PullRequestSession,
  sources: string | null
): Promise<OpenPullRequestCountsResponse> {
  const { pullRequests, failedProjects, truncatedProjects } = await collect(
    devopsService,
    organization,
    session,
    sources,
    false
  );
  // A Map, not an object: a project called "constructor" must count from 0.
  const counts = new Map<string, number>();
  const repoCounts = new Map<string, number>();
  for (const pr of pullRequests) {
    counts.set(pr.project, (counts.get(pr.project) ?? 0) + 1);
    if (pr.source !== 'github') continue;
    const key = repoCountKey(pr.project, pr.repository);
    repoCounts.set(key, (repoCounts.get(key) ?? 0) + 1);
  }
  return {
    counts: Object.fromEntries(counts),
    repoCounts: Object.fromEntries(repoCounts),
    failedProjects,
    truncatedProjects,
  };
}

/** How a GitHub repository's count is keyed: `project/owner/repo`, lower-cased. */
export function repoCountKey(project: string, repo: string): string {
  return `${project}/${repo}`.toLowerCase();
}

async function collect(
  devopsService: AzureDevOpsService,
  organization: string,
  session: PullRequestSession,
  sources: string | null,
  withReviews: boolean
): Promise<Collected> {
  const { includeDevOps, includeGitHub } = sourcesRequested(sources);
  const projects = await devopsService.getProjects();

  const [devops, github] = await Promise.all([
    includeDevOps ? devopsService.getOpenPullRequests(projects) : NONE,
    includeGitHub ? gitHubOpen(devopsService, organization, session, projects, withReviews) : NONE,
  ]);

  const unique = (lists: string[][]) => [...new Set(lists.flat())];
  return {
    pullRequests: [...devops.pullRequests, ...github.pullRequests],
    failedProjects: unique([devops.failedProjects, github.failedProjects]),
    truncatedProjects: unique([devops.truncatedProjects, github.truncatedProjects]),
  };
}

async function gitHubOpen(
  devopsService: AzureDevOpsService,
  organization: string,
  session: PullRequestSession,
  projects: Awaited<ReturnType<AzureDevOpsService['getProjects']>>,
  withReviews: boolean
): Promise<Collected> {
  try {
    const source = await gitHubSourceFor(organization, projects, session.accessToken ?? '');
    if (!source) return NONE;
    // A count shows no people, so it skips reading who is who.
    const people = withReviews
      ? await gitHubPeopleFor(
          organization,
          source,
          () => devopsService.getOrganizationUsers(),
          session.tenantId
        )
      : {};
    const found = await getGitHubOpenPullRequests(
      projects,
      source,
      { userMap: source.userMap, ...people },
      { withReviews }
    );
    // A connection that could not be read at all lists no repositories, so
    // nothing above would notice its projects are missing.
    return { ...found, failedProjects: [...source.failed, ...found.failedProjects] };
  } catch (error) {
    console.error('Error fetching open GitHub pull requests:', error);
    return { ...NONE, failedProjects: projects.map((p) => p.name) };
  }
}
