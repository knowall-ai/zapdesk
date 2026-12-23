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

// The headers are read by hand, not by one regular expression: the text is
// whatever a caller sends, and a pattern whose name and whitespace overlap
// took quadratic time on a long run of spaces (#712 review, CWE-1333). Only
// the opening of the text is looked at, and each step below moves forward.
//
//   Imported from Zendesk #N · requester Name (address) · created STAMP …
//   From Zendesk · Name · STAMP · public reply | internal note

/** More than any header the import writes; nothing past it is read. */
const MAX_HEADER = 1000;
const SEPARATORS = ['&middot;', '·'];
const STAMP = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC/;
const SPACE = /\s/;

/**
 * The header text a description or comment opens with: past the tags and
 * whitespace before it, up to the next tag. Only the opening counts; a header
 * quoted later in a body is somebody else's (#821). A name never holds `<`
 * (the import escapes it), so the header ends at the next tag.
 */
function headerLine(html: string): string {
  const head = html.slice(0, MAX_HEADER);
  let i = 0;
  while (i < head.length) {
    if (SPACE.test(head[i])) {
      i++;
    } else if (head[i] === '<') {
      // Past the whole tag: a `>` in a quoted attribute does not end it.
      const end = tagEnd(head, i);
      if (end < 0) return '';
      i = end;
    } else {
      break;
    }
  }
  const tag = head.indexOf('<', i);
  return head.slice(i, tag < 0 ? head.length : tag);
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && SPACE.test(text[i])) i++;
  return i;
}

/** The length of the separator at `i`, or 0 when there is none. */
function separatorAt(text: string, i: number): number {
  return SEPARATORS.find((s) => text.startsWith(s, i))?.length ?? 0;
}

/** Where the next separator starts, at or after `from`, or -1. */
function nextSeparator(text: string, from: number): number {
  for (let i = from; i < text.length; i++) if (separatorAt(text, i)) return i;
  return -1;
}

/** What follows `text` at `i` once the whitespace there, if any, is passed. */
function afterSpace(text: string, i: number, expected: string): number {
  const at = skipSpace(text, i);
  return text.startsWith(expected, at) ? at + expected.length : -1;
}

/**
 * A requester the header names, raw: the name, then the address in brackets
 * when there is one that looks like an address.
 */
function splitRequester(raw: string): { name: string; email: string | null } {
  const text = raw.trimEnd();
  const open = text.lastIndexOf('(');
  if (open >= 2 && text[open - 1] === ' ' && text.endsWith(')')) {
    const address = text.slice(open + 1, -1);
    if (!/[()\s<]/.test(address) && address.slice(1, -1).includes('@')) {
      return { name: text.slice(0, open - 1), email: address };
    }
  }
  return { name: text || raw, email: null };
}

/** The requester header a description opens with, raw, or null. */
function parseRequester(html: string): { name: string; email: string | null } | null {
  const line = headerLine(html);
  const prefix = 'Imported from Zendesk #';
  if (!line.startsWith(prefix)) return null;
  let i = prefix.length;
  while (i < line.length && line[i] >= '0' && line[i] <= '9') i++;
  if (i === prefix.length) return null;
  i = skipSpace(line, i);
  const separator = separatorAt(line, i);
  if (!separator) return null;
  i = afterSpace(line, i + separator, 'requester ');
  if (i < 0) return null;
  const rest = line.slice(i);
  // The name ends at the first separator that `created STAMP` follows.
  for (let j = nextSeparator(rest, 1); j >= 0; j = nextSeparator(rest, j + 1)) {
    const at = afterSpace(rest, j + separatorAt(rest, j), 'created ');
    if (at >= 0 && STAMP.test(rest.slice(at, at + 20))) return splitRequester(rest.slice(0, j));
  }
  return null;
}

/** The comment header a comment opens with, raw, or null. */
function parseComment(html: string): { author: string; stamp: string; kind: string } | null {
  const line = headerLine(html);
  const prefix = 'From Zendesk';
  if (!line.startsWith(prefix)) return null;
  const i = skipSpace(line, prefix.length);
  const separator = separatorAt(line, i);
  if (!separator) return null;
  const rest = line.slice(i + separator);
  // After the name: a separator, the time, a separator and the kind.
  const tail = (j: number): { stamp: string; kind: string } | null => {
    let at = skipSpace(rest, j + separatorAt(rest, j));
    const stamp = STAMP.exec(rest.slice(at, at + 20));
    if (!stamp) return null;
    at = skipSpace(rest, at + stamp[0].length);
    const next = separatorAt(rest, at);
    if (!next) return null;
    at = skipSpace(rest, at + next);
    const kind = ['public reply', 'internal note'].find((k) => rest.startsWith(k, at));
    return kind ? { stamp: stamp[1], kind } : null;
  };
  // A name is at least one character; one of only whitespace still counts as
  // a header (the import's "unknown" reads as no author either way).
  const lead = skipSpace(rest, 0);
  for (let j = nextSeparator(rest, lead + 1); j >= 0; j = nextSeparator(rest, j + 1)) {
    const found = tail(j);
    if (found) return { author: rest.slice(0, j), ...found };
  }
  const found = lead >= 1 && separatorAt(rest, lead) ? tail(lead) : null;
  return found ? { author: rest.slice(0, lead), ...found } : null;
}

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
  const header = parseRequester(descriptionHtml ?? '');
  if (!header) return null;
  const name = nameOrNull(header.name);
  if (!name) return null;
  return { name, email: header.email ? unescape(header.email) : null };
}

/**
 * The original author (null when the import knew none), time and kind an
 * imported comment opens with, or null when it opens with no such header.
 */
export function zendeskCommentOrigin(
  html: string | undefined
): { author: string | null; at: Date | null; internal: boolean } | null {
  const header = parseComment(html ?? '');
  if (!header) return null;
  return {
    author: nameOrNull(header.author),
    at: utcDate(header.stamp),
    internal: header.kind === 'internal note',
  };
}

// What a reader could see a caller's text open with (#712 review). The
// refusals below are checked on the HTML the caller sends, but the screen
// reads what DevOps stores, after its sanitizer: `<style>x</style>From
// Zendesk · …` stored without the style element, or `&#183;` stored as `·`,
// would open with a header the raw text does not. So the opening is also read
// as plain text -- tags and comments dropped, entities decoded, invisible and
// direction marks removed, whitespace collapsed -- both with the contents of
// raw-text elements such as <style> dropped and with them kept, as sanitizers
// differ, and any text that then opens like an import header is refused.
//
// It fails closed: where the scan cannot tell what follows (a tag, comment or
// raw-text element left open) before the visible text has ruled a header out,
// the text is refused. There is no length cap to fail open at: the scan moves
// forward only, so it is linear in the text, and it stops once it has read
// PLAIN_ENOUGH visible characters.

/** Enough plain text to hold the longest opening below. */
const PLAIN_ENOUGH = 32;
const IMPORT_OPENINGS = ['from zendesk', 'imported from zendesk'];
/** Elements whose contents are text, not markup, and that sanitizers drop. */
const RAW_TEXT = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'template',
]);
const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  middot: '·',
  centerdot: '·',
  shy: '',
  zwsp: '',
  zwnj: '',
  zwj: '',
  lrm: '',
  rlm: '',
};
const TAG_NAME = /^<\/?([a-z][a-z0-9-]*)/;
// Sticky, so it is tried at one place without slicing the text. Leading zeros
// are skipped first: `&#x0000046;` is still F.
const ENTITY = /&(?:#x0*([0-9a-f]{1,6})|#0*(\d{1,7})|([a-z][a-z0-9]{1,31}));?/iy;
/** Characters that show as nothing: soft hyphen, zero-width and direction marks. */
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

function decodeEntity(match: RegExpExecArray): string {
  const code = match[1] ? parseInt(match[1], 16) : match[2] ? Number(match[2]) : NaN;
  if (!Number.isNaN(code)) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  return NAMED[match[3].toLowerCase()] ?? match[0];
}

/**
 * Just past the `>` that ends the tag opened at `i`, or -1 when it is not
 * closed. A `>` inside a quoted attribute value does not end it.
 */
function tagEnd(html: string, i: number): number {
  let quote = '';
  let last = '';
  for (let j = i + 1; j < html.length; j++) {
    const c = html[j];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '>') {
      return j + 1;
    } else if ((c === '"' || c === "'") && last === '=') {
      quote = c;
    }
    if (!SPACE.test(c)) last = c;
  }
  return -1;
}

/**
 * Just past the end of the comment `<!--` opens at `i`, or -1: the first
 * `-->` or `--!>`, and `<!-->` or `<!--->` at once, as in HTML.
 */
function commentEnd(html: string, i: number): number {
  if (html.startsWith('>', i + 4)) return i + 5;
  if (html.startsWith('->', i + 4)) return i + 6;
  for (let j = i + 4; j < html.length; j++) {
    if (html.startsWith('-->', j)) return j + 3;
    if (html.startsWith('--!>', j)) return j + 4;
  }
  return -1;
}

/** Where the raw-text element `name` closes, at or after `from`, or -1. */
function rawTextClose(lower: string, name: string, from: number): number {
  const close = `</${name}`;
  for (let at = lower.indexOf(close, from); at >= 0; at = lower.indexOf(close, at + 1)) {
    const next = lower[at + close.length] ?? '';
    if (next === '>' || next === '/' || SPACE.test(next)) return at;
  }
  return -1;
}

/**
 * The opening of `html` as plain text, lower case, whitespace collapsed;
 * whether the scan stopped where it could not tell what follows; and whether
 * a tag it passed ends in a different place by the quote-aware rule than at
 * its first `>`.
 */
function plainOpening(
  html: string,
  dropRawText: boolean,
  quoteAware: boolean
): { text: string; open: boolean; ambiguous: boolean } {
  const lower = html.toLowerCase();
  let out = '';
  const add = (text: string) => {
    for (const c of text) {
      if (INVISIBLE.test(c)) continue;
      if (SPACE.test(c)) {
        if (out && !out.endsWith(' ')) out += ' ';
      } else {
        out += c.toLowerCase();
      }
    }
  };
  let ambiguous = false;
  let i = 0;
  while (i < html.length && out.length < PLAIN_ENOUGH) {
    const c = html[i];
    if (c === '<' && /[a-z/!?]/.test(lower[i + 1] ?? '')) {
      if (html.startsWith('<!--', i)) {
        const end = commentEnd(html, i);
        if (end < 0) return { text: out, open: true, ambiguous };
        i = end;
        continue;
      }
      // Both ends, until they first disagree; linear, as the scan then moves
      // past the farther end, or stops looking at the quote-aware one.
      const naive = html.indexOf('>', i + 1) + 1 || -1;
      const aware = quoteAware || !ambiguous ? tagEnd(html, i) : naive;
      if (aware !== naive) ambiguous = true;
      const end = quoteAware ? aware : naive;
      if (end < 0) return { text: out, open: true, ambiguous };
      const name = TAG_NAME.exec(lower.slice(i, Math.min(end, i + 40)))?.[1];
      const opening = lower[i + 1] !== '/';
      i = end;
      // HTML ignores the slash of `<style/>`, which still opens the element.
      if (dropRawText && opening && name && RAW_TEXT.has(name)) {
        const close = rawTextClose(lower, name, i);
        if (close < 0) return { text: out, open: true, ambiguous };
        i = close;
      }
    } else if (c === '&') {
      ENTITY.lastIndex = i;
      const entity = ENTITY.exec(html);
      if (entity) {
        add(decodeEntity(entity));
        i += entity[0].length;
      } else {
        add(c);
        i++;
      }
    } else {
      add(c);
      i++;
    }
  }
  return { text: out, open: false, ambiguous };
}

/**
 * Could a reader see this text open with "From Zendesk" or "Imported from
 * Zendesk", in any case, once it is stored and shown? Where the scan cannot
 * tell, yes, unless the text it did read already rules that out.
 */
function opensLikeImportHeader(html: string): boolean {
  // Where a tag ends is ambiguous too: HTML skips a quoted attribute value,
  // but not a quote in `<b =">` or `<b a=b=">`, which ends at the next `>`.
  // Rather than follow every rule, the text is read both ways -- skipping
  // quoted values, and ending each tag at its first `>` -- and refused if
  // either opens like a header. A mix of the two (one tag each way) is not
  // read, so where the rules disagree on any tag before the header could
  // start, text that mentions Zendesk at all is refused (#712 review).
  let ambiguous = false;
  const claims = [true, false].some((dropRawText) =>
    [true, false].some((quoteAware) => {
      const scan = plainOpening(html, dropRawText, quoteAware);
      ambiguous ||= scan.ambiguous;
      return IMPORT_OPENINGS.some(
        (opening) => scan.text.startsWith(opening) || (scan.open && opening.startsWith(scan.text))
      );
    })
  );
  return claims || (ambiguous && mentionsZendesk(html));
}

/** How much of the text is looked through for the word below. */
const MENTION_WINDOW = 2000;
const NAIVE_TAG = /<[^>]*>/g;

/**
 * Does the opening of the text mention Zendesk, in any case, once entities
 * are decoded and invisible characters dropped, with or without its tags?
 */
function mentionsZendesk(html: string): boolean {
  const head = html.slice(0, MENTION_WINDOW);
  let text = '';
  for (let i = 0; i < head.length; ) {
    ENTITY.lastIndex = i;
    const entity = head[i] === '&' ? ENTITY.exec(head) : null;
    if (entity) {
      text += decodeEntity(entity);
      i += entity[0].length;
    } else {
      text += head[i++];
    }
  }
  const plain = [...text]
    .filter((c) => !INVISIBLE.test(c))
    .join('')
    .toLowerCase();
  return plain.includes('zendesk') || plain.replace(NAIVE_TAG, '').includes('zendesk');
}

/**
 * Does this text open with the header the import writes? The comment endpoint
 * refuses such text: on an imported ticket the header decides the displayed
 * author, so writing it would put a comment under somebody else's name. Only
 * the import produces it, and it does not come through that endpoint. Text
 * that could be stored or shown opening with "From Zendesk" or "Imported from
 * Zendesk" is refused as well (see plainOpening).
 */
export function claimsZendeskOrigin(text: string): boolean {
  return zendeskCommentOrigin(text) !== null || opensLikeImportHeader(text);
}

/**
 * Does this description open with the requester header the import writes? On
 * a ticket tagged `zendesk-import` that header decides the requester shown, so
 * ZapDesk's own create and edit routes refuse it, and anything that could be
 * stored or shown opening like it (#712 review).
 */
export function claimsZendeskRequester(descriptionHtml: string): boolean {
  return parseRequester(descriptionHtml) !== null || opensLikeImportHeader(descriptionHtml);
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

/**
 * Kept or changed requester? An edit may send back the header a description
 * already opens with, naming the same requester or, where the import recorded
 * none ("requester unknown"), none; it may not add a header or change the
 * name (#712 review).
 */
export function keepsZendeskRequester(before: string | undefined, after: string): boolean {
  if (!parseRequester(before ?? '') || !parseRequester(after)) return false;
  const was = zendeskRequester(before);
  const now = zendeskRequester(after);
  if (!was || !now) return !was && !now;
  return was.name === now.name && was.email === now.email;
}

/**
 * The refusal for required fields that carry an import header, or null. Field
 * names are matched in any case, as DevOps does. A description may not open
 * with the requester header, nor `System.History` (a comment) with the comment
 * header: either would put the text under the header's name (#712 review).
 */
export function zendeskFieldsRefusal(fields: Record<string, string>): string | null {
  for (const [field, value] of Object.entries(fields)) {
    const name = field.toLowerCase();
    if (name === 'system.description' && claimsZendeskRequester(value)) {
      return ZENDESK_REQUESTER_REFUSAL;
    }
    if (name === 'system.history' && claimsZendeskOrigin(value)) return ZENDESK_COMMENT_REFUSAL;
  }
  return null;
}

/** The refusals the ticket routes give for the claims above. */
export const ZENDESK_TAG_REFUSAL = `The ${ZENDESK_IMPORT_TAG} tag is set only by the Zendesk import.`;
export const ZENDESK_REQUESTER_REFUSAL =
  'A description cannot begin with a Zendesk import header ("Imported from Zendesk #… · requester …").';
export const ZENDESK_COMMENT_REFUSAL = 'A comment cannot begin with a Zendesk import header.';
