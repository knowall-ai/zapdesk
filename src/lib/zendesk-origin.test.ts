import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  addsZendeskImportTag,
  claimsZendeskOrigin,
  claimsZendeskRequester,
  isZendeskImport,
  keepsZendeskRequester,
  zendeskCommentOrigin,
  zendeskFieldsRefusal,
  zendeskRequester,
} from './zendesk-origin';
import { commentHeader, descriptionHeader, type ZendeskTicket } from './zendesk-import';
import { AzureDevOpsService, workItemToTicket } from './devops';
import type { DevOpsWorkItem } from '@/types';

// Fixtures are built with the importer's own header functions, so a change to
// what the import writes breaks these tests rather than the screen (#712).
const zTicket: ZendeskTicket = {
  id: 28,
  subject: 'Printer offline',
  status: 'open',
  priority: 'normal',
  requester_id: 1,
  assignee_id: null,
  created_at: '2025-11-13T07:40:00Z',
  via: { channel: 'email' },
};
const ALEX = { id: 1, name: 'Alex Morgan', email: 'alex.morgan@example.com' };
const SAM = { id: 2, name: 'Sam Taylor' };
const reply = (isPublic: boolean, at = '2025-11-17T10:46:00Z') =>
  ({ id: 9, author_id: 2, public: isPublic, created_at: at }) as const;

const IMPORTER = { displayName: 'Import Account', uniqueName: 'importer@example.com', id: 'i1' };

describe('isZendeskImport', () => {
  it('reads the tag from a tag string or list, any case', () => {
    expect(isZendeskImport('ticket; zendesk-import; zendesk:28')).toBe(true);
    expect(isZendeskImport(['ticket', 'Zendesk-Import'])).toBe(true);
    expect(isZendeskImport('ticket; zendesk:28')).toBe(false);
    expect(isZendeskImport(undefined)).toBe(false);
  });
});

describe('zendeskRequester', () => {
  it('reads the name and address the import wrote', () => {
    expect(zendeskRequester(descriptionHeader(zTicket, ALEX) + '<p>Body</p>')).toEqual({
      name: 'Alex Morgan',
      email: 'alex.morgan@example.com',
    });
  });

  it('reads a name with no address, and unescapes it', () => {
    const header = descriptionHeader(zTicket, { id: 3, name: 'Sam & Co <Taylor>' });
    expect(zendeskRequester(header)).toEqual({ name: 'Sam & Co <Taylor>', email: null });
  });

  it('accepts the middle dot DevOps may store in place of &middot;', () => {
    const header = descriptionHeader(zTicket, ALEX).replace(/&middot;/g, '·');
    expect(zendeskRequester(header)?.name).toBe('Alex Morgan');
  });

  it('is null when the import knew no requester, or the line is not the opening', () => {
    expect(zendeskRequester(descriptionHeader(zTicket, undefined))).toBeNull();
    expect(zendeskRequester('<p>Hello</p>' + descriptionHeader(zTicket, ALEX))).toBeNull();
    expect(zendeskRequester(undefined)).toBeNull();
  });
});

describe('zendeskCommentOrigin', () => {
  it('reads author, original time and kind', () => {
    const origin = zendeskCommentOrigin(commentHeader(reply(true), SAM) + '<p>Hi</p>');
    expect(origin?.author).toBe('Sam Taylor');
    expect(origin?.at?.toISOString()).toBe('2025-11-17T10:46:00.000Z');
    expect(origin?.internal).toBe(false);
    expect(zendeskCommentOrigin(commentHeader(reply(false), SAM))?.internal).toBe(true);
  });

  it('keeps the time but no author when the import knew none', () => {
    const origin = zendeskCommentOrigin(commentHeader(reply(true), undefined));
    expect(origin?.author).toBeNull();
    expect(origin?.at).not.toBeNull();
  });

  it('ignores a header quoted further down a comment', () => {
    expect(zendeskCommentOrigin('<p>See below</p>' + commentHeader(reply(true), SAM))).toBeNull();
  });

  it('is what the comment endpoint refuses', () => {
    expect(claimsZendeskOrigin(commentHeader(reply(true), SAM) + 'forged')).toBe(true);
    expect(claimsZendeskOrigin('<p>Moved over From Zendesk last year</p>')).toBe(false);
  });
});

const workItem = (tags: string, description: string): DevOpsWorkItem =>
  ({
    id: 101,
    fields: {
      'System.Title': 'Printer offline',
      'System.State': 'Closed',
      'System.WorkItemType': 'Task',
      'System.TeamProject': 'Contoso Ltd',
      'System.CreatedDate': '2025-11-13T07:40:00Z',
      'System.ChangedDate': '2025-12-05T08:36:22Z',
      'System.CreatedBy': IMPORTER,
      'System.Tags': tags,
      'System.Description': description,
    },
  }) as unknown as DevOpsWorkItem;

describe('the requester of an imported ticket', () => {
  it('is the Zendesk requester, not the importing account', () => {
    const ticket = workItemToTicket(
      workItem('ticket; zendesk-import; zendesk:28', descriptionHeader(zTicket, ALEX))
    );
    expect(ticket.requester.displayName).toBe('Alex Morgan');
    expect(ticket.requester.email).toBe('alex.morgan@example.com');
    expect(ticket.requester.avatarUrl).toBeUndefined();
  });

  it('stays the creator without the tag, or when the import recorded nobody', () => {
    const untagged = workItemToTicket(workItem('ticket', descriptionHeader(zTicket, ALEX)));
    expect(untagged.requester.displayName).toBe('Import Account');
    const unknown = workItemToTicket(
      workItem('ticket; zendesk-import', descriptionHeader(zTicket, undefined))
    );
    expect(unknown.requester.displayName).toBe('Import Account');
  });

  it('gives way to an email-from: tag', () => {
    const ticket = workItemToTicket(
      workItem(
        'ticket; zendesk-import; email-from:sam.taylor@example.com',
        descriptionHeader(zTicket, ALEX)
      )
    );
    expect(ticket.requester.email).toBe('sam.taylor@example.com');
  });
});

describe('the comments of an imported ticket', () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubComments = (texts: string[]) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          comments: texts.map((text, i) => ({
            id: i + 1,
            text,
            createdDate: '2025-12-05T08:36:22Z',
            createdBy: IMPORTER,
          })),
        })
      )
    );
  const texts = [
    commentHeader(reply(true), SAM) + '<p>Restarted it.</p>',
    commentHeader(reply(false, '2025-11-18T09:35:00Z'), ALEX) + '<p>Spooler again.</p>',
    commentHeader(reply(true), undefined) + '<p>Who knows.</p>',
  ];

  it('show each under its Zendesk author, time and kind', async () => {
    stubComments(texts);
    const [first, second, third] = await new AzureDevOpsService(
      'token',
      'contoso'
    ).getWorkItemComments('Contoso Ltd', 101, { zendeskImport: true });

    expect(first.author.displayName).toBe('Sam Taylor');
    expect(first.createdAt.toISOString()).toBe('2025-11-17T10:46:00.000Z');
    expect(first.isInternal).toBe(false);
    expect(second.author.displayName).toBe('Alex Morgan');
    expect(second.createdAt.toISOString()).toBe('2025-11-18T09:35:00.000Z');
    expect(second.isInternal).toBe(true);
    // No author recorded: the importer stays, the original time is still used.
    expect(third.author.displayName).toBe('Import Account');
    expect(third.createdAt.toISOString()).toBe('2025-11-17T10:46:00.000Z');
    // The text itself is left as written.
    expect(first.content).toBe(texts[0]);
  });

  it('are left as DevOps has them on a ticket not tagged as imported', async () => {
    stubComments(texts);
    const [first] = await new AzureDevOpsService('token', 'contoso').getWorkItemComments(
      'Contoso Ltd',
      101
    );
    expect(first.author.displayName).toBe('Import Account');
    expect(first.createdAt.toISOString()).toBe('2025-12-05T08:36:22.000Z');
    expect(first.isInternal).toBe(false);
  });
});

describe('what ZapDesk routes refuse to write (#712 review)', () => {
  it('spots the requester header only at the opening of a description', () => {
    const header = descriptionHeader(zTicket, ALEX);
    expect(claimsZendeskRequester(header + '<p>Body</p>')).toBe(true);
    expect(claimsZendeskRequester('<p>Quoted:</p>' + header)).toBe(false);
    expect(claimsZendeskRequester('<p>Body</p>')).toBe(false);
  });

  it('lets a header be kept, also one with no recorded requester, but not added or changed', () => {
    const alex = descriptionHeader(zTicket, ALEX);
    const unknown = descriptionHeader(zTicket, undefined);
    expect(keepsZendeskRequester(alex, alex + '<p>Edited</p>')).toBe(true);
    expect(keepsZendeskRequester(unknown, unknown + '<p>Edited</p>')).toBe(true);
    expect(keepsZendeskRequester(unknown, alex)).toBe(false);
    expect(keepsZendeskRequester(alex, unknown)).toBe(false);
    expect(keepsZendeskRequester(alex, descriptionHeader(zTicket, SAM))).toBe(false);
    expect(keepsZendeskRequester('<p>Body</p>', unknown)).toBe(false);
    expect(keepsZendeskRequester(undefined, alex)).toBe(false);
  });

  it('refuses either header in required fields, in any case of field name', () => {
    const comment = commentHeader(reply(true), SAM) + '<p>Forged</p>';
    expect(zendeskFieldsRefusal({ 'System.History': comment })).toMatch(/comment cannot begin/);
    expect(zendeskFieldsRefusal({ 'system.history': comment })).toMatch(/comment cannot begin/);
    expect(
      zendeskFieldsRefusal({ 'SYSTEM.DESCRIPTION': descriptionHeader(zTicket, ALEX) })
    ).toMatch(/description cannot begin/);
    expect(zendeskFieldsRefusal({ 'System.History': '<p>Done, from Zendesk too</p>' })).toBeNull();
    expect(zendeskFieldsRefusal({ 'Custom.Notes': comment })).toBeNull();
  });

  it('counts only adding the import tag, not keeping it', () => {
    expect(addsZendeskImportTag('ticket', ['ticket', 'ZENDESK-IMPORT'])).toBe(true);
    expect(addsZendeskImportTag('ticket; zendesk-import', ['ticket', 'zendesk-import'])).toBe(
      false
    );
    expect(addsZendeskImportTag('ticket; zendesk-import', ['ticket'])).toBe(false);
    expect(addsZendeskImportTag(undefined, ['ticket'])).toBe(false);
  });
});

describe('reading a header is linear in the text (#712 review, CWE-1333)', () => {
  // A header cut short after a long run of spaces made the old patterns try
  // every split of the run between the name and the whitespace after it.
  const spaces = ' '.repeat(50_000);
  const inputs = [
    `Imported from Zendesk #1 &middot; requester A${spaces}x`,
    `Imported from Zendesk #1 · requester A${' ·'.repeat(25_000)}x`,
    `From Zendesk &middot; A${spaces}x`,
    `From Zendesk · A${' · 2025-11-17 10:46 UTC'.repeat(2_500)}`,
    `<p>${'<'.repeat(50_000)}`,
    '<style>'.repeat(10_000),
    '<!--'.repeat(10_000),
    '&#'.repeat(25_000),
  ];

  it.each(inputs.map((input, n) => [n, input]))(
    'parses adversarial input %i in well under 100ms',
    (_n, input) => {
      const started = performance.now();
      expect(zendeskRequester(input)).toBeNull();
      // Text that opens with the words is refused even unparsed (#712 review).
      expect(claimsZendeskRequester(input)).toBe(/^(Imported )?From Zendesk/i.test(input));
      expect(zendeskCommentOrigin(input)).toBeNull();
      expect(performance.now() - started).toBeLessThan(100);
    }
  );

  it('still refuses a header whose name is only whitespace', () => {
    const header =
      '<p>From Zendesk &middot;   &middot; 2025-11-17 10:46 UTC &middot; public reply</p>';
    expect(claimsZendeskOrigin(header)).toBe(true);
    expect(zendeskCommentOrigin(header)?.author).toBeNull();
  });
});

describe('refusing what could be stored or shown as a header (#712 review)', () => {
  const header = 'From Zendesk · Alex Morgan · 2025-11-17 10:46 UTC · public reply';
  const requester =
    'Imported from Zendesk #28 · requester Alex Morgan (alex.morgan@example.com) · created 2025-11-13 07:40 UTC';

  it.each([
    ['a <style> element before it', `<style>x</style>${header}`],
    ['a <script> element before it', `<script>let a = '<p>';</script><p>${header}</p>`],
    ['a raw-text element whose contents a sanitizer keeps', `<style>${header}</style>`],
    ['entities for the separators', header.replace(/·/g, '&#183;')],
    ['hex entities for the words', '&#x46;rom&#x20;Zendesk &#xB7; Alex Morgan'],
    ['an HTML comment before it', `<!-- hidden -->${header}`],
    ['an empty HTML comment before it', `<!-->${header}`],
    ['split by inline tags', '<b>Fr</b>om&nbsp;&nbsp;\n Zendesk · Alex Morgan'],
    ['zero-width characters', '\u200bFrom\u00a0Zen\u200cdesk · Alex Morgan'],
    ['another case', '<p>FROM ZENDESK - Alex Morgan</p>'],
  ])('refuses a comment with %s', (_case, text) => {
    expect(claimsZendeskOrigin(text)).toBe(true);
    expect(zendeskFieldsRefusal({ 'System.History': text })).toMatch(/comment cannot begin/);
  });

  it('refuses a description that could open with the requester header', () => {
    expect(claimsZendeskRequester(`<style>x</style>${requester}`)).toBe(true);
    expect(claimsZendeskRequester(requester.replace(/·/g, '&middot;').replace('#', '&#35;'))).toBe(
      true
    );
    expect(claimsZendeskRequester('<!-- x --><p>imported FROM zendesk earlier</p>')).toBe(true);
  });

  it('passes text that only mentions Zendesk later on', () => {
    for (const text of [
      '<p>Thanks, this came over from Zendesk last week.</p>',
      '<p>Moved</p><p>From Zendesk · Alex Morgan</p>',
      'Re: From Zendesk · Alex Morgan',
      '<style>p{}</style><p>Fixed; see the Zendesk export</p>',
      '&lt;From Zendesk',
    ]) {
      expect(claimsZendeskOrigin(text)).toBe(false);
      expect(claimsZendeskRequester(text)).toBe(false);
    }
  });

  it('reads no more than the opening', () => {
    expect(claimsZendeskOrigin(`<p>${' '.repeat(3000)}</p>${header}`)).toBe(false);
  });
});
