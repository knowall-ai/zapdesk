import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

/** Only the part of the ingest payload these tests assert on. */
interface IngestedEmail {
  attachments?: Array<{ filename: string }>;
}

const ingestEmail = vi.fn(async (_email: IngestedEmail) => ({
  success: true as const,
  action: 'ticket_created' as const,
  ticketId: 1,
  project: 'Test',
}));

vi.mock('./email', () => ({ getMailGraphToken: async () => 'token' }));
vi.mock('./email-ingest', () => ({ ingestEmail: (email: IngestedEmail) => ingestEmail(email) }));

const { pollMailbox, catchUpStart, resetScanCursors, HANDLED_CATEGORY } =
  await import('./email-poll');

beforeEach(() => resetScanCursors());

const MAILBOX = 'support@example.com';

/**
 * `hasAttachments` is what Microsoft Graph reports, and it is the whole point
 * of these tests: it is documented as excluding inline attachments.
 */
function message(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg-1',
    subject: 'Printer is offline',
    from: { emailAddress: { address: 'customer@example.com', name: 'A Customer' } },
    uniqueBody: { contentType: 'html', content: '<p><img src="cid:shot"></p>' },
    hasAttachments: false,
    ...overrides,
  };
}

function stubGraph(messages: unknown[], attachments: unknown[]) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      calls.push(u);
      if (u.includes('/attachments')) {
        return { ok: true, status: 200, json: async () => ({ value: attachments }) } as Response;
      }
      if (u.includes('/messages')) {
        return { ok: true, status: 200, json: async () => ({ value: messages }) } as Response;
      }
      // markRead PATCH and anything else
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    })
  );
  return calls;
}

const inlineScreenshot = {
  id: 'att-1',
  '@odata.type': '#microsoft.graph.fileAttachment',
  name: 'image001.png',
  contentType: 'image/png',
  size: 12,
  isInline: true,
  contentId: 'shot',
  contentBytes: Buffer.from('not-really-a-png').toString('base64'),
};

describe('pollMailbox — attachment fetching', () => {
  beforeEach(() => {
    ingestEmail.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches attachments even when Graph says the message has none', async () => {
    // The regression this guards. Graph sets hasAttachments to false when a
    // message's only attachments are inline, and pasting a screenshot into
    // the body with no file attached is the most common way a customer
    // reports a problem. Gating the fetch on the flag uploaded nothing and
    // left a dead cid: reference rendering as a broken image on the ticket.
    const calls = stubGraph([message({ hasAttachments: false })], [inlineScreenshot]);

    const summary = await pollMailbox(MAILBOX);

    expect(calls.some((c) => c.includes('/attachments'))).toBe(true);
    expect(summary.ingested).toBe(1);

    const [passed] = ingestEmail.mock.calls[0];
    expect(passed.attachments?.map((a) => a.filename)).toEqual(['image001.png']);
  });

  it('still fetches them when the flag is set', async () => {
    const calls = stubGraph([message({ hasAttachments: true })], [inlineScreenshot]);

    await pollMailbox(MAILBOX);

    expect(calls.filter((c) => c.includes('/attachments'))).toHaveLength(1);
  });

  it('leaves the email for the next poll when the attachment fetch fails', async () => {
    // Ingesting anyway looked like the forgiving choice, but the success path
    // marks the message read — so a timeout on a screenshot-only email created
    // a ticket with a dead `cid:` reference, no attachment, no error, and
    // nothing left to retry. Failing the message keeps it unread instead.
    // Marking read is a PATCH with the flag in the body, so the URL alone
    // cannot distinguish it from the list query (`$filter=isRead eq false`).
    const methods: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        methods.push(init?.method ?? 'GET');
        if (u.includes('/attachments')) throw new Error('Graph is having a day');
        if (u.includes('/messages')) {
          return { ok: true, status: 200, json: async () => ({ value: [message()] }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      })
    );

    const summary = await pollMailbox(MAILBOX);

    expect(summary.ingested).toBe(0);
    expect(summary.failed).toBe(1);
    expect(ingestEmail).not.toHaveBeenCalled();
    expect(summary.results[0].result).toMatchObject({
      success: false,
      error: expect.stringContaining('Failed to list attachments'),
    });
    // Left unread, so the next poll picks it up again.
    expect(methods).not.toContain('PATCH');
  });
});

describe('pollMailbox — reference attachment size cap', () => {
  beforeEach(() => {
    ingestEmail.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A chunked response: no Content-Length, body delivered in pieces. */
  function streamed(totalBytes: number, chunkBytes = 1024 * 1024) {
    let sent = 0;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null }, // chunked — this is the case that broke
      body: {
        getReader: () => ({
          read: async () => {
            if (sent >= totalBytes) return { done: true, value: undefined };
            const size = Math.min(chunkBytes, totalBytes - sent);
            sent += size;
            return { done: false, value: new Uint8Array(size) };
          },
          cancel: async () => {},
          releaseLock: () => {},
        }),
      },
    } as unknown as Response;
  }

  function stubWithDownload(response: Response) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.startsWith('https://download/')) return response;
        if (u.includes('/attachments')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              value: [
                {
                  id: 'att-1',
                  name: 'huge.zip',
                  contentType: 'application/zip',
                  '@odata.type': '#microsoft.graph.referenceAttachment',
                  '@microsoft.graph.downloadUrl': 'https://download/huge.zip',
                  sourceUrl: 'https://sharepoint/huge.zip',
                },
              ],
            }),
          } as Response;
        }
        if (u.includes('/messages')) {
          return { ok: true, status: 200, json: async () => ({ value: [message()] }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      })
    );
  }

  it('falls back to the link when a chunked download passes the cap', async () => {
    // 30 MiB with no Content-Length. Previously Number(null) === 0 passed the
    // guard and arrayBuffer() buffered the lot before any size was checked.
    stubWithDownload(streamed(30 * 1024 * 1024));

    await pollMailbox(MAILBOX);

    const [passed] = ingestEmail.mock.calls[0] as unknown as [
      { attachments?: Array<{ filename: string; content?: string; referenceUrl?: string }> },
    ];
    const att = passed.attachments?.[0];
    expect(att?.filename).toBe('huge.zip');
    expect(att?.content).toBeUndefined();
    expect(att?.referenceUrl).toBe('https://sharepoint/huge.zip');
  });

  it('keeps a chunked download that stays under the cap', async () => {
    stubWithDownload(streamed(2 * 1024 * 1024));

    await pollMailbox(MAILBOX);

    const [passed] = ingestEmail.mock.calls[0] as unknown as [
      { attachments?: Array<{ filename: string; content?: string }> },
    ];
    expect(passed.attachments?.[0]?.content).toBeTruthy();
  });

  it('records an unavailable attachment rather than skipping it', async () => {
    // v1.0 referenceAttachment with neither a download URL nor sourceUrl —
    // the normal case, since sourceUrl is documented on beta only.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes('/attachments')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              value: [
                {
                  id: 'att-2',
                  name: 'contract.pdf',
                  contentType: 'application/pdf',
                  '@odata.type': '#microsoft.graph.referenceAttachment',
                },
              ],
            }),
          } as Response;
        }
        if (u.includes('/messages')) {
          return { ok: true, status: 200, json: async () => ({ value: [message()] }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      })
    );

    await pollMailbox(MAILBOX);

    const [passed] = ingestEmail.mock.calls[0] as unknown as [
      { attachments?: Array<{ filename: string; unavailable?: boolean }> },
    ];
    expect(passed.attachments?.[0]).toMatchObject({
      filename: 'contract.pdf',
      unavailable: true,
    });
  });
});

describe('pollMailbox — what counts as already logged (#804)', () => {
  interface Patch {
    url: string;
    body: { isRead?: boolean; categories?: string[] };
  }

  /**
   * `current` is what re-reading a message's categories just before tagging it
   * returns: an array of categories, a status to fail with, or an error to throw.
   * Left out, the categories it was listed with come back unchanged.
   */
  function stubLists(unread: unknown[], recent: unknown[], current?: string[] | number | Error) {
    const lists: string[] = [];
    const patches: Patch[] = [];
    const order: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'PATCH') {
          order.push('PATCH');
          patches.push({ url: u, body: JSON.parse(String(init.body)) });
          return { ok: true, status: 200, json: async () => ({}) } as Response;
        }
        if (u.includes('$select=categories')) {
          order.push('GET categories');
          if (current instanceof Error) throw current;
          if (typeof current === 'number') {
            return { ok: false, status: current, text: async () => 'nope' } as Response;
          }
          const listed = [...unread, ...recent] as Array<{ id: string; categories?: string[] }>;
          const categories = current ?? listed.find((m) => u.includes(m.id))?.categories ?? [];
          return { ok: true, status: 200, json: async () => ({ categories }) } as Response;
        }
        if (u.includes('/attachments')) {
          return { ok: true, status: 200, json: async () => ({ value: [] }) } as Response;
        }
        lists.push(u);
        const value = u.includes('isRead eq false') ? unread : recent;
        return { ok: true, status: 200, json: async () => ({ value }) } as Response;
      })
    );
    return { lists, patches, order };
  }

  beforeEach(() => {
    ingestEmail.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('tags a logged email ZapDesk and keeps the categories people gave it', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const { patches } = stubLists([message({ categories: ['Follow up'] })], []);

    await pollMailbox(MAILBOX);

    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ isRead: true, categories: ['Follow up', HANDLED_CATEGORY] });
  });

  it('keeps a category someone changed while the email was being logged (#822)', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    // Listed as "Follow up"; changed to "Urgent" in Outlook before the tag.
    const { patches, order } = stubLists([message({ categories: ['Follow up'] })], [], ['Urgent']);

    await pollMailbox(MAILBOX);

    expect(order).toEqual(['GET categories', 'PATCH']);
    expect(patches[0].body).toEqual({ isRead: true, categories: ['Urgent', HANDLED_CATEGORY] });
  });

  it('falls back to the listed categories when the re-read fails (#822)', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const listed = () => [message({ categories: ['Follow up'] })];

    const failed = stubLists(listed(), [], 503);
    await pollMailbox(MAILBOX);
    const thrown = stubLists(listed(), [], new Error('timed out'));
    await pollMailbox(MAILBOX);

    for (const { patches } of [failed, thrown]) {
      expect(patches).toHaveLength(1);
      expect(patches[0].body).toEqual({
        isRead: true,
        categories: ['Follow up', HANDLED_CATEGORY],
      });
    }
  });

  it('never logs an email twice, even if someone marked it unread again', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const { patches } = stubLists([message({ categories: [HANDLED_CATEGORY] })], []);

    const summary = await pollMailbox(MAILBOX);

    expect(ingestEmail).not.toHaveBeenCalled();
    expect(summary.fetched).toBe(0);
    expect(patches).toHaveLength(0);
  });

  it('polls only unread mail while MAIL_POLL_SINCE is unset, as before', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const { lists } = stubLists([], [message({ isRead: true })]);

    await pollMailbox(MAILBOX);

    expect(lists).toHaveLength(1);
    expect(ingestEmail).not.toHaveBeenCalled();
  });

  it('logs a read email nobody logged once MAIL_POLL_SINCE is set', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const read = message({
      id: 'read-1',
      isRead: true,
      receivedDateTime: new Date().toISOString(),
    });
    const { lists, patches } = stubLists([], [read]);

    const summary = await pollMailbox(MAILBOX);

    expect(lists.some((u) => u.includes('receivedDateTime ge '))).toBe(true);
    expect(summary.ingested).toBe(1);
    expect(patches[0].url).toContain('read-1');
  });

  it('logs an email both lists return only once', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const m = message({ receivedDateTime: new Date().toISOString() });
    stubLists([m], [m]);

    await pollMailbox(MAILBOX);

    expect(ingestEmail).toHaveBeenCalledTimes(1);
  });

  it('looks back no further than a week, and ignores an unreadable setting', () => {
    const now = new Date('2026-12-18T12:00:00Z');
    expect(catchUpStart('2026-12-17T09:00:00Z', now)?.toISOString()).toBe(
      '2026-12-17T09:00:00.000Z'
    );
    expect(catchUpStart('2026-01-01T00:00:00Z', now)?.toISOString()).toBe(
      '2026-12-11T12:00:00.000Z'
    );
    expect(catchUpStart('', now)).toBeNull();
    expect(catchUpStart('next tuesday', now)).toBeNull();
  });
});

describe('pollMailbox — handled mail does not hide older mail', () => {
  const GRAPH = 'https://graph.microsoft.com/v1.0';
  const handled = (n: number, prefix: string) =>
    Array.from({ length: n }, (_, i) =>
      message({
        id: `${prefix}-${i}`,
        categories: [HANDLED_CATEGORY],
        receivedDateTime: new Date(Date.now() - i * 1000).toISOString(),
      })
    );
  const handledPages = (count: number, size: number) =>
    Array.from({ length: count }, (_, p) => handled(size, `p${p}`));

  /** The page number a list request asked for: 0 for the first request. */
  const pageOf = (u: string) => Number(/[?&]page=(\d+)/.exec(u)?.[1] ?? 0);

  /**
   * Each list is served as pages: the first request gets page 0, and each
   * page links to the next with `@odata.nextLink`, as Graph does. The arrays
   * are read on every request, so a test can change them between polls.
   */
  function stubPages(
    unread: unknown[][],
    recent: unknown[][],
    { nextBase = GRAPH, fail = (_u: string): boolean => false } = {}
  ) {
    const lists: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (
          init?.method === 'PATCH' ||
          u.includes('/attachments') ||
          u.includes('$select=categories')
        ) {
          return { ok: true, status: 200, json: async () => ({ value: [] }) } as Response;
        }
        lists.push(u);
        if (fail(u)) {
          return { ok: false, status: 400, text: async () => 'bad skip' } as Response;
        }
        const isRecent = u.includes('list=recent') || u.includes('receivedDateTime ge ');
        const pages = isRecent ? recent : unread;
        const page = pageOf(u);
        const body: Record<string, unknown> = { value: pages[page] ?? [] };
        if (page + 1 < pages.length) {
          const name = isRecent ? 'recent' : 'unread';
          body['@odata.nextLink'] = `${nextBase}/users/x/messages?list=${name}&page=${page + 1}`;
        }
        return { ok: true, status: 200, json: async () => body } as Response;
      })
    );
    return lists;
  }

  /** Poll until `id` is logged, returning how many polls it took (max 10). */
  async function pollsUntilLogged(id: string) {
    for (let poll = 1; poll <= 10; poll++) {
      const summary = await pollMailbox(MAILBOX);
      if (summary.results.some((r) => r.messageId === id)) return poll;
    }
    return Infinity;
  }

  beforeEach(() => {
    ingestEmail.mockClear();
    resetScanCursors();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reads past a page of handled mail marked unread again', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const older = message({ id: 'older-1', receivedDateTime: '2026-01-01T00:00:00Z' });
    const lists = stubPages([handled(25, 'h'), [older]], []);

    const summary = await pollMailbox(MAILBOX);

    expect(lists).toHaveLength(2);
    expect(summary.ingested).toBe(1);
    expect(summary.results[0].messageId).toBe('older-1');
  });

  it('reads past 100 newer handled emails in the catch-up window', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const older = message({
      id: 'read-older',
      isRead: true,
      receivedDateTime: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    });
    stubPages([[]], [handled(100, 'h'), [older]]);

    const summary = await pollMailbox(MAILBOX);

    expect(summary.ingested).toBe(1);
    expect(summary.results[0].messageId).toBe('read-older');
  });

  it('reads at most 8 unread pages in one poll', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const lists = stubPages(handledPages(20, 25), []);

    const summary = await pollMailbox(MAILBOX);

    expect(lists).toHaveLength(8);
    expect(summary.fetched).toBe(0);
  });

  it('reaches unread mail beyond the 8-page limit over later polls', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const unread = handledPages(20, 25);
    unread[18] = [message({ id: 'deep-unread', receivedDateTime: '2026-01-01T00:00:00Z' })];
    const lists = stubPages(unread, []);

    // Poll 1 reads pages 0-7, poll 2 page 0 then 8-14, poll 3 page 0 then 15-19.
    expect(await pollsUntilLogged('deep-unread')).toBe(3);
    expect(lists.length).toBeLessThanOrEqual(3 * 8);
  });

  it('reaches catch-up mail beyond the 5-page limit over later polls', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const recent = handledPages(12, 100);
    recent[10] = [
      message({
        id: 'deep-read',
        isRead: true,
        receivedDateTime: new Date(Date.now() - 50 * 60 * 1000).toISOString(),
      }),
    ];
    stubPages([[]], recent);

    // Poll 1 reads pages 0-4, poll 2 page 0 then 5-8, poll 3 page 0 then 9-11.
    expect(await pollsUntilLogged('deep-read')).toBe(3);
  });

  it('drops mail from before the current week that a resumed scan returns (#822)', async () => {
    // A saved next link keeps the $filter of the scan that saved it, so once
    // MAIL_POLL_SINCE is over a week old a resumed page can hold mail that has
    // since left the window. Graph is stubbed, so the page simply returns it.
    vi.stubEnv('MAIL_POLL_SINCE', new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
    const day = 24 * 60 * 60 * 1000;
    const recent = handledPages(12, 100);
    recent[5] = [
      message({
        id: 'stale',
        isRead: true,
        receivedDateTime: new Date(Date.now() - 7 * day - 60 * 1000).toISOString(),
      }),
      message({
        id: 'in-window',
        isRead: true,
        receivedDateTime: new Date(Date.now() - 6 * day).toISOString(),
      }),
    ];
    stubPages([[]], recent);

    await pollMailbox(MAILBOX); // pages 0-4, all handled
    const summary = await pollMailbox(MAILBOX); // page 0, then resumes at 5

    expect(summary.results.map((r) => r.messageId)).toEqual(['in-window']);
  });

  it('starts again from the top once it reaches the end of the list', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const lists = stubPages(handledPages(10, 25), []);

    await pollMailbox(MAILBOX); // pages 0-7
    await pollMailbox(MAILBOX); // page 0, then 8-9: the end
    lists.length = 0;
    await pollMailbox(MAILBOX);

    expect(lists.map(pageOf)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('starts again from page 2 when Graph rejects the saved position', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let rejectSaved = false;
    const lists = stubPages(handledPages(20, 25), [], {
      fail: (u) => rejectSaved && pageOf(u) === 8,
    });

    await pollMailbox(MAILBOX);
    rejectSaved = true;
    lists.length = 0;
    const summary = await pollMailbox(MAILBOX);

    expect(summary.failed).toBe(0);
    expect(lists.map(pageOf)).toEqual([0, 8, 1, 2, 3, 4, 5, 6]);
  });

  it('drops a saved position more than an hour old', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const lists = stubPages(handledPages(20, 25), []);

    await pollMailbox(MAILBOX);
    const later = Date.now() + 61 * 60 * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    lists.length = 0;
    await pollMailbox(MAILBOX);

    expect(lists.map(pageOf)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('still logs fresh mail on page 1 while a deep scan is under way', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const unread = handledPages(20, 25);
    const lists = stubPages(unread, []);

    await pollMailbox(MAILBOX);
    unread[0] = [message({ id: 'fresh', receivedDateTime: new Date().toISOString() })];
    lists.length = 0;
    const summary = await pollMailbox(MAILBOX);

    expect(summary.results.map((r) => r.messageId)).toEqual(['fresh']);
    expect(lists.map(pageOf)).toEqual([0, 8, 9, 10, 11, 12, 13, 14]);
  });

  it('does not reuse a saved position after MAIL_POLL_SINCE changes', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const lists = stubPages([[]], handledPages(12, 100));

    await pollMailbox(MAILBOX);
    vi.stubEnv('MAIL_POLL_SINCE', new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString());
    lists.length = 0;
    await pollMailbox(MAILBOX);

    const catchUp = lists.filter((u) => !u.includes('isRead eq false') && !u.includes('unread'));
    expect(catchUp.map(pageOf)).toEqual([0, 1, 2, 3, 4]);
  });

  it('stops reading once it has 25 emails to log', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const fresh = Array.from({ length: 25 }, (_, i) =>
      message({ id: `new-${i}`, receivedDateTime: new Date(Date.now() - i * 1000).toISOString() })
    );
    const lists = stubPages([fresh, [message({ id: 'next-page' })]], []);

    const summary = await pollMailbox(MAILBOX);

    expect(lists).toHaveLength(1);
    expect(summary.fetched).toBe(25);
  });

  it('logs the emails it picked oldest first', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    stubPages(
      [
        [
          message({ id: 'reply', receivedDateTime: '2026-12-18T10:05:00Z' }),
          message({ id: 'first', receivedDateTime: '2026-12-18T10:00:00Z' }),
        ],
      ],
      []
    );

    const summary = await pollMailbox(MAILBOX);

    expect(summary.results.map((r) => r.messageId)).toEqual(['first', 'reply']);
  });

  it('does not follow a next link that leaves Microsoft Graph', async () => {
    vi.stubEnv('MAIL_POLL_SINCE', '');
    const lists = stubPages([handled(25, 'h'), [message()]], [], {
      nextBase: 'https://attacker.example.com',
    });

    await pollMailbox(MAILBOX);

    expect(lists).toHaveLength(1);
    expect(ingestEmail).not.toHaveBeenCalled();
  });
});
