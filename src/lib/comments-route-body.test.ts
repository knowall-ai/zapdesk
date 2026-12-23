import { describe, it, expect, vi, beforeEach } from 'vitest';

// The comments endpoint checks its body with the shared helpers (#412). Tested
// at the route, because a test of the helpers alone would still pass if the
// endpoint stopped calling them.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));

const addComment = vi.fn();
const findProjectForWorkItem = vi.fn();
vi.mock('@/lib/devops', async () => {
  const actual = await vi.importActual<typeof import('./devops')>('./devops');
  return {
    ...actual,
    AzureDevOpsService: class {
      findProjectForWorkItem = findProjectForWorkItem;
      getWorkItemComments = async () => [];
      addComment = addComment;
    },
  };
});

vi.mock('@/lib/email', () => ({
  isEmailTicket: () => false,
  extractRequesterEmail: () => undefined,
  sendAgentReply: vi.fn(),
  assigneeEmailFrom: () => undefined,
  sendInternalNoteNotification: vi.fn(() => Promise.resolve()),
}));

const post = async (body: unknown) => {
  const { POST } = await import('@/app/api/devops/tickets/[id]/comments/route');
  const request = new Request('https://zapdesk.test/api/devops/tickets/1/comments', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
  const response = await POST(request as never, { params: Promise.resolve({ id: '1' }) });
  return { status: response.status, body: await response.json() };
};

describe('POST /api/devops/tickets/[id]/comments body validation (#412)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getServerSession.mockResolvedValue({ accessToken: 'token' });
    findProjectForWorkItem.mockResolvedValue({
      project: { name: 'Contoso' },
      workItem: { id: 1, fields: {} },
    });
  });

  it.each([
    ['malformed JSON', '{not json', 'Request body must be JSON'],
    ['a non-object body', ['Looking into it'], 'Request body must be a JSON object'],
    ['a null body', null, 'Request body must be a JSON object'],
    [
      'an unexpected field',
      { comment: 'Looking into it', author: 'sam.taylor@example.com' },
      'Unexpected field(s) in request body: author',
    ],
    ['a missing comment', {}, 'Comment is required'],
    ['a blank comment', { comment: '   ' }, 'Comment is required'],
    ['a non-string comment', { comment: 42 }, 'Comment is required'],
    ['an over-long comment', { comment: 'x'.repeat(1_000_001) }, 'Comment is too long'],
    [
      'a non-boolean isInternal',
      { comment: 'Looking into it', isInternal: 'false' },
      'isInternal must be true or false',
    ],
  ])('returns 400 for %s', async (_label, body, error) => {
    const result = await post(body);

    expect(result).toEqual({ status: 400, body: { error } });
    // Refused before any DevOps call, not after a round trip.
    expect(findProjectForWorkItem).not.toHaveBeenCalled();
    expect(addComment).not.toHaveBeenCalled();
  });

  it('accepts the longest comment allowed', async () => {
    const comment = 'x'.repeat(1_000_000);
    const result = await post({ comment });

    expect(result).toEqual({ status: 200, body: { success: true } });
    expect(addComment).toHaveBeenCalledWith('Contoso', 1, comment);
  });

  it('still treats a missing isInternal as a public comment', async () => {
    const result = await post({ comment: 'Looking into it' });

    expect(result.status).toBe(200);
    expect(addComment).toHaveBeenCalledWith('Contoso', 1, 'Looking into it');
  });

  it('still stores isInternal: true as an internal note', async () => {
    const result = await post({ comment: 'Checked the logs', isInternal: true });

    expect(result.status).toBe(200);
    expect(addComment).toHaveBeenCalledWith('Contoso', 1, '[Internal Note] Checked the logs');
  });
});
