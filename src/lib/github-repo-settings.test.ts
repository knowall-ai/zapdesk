import { describe, it, expect } from 'vitest';
import { planRepoChoice, repoProjects, type ProjectLink } from './github-repo-settings';

// Admin → GitHub: which of an installation's repositories show, and where.

const REPOS = ['contoso/portal', 'contoso/API', 'contoso/docs'];

const link = (installationId: number, repos?: string[]) => ({
  installationId,
  account: 'contoso',
  ...(repos ? { repos } : {}),
});

const project = (projectId: string, value: ReturnType<typeof link> | null = null): ProjectLink => ({
  projectId,
  projectName: `Project ${projectId}`,
  link: value,
});

describe('repoProjects', () => {
  it('puts every repository under a project whose link made no choice', () => {
    expect(repoProjects(7, REPOS, [project('p1', link(7))])).toEqual({
      'contoso/portal': 'p1',
      'contoso/api': 'p1',
      'contoso/docs': 'p1',
    });
  });

  it('follows each project’s ticked repositories, case-insensitively', () => {
    const links = [
      project('p1', link(7, ['contoso/PORTAL'])),
      project('p2', link(7, ['contoso/api'])),
    ];
    expect(repoProjects(7, REPOS, links)).toEqual({ 'contoso/portal': 'p1', 'contoso/api': 'p2' });
  });

  it('ignores other installations, and gives a repository claimed twice to the first project', () => {
    const links = [
      project('p0', link(9)),
      project('p1', link(7, ['contoso/docs'])),
      project('p2', link(7)),
    ];
    expect(repoProjects(7, REPOS, links)).toEqual({
      'contoso/docs': 'p1',
      'contoso/portal': 'p2',
      'contoso/api': 'p2',
    });
  });
});

describe('planRepoChoice', () => {
  const base = { installationId: 7, account: 'contoso', repos: REPOS };

  it('writes the ticked repositories to each project', () => {
    const plan = planRepoChoice({
      ...base,
      links: [project('p1', link(7, [])), project('p2')],
      assignments: { 'contoso/portal': 'p1', 'contoso/api': 'p2', 'contoso/docs': null },
    });
    expect(plan).toEqual({
      ok: true,
      writes: [
        {
          projectId: 'p1',
          value: { installationId: 7, account: 'contoso', repos: ['contoso/portal'] },
        },
        {
          projectId: 'p2',
          value: { installationId: 7, account: 'contoso', repos: ['contoso/API'] },
        },
      ],
    });
  });

  it('keeps the link on a project that now shows nothing', () => {
    const plan = planRepoChoice({
      ...base,
      links: [project('p1', link(7, ['contoso/portal']))],
      assignments: { 'contoso/portal': null },
    });
    expect(plan).toEqual({
      ok: true,
      writes: [{ projectId: 'p1', value: { installationId: 7, account: 'contoso', repos: [] } }],
    });
  });

  it('writes nothing when nothing changed', () => {
    const plan = planRepoChoice({
      ...base,
      links: [project('p1', link(7, ['contoso/portal'])), project('p2')],
      assignments: { 'contoso/PORTAL': 'p1', 'contoso/api': null },
    });
    expect(plan).toEqual({ ok: true, writes: [] });
  });

  it('makes an old "every repository" link explicit, even with the same repositories', () => {
    const plan = planRepoChoice({
      ...base,
      links: [project('p1', link(7))],
      assignments: { 'contoso/portal': 'p1', 'contoso/api': 'p1', 'contoso/docs': 'p1' },
    });
    expect(plan.ok && plan.writes[0].value.repos).toEqual(REPOS);
  });

  it('refuses one repository listed twice in different cases', () => {
    const plan = planRepoChoice({
      ...base,
      links: [project('p1', link(7)), project('p2')],
      assignments: { 'contoso/API': 'p1', 'contoso/api': 'p2' },
    });
    expect(plan).toMatchObject({ ok: false, status: 400 });
  });

  it('skips a repository the app can no longer read', () => {
    const plan = planRepoChoice({
      ...base,
      links: [project('p1', link(7, ['contoso/portal']))],
      assignments: { 'someone-else/secret': 'p1', 'contoso/portal': 'p1' },
    });
    expect(plan).toEqual({ ok: true, writes: [] });
  });

  it('refuses a project the saver cannot see', () => {
    const plan = planRepoChoice({
      ...base,
      links: [project('p1', link(7))],
      assignments: { 'contoso/portal': 'hidden' },
    });
    expect(plan).toMatchObject({ ok: false, status: 400 });
  });

  it('refuses a project connected to another GitHub account', () => {
    const plan = planRepoChoice({
      ...base,
      links: [project('p1', link(7)), project('p2', link(9))],
      assignments: { 'contoso/portal': 'p2' },
    });
    expect(plan).toMatchObject({ ok: false, status: 409 });
  });
});
