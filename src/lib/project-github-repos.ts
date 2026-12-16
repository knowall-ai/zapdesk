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
  timeoutMs = PROJECT_REPOS_TIMEOUT_MS,
  outer?: AbortSignal
): Promise<ProjectGitHubReposResponse> {
  return withDeadline(
    (signal) => find(devopsService, organization, accessToken, signal),
    timeoutMs,
    outer
  );
}

/**
 * What `work` gives, or `ProjectReposTimeoutError` once `timeoutMs` has
 * passed. At the deadline `signal` is aborted, so reads that take it are
 * cancelled; `work` should also check it before starting each next step.
 */
export async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  outer?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: () => void = () => {};
  // Ends at its own deadline or an outer one, whichever comes first.
  const deadline = new Promise<never>((_, reject) => {
    stop = () => {
      controller.abort();
      reject(new ProjectReposTimeoutError());
    };
    timer = setTimeout(stop, timeoutMs);
  });
  if (outer?.aborted) stop();
  else outer?.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', stop);
  }
}

/** Stop before the next step once the deadline has passed. */
export function stopIfPast(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ProjectReposTimeoutError();
}

async function find(
  devopsService: AzureDevOpsService,
  organization: string,
  accessToken: string,
  signal?: AbortSignal
): Promise<ProjectGitHubReposResponse> {
  stopIfPast(signal);
  const projects = await devopsService.getProjects();
  stopIfPast(signal);
  const source = await gitHubSourceFor(organization, projects, accessToken);
  if (!source) return { repos: [], failed: [] };
  return { repos: projectRepos(projects, source.projectRepos), failed: source.failed };
}
