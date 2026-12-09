import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const collected = vi.hoisted(() => ({ full: vi.fn(), counts: vi.fn(), access: vi.fn() }));

vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: async () => ({
    accessToken: 'token',
    user: { email: 'alex.morgan@example.com', name: 'Alex Morgan' },
  }),
}));
vi.mock('@/lib/devops-auth', () => ({ validateOrganizationAccess: collected.access }));
vi.mock('@/lib/devops', () => ({ AzureDevOpsService: class {} }));
vi.mock('@/lib/open-pull-requests', () => ({
  collectOpenPullRequests: collected.full,
  countOpenPullRequests: collected.counts,
}));

import { GET } from '@/app/api/devops/pull-requests/route';

const get = (query: string) =>
  GET(
    new NextRequest(`http://localhost/api/devops/pull-requests${query}`, {
      headers: { 'x-devops-org': 'contoso' },
    })
  );

beforeEach(() => {
  collected.access.mockReset();
  collected.access.mockResolvedValue(true);
  collected.full.mockReset();
  collected.full.mockResolvedValue({ pullRequests: [], failedProjects: [], truncatedProjects: [] });
  collected.counts.mockReset();
  collected.counts.mockResolvedValue({ counts: {}, failedProjects: [], truncatedProjects: [] });
});

describe('GET /api/devops/pull-requests', () => {
  it('lists in full, matching the signed-in person by email only', async () => {
    expect((await get('?sources=github')).status).toBe(200);
    expect(collected.full.mock.calls[0][3]).toEqual({ email: 'alex.morgan@example.com' });
    expect(collected.full.mock.calls[0][4]).toBe('github');
    expect(collected.counts).not.toHaveBeenCalled();
  });

  it('answers counts only for counts=1', async () => {
    expect((await get('?counts=1')).status).toBe(200);
    expect(collected.counts).toHaveBeenCalledTimes(1);
    expect(collected.full).not.toHaveBeenCalled();
  });

  it.each([
    '?counts=2',
    '?counts=-1',
    '?counts=1.5',
    '?sources=bitbucket',
    '?page=2',
    '?counts=1&counts=1',
  ])('rejects %s before reading anything', async (query) => {
    expect((await get(query)).status).toBe(400);
    // Not even the access check, which reads from Azure DevOps.
    expect(collected.access).not.toHaveBeenCalled();
    expect(collected.full).not.toHaveBeenCalled();
    expect(collected.counts).not.toHaveBeenCalled();
  });
});
