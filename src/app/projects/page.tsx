'use client';

import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { loginHref } from '@/lib/login-redirect';
import { Fragment, useEffect, useState } from 'react';
import { MainLayout } from '@/components/layout';
import { LoadingSpinner, SourceMark } from '@/components/common';
import { ExternalLink, AlertTriangle } from 'lucide-react';
import Link from 'next/link';
import { format } from 'date-fns';
import type { Organization, SLALevel } from '@/types';
import { useOrganization } from '@/components/providers/OrganizationProvider';
import { useSourceFilter } from '@/components/providers/SourceProvider';
import FailedProjectsNotice from '@/components/common/FailedProjectsNotice';
import type {
  OpenPullRequestCountsResponse,
  ProjectGitHubRepo,
  ProjectGitHubReposResponse,
} from '@/types';

/** How long the pull request counts may take before they show as unreadable. */
const PR_COUNTS_TIMEOUT_MS = 60_000;

/** How long the GitHub repositories may take before the page says they could not load. */
const REPOS_TIMEOUT_MS = 60_000;

interface ProjectWithSLA extends Organization {
  sla?: SLALevel;
  processTemplate?: string;
  isTemplateSupported?: boolean;
  epicCount?: number;
}

/** All Azure DevOps projects in the selected organisation. */
export default function ProjectsPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const { selectedOrganization } = useOrganization();
  const [projects, setProjects] = useState<ProjectWithSLA[]>([]);
  const [loading, setLoading] = useState(true);
  const { sourceFilter, sourceReady } = useSourceFilter();
  /** Open pull request counts, for the organisation and sources in `key`; `error` when unreadable. */
  const [prResult, setPrResult] = useState<{
    key: string;
    data?: OpenPullRequestCountsResponse;
  } | null>(null);
  const prKey = `${selectedOrganization?.accountName ?? ''}|${sourceFilter}`;
  const prCounts = prResult?.key === prKey ? pullRequestCounts(prResult.data) : null;
  // Failures that are not one project (a GitHub connection, `owner/*`) can
  // be missing from any count, so they are said once above the table.
  const prUnplaced = (prCounts?.failed ?? []).filter(
    (name) => !projects.some((project) => project.name.toLowerCase() === name.toLowerCase())
  );
  /** The GitHub repositories under each project, for the organisation in `key`; no `data` when unreadable. */
  const [repoResult, setRepoResult] = useState<{
    key: string;
    data?: ProjectGitHubReposResponse;
  } | null>(null);
  // With the header toggle on DevOps only, GitHub repositories are not shown.
  const showRepos = sourceFilter !== 'devops';
  const repoCurrent =
    showRepos && repoResult?.key === (selectedOrganization?.accountName ?? '') ? repoResult : null;
  const repoData = repoCurrent?.data ?? null;
  const reposFailed = repoCurrent !== null && !repoCurrent.data;
  const reposByProject = groupRepos(repoData?.repos ?? []);
  const repoCount = repoData?.repos.length ?? 0;

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push(loginHref());
    }
  }, [status, router]);

  useEffect(() => {
    if (!session?.hasDevOpsToken || !selectedOrganization) return;

    const fetchProjects = async () => {
      try {
        const headers: HeadersInit = {};
        if (selectedOrganization?.accountName) {
          headers['x-devops-org'] = selectedOrganization.accountName;
        }
        const response = await fetch('/api/devops/projects', { headers });
        if (response.ok) {
          const data = await response.json();
          setProjects(
            (data.projects || [])
              .map((p: ProjectWithSLA & { createdAt: string; updatedAt: string }) => ({
                ...p,
                createdAt: new Date(p.createdAt),
                updatedAt: new Date(p.updatedAt),
              }))
              .sort((a: ProjectWithSLA, b: ProjectWithSLA) => a.name.localeCompare(b.name))
          );
        }
      } catch (error) {
        console.error('Failed to fetch projects:', error);
      } finally {
        setLoading(false);
      }
    };

    fetchProjects();
    // Use session?.hasDevOpsToken instead of session to avoid refetch on tab focus
  }, [session?.hasDevOpsToken, session?.user?.id, selectedOrganization]);

  // GitHub repositories load on their own too, and only when GitHub is shown.
  useEffect(() => {
    if (!session?.hasDevOpsToken || !selectedOrganization || !sourceReady || !showRepos) return;
    const controller = new AbortController();
    const key = selectedOrganization.accountName;
    // A backstop, so a stalled request ends in a notice rather than no rows.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REPOS_TIMEOUT_MS);
    fetch('/api/github/project-repos', {
      headers: { 'x-devops-org': key },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`GitHub repositories: ${response.status}`);
        setRepoResult({ key, data: (await response.json()) as ProjectGitHubReposResponse });
      })
      .catch((error: unknown) => {
        // Aborted because the selection changed: a newer request answers.
        if (controller.signal.aborted && !timedOut) return;
        // The projects still show: only their GitHub rows are missing, and the page says so.
        console.error('Failed to fetch GitHub repositories:', error);
        setRepoResult({ key });
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [session?.hasDevOpsToken, selectedOrganization, sourceReady, showRepos]);

  // Pull requests load on their own: they are slower than the project list,
  // which should not wait for them.
  useEffect(() => {
    if (!session?.hasDevOpsToken || !selectedOrganization || !sourceReady) return;
    const controller = new AbortController();
    const key = `${selectedOrganization.accountName}|${sourceFilter}`;
    // A backstop, so the cells cannot say "…" for ever: a timeout shows "?".
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, PR_COUNTS_TIMEOUT_MS);
    const sources = sourceFilter === 'both' ? '' : `&sources=${sourceFilter}`;
    fetch(`/api/devops/pull-requests?counts=1${sources}`, {
      headers: { 'x-devops-org': selectedOrganization.accountName },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Pull requests: ${response.status}`);
        setPrResult({ key, data: (await response.json()) as OpenPullRequestCountsResponse });
      })
      .catch((error: unknown) => {
        // Aborted because the selection changed: a newer request answers.
        if (controller.signal.aborted && !timedOut) return;
        console.error('Failed to fetch pull request counts:', error);
        setPrResult({ key });
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [session?.hasDevOpsToken, selectedOrganization, sourceFilter, sourceReady]);

  if (status === 'loading') {
    return (
      <MainLayout>
        <div className="flex h-full items-center justify-center">
          <LoadingSpinner size="lg" />
        </div>
      </MainLayout>
    );
  }

  if (!session) {
    return null;
  }

  return (
    <MainLayout>
      <div className="p-6">
        {/* Header */}
        <div className="mb-6">
          <h1 className="mb-2 text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
            Projects
          </h1>
          <p style={{ color: 'var(--text-secondary)' }}>Browse and manage your projects.</p>
          {selectedOrganization && (
            <a
              href={`https://dev.azure.com/${encodeURIComponent(selectedOrganization.accountName)}/`}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1 flex items-center gap-1 text-sm"
              style={{ color: 'var(--color-brand)' }}
            >
              See all projects in Azure DevOps <ExternalLink size={12} />
            </a>
          )}
        </div>

        <FailedProjectsNotice
          projects={prUnplaced}
          subject="Pull request counts"
          what="pull requests"
          className="mb-4"
        />
        <FailedProjectsNotice
          projects={showRepos ? repoData?.failed : undefined}
          subject="The GitHub repositories listed"
          what="repositories"
          className="mb-4"
        />
        {reposFailed && (
          <p
            role="status"
            className="mb-4 flex items-start gap-2 rounded-md px-3 py-2 text-sm"
            style={{ color: 'var(--warning)', backgroundColor: 'rgba(234, 179, 8, 0.1)' }}
          >
            <AlertTriangle size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              Could not load the GitHub repositories, so they are not listed. Try again in a moment.
            </span>
          </p>
        )}

        {/* Count */}
        <p className="mb-4 text-sm" style={{ color: 'var(--text-muted)' }}>
          {projects.length} project{projects.length !== 1 ? 's' : ''}
          {repoCount > 0 &&
            `, with ${repoCount} GitHub ${repoCount === 1 ? 'repository' : 'repositories'}`}
        </p>

        {/* Table */}
        <div className="card overflow-hidden">
          <table className="w-full">
            <thead className="table-header">
              <tr>
                <th
                  className="px-4 py-3 text-left text-xs font-medium uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Name
                </th>
                <th
                  className="hidden px-4 py-3 text-left text-xs font-medium uppercase md:table-cell"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Domain
                </th>
                <th
                  className="hidden px-4 py-3 text-left text-xs font-medium uppercase sm:table-cell"
                  style={{ color: 'var(--text-muted)' }}
                >
                  SLA
                </th>
                <th
                  className="hidden px-4 py-3 text-left text-xs font-medium uppercase lg:table-cell"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Process Template
                </th>
                <th
                  className="px-4 py-3 text-center text-xs font-medium uppercase"
                  style={{ color: 'var(--text-muted)' }}
                  title="Open pull requests in Azure DevOps and GitHub"
                >
                  PRs
                </th>
                <th
                  className="px-4 py-3 text-center text-xs font-medium uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Epics
                </th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Last updated
                </th>
                <th
                  className="w-16 px-4 py-3 text-center text-xs font-medium uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Open
                </th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={8} className="px-4 py-12">
                    <LoadingSpinner size="lg" message="Loading projects..." />
                  </td>
                </tr>
              ) : projects.length === 0 ? (
                <tr>
                  <td
                    colSpan={8}
                    className="px-4 py-8 text-center"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    No projects found
                  </td>
                </tr>
              ) : (
                projects.map((project) => (
                  <Fragment key={project.id}>
                    <tr className="table-row">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <SourceMark source="devops" />
                          <Link
                            href={`/projects/${project.id}`}
                            className="font-medium hover:underline"
                            style={{ color: 'var(--color-brand)' }}
                          >
                            {project.name}
                          </Link>
                        </div>
                      </td>
                      <td
                        className="hidden px-4 py-3 text-sm md:table-cell"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {project.domain || '-'}
                      </td>
                      <td className="hidden px-4 py-3 sm:table-cell">
                        {project.sla ? (
                          <span
                            className="rounded px-2 py-0.5 text-xs font-medium"
                            style={{
                              backgroundColor:
                                project.sla === 'Gold'
                                  ? 'rgba(234, 179, 8, 0.2)'
                                  : project.sla === 'Silver'
                                    ? 'rgba(156, 163, 175, 0.2)'
                                    : 'rgba(180, 83, 9, 0.2)',
                              color:
                                project.sla === 'Gold'
                                  ? '#eab308'
                                  : project.sla === 'Silver'
                                    ? '#9ca3af'
                                    : '#b45309',
                            }}
                          >
                            {project.sla}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>-</span>
                        )}
                      </td>
                      <td className="hidden px-4 py-3 lg:table-cell">
                        {project.processTemplate ? (
                          <div className="flex items-center gap-1.5">
                            <span
                              className="text-sm"
                              style={{
                                color: project.isTemplateSupported
                                  ? 'var(--text-secondary)'
                                  : 'var(--text-muted)',
                              }}
                            >
                              {project.processTemplate}
                            </span>
                            {!project.isTemplateSupported && (
                              <span title="Template not yet supported">
                                <AlertTriangle size={14} className="text-yellow-500" />
                              </span>
                            )}
                          </div>
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>-</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <PullRequestCount name={project.name} counts={prCounts} />
                      </td>
                      <td className="px-4 py-3 text-center">
                        {project.epicCount !== undefined && project.epicCount > 0 ? (
                          <Link
                            href={`/projects/${project.id}/epics`}
                            className="badge-brand inline-flex h-6 min-w-6 items-center justify-center rounded-full px-2 text-sm font-medium transition-colors hover:opacity-80"
                          >
                            {project.epicCount}
                          </Link>
                        ) : (
                          <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                            0
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-sm" style={{ color: 'var(--text-secondary)' }}>
                        {project.updatedAt && !isNaN(project.updatedAt.getTime())
                          ? format(project.updatedAt, 'dd MMM yyyy')
                          : '-'}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <a
                          href={`https://dev.azure.com/${project.devOpsOrg}/${encodeURIComponent(project.devOpsProject)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center justify-center rounded p-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                          style={{ color: 'var(--text-muted)' }}
                          title={`Open ${project.devOpsProject} in Azure DevOps`}
                        >
                          <ExternalLink size={16} />
                        </a>
                      </td>
                    </tr>
                    {(reposByProject.get(project.name.toLowerCase()) ?? []).map((repo) => (
                      <RepoRow
                        key={repo.repo}
                        repo={repo}
                        named={reposByProject.get(project.name.toLowerCase()) ?? []}
                        counts={prCounts}
                      />
                    ))}
                  </Fragment>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </MainLayout>
  );
}

interface PullRequestCounts {
  /** Lower-cased project name to its count. */
  byProject: Map<string, number>;
  /** Lower-cased names of projects whose counts are incomplete. */
  failedSet: Set<string>;
  truncatedSet: Set<string>;
  /** As the server named them, for the notice. */
  failed: string[];
  /** The whole request failed, so no count can be trusted. */
  unknown: boolean;
  /** Open GitHub pull requests keyed `project/owner/repo`, lower-cased. */
  byRepo: Map<string, number>;
}

function pullRequestCounts(data?: OpenPullRequestCountsResponse): PullRequestCounts {
  const lower = (names: string[] = []) => new Set(names.map((name) => name.toLowerCase()));
  return {
    byProject: new Map(
      Object.entries(data?.counts ?? {}).map(([name, count]) => [name.toLowerCase(), count])
    ),
    failedSet: lower(data?.failedProjects),
    truncatedSet: lower(data?.truncatedProjects),
    failed: data?.failedProjects ?? [],
    unknown: !data,
    byRepo: new Map(
      Object.entries(data?.repoCounts ?? {}).map(([key, count]) => [key.toLowerCase(), count])
    ),
  };
}

/** Repositories by lower-cased project name, in the order the server gave. */
function groupRepos(repos: ProjectGitHubRepo[]): Map<string, ProjectGitHubRepo[]> {
  const byProject = new Map<string, ProjectGitHubRepo[]>();
  for (const repo of repos) {
    const key = repo.project.toLowerCase();
    byProject.set(key, [...(byProject.get(key) ?? []), repo]);
  }
  return byProject;
}

/**
 * Open pull requests in one repository row. An `owner/*` row counts those of
 * the GitHub organisation's repositories its project does not name on their own
 * rows, since those are counted there.
 */
function repoCount(repo: ProjectGitHubRepo, named: ProjectGitHubRepo[], counts: PullRequestCounts) {
  const project = repo.project.toLowerCase();
  if (!repo.wholeOrg) return counts.byRepo.get(`${project}/${repo.repo.toLowerCase()}`) ?? 0;
  const owner = repo.repo.split('/')[0].toLowerCase();
  const prefix = `${project}/${owner}/`;
  const own = new Set(
    named.filter((r) => !r.wholeOrg).map((r) => `${project}/${r.repo.toLowerCase()}`)
  );
  let total = 0;
  for (const [key, count] of counts.byRepo) {
    if (key.startsWith(prefix) && !own.has(key)) total += count;
  }
  return total;
}

/** A GitHub repository, shown under the DevOps project it is mapped to. */
function RepoRow({
  repo,
  named,
  counts,
}: {
  repo: ProjectGitHubRepo;
  named: ProjectGitHubRepo[];
  counts: PullRequestCounts | null;
}) {
  const owner = repo.repo.split('/')[0];
  const label = repo.wholeOrg ? `All ${owner} repositories` : repo.repo;
  return (
    <tr className="table-row">
      <td className="py-2 pr-4 pl-10">
        <div className="flex items-center gap-2">
          <SourceMark source="github" size={14} />
          <a
            href={repo.url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm hover:underline"
            style={{ color: 'var(--text-secondary)' }}
          >
            {label}
          </a>
        </div>
      </td>
      <td className="hidden md:table-cell" />
      <td className="hidden sm:table-cell" />
      <td className="hidden lg:table-cell" />
      <td className="px-4 py-2 text-center">
        <RepoPullRequestCount repo={repo} named={named} counts={counts} />
      </td>
      <td />
      <td />
      <td className="px-4 py-2 text-center">
        <a
          href={repo.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center justify-center rounded p-1.5 transition-colors hover:bg-[var(--surface-hover)]"
          style={{ color: 'var(--text-muted)' }}
          title={repo.wholeOrg ? `Open ${owner} in GitHub` : `Open ${repo.repo} in GitHub`}
        >
          <ExternalLink size={16} />
        </a>
      </td>
    </tr>
  );
}

/** A repository's open pull requests, linking to them on the Pull requests page. */
function RepoPullRequestCount({
  repo,
  named,
  counts,
}: {
  repo: ProjectGitHubRepo;
  named: ProjectGitHubRepo[];
  counts: PullRequestCounts | null;
}) {
  if (!counts) {
    return (
      <span className="text-sm" style={{ color: 'var(--text-muted)' }} aria-label="Loading">
        …
      </span>
    );
  }
  const project = repo.project.toLowerCase();
  if (
    counts.unknown ||
    counts.failedSet.has(project) ||
    counts.failedSet.has(repo.repo.toLowerCase())
  ) {
    return (
      <span
        className="text-sm"
        style={{ color: 'var(--warning)' }}
        title="Could not read this repository's pull requests"
      >
        ?
      </span>
    );
  }
  const count = repoCount(repo, named, counts);
  // Cut off lists are said per project, so any of its rows may hold more.
  const more = counts.truncatedSet.has(project);
  if (count === 0 && !more) {
    return (
      <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
        0
      </span>
    );
  }
  // The same pull requests the count is of: an `owner/*` row leaves out the
  // repositories with rows of their own.
  const params = new URLSearchParams({ view: 'all', project: repo.project, repo: repo.repo });
  if (repo.wholeOrg) {
    const except = named.filter((r) => !r.wholeOrg).map((r) => r.repo);
    if (except.length > 0) params.set('except', except.join(','));
  }
  return (
    <Link
      href={`/pull-requests?${params.toString()}`}
      className="badge-brand inline-flex h-6 min-w-6 items-center justify-center rounded-full px-2 text-sm font-medium transition-colors hover:opacity-80"
      title={
        more
          ? `At least ${count} open pull requests: only the newest were read`
          : `${count} open pull request${count === 1 ? '' : 's'}`
      }
    >
      {count}
      {more ? '+' : ''}
    </Link>
  );
}

/** A project's open pull requests, linking to them on the Pull requests page. */
function PullRequestCount({ name, counts }: { name: string; counts: PullRequestCounts | null }) {
  if (!counts) {
    return (
      <span className="text-sm" style={{ color: 'var(--text-muted)' }} aria-label="Loading">
        …
      </span>
    );
  }
  const key = name.toLowerCase();
  if (counts.unknown || counts.failedSet.has(key)) {
    return (
      <span
        className="text-sm"
        style={{ color: 'var(--warning)' }}
        title="Could not read this project's pull requests"
      >
        ?
      </span>
    );
  }
  const count = counts.byProject.get(key) ?? 0;
  const more = counts.truncatedSet.has(key);
  // A cut-off list can hide this project's pull requests even at 0, so that
  // shows as "0+" rather than a confirmed 0.
  if (count === 0 && !more) {
    return (
      <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
        0
      </span>
    );
  }
  return (
    <Link
      href={`/pull-requests?view=all&project=${encodeURIComponent(name)}`}
      className="badge-brand inline-flex h-6 min-w-6 items-center justify-center rounded-full px-2 text-sm font-medium transition-colors hover:opacity-80"
      title={
        more
          ? `At least ${count} open pull requests: only the newest were read`
          : `${count} open pull request${count === 1 ? '' : 's'}`
      }
    >
      {count}
      {more ? '+' : ''}
    </Link>
  );
}
