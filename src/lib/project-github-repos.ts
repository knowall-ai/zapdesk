/**
 * The GitHub repositories mapped to each Azure DevOps project, for the rows
 * the Projects page shows under each project.
 *
 * Server-only.
 */

import type { AzureDevOpsService } from '@/lib/devops';
import { gitHubSourceFor } from '@/lib/github-source';
import { isOrgWildcard } from '@/lib/github-issues';
import { pullRequestTargets } from '@/lib/github-pr-activity';
import type { DevOpsProject, ProjectGitHubRepo, ProjectGitHubReposResponse } from '@/types';

/**
 * Each repository mapped to one of `projects`, under the project its pull
 * requests are counted under: a repository mapped to more than one project
 * shows once, under the first, as it does on the Pull requests page. Only the
 * projects passed in are looked at, so a user never sees another project's.
 */
export function projectRepos(
  projects: DevOpsProject[],
  mapping: Record<string, string[]>
): ProjectGitHubRepo[] {
  return pullRequestTargets(projects, mapping).targets.map(({ repo, project }) => {
    const wholeOrg = isOrgWildcard(repo);
    const owner = repo.split('/')[0];
    return {
      project,
      repo,
      wholeOrg,
      url: `https://github.com/${encodeURIComponent(owner)}${
        wholeOrg ? '' : `/${encodeURIComponent(repo.split('/')[1] ?? '')}`
      }`,
    };
  });
}

/** How long finding the repositories may take before the request gives up. */
export const PROJECT_REPOS_TIMEOUT_MS = 30_000;

/** Thrown when the repositories could not be found in time. */
export class ProjectReposTimeoutError extends Error {
  constructor() {
    super('Timed out finding the GitHub repositories');
  }
}

/**
 * The repositories of every project the user can see, or none when GitHub is
 * not set up. Gives up with `ProjectReposTimeoutError` after `timeoutMs`, so
 * a stalled Azure DevOps or GitHub read cannot hold the request open.
 */
export async function getProjectGitHubRepos(
  devopsService: AzureDevOpsService,
  organization: string,
  accessToken: string,
  timeoutMs = PROJECT_REPOS_TIMEOUT_MS
): Promise<ProjectGitHubReposResponse> {
  return withDeadline(find(devopsService, organization, accessToken), timeoutMs);
}

/**
 * `work`, or `ProjectReposTimeoutError` once `timeoutMs` has passed. A read
 * that takes no signal cannot be cancelled, so it is abandoned instead.
 */
export async function withDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProjectReposTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function find(
  devopsService: AzureDevOpsService,
  organization: string,
  accessToken: string
): Promise<ProjectGitHubReposResponse> {
  const projects = await devopsService.getProjects();
  const source = await gitHubSourceFor(organization, projects, accessToken);
  if (!source) return { repos: [], failed: [] };
  return { repos: projectRepos(projects, source.projectRepos), failed: source.failed };
}
