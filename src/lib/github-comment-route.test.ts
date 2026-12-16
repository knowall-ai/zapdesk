import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const session = vi.hoisted(() => ({
  current: null as null | {
    accessToken: string;
    user?: { name?: string | null; email?: string | null };
  },
}));
const addIssueComment = vi.hoisted(() => vi.fn());

vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: async () => session.current,
}));
vi.mock('@/lib/github-issue-access', () => ({
  resolveIssueAccess: async () => ({ ok: true, repo: 'contoso/app', number: 7, token: 'token' }),
}));
vi.mock('@/lib/github-issue-detail', () => ({ addIssueComment }));

import { POST } from '@/app/api/github/issue/comments/route';

function post(): NextRequest {
  return new NextRequest('http://localhost/api/github/issue/comments', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-devops-org': 'contoso' },
    body: JSON.stringify({ ref: 'contoso/app#7', comment: 'Fixed in the next release.' }),
  });
}

/** The body ZapDesk sent to GitHub. */
async function sentBody(): Promise<string> {
  const response = await POST(post());
  expect(response.status).toBe(200);
  return addIssueComment.mock.calls[0][3] as string;
}

describe('POST /api/github/issue/comments signature', () => {
  beforeEach(() => {
    addIssueComment.mockReset();
    addIssueComment.mockResolvedValue({ id: 1 });
  });

  it('signs with the name, never the email address', async () => {
    session.current = {
      accessToken: 'a',
      user: { name: 'Alex Morgan', email: 'alex.morgan@example.com' },
    };
    const body = await sentBody();
    expect(body).toContain('*via ZapDesk, from Alex Morgan*');
    expect(body).not.toContain('example.com');
  });

  it('leaves the author out, rather than using the email, when there is no name', async () => {
    session.current = { accessToken: 'a', user: { name: null, email: 'sam.taylor@example.com' } };
    const body = await sentBody();
    expect(body).toBe('Fixed in the next release.\n\n*via ZapDesk*');
  });

  it('leaves out a name that is itself an email address', async () => {
    session.current = {
      accessToken: 'a',
      user: { name: 'sam.taylor@example.com', email: 'sam.taylor@example.com' },
    };
    const body = await sentBody();
    expect(body).toBe('Fixed in the next release.\n\n*via ZapDesk*');
  });
});
