/**
 * Who really raised an imported Zendesk ticket and wrote each of its comments
 * (#712).
 *
 * scripts/zendesk-import.ts writes every ticket through one PAT, so DevOps
 * names that account as the creator and as the author of every comment, dated
 * the day of the import. The import opens the description with the original
 * requester ("Imported from Zendesk #N · requester Name (address) · created
 * …") and each comment with its original author, time and kind ("From Zendesk
 * · Name · 2025-11-17 10:46 UTC · public reply"). On a ticket tagged
 * `zendesk-import` ZapDesk reads those back for display only: nothing is
 * written to DevOps, and customer mail still goes only by the `email` /
 * `email-from:` tags, which imports never get.
 */

/** The tag the Zendesk import puts on every ticket it writes. */
export const ZENDESK_IMPORT_TAG = 'zendesk-import';

const SEP = '(?:&middot;|·)';
// Only the header the import opens a description or comment with: nothing but
// tags and whitespace before it. A header quoted later in a body is somebody
// else's (#821).
const OPENING = '^(?:\\s|<[^>]*>)*';
const STAMP = '(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}) UTC';
// A name never holds `<` (the import escapes it); the address, in brackets, is
// optional and only taken when it looks like one.
const REQUESTER = new RegExp(
  `${OPENING}Imported from Zendesk #\\d+\\s*${SEP}\\s*requester ([^<]+?)` +
    `(?: \\(([^()\\s<]+@[^()\\s<]+)\\))?\\s*${SEP}\\s*created ${STAMP}`
);
const COMMENT = new RegExp(
  `${OPENING}From Zendesk\\s*${SEP}\\s*([^<]+?)\\s*${SEP}\\s*${STAMP}\\s*${SEP}\\s*(public reply|internal note)`
);

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

/** The text the import escaped back as written, trimmed. */
function unescape(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (e) => ENTITIES[e]).trim();
}

/** A name the import wrote, or null where it recorded none. */
function nameOrNull(raw: string): string | null {
  const name = unescape(raw);
  return name && name.toLowerCase() !== 'unknown' ? name : null;
}

function utcDate(stamp: string): Date | null {
  const date = new Date(`${stamp.replace(' ', 'T')}:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Whether a ticket's tags (`a; b` or a list) mark it as imported from Zendesk. */
export function isZendeskImport(tags: string | string[] | undefined): boolean {
  const list = Array.isArray(tags) ? tags : (tags ?? '').split(';');
  return list.some((t) => t.trim().toLowerCase() === ZENDESK_IMPORT_TAG);
}

/** The original requester an imported description names, or null. */
export function zendeskRequester(
  descriptionHtml: string | undefined
): { name: string; email: string | null } | null {
  const match = (descriptionHtml ?? '').match(REQUESTER);
  if (!match) return null;
  const name = nameOrNull(match[1]);
  if (!name) return null;
  return { name, email: match[2] ? unescape(match[2]) : null };
}

/**
 * The original author (null when the import knew none), time and kind an
 * imported comment opens with, or null when it opens with no such header.
 */
export function zendeskCommentOrigin(
  html: string | undefined
): { author: string | null; at: Date | null; internal: boolean } | null {
  const match = (html ?? '').match(COMMENT);
  if (!match) return null;
  return {
    author: nameOrNull(match[1]),
    at: utcDate(match[2]),
    internal: match[3] === 'internal note',
  };
}

/**
 * Does this text open with the header the import writes? The comment endpoint
 * refuses such text: on an imported ticket the header decides the displayed
 * author, so writing it would put a comment under somebody else's name. Only
 * the import produces it, and it does not come through that endpoint.
 */
export function claimsZendeskOrigin(text: string): boolean {
  return zendeskCommentOrigin(text) !== null;
}

/**
 * Does this description open with the requester header the import writes? On
 * a ticket tagged `zendesk-import` that header decides the requester shown, so
 * ZapDesk's own create and edit routes refuse it (#712 review).
 */
export function claimsZendeskRequester(descriptionHtml: string): boolean {
  return REQUESTER.test(descriptionHtml);
}

/**
 * Would these tags newly mark a ticket as imported from Zendesk? Only the
 * import may add the tag; a ticket that already has it keeps it when its tags
 * are sent back unchanged (#712 review).
 */
export function addsZendeskImportTag(
  before: string | string[] | undefined,
  after: string | string[] | undefined
): boolean {
  return isZendeskImport(after) && !isZendeskImport(before);
}

/** The refusals the ticket routes give for the two claims above. */
export const ZENDESK_TAG_REFUSAL = `The ${ZENDESK_IMPORT_TAG} tag is set only by the Zendesk import.`;
export const ZENDESK_REQUESTER_REFUSAL =
  'A description cannot begin with a Zendesk import header ("Imported from Zendesk #… · requester …").';
