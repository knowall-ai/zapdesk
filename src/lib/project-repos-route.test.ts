import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ access: vi.fn(), repos: vi.fn() }));

vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: async () => ({ accessToken: 'token', user: { id: 'u' } }),
}));
vi.mock('@/lib/devops-auth', () => ({ validateOrganizationAccess: mocks.access }));
vi.mock('@/lib/devops', () => ({ AzureDevOpsService: class {} }));
vi.mock('@/lib/project-github-repos', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/project-github-repos')>()),
  getProjectGitHubRepos: mocks.repos,
}));

import { GET } from '@/app/api/github/project-repos/route';
import { ProjectReposTimeoutError } from '@/lib/project-github-repos';

const get = (headers: Record<string, string> = { 'x-devops-org': 'contoso' }, query = '') =>
  GET(new NextRequest(`http://localhost/api/github/project-repos${query}`, { headers }));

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
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ repos: [], failed: [] });
    expect(mocks.repos.mock.calls[0][1]).toBe('contoso');
  });

  it('rejects any query parameter before reading anything', async () => {
    const response = await get(undefined, '?limit=-1');

    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.access).not.toHaveBeenCalled();
    expect(mocks.repos).not.toHaveBeenCalled();
  });

  it('answers 504 when finding the repositories takes too long', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.repos.mockRejectedValue(new ProjectReposTimeoutError());

    expect((await get()).status).toBe(504);
  });

  it('answers 504 when the access check stalls', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // The access check is still running at the deadline, then says yes.
    let allow: (value: boolean) => void = () => {};
    mocks.access.mockReturnValue(new Promise<boolean>((resolve) => (allow = resolve)));

    const response = get();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await response).status).toBe(504);
    // Its reads were told to stop...
    const signal = mocks.access.mock.calls[0][2] as AbortSignal;
    expect(signal.aborted).toBe(true);
    // ...and the lookup never starts after the answer was given.
    allow(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.repos).not.toHaveBeenCalled();
    vi.useRealTimers();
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
