import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ access: vi.fn(), repos: vi.fn() }));

vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: async () => ({ accessToken: 'token', user: { id: 'u' } }),
}));
vi.mock('@/lib/devops-auth', () => ({ validateOrganizationAccess: mocks.access }));
vi.mock('@/lib/devops', () => ({ AzureDevOpsService: class {} }));
vi.mock('@/lib/project-github-repos', () => ({ getProjectGitHubRepos: mocks.repos }));

import { GET } from '@/app/api/github/project-repos/route';

const get = (headers: Record<string, string> = { 'x-devops-org': 'contoso' }) =>
  GET(new NextRequest('http://localhost/api/github/project-repos', { headers }));

beforeEach(() => {
  mocks.access.mockReset();
  mocks.access.mockResolvedValue(true);
  mocks.repos.mockReset();
  mocks.repos.mockResolvedValue({ repos: [], failed: [] });
});

describe('GET /api/github/project-repos', () => {
  it('answers with the repositories of the organisation asked for', async () => {
    const response = await get();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ repos: [], failed: [] });
    expect(mocks.repos.mock.calls[0][1]).toBe('contoso');
  });

  it('needs an organisation', async () => {
    expect((await get({})).status).toBe(400);
    expect(mocks.repos).not.toHaveBeenCalled();
  });

  it('refuses an organisation the user cannot open', async () => {
    mocks.access.mockResolvedValue(false);

    expect((await get()).status).toBe(403);
    expect(mocks.repos).not.toHaveBeenCalled();
  });
});
