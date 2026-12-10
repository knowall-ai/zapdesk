'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter, useSearchParams } from 'next/navigation';
import { formatDistanceToNow } from 'date-fns';
import { CheckCircle2, Circle, Clock, ExternalLink, Search, XCircle } from 'lucide-react';
import { MainLayout } from '@/components/layout';
import { Avatar, LoadingSpinner, SourceMark } from '@/components/common';
import FailedProjectsNotice from '@/components/common/FailedProjectsNotice';
import { useOrganization } from '@/components/providers/OrganizationProvider';
import { useSourceFilter } from '@/components/providers/SourceProvider';
import { loginHref } from '@/lib/login-redirect';
import {
  countPullRequestViews,
  filterPullRequests,
  parseRepositoryFilter,
  parsePullRequestView,
  type PullRequestView,
} from '@/lib/pull-request-filters';
import type { OpenPullRequestsResponse, PullRequestAttention, PullRequestReviewer } from '@/types';

const VIEW_LABELS: Record<PullRequestView, string> = {
  attention: 'Needs my attention',
  mine: 'Mine',
  all: 'All open',
};

const ATTENTION: Record<PullRequestAttention, { label: string; color: string }> = {
  review: { label: 'Review requested', color: 'var(--warning)' },
  'changes-requested': { label: 'Changes requested', color: 'var(--priority-urgent)' },
  // Approved as far as ZapDesk can see: GitHub branch rules and DevOps
  // policies are not read, so it does not claim the merge is allowed.
  approved: { label: 'Approved', color: 'var(--color-success)' },
};

const REVIEW_STATE: Record<
  PullRequestReviewer['state'],
  { label: string; icon: typeof Circle; color: string }
> = {
  requested: { label: 'Not reviewed yet', icon: Circle, color: 'var(--text-muted)' },
  approved: { label: 'Approved', icon: CheckCircle2, color: 'var(--color-success)' },
  'approved-with-suggestions': {
    label: 'Approved with suggestions',
    icon: CheckCircle2,
    color: 'var(--color-success)',
  },
  waiting: { label: 'Waiting for author', icon: Clock, color: 'var(--warning)' },
  'changes-requested': {
    label: 'Changes requested',
    icon: XCircle,
    color: 'var(--priority-urgent)',
  },
};

function Reviewers({
  reviewers,
  unknown,
}: {
  reviewers: PullRequestReviewer[];
  unknown?: boolean;
}) {
  if (reviewers.length === 0) {
    return (
      <span
        className="text-sm"
        style={{ color: 'var(--text-muted)' }}
        title={unknown ? 'Its reviews could not be read' : undefined}
      >
        {unknown ? 'Unknown' : 'None'}
      </span>
    );
  }
  const more = unknown ? (
    <li
      className="text-xs"
      style={{ color: 'var(--text-muted)' }}
      title="Its reviews could not all be read"
    >
      + unknown
    </li>
  ) : null;
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1">
      {reviewers.map((reviewer) => {
        const state = REVIEW_STATE[reviewer.state];
        const Icon = state.icon;
        const label = `${reviewer.person.displayName}: ${state.label}${reviewer.required ? ' (required)' : ''}`;
        return (
          <li
            key={reviewer.person.id}
            className="flex items-center gap-1 text-xs"
            title={label}
            style={{ color: 'var(--text-secondary)' }}
          >
            <Icon size={12} style={{ color: state.color }} aria-hidden="true" />
            <span className="sr-only">{label}</span>
            <span aria-hidden="true">{reviewer.person.displayName}</span>
          </li>
        );
      })}
      {more}
    </ul>
  );
}

function PullRequestsPageContent() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { selectedOrganization } = useOrganization();
  const { sourceFilter, sourceReady } = useSourceFilter();

  /** The last answer, and which organisation and sources it was for. */
  const [loaded, setLoaded] = useState<{
    key: string;
    data?: OpenPullRequestsResponse;
    error?: string;
  } | null>(null);
  const requestKey = `${selectedOrganization?.accountName ?? ''}|${sourceFilter}`;
  const current = loaded?.key === requestKey ? loaded : null;
  const loading = !current;
  const data = current?.data ?? null;
  const error = current?.error ?? null;

  const view = parsePullRequestView(searchParams.get('view'));
  const project = searchParams.get('project') ?? '';
  const [query, setQuery] = useState(searchParams.get('q') ?? '');
  const repository = parseRepositoryFilter(searchParams.get('repo'), searchParams.get('except'));
  const [showDrafts, setShowDrafts] = useState(true);

  useEffect(() => {
    if (status === 'unauthenticated') router.push(loginHref());
  }, [status, router]);

  useEffect(() => {
    if (!session?.hasDevOpsToken || !selectedOrganization || !sourceReady) return;
    const controller = new AbortController();
    const key = `${selectedOrganization.accountName}|${sourceFilter}`;
    const sources = sourceFilter === 'both' ? '' : `?sources=${sourceFilter}`;
    fetch(`/api/devops/pull-requests${sources}`, {
      headers: { 'x-devops-org': selectedOrganization.accountName },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Pull requests: ${response.status}`);
        setLoaded({ key, data: (await response.json()) as OpenPullRequestsResponse });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        console.error('Failed to fetch pull requests:', err);
        setLoaded({ key, error: 'Could not load pull requests. Try again in a moment.' });
      });
    return () => controller.abort();
  }, [session?.hasDevOpsToken, selectedOrganization, sourceFilter, sourceReady]);

  /** Change one search parameter, keeping the rest, without a new history entry. */
  const setParam = useCallback(
    (key: string, value: string) => {
      const params = new URLSearchParams(searchParams.toString());
      if (value) params.set(key, value);
      else params.delete(key);
      const search = params.toString();
      router.replace(`/pull-requests${search ? `?${search}` : ''}`, { scroll: false });
    },
    [router, searchParams]
  );

  const pullRequests = useMemo(() => data?.pullRequests ?? [], [data]);
  const projects = useMemo(() => {
    const names = new Set(pullRequests.map((pr) => pr.project));
    if (project) names.add(project);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [pullRequests, project]);
  const reviewsUnknown = pullRequests.filter((pr) => pr.reviewsUnknown).length;
  const shown = filterPullRequests(pullRequests, {
    view,
    project,
    query,
    showDrafts,
    repository,
  });
  const counts = countPullRequestViews(pullRequests, { project, query, showDrafts, repository });
  /** Drop the repository filter, keeping the others. */
  const clearRepository = () => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete('repo');
    params.delete('except');
    const search = params.toString();
    router.replace(`/pull-requests${search ? `?${search}` : ''}`, { scroll: false });
  };

  if (status === 'loading' || !session) {
    return (
      <MainLayout>
        <div className="flex h-full items-center justify-center">
          <LoadingSpinner size="lg" />
        </div>
      </MainLayout>
    );
  }

  return (
    <MainLayout>
      <div className="p-6">
        <div className="mb-6">
          <h1 className="mb-2 text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
            Pull requests
          </h1>
          <p style={{ color: 'var(--text-secondary)' }}>
            Open pull requests in Azure DevOps and GitHub. Each one opens where it lives.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Which pull requests"
          className="mb-4 flex flex-wrap gap-2 border-b"
          style={{ borderColor: 'var(--border)' }}
        >
          {(['attention', 'mine', 'all'] as const).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={view === key}
              onClick={() => setParam('view', key === 'attention' ? '' : key)}
              className="-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm font-medium"
              style={{
                borderColor: view === key ? 'var(--color-brand)' : 'transparent',
                color: view === key ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              {VIEW_LABELS[key]}
              <span
                className={`rounded-full px-2 text-xs ${view === key ? 'badge-brand' : ''}`}
                style={view === key ? undefined : { color: 'var(--text-muted)' }}
              >
                {loading ? '…' : counts[key]}
              </span>
            </button>
          ))}
        </div>

        <div className="mb-4 flex flex-wrap items-center gap-3">
          <label className="relative">
            <span className="sr-only">Search pull requests</span>
            <Search
              size={14}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2"
              style={{ color: 'var(--text-muted)' }}
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Title, repository, author or #number"
              className="input w-72 py-1.5 pr-3 pl-8 text-sm"
            />
          </label>
          <label
            className="flex items-center gap-2 text-sm"
            style={{ color: 'var(--text-secondary)' }}
          >
            Project
            <select
              value={project}
              onChange={(event) => setParam('project', event.target.value)}
              className="input py-1.5 text-sm"
            >
              <option value="">All projects</option>
              {projects.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label
            className="flex items-center gap-2 text-sm"
            style={{ color: 'var(--text-secondary)' }}
          >
            <input
              type="checkbox"
              checked={showDrafts}
              onChange={(event) => setShowDrafts(event.target.checked)}
            />
            Show drafts
          </label>
          {repository && (
            <span
              className="badge-brand-subtle inline-flex items-center gap-1 rounded-full py-0.5 pr-1 pl-2 text-sm"
              data-testid="repository-filter"
            >
              Repository:{' '}
              {repository.repo.endsWith('/*')
                ? `all ${repository.repo.slice(0, -2)} repositories`
                : repository.repo}
              <button
                type="button"
                onClick={clearRepository}
                className="rounded-full px-1 hover:opacity-80"
                aria-label="Show every repository"
                title="Show every repository"
              >
                ×
              </button>
            </span>
          )}
        </div>

        <FailedProjectsNotice
          projects={data?.failedProjects}
          subject="This list"
          what="pull requests"
          className="mb-4"
        />
        {reviewsUnknown > 0 && (
          <p className="mb-4 text-sm" style={{ color: 'var(--warning)' }} role="status">
            Reviews could not be read for {reviewsUnknown} pull request
            {reviewsUnknown === 1 ? '' : 's'}, so Needs my attention may be missing some.
          </p>
        )}
        {data && data.truncatedProjects.length > 0 && (
          <p className="mb-4 text-sm" style={{ color: 'var(--text-muted)' }}>
            Only the newest open pull requests were read for {data.truncatedProjects.join(', ')}.
          </p>
        )}

        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead className="table-header">
              <tr>
                {['', 'Pull request', 'Project', 'Author', 'Reviewers', 'Opened', ''].map(
                  (heading, index) => (
                    <th
                      key={index}
                      className="px-4 py-3 text-left text-xs font-medium uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {heading || (
                        <span className="sr-only">{index === 0 ? 'Source' : 'Open'}</span>
                      )}
                    </th>
                  )
                )}
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={7} className="px-4 py-12">
                    <LoadingSpinner size="lg" message="Loading pull requests..." />
                  </td>
                </tr>
              ) : error ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-4 py-8 text-center"
                    style={{ color: 'var(--warning)' }}
                  >
                    {error}
                  </td>
                </tr>
              ) : shown.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-4 py-8 text-center"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {view === 'attention'
                      ? 'Nothing needs you right now.'
                      : 'No open pull requests match.'}
                  </td>
                </tr>
              ) : (
                shown.map((pr) => (
                  <tr key={`${pr.source}:${pr.repository}:${pr.id}`} className="table-row">
                    <td className="px-4 py-3">
                      <SourceMark source={pr.source} />
                    </td>
                    <td className="px-4 py-3">
                      <a
                        href={pr.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium hover:underline"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {pr.title}
                      </a>
                      <div
                        className="mt-0.5 flex flex-wrap items-center gap-2 text-xs"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <span>
                          {pr.repository} #{pr.id}
                        </span>
                        {pr.isDraft && (
                          <span
                            className="rounded border px-1.5"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            Draft
                          </span>
                        )}
                        {pr.attention && (
                          <span
                            className="font-medium"
                            style={{ color: ATTENTION[pr.attention].color }}
                          >
                            {ATTENTION[pr.attention].label}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-sm" style={{ color: 'var(--text-secondary)' }}>
                      {pr.project}
                    </td>
                    <td className="px-4 py-3">
                      <div
                        className="flex items-center gap-2 text-sm"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <Avatar
                          name={pr.author.displayName}
                          image={pr.author.avatarUrl}
                          size="sm"
                        />
                        {pr.author.displayName}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <Reviewers reviewers={pr.reviewers} unknown={pr.reviewsUnknown} />
                    </td>
                    <td
                      className="px-4 py-3 text-sm whitespace-nowrap"
                      style={{ color: 'var(--text-secondary)' }}
                      title={new Date(pr.createdAt).toLocaleString()}
                    >
                      {formatDistanceToNow(new Date(pr.createdAt), { addSuffix: true })}
                    </td>
                    <td className="px-4 py-3 text-center">
                      <a
                        href={pr.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center justify-center rounded p-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                        style={{ color: 'var(--text-muted)' }}
                        title={`Open in ${pr.source === 'github' ? 'GitHub' : 'Azure DevOps'}`}
                      >
                        <ExternalLink size={16} />
                      </a>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </MainLayout>
  );
}

/** Route entry; Suspense is required because the list reads search params. */
export default function PullRequestsPage() {
  return (
    <Suspense
      fallback={
        <MainLayout>
          <div className="flex h-full items-center justify-center">
            <LoadingSpinner size="lg" />
          </div>
        </MainLayout>
      }
    >
      <PullRequestsPageContent />
    </Suspense>
  );
}
