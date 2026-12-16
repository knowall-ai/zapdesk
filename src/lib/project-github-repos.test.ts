import { describe, it, expect, vi } from 'vitest';
import {
  getProjectGitHubRepos,
  projectRepos,
  ProjectReposTimeoutError,
} from '@/lib/project-github-repos';
import type { AzureDevOpsService } from '@/lib/devops';

const source = vi.hoisted(() => ({ forProjects: vi.fn() }));
vi.mock('@/lib/github-source', () => ({ gitHubSourceFor: source.forProjects }));
import type { DevOpsProject } from '@/types';

const project = (name: string) => ({ id: name.toLowerCase(), name }) as DevOpsProject;

describe('projectRepos', () => {
  it('lists the repositories of the projects given, under their DevOps names', () => {
    const repos = projectRepos([project('Contoso'), project('Fabrikam')], {
      contoso: ['contoso-labs/portal', 'contoso-labs/*'],
      Fabrikam: ['fabrikam/api'],
    });

    expect(repos).toEqual([
      {
        project: 'Contoso',
        repo: 'contoso-labs/portal',
        wholeOrg: false,
        url: 'https://github.com/contoso-labs/portal',
      },
      {
        project: 'Contoso',
        repo: 'contoso-labs/*',
        wholeOrg: true,
        url: 'https://github.com/contoso-labs',
      },
      {
        project: 'Fabrikam',
        repo: 'fabrikam/api',
        wholeOrg: false,
        url: 'https://github.com/fabrikam/api',
      },
    ]);
  });

  it('never shows a project the user cannot see', () => {
    expect(projectRepos([project('Contoso')], { Northwind: ['northwind/app'] })).toEqual([]);
  });

  it('shows a repository mapped to two projects once, under the first', () => {
    const repos = projectRepos([project('Contoso'), project('Fabrikam')], {
      Contoso: ['shared/tools'],
      Fabrikam: ['Shared/Tools'],
    });

    expect(repos.map((r) => `${r.project}:${r.repo}`)).toEqual(['Contoso:shared/tools']);
  });
});

describe('getProjectGitHubRepos', () => {
  it('gives up when Azure DevOps does not answer in time', async () => {
    vi.useFakeTimers();
    const devops = { getProjects: () => new Promise(() => {}) } as unknown as AzureDevOpsService;
    const found = getProjectGitHubRepos(devops, 'contoso', 'token', 1000);
    const failed = expect(found).rejects.toBeInstanceOf(ProjectReposTimeoutError);
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    vi.useRealTimers();
  });
});

describe('getProjectGitHubRepos under an outer deadline', () => {
  it('stops before reading GitHub once the outer deadline has passed', async () => {
    const outer = new AbortController();
    let listed: (value: unknown) => void = () => {};
    const devops = {
      getProjects: () => new Promise((resolve) => (listed = resolve)),
    } as unknown as AzureDevOpsService;

    const found = getProjectGitHubRepos(devops, 'contoso', 'token', 60_000, outer.signal);
    const failed = expect(found).rejects.toBeInstanceOf(ProjectReposTimeoutError);
    outer.abort();
    await failed;
    // The project list arrives late: nothing after it may run.
    listed([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(source.forProjects).not.toHaveBeenCalled();
  });
});
