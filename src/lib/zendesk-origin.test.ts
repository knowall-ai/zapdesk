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
      // Text that opens with the words is refused even unparsed, and so is a
      // style element or comment left open (#712 review).
      expect(claimsZendeskRequester(input)).toBe(
        /^((Imported )?From Zendesk|<style|<!--)/i.test(input)
      );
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

  // A cap on how far the scan read let padding push the header past it.
  it.each([
    ['a long <style> element', `<style>${'a'.repeat(2500)}</style>${header}`],
    ['a long HTML comment', `<!--${'a'.repeat(2500)}-->${header}`],
    ['long whitespace', `<p>${' '.repeat(3000)}</p>${header}`],
    ['a comment ended by --!>', `<!-- > --!>${header}`],
    ['a zero-padded hex entity', `&#x0000046;${header.slice(1)}`],
    ['a zero-padded decimal entity', `&#00000070;${header.slice(1)}`],
    ['a > inside a quoted attribute', `<b title=">">${header}`],
    ['a > inside a single-quoted attribute', `<b title='>'>${header}`],
    ['a left-to-right mark', `&#8206;${header}`],
    ['direction marks', `\u202e\u2066\u200f${header}`],
  ])('refuses a header after %s', (_case, text) => {
    expect(claimsZendeskOrigin(text)).toBe(true);
  });

  it.each([
    ['a <style> element', '<style>p {}'],
    ['a comment', '<!-- From Zendesk'],
    ['a tag', '<b title=">'],
  ])('fails closed on %s left open before any text', (_case, text) => {
    expect(claimsZendeskOrigin(text)).toBe(true);
  });

  it('passes a long comment that opens with a style block, then ordinary text', () => {
    const text = `<style>${'p { margin: 0 }\n'.repeat(400)}</style><p>Restarted the print spooler; ${'it works now. '.repeat(300)}</p>`;
    expect(claimsZendeskOrigin(text)).toBe(false);
    expect(claimsZendeskRequester(text)).toBe(false);
  });

  // HTML ends these tags at the next `>`: the quote is part of a name or an
  // unquoted value, not the start of a quoted one.
  it.each([
    ['<b =">', `<b =">${header}">ok then more words`],
    ['<b x="1"=">', `<b x="1"=">${header}">ok then more words`],
    ['<b a=b=">', `<b a=b=">${header}">ok then more words`],
    ['<b title=">">', `<b title=">">${header}`],
  ])('refuses a header after %s, whichever way the tag ends', (_case, text) => {
    expect(claimsZendeskOrigin(text)).toBe(true);
  });

  // Each reading gets one of these two tags wrong, so no single rule sees the
  // header that HTML does.
  it.each([
    ['quote-aware first', `<b title=">"><i =">${header}">ok then more words`],
    ['first-> first', `<i ="><b title=">">${header}">ok then more words`],
  ])('refuses a header after tags that need both rules, %s', (_case, text) => {
    expect(claimsZendeskOrigin(text)).toBe(true);
  });

  // Each earlier bypass, now read where a browser ends each tag (#712 review).
  it.each([
    ['<b =">', `<b =">${header}">ok`],
    ['<b x="1"=">', `<b x="1"=">${header}">ok`],
    ['<b a=b=">', `<b a=b=">${header}">ok`],
    ['<b title=">">', `<b title=">">${header}`],
    ['mixed tags', `<b title=">"><i =">${header}">ok`],
    ['mixed tags reversed', `<i ="><b title=">">${header}">ok`],
    [
      'a padded comment and mixed tags',
      `<!--${'a'.repeat(2500)}--><b title=">"><i =">${header}">ok`,
    ],
    [
      'a padded style and mixed tags',
      `<style>${'a'.repeat(2500)}</style><i ="><b title=">">${header}">ok`,
    ],
    [
      'a comment inside the word',
      `Zen<!-- > -->desk`.replace('Zen', 'From Zen') + header.slice(12),
    ],
    ['a bogus comment', `<!x>${header}`],
    ['a processing instruction', `<?x>${header}`],
    ['a bogus end tag', `</ x>${header}`],
  ])('refuses a header after %s, read as a browser reads it', (_case, text) => {
    expect(claimsZendeskOrigin(text)).toBe(true);
  });

  it('reads a header for display past a > inside a quoted attribute, as the refusal does', () => {
    const text = `<img alt="before > after" src="x.png">${header}`;
    expect(zendeskCommentOrigin(text)?.author).toBe('Alex Morgan');
    expect(claimsZendeskOrigin(text)).toBe(true);
  });

  it('passes an image whose alt text holds a >', () => {
    const text = '<p>See</p><img alt="before > after" src="x.png"> and the queue drains now';
    expect(claimsZendeskOrigin(text)).toBe(false);
    expect(claimsZendeskRequester(text)).toBe(false);
  });

  it('passes a comment with a tag the rules disagree on when it never mentions Zendesk', () => {
    const text = '<b title=">"><i =">Restarted the spooler">ok then more words';
    expect(claimsZendeskOrigin(text)).toBe(false);
    expect(claimsZendeskRequester(text)).toBe(false);
  });

  it.each([
    '<a href="x">From the logs, the spooler stopped at 10:46.</a>',
    'a < b, so the printer queue is longer than the scanner queue',
    '<p class="x">Thanks, that fixed it. From Zendesk we had the same.</p>',
  ])('passes %s', (text) => {
    expect(claimsZendeskOrigin(text)).toBe(false);
    expect(claimsZendeskRequester(text)).toBe(false);
  });

  it('passes ordinary text that a tag left open follows', () => {
    expect(claimsZendeskOrigin('Thanks, see <b title=">')).toBe(false);
  });

  it('reads a padded opening in linear time', () => {
    const started = performance.now();
    for (const text of [
      `<style>${'a'.repeat(500_000)}</style>${header}`,
      `<!--${'-'.repeat(500_000)}`,
      `<b title="${'>'.repeat(500_000)}`,
      `<style>${'</stylex'.repeat(50_000)}`,
      '&#x'.padEnd(500_000, '0'),
    ]) {
      claimsZendeskOrigin(text);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('CodeRabbit re-review of #856', () => {
  const header = 'From Zendesk · Alex Morgan · 2025-11-17 10:46 UTC · public reply';

  // Lower-casing U+0130 adds a code unit, so offsets drifted and the <style>
  // that follows went unseen (CWE-180).
  it.each([
    ['in an attribute', `<b title="\u0130"><style>x</style>${header}`],
    [
      'as text',
      `<b>\u0130\u0130</b><style>x</style>${header}`.replace(
        '<b>\u0130\u0130</b>',
        '<!--\u0130-->'
      ),
    ],
    ['many times', `<b title="${'\u0130'.repeat(40)}"><style>x</style>${header}`],
  ])(
    'refuses a header after a <style> that a character longer in lower case comes before, %s',
    (_case, text) => {
      expect(claimsZendeskOrigin(text)).toBe(true);
    }
  );

  it('reads the import suffix, not one inside the author name', () => {
    const forged = commentHeader(
      { ...reply(false), author_id: 2 },
      { id: 2, name: 'Sam · 2024-01-01 00:00 UTC · public reply' }
    );
    const origin = zendeskCommentOrigin(forged);
    expect(origin?.author).toBe('Sam · 2024-01-01 00:00 UTC · public reply');
    expect(origin?.internal).toBe(true);
    expect(origin?.at?.toISOString()).toBe('2025-11-17T10:46:00.000Z');
  });

  it('reads the requester up to the import suffix, not one inside the name', () => {
    const name = 'Alex Morgan · created 2024-01-01 00:00 UTC';
    const header = descriptionHeader(zTicket, { ...ALEX, name });
    expect(zendeskRequester(header)).toEqual({ name, email: ALEX.email });
  });

  it('still reads ordinary names and a whitespace-only author', () => {
    expect(zendeskCommentOrigin(commentHeader(reply(true), SAM))?.author).toBe('Sam Taylor');
    expect(zendeskRequester(descriptionHeader(zTicket, ALEX))?.name).toBe('Alex Morgan');
    expect(
      zendeskCommentOrigin(
        '<p>From Zendesk &middot;   &middot; 2025-11-17 10:46 UTC &middot; public reply</p>'
      )?.author
    ).toBeNull();
  });
});
