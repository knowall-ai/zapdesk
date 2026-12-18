import { describe, it, expect } from 'vitest';
import { importedStamp, linkedFileNames, zendeskFileTimes } from './zendesk-file-dates';
import { attachmentsFromRelations, hasZendeskFiles } from './devops';

const header = (stamp: string, sep = '·') =>
  `<p><em>From Zendesk ${sep} Alex Morgan ${sep} ${stamp} UTC ${sep} public reply</em></p>`;
const link = (name: string) =>
  `<a href="https://support.example.com/attachments/token/AbC123/?name=${name}">${name}</a>`;
// The same link after a mail scanner rewrote it: "/" as "_", "%" as "-".
const scanned = (name: string) =>
  `<a href="https://urldefense.example.com/v2/url?u=https-3A__support.example.com_attachments_token_XyZ9_-3Fname-3D${name}&amp;d=DwMF">x</a>`;

const relation = (name: string, comment?: string) => ({
  rel: 'AttachedFile',
  url: `https://dev.azure.com/contoso/_apis/wit/attachments/${name.length}0000000-0000-0000-0000-000000000000`,
  attributes: {
    name,
    comment,
    authorizedDate: '2025-12-05T08:36:22Z',
    resourceCreatedDate: '2025-12-05T08:36:20Z',
  },
});

describe('importedStamp', () => {
  it('reads the original time from an imported comment, either separator', () => {
    expect(importedStamp(header('2025-11-17 10:46'))?.toISOString()).toBe(
      '2025-11-17T10:46:00.000Z'
    );
    expect(importedStamp(header('2025-11-18 09:35', '&middot;'))?.toISOString()).toBe(
      '2025-11-18T09:35:00.000Z'
    );
  });

  it('reads the created time from an imported description', () => {
    const html =
      '<p><em>Imported from Zendesk #28 &middot; requester Sam Taylor &middot; created 2025-11-13 07:40 UTC</em></p>';
    expect(importedStamp(html)?.toISOString()).toBe('2025-11-13T07:40:00.000Z');
  });

  it('is null for an ordinary comment', () => {
    expect(importedStamp('<p>Thanks, that worked.</p>')).toBeNull();
  });
});

describe('linkedFileNames', () => {
  it('finds plain and scanner-rewritten attachment links, decoded and lower-cased', () => {
    const html = link('Screen%20Shot.PNG') + scanned('0.1.png') + scanned('Q3-2520report.docx');
    expect([...linkedFileNames(html)].sort()).toEqual([
      '0.1.png',
      'q3 report.docx',
      'screen shot.png',
    ]);
  });

  it('ignores links that are not Zendesk attachments', () => {
    expect(linkedFileNames('<a href="https://example.com/?name=a.png">a</a>').size).toBe(0);
  });
});

describe('zendeskFileTimes', () => {
  it('drops a name that comments at different times link', () => {
    const times = zendeskFileTimes([
      header('2025-11-17 10:46') + link('image.png') + link('a.pdf'),
      header('2025-11-18 09:35') + link('image.png'),
      link('b.pdf'), // no header: not an imported comment
    ]);
    expect([...times.keys()]).toEqual(['a.pdf']);
  });
});

describe('attachmentsFromRelations with imported comments', () => {
  const comments = [
    header('2025-11-17 10:46') + scanned('image.png'),
    header('2025-11-18 09:35') + link('0.1.png'),
  ];

  it('dates a Zendesk-imported file by the comment that links it', () => {
    const [a] = attachmentsFromRelations(
      { relations: [relation('image.png', 'From Zendesk')] },
      comments
    );
    expect(a.createdAt?.toISOString()).toBe('2025-11-17T10:46:00.000Z');
  });

  it('dates a file the imported description links by the ticket creation time', () => {
    const [a] = attachmentsFromRelations({
      relations: [relation('first.png', 'From Zendesk')],
      fields: {
        'System.Description':
          '<p><em>Imported from Zendesk #28 &middot; created 2025-11-13 07:40 UTC</em></p>' +
          link('first.png'),
      },
    });
    expect(a.createdAt?.toISOString()).toBe('2025-11-13T07:40:00.000Z');
  });

  it('keeps the DevOps date for a file no comment links', () => {
    const [a] = attachmentsFromRelations(
      { relations: [relation('notes.docx', 'From Zendesk')] },
      comments
    );
    expect(a.createdAt?.toISOString()).toBe('2025-12-05T08:36:22.000Z');
  });

  it('never redates a file the import did not attach', () => {
    const [a] = attachmentsFromRelations({ relations: [relation('image.png')] }, comments);
    expect(a.createdAt?.toISOString()).toBe('2025-12-05T08:36:22.000Z');
  });

  it('knows whether any file came from the import', () => {
    expect(hasZendeskFiles({ relations: [relation('x.png')] })).toBe(false);
    expect(hasZendeskFiles({ relations: [relation('x.png', 'From Zendesk')] })).toBe(true);
  });
});
