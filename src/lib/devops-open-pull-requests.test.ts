import { describe, it, expect, vi, afterEach } from 'vitest';
import { AzureDevOpsService, devOpsReviewState } from './devops';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('devOpsReviewState', () => {
  it('reads each Azure DevOps vote', () => {
    expect(devOpsReviewState(10)).toBe('approved');
    expect(devOpsReviewState(5)).toBe('approved-with-suggestions');
    expect(devOpsReviewState(0)).toBe('requested');
    expect(devOpsReviewState(-5)).toBe('waiting');
    expect(devOpsReviewState(-10)).toBe('changes-requested');
  });
});

describe('AzureDevOpsService.getOpenPullRequests', () => {
  it('lists active pull requests with their reviewers, and reports a project it cannot read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/Fabrikam/')) return answer({ message: 'nope' }, 500);
      expect(url).toContain('searchCriteria.status=active');
      return answer({
        value: [
          {
            pullRequestId: 42,
            title: 'Add invoice export',
            status: 'active',
            creationDate: '2026-12-01T10:00:00Z',
            isDraft: true,
            createdBy: {
              id: 'u1',
              displayName: 'Sam Taylor',
              uniqueName: 'sam.taylor@example.com',
            },
            repository: { id: 'r1', name: 'portal', project: { name: 'Contoso' } },
            reviewers: [
              {
                id: 'u2',
                displayName: 'Alex Morgan',
                uniqueName: 'alex.morgan@example.com',
                vote: -10,
                isRequired: true,
              },
              {
                id: 'g1',
                displayName: '[Contoso]\\Contoso Team',
                uniqueName: 'vstfs:///Classification/TeamProject/g1',
                vote: 0,
                isContainer: true,
              },
              { id: 'u3', displayName: 'Jo King', vote: 0, hasDeclined: true },
            ],
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await new AzureDevOpsService('token', 'acme').getOpenPullRequests([
      { name: 'Contoso' },
      { name: 'Fabrikam' },
    ]);

    expect(result.failedProjects).toEqual(['Fabrikam']);
    expect(result.pullRequests).toEqual([
      {
        id: 42,
        title: 'Add invoice export',
        project: 'Contoso',
        repository: 'portal',
        url: 'https://dev.azure.com/acme/Contoso/_git/portal/pullrequest/42',
        source: 'devops',
        author: {
          id: 'u1',
          displayName: 'Sam Taylor',
          email: 'sam.taylor@example.com',
          avatarUrl: undefined,
        },
        createdAt: '2026-12-01T10:00:00Z',
        isDraft: true,
        reviewers: [
          {
            person: {
              id: 'u2',
              displayName: 'Alex Morgan',
              email: 'alex.morgan@example.com',
              avatarUrl: undefined,
            },
            state: 'changes-requested',
            required: true,
          },
          {
            // A group's "address" is an identifier, not an email.
            person: {
              id: 'g1',
              displayName: '[Contoso]\\Contoso Team',
              email: '',
              avatarUrl: undefined,
            },
            state: 'requested',
            isGroup: true,
          },
        ],
        mine: false,
      },
    ]);
  });
});
