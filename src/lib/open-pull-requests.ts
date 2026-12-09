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
  OpenPullRequestsResponse,
  PullRequestAttention,
  User,
} from '@/types';

/** Who is signed in, as far as matching them to a pull request goes. */
export interface Me {
  email?: string | null;
  name?: string | null;
}

/**
 * Whether `person` is the signed-in person: by email address, or by name when
 * the person has no address (a GitHub account nobody linked to DevOps).
 */
export function isMe(person: User, me: Me): boolean {
  const email = me.email?.trim().toLowerCase();
  const personEmail = person.email?.trim().toLowerCase();
  if (email && personEmail) return email === personEmail;
  const name = me.name?.trim().toLowerCase();
  return !!name && !personEmail && person.displayName.trim().toLowerCase() === name;
}

/**
 * Why `pr` needs the signed-in person, if it does.
 *
 * Theirs: a reviewer asked for changes (or, on DevOps, is waiting for them),
 * or it is approved and nobody required has still to approve, so it can be
 * merged. Someone else's: they were asked to review and have not answered.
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
    if (
      !pr.isDraft &&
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

/** Mark each pull request with whether it is the signed-in person's, and why it needs them. */
export function markForMe(pullRequests: OpenPullRequest[], me: Me): OpenPullRequest[] {
  return pullRequests.map((pr) => ({
    ...pr,
    mine: isMe(pr.author, me),
    attention: attentionFor(pr, me),
  }));
}

/**
 * Every open pull request the user can see, from the sources `sources` asks
 * for (the header toggle), newest first. A GitHub failure marks its projects
 * incomplete rather than costing the DevOps ones.
 */
export async function collectOpenPullRequests(
  devopsService: AzureDevOpsService,
  organization: string,
  session: PullRequestSession,
  me: Me,
  sources: string | null
): Promise<OpenPullRequestsResponse> {
  const { includeDevOps, includeGitHub } = sourcesRequested(sources);
  const projects = await devopsService.getProjects();

  const [devops, github] = await Promise.all([
    includeDevOps
      ? devopsService.getOpenPullRequests(projects)
      : { pullRequests: [] as OpenPullRequest[], failedProjects: [] as string[] },
    includeGitHub ? gitHubOpen(devopsService, organization, session, projects) : null,
  ]);

  const pullRequests = markForMe(
    [...devops.pullRequests, ...(github?.pullRequests ?? [])],
    me
  ).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const failedProjects = [
    ...new Set([...devops.failedProjects, ...(github?.failedProjects ?? [])]),
  ];
  return { pullRequests, failedProjects };
}

async function gitHubOpen(
  devopsService: AzureDevOpsService,
  organization: string,
  session: PullRequestSession,
  projects: Awaited<ReturnType<AzureDevOpsService['getProjects']>>
): Promise<{ pullRequests: OpenPullRequest[]; failedProjects: string[] } | null> {
  try {
    const source = await gitHubSourceFor(organization, projects, session.accessToken ?? '');
    if (!source) return null;
    const { devOpsUsers, linkedAccounts } = await gitHubPeopleFor(
      organization,
      source,
      () => devopsService.getOrganizationUsers(),
      session.tenantId
    );
    return await getGitHubOpenPullRequests(projects, source, {
      userMap: source.userMap,
      devOpsUsers,
      linkedAccounts,
    });
  } catch (error) {
    console.error('Error fetching open GitHub pull requests:', error);
    return { pullRequests: [], failedProjects: projects.map((p) => p.name) };
  }
}
