/**
 * Microsoft Graph mailbox polling for inbound email.
 *
 * Replaces the more brittle change-notification subscription approach: every
 * call lists unread Inbox messages, ingests each one, then marks it read and
 * tags it with the `ZapDesk` category so it isn't re-processed.
 *
 * The category, not the read flag, is the record of what ZapDesk has logged
 * (#804). People open the shared mailbox in Outlook, which marks mail read: a
 * reply read before the next poll was never logged. With `MAIL_POLL_SINCE` set,
 * read mail received after it (at most `CATCH_UP_DAYS` back) that has no
 * category is logged too; a categorised email is never logged twice, even if
 * someone marks it unread again. Wire this up to a 1-minute cron (GitHub Actions, Azure
 * WebJob, ...) and customers raising tickets by email get a confirmation
 * within ~60 seconds of sending.
 *
 * Required Graph permissions on the mail Azure AD app:
 *   - `Mail.ReadWrite` (Application) — read + flag-as-read
 *   - `Mail.Send` (Application) — outbound from `email.ts`
 * Both should be scoped via Application Access Policy to the support mailbox.
 */

import { getMailGraphToken } from './email';
import { ingestEmail, type IngestEmailAttachment, type IngestResult } from './email-ingest';

const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';

// Cap per poll so a backlog can't time out the cron call. With a 1-minute
// schedule even 25 / minute = 1500 / hour which is plenty for B2B support.
const MAX_PER_POLL = 25;

/** The Outlook category ZapDesk puts on every email it has dealt with. */
export const HANDLED_CATEGORY = 'ZapDesk';

/** How far back read, uncategorised mail is still picked up. */
export const CATCH_UP_DAYS = 7;

/**
 * Read mail fetched per poll for the catch-up. A week of support mail fits
 * well within it; the newest come first, so a fresh reply is never crowded out.
 */
const CATCH_UP_PAGE = 100;

/**
 * Most list pages one poll reads, per list, while looking for mail ZapDesk
 * has not handled. The category can't be filtered out in the Graph query (see
 * `listUnhandled`), so handled mail still takes up room in each page; reading
 * on through `@odata.nextLink` stops a page full of it hiding older mail. The
 * bound keeps one poll from running unbounded: 8 x 25 unread and 5 x 100
 * catch-up messages. Where a poll stops, the next one carries on.
 */
const MAX_LIST_PAGES = { unread: 8, catchUp: 5 } as const;

type ScanList = keyof typeof MAX_LIST_PAGES;

/**
 * Where each list's scan stopped, so the next poll carries on from there
 * rather than from the top (see `listUnhandled`).
 *
 * `query` identifies what was being listed; a saved position for a different
 * query (another mailbox, or a changed `MAIL_POLL_SINCE`) is not used.
 */
interface ScanCursor {
  query: string;
  nextLink: string;
  savedAt: number;
}

/**
 * A saved position older than this is dropped and the scan starts again.
 * Polls run every minute, so a fresh one is never near it.
 */
const SCAN_CURSOR_MAX_AGE_MS = 60 * 60 * 1000;

const SCAN_CURSORS_KEY = Symbol.for('zapdesk.emailPoll.scanCursors');

/**
 * Kept in memory on `globalThis`, so it survives Next.js module reloads. The
 * app runs as a single instance; a restart only starts the scan again from the
 * top, which still makes progress, so nothing needs storing elsewhere.
 */
function scanCursors(): Map<ScanList, ScanCursor> {
  const g = globalThis as typeof globalThis & {
    [SCAN_CURSORS_KEY]?: Map<ScanList, ScanCursor>;
  };
  g[SCAN_CURSORS_KEY] ??= new Map();
  return g[SCAN_CURSORS_KEY];
}

/** Forget every saved scan position. For tests. */
export function resetScanCursors(): void {
  scanCursors().clear();
}

const SELECT = 'id,subject,from,uniqueBody,receivedDateTime,categories';

/**
 * Every outbound request here gets a deadline.
 *
 * The poll runs on a timer against Graph and OneDrive/SharePoint, and a
 * request with no timeout waits forever: a stalled attachment download blocks
 * ticket creation on the new-ticket path and comment processing on replies,
 * with no error and nothing to retry.
 */
const GRAPH_TIMEOUT_MS = 30_000;

/**
 * Downloads get longer — a large OneDrive file is legitimately slow — but not
 * unlimited.
 */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * Ceiling on a single downloaded attachment.
 *
 * The body is buffered into memory and base64-encoded, which inflates it by a
 * third, so an unbounded download is a way to exhaust the process. Files past
 * this are surfaced as a link instead, which is what happens for any file
 * Graph declines to give us a download URL for anyway.
 */
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

interface GraphMessage {
  id: string;
  subject?: string;
  from?: { emailAddress?: { address?: string; name?: string } };
  /** Only the new content of the message, with quoted thread stripped by Graph. */
  uniqueBody?: { contentType: string; content: string };
  receivedDateTime?: string;
  categories?: string[];
}

interface GraphAttachment {
  '@odata.type': string;
  id: string;
  name?: string;
  contentType?: string;
  size?: number;
  isInline?: boolean;
  contentId?: string | null;
  /** Present on `#microsoft.graph.fileAttachment`. */
  contentBytes?: string;
  /** Present on `#microsoft.graph.referenceAttachment`. */
  sourceUrl?: string;
  /** Microsoft Graph sometimes exposes a direct download for reference attachments. */
  '@microsoft.graph.downloadUrl'?: string;
  /** Present on `#microsoft.graph.itemAttachment`. */
  item?: { subject?: string };
}

export interface PollSummary {
  mailbox: string;
  fetched: number;
  ingested: number;
  failed: number;
  results: Array<{
    messageId: string;
    subject?: string;
    result: IngestResult;
  }>;
}

export function pollMailboxFromEnv(): string | null {
  return process.env.MAIL_POLL_MAILBOX || null;
}

/**
 * Where read mail starts to be picked up: `MAIL_POLL_SINCE`, but no more than
 * `CATCH_UP_DAYS` ago. Null when it is unset or unreadable, so only unread
 * mail is polled, as before #804.
 */
export function catchUpStart(
  since: string | undefined = process.env.MAIL_POLL_SINCE,
  now: Date = new Date()
): Date | null {
  if (!since?.trim()) return null;
  const start = new Date(since.trim());
  if (Number.isNaN(start.getTime())) {
    console.warn('[Poll] MAIL_POLL_SINCE is not a date; polling unread mail only');
    return null;
  }
  const floor = new Date(now.getTime() - CATCH_UP_DAYS * 24 * 60 * 60 * 1000);
  return start > floor ? start : floor;
}

const isHandled = (m: GraphMessage) => (m.categories ?? []).includes(HANDLED_CATEGORY);

export async function pollMailbox(mailbox: string): Promise<PollSummary> {
  const token = await getMailGraphToken();
  const start = catchUpStart();
  const [unread, recent] = await Promise.all([
    listUnread(token, mailbox),
    start ? listReceivedSince(token, mailbox, start) : Promise.resolve([]),
  ]);
  // The newest 25 ZapDesk has not dealt with, once each (both lists are
  // already free of handled mail). Newest are chosen so mail that keeps
  // failing can't crowd out fresh mail; they are then logged oldest first, so
  // an email that opens a ticket is logged before a reply to it.
  const seen = new Set<string>();
  const messages = [...unread, ...recent]
    .filter((m) => !seen.has(m.id) && seen.add(m.id))
    .sort((a, b) => (b.receivedDateTime ?? '').localeCompare(a.receivedDateTime ?? ''))
    .slice(0, MAX_PER_POLL)
    .reverse();

  const summary: PollSummary = {
    mailbox,
    fetched: messages.length,
    ingested: 0,
    failed: 0,
    results: [],
  };

  for (const message of messages) {
    const fromAddress = message.from?.emailAddress?.address;
    if (!fromAddress) {
      console.warn(`[Poll] message ${message.id} has no from address — marking read`);
      await markHandled(token, mailbox, message);
      summary.failed += 1;
      summary.results.push({
        messageId: message.id,
        subject: message.subject,
        result: { success: false, status: 400, error: 'No from address' },
      });
      continue;
    }

    const fromName = message.from?.emailAddress?.name;
    const from = fromName ? `${fromName} <${fromAddress}>` : fromAddress;

    // Fetched unconditionally, and deliberately not gated on
    // `message.hasAttachments`. Graph documents that flag as excluding inline
    // attachments, so a message whose only attachment is a pasted screenshot
    // reports false -- and pasting a screenshot into the body with no file
    // attached is the single most common way a customer reports a problem.
    // Gating on it fetched nothing, uploaded nothing, and left a dead `cid:`
    // reference rendering as a broken image on the ticket.
    //
    // The cost is one Graph call per unread message. That is the right trade
    // for the guarantee this whole path is built around: nothing on an email
    // disappears from the ticket without being accounted for.
    let attachments: IngestEmailAttachment[] | undefined;
    try {
      attachments = await fetchAttachments(token, mailbox, message.id);
    } catch (err) {
      // Do not ingest a message whose attachments could not be listed.
      //
      // Swallowing this produced a ticket with no attachments and no error,
      // and the success path then marked the message read — so a timeout on a
      // screenshot-only email lost the screenshot permanently, with the ticket
      // showing a dead `cid:` reference and nothing to retry. Failing the
      // message leaves it unread for the next poll, which is the whole point
      // of only marking read on success.
      console.error(`[Poll] failed to list attachments for ${message.id}:`, err);
      summary.failed += 1;
      summary.results.push({
        messageId: message.id,
        subject: message.subject,
        result: {
          success: false,
          status: 502,
          error: `Failed to list attachments: ${err instanceof Error ? err.message : String(err)}`,
        },
      });
      continue;
    }

    const result = await ingestEmail({
      from,
      subject: message.subject || '(no subject)',
      body: message.uniqueBody?.content || '',
      bodyType: message.uniqueBody?.contentType === 'html' ? 'html' : 'text',
      attachments,
    });

    if (result.success) {
      // Only mark it handled on success so retries pick it up next poll.
      await markHandled(token, mailbox, message);
      summary.ingested += 1;
    } else {
      summary.failed += 1;
      console.error(
        `[Poll] ingest failed for message ${message.id} (${message.subject}): ${result.error}`
      );
      // Leave the message unread — operator can investigate, next run retries.
    }

    summary.results.push({ messageId: message.id, subject: message.subject, result });
  }

  if (summary.fetched > 0) {
    console.log(
      `[Poll] ${mailbox}: fetched=${summary.fetched} ingested=${summary.ingested} failed=${summary.failed}`
    );
  }
  return summary;
}

async function listUnread(token: string, mailbox: string): Promise<GraphMessage[]> {
  // Newest-first: ensures freshly arrived mail is always within the page even
  // when older unread messages can't be ingested (e.g. spam, system notifications,
  // domains that don't map to a project) and stay unread forever.
  const url =
    `${GRAPH_BASE_URL}/users/${encodeURIComponent(mailbox)}/mailFolders('Inbox')/messages` +
    `?$filter=isRead eq false` +
    `&$select=${SELECT}` +
    `&$orderby=receivedDateTime desc` +
    `&$top=${MAX_PER_POLL}`;
  return listUnhandled(token, url, MAX_LIST_PAGES.unread, { list: 'unread', query: url });
}

/**
 * Inbox mail received since `start`, read or not. Read mail with no category
 * is mail someone opened before ZapDesk logged it (#804).
 */
async function listReceivedSince(
  token: string,
  mailbox: string,
  start: Date
): Promise<GraphMessage[]> {
  const url =
    `${GRAPH_BASE_URL}/users/${encodeURIComponent(mailbox)}/mailFolders('Inbox')/messages` +
    `?$filter=receivedDateTime ge ${start.toISOString()}` +
    `&$select=${SELECT}` +
    `&$orderby=receivedDateTime desc` +
    `&$top=${CATCH_UP_PAGE}`;
  // The start moves on every poll once `MAIL_POLL_SINCE` is over a week old,
  // so the saved position is tied to the mailbox and the setting, not the URL.
  // A resumed position still carries the `$filter` of the scan that saved it,
  // so `notBefore` drops what it returns from before today's start (#822).
  return listUnhandled(token, url, MAX_LIST_PAGES.catchUp, {
    list: 'catchUp',
    query: `${mailbox}|${process.env.MAIL_POLL_SINCE ?? ''}`,
    notBefore: start,
  });
}

/**
 * Up to `MAX_PER_POLL` messages from a list, newest first, skipping any
 * ZapDesk has already handled, reading on through `@odata.nextLink` for at
 * most `maxPages` pages.
 *
 * The category is skipped here rather than in the query. Graph documents
 * `not(collection/any(...))` only for directory objects, not for messages, and
 * a message query that sorts must filter on the sort property first or fail
 * with `InefficientFilter`. So handled mail still fills list pages, and
 * stopping at the first page let 25 handled messages that were marked unread
 * again (or 100 newer handled ones in the catch-up window) hide older mail on
 * every poll.
 *
 * A poll reads page 1, then carries on from where the last poll stopped (the
 * saved `@odata.nextLink`), for at most `maxPages` pages in all. So each poll
 * looks further down the list until it reaches the end, then starts again from
 * the top. However much handled mail there is, older mail is reached within
 * a few polls.
 *
 * Graph keeps the original query, `$filter` included, inside
 * `@odata.nextLink`, so a saved position for the catch-up still admits mail
 * from the window the scan started with. With `notBefore` set, mail received
 * before it is dropped here, before it can count towards `MAX_PER_POLL` or be
 * logged (#822). Page 1 is always built from the current start, so it loses
 * nothing to this.
 */
async function listUnhandled(
  token: string,
  firstUrl: string,
  maxPages: number,
  scan: { list: ScanList; query: string; notBefore?: Date }
): Promise<GraphMessage[]> {
  const store = scanCursors();
  const notBefore = scan.notBefore?.getTime();
  const inWindow = (m: GraphMessage) => {
    if (notBefore === undefined || !m.receivedDateTime) return true;
    const received = Date.parse(m.receivedDateTime);
    return Number.isNaN(received) || received >= notBefore;
  };
  const unhandled = (messages: GraphMessage[]) =>
    messages.filter((m) => !isHandled(m) && inWindow(m));

  // Page 1 every time, so fresh mail is never held up behind a deep scan.
  const first = await listMessages(token, firstUrl);
  const found = unhandled(first.messages);
  if (!first.nextLink) {
    store.delete(scan.list); // The whole list fits on one page: nothing deeper.
    return found.slice(0, MAX_PER_POLL);
  }
  if (found.length >= MAX_PER_POLL) return found.slice(0, MAX_PER_POLL);

  // Carry on where the last poll stopped, if it stopped part-way through.
  let url: string | undefined = first.nextLink;
  let fromCursor = false;
  const saved = store.get(scan.list);
  if (
    saved &&
    saved.query === scan.query &&
    Date.now() - saved.savedAt < SCAN_CURSOR_MAX_AGE_MS &&
    saved.nextLink.startsWith(`${GRAPH_BASE_URL}/`)
  ) {
    url = saved.nextLink;
    fromCursor = true;
  }

  for (let pages = 1; url && pages < maxPages && found.length < MAX_PER_POLL; pages++) {
    let page: { messages: GraphMessage[]; nextLink?: string };
    try {
      page = await listMessages(token, url);
    } catch (err) {
      if (!fromCursor) throw err;
      // A saved link Graph no longer accepts: start the scan again from page 2.
      console.warn(`[Poll] saved ${scan.list} scan position failed; starting again:`, err);
      fromCursor = false;
      url = first.nextLink;
      continue;
    }
    fromCursor = false;
    found.push(...unhandled(page.messages));
    url = page.nextLink;
  }

  if (url) {
    // Not at the end of the list: the next poll picks up from here.
    store.set(scan.list, { query: scan.query, nextLink: url, savedAt: Date.now() });
  } else {
    // Reached the end: the next scan starts again from the top.
    store.delete(scan.list);
  }
  return found.slice(0, MAX_PER_POLL);
}

async function listMessages(
  token: string,
  url: string
): Promise<{ messages: GraphMessage[]; nextLink?: string }> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${token}`,
      // HTML so `<img src="cid:...">` references survive — we rewrite them
      // post-upload to keep pasted screenshots inline. The body is sanitised
      // and signature-stripped in `email-clean.ts` before storage.
      Prefer: 'outlook.body-content-type="html"',
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Graph list-messages failed (${res.status}): ${text}`);
  }
  const json = (await res.json()) as { value?: GraphMessage[]; '@odata.nextLink'?: string };
  const next = json['@odata.nextLink'];
  // The token goes with the request, so only ever follow a link back to Graph.
  const nextLink = next?.startsWith(`${GRAPH_BASE_URL}/`) ? next : undefined;
  return { messages: json.value || [], nextLink };
}

/**
 * Read a response body, giving up once it passes `limit` bytes.
 *
 * `Content-Length` is absent on a chunked response, which is the normal case
 * for a large file from OneDrive/SharePoint — exactly when the cap matters.
 * Buffering first and measuring afterwards therefore checked the size only
 * once the whole file was already in memory, so the limit bounded what was
 * *kept*, never what was *read*.
 *
 * Accumulating chunk by chunk and cancelling on the first one that crosses the
 * line bounds it in both cases. Returns null when the limit is passed, so the
 * caller can fall back to a link.
 */
async function readCapped(res: Response, limit: number): Promise<Buffer | null> {
  if (!res.body) {
    // No stream to read incrementally (a mocked or already-buffered response).
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.byteLength > limit ? null : buf;
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function fetchAttachments(
  token: string,
  mailbox: string,
  messageId: string
): Promise<IngestEmailAttachment[]> {
  // `$expand=microsoft.graph.itemAttachment/item` is required for forwarded
  // .eml previews to include the inner message subject; without it `item` is
  // null and we can't surface a useful note.
  const url =
    `${GRAPH_BASE_URL}/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(messageId)}/attachments` +
    `?$expand=microsoft.graph.itemAttachment/item`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Graph list-attachments failed (${res.status}): ${await res.text()}`);
  }
  const json = (await res.json()) as { value?: GraphAttachment[] };
  const result: IngestEmailAttachment[] = [];

  for (const a of json.value || []) {
    const filename = a.name || `attachment-${a.id}`;
    const contentType = a.contentType || 'application/octet-stream';

    switch (a['@odata.type']) {
      case '#microsoft.graph.fileAttachment': {
        if (!a.contentBytes) {
          console.warn(
            `[Poll] fileAttachment ${a.id} (${filename}) has no contentBytes — skipping`
          );
          continue;
        }
        // Inline files (pasted screenshots, signature images) are kept: the
        // body fetch is HTML now, so `<img src="cid:...">` references can be
        // rewritten to point at the uploaded DevOps URL.
        result.push({
          filename,
          contentType,
          content: a.contentBytes,
          contentId: a.contentId || undefined,
          isInline: Boolean(a.isInline),
        });
        break;
      }
      case '#microsoft.graph.referenceAttachment': {
        // Outlook converts files >35 MB (and any file when "Modern Attachments"
        // is enabled) to OneDrive / SharePoint links. Try the direct download
        // URL when Graph exposes it; otherwise surface the source URL so the
        // agent can click through.
        const downloadUrl = a['@microsoft.graph.downloadUrl'];
        // `sourceUrl` is documented on the beta `referenceAttachment` resource
        // only; a v1.0 response routinely omits it. It is read opportunistically
        // rather than relied on, and the `unavailable` note below is what runs
        // in the normal case.
        const sourceUrl = a.sourceUrl;
        if (downloadUrl) {
          try {
            const fileRes = await fetch(downloadUrl, {
              signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
            });
            if (fileRes.ok) {
              const declared = Number(fileRes.headers.get('content-length'));
              if (declared > MAX_DOWNLOAD_BYTES) {
                console.warn(
                  `[Poll] referenceAttachment ${a.id} (${filename}) is ${declared} bytes — over the ${MAX_DOWNLOAD_BYTES} limit, falling back to link`
                );
              } else {
                const buf = await readCapped(fileRes, MAX_DOWNLOAD_BYTES);
                if (!buf) {
                  console.warn(
                    `[Poll] referenceAttachment ${a.id} (${filename}) exceeded the ${MAX_DOWNLOAD_BYTES} limit while downloading — falling back to link`
                  );
                } else {
                  result.push({
                    filename,
                    contentType,
                    content: buf.toString('base64'),
                    referenceUrl: sourceUrl,
                  });
                  break;
                }
              }
            } else {
              console.warn(
                `[Poll] referenceAttachment ${a.id} (${filename}) downloadUrl returned ${fileRes.status} — falling back to link`
              );
            }
          } catch (err) {
            console.warn(
              `[Poll] referenceAttachment ${a.id} (${filename}) download failed — falling back to link:`,
              err
            );
          }
        }
        if (sourceUrl) {
          result.push({ filename, contentType, referenceUrl: sourceUrl });
        } else {
          // Neither a download nor a link. Record it on the ticket rather than
          // dropping it: the message is marked read either way, so a silent
          // skip loses the file permanently and tells nobody it existed.
          console.warn(
            `[Poll] referenceAttachment ${a.id} (${filename}) has neither downloadUrl nor sourceUrl — recording as unavailable`
          );
          result.push({ filename, contentType, unavailable: true });
        }
        break;
      }
      case '#microsoft.graph.itemAttachment': {
        // Forwarded .eml — Graph won't give us bytes through this endpoint, so
        // record a tagged note so the message doesn't vanish silently. A
        // future change can fetch the inner MIME and re-ingest.
        result.push({
          filename,
          contentType,
          itemSubject: a.item?.subject || filename,
        });
        break;
      }
      default: {
        console.warn(`[Poll] unknown attachment type ${a['@odata.type']} (${filename}) — skipping`);
      }
    }
  }
  return result;
}

/**
 * The categories a message has now, read just before it is tagged.
 *
 * Graph replaces the whole `categories` collection on a PATCH, so sending the
 * list captured when the message was listed reverted any category someone
 * changed in Outlook while it was being logged (#822). If the read fails, the
 * listed categories are used instead: tagging the message is what stops it
 * being logged twice, so that must not depend on this read. A change made in
 * the moment between this read and the PATCH can still be lost; that window
 * is one round trip, not the whole attachment fetch and ingest.
 */
async function currentCategories(
  token: string,
  mailbox: string,
  message: GraphMessage
): Promise<string[]> {
  const listed = message.categories ?? [];
  try {
    const res = await fetch(
      `${GRAPH_BASE_URL}/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(message.id)}?$select=categories`,
      {
        signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (!res.ok) {
      console.warn(
        `[Poll] could not re-read categories of ${message.id} (${res.status}); using the listed ones`
      );
      return listed;
    }
    const json = (await res.json()) as { categories?: unknown };
    if (!Array.isArray(json.categories)) return listed;
    return json.categories.filter((c): c is string => typeof c === 'string');
  } catch (err) {
    console.warn(
      `[Poll] could not re-read categories of ${message.id}; using the listed ones:`,
      err
    );
    return listed;
  }
}

/**
 * Mark a message read and tag it `ZapDesk`, keeping any categories people gave
 * it, as they are now (see `currentCategories`). The tag is what stops it
 * being logged again (#804).
 */
async function markHandled(token: string, mailbox: string, message: GraphMessage): Promise<void> {
  const messageId = message.id;
  const current = await currentCategories(token, mailbox, message);
  const categories = [...new Set([...current, HANDLED_CATEGORY])];
  const res = await fetch(
    `${GRAPH_BASE_URL}/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(messageId)}`,
    {
      method: 'PATCH',
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ isRead: true, categories }),
    }
  );
  if (!res.ok) {
    const text = await res.text();
    // Don't throw — failing to flag-as-read just means we'll re-process the
    // message next poll. Worst case is a duplicate ticket; better than
    // dropping the entire poll.
    console.warn(`[Poll] failed to mark ${messageId} read (${res.status}): ${text}`);
  }
}
