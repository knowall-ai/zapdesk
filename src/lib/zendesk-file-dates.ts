/**
 * When a file imported from Zendesk was really sent (#800).
 *
 * The Zendesk import attaches every file of a ticket in one update, so DevOps
 * dates them all to the import. The imported comments still carry their
 * original times in their header ("From Zendesk · name · 2025-11-17 10:46 UTC")
 * and the email that sent a file links it by name
 * (`.../attachments/token/<token>/?name=report.pdf`). A file DevOps labels
 * "From Zendesk" takes the time of the one imported comment that links its
 * name. A file no comment links, or that two comments at different times link,
 * keeps its DevOps date: a guess would look as certain as a fact.
 */

/** The comment attribute the Zendesk import puts on every file it attaches. */
export const ZENDESK_FILE_COMMENT = 'From Zendesk';

const SEP = '(?:&middot;|·)';
// Only the header the importer opens a comment or description with: nothing
// but tags and whitespace before it. A header quoted later in the body is
// another comment's time, not this one's (#821).
const OPENING = '^(?:\\s|<[^>]*>)*';
const COMMENT_STAMP = new RegExp(
  `${OPENING}From Zendesk\\s*${SEP}[^<]*?${SEP}\\s*(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}) UTC`
);
const DESCRIPTION_STAMP = new RegExp(
  `${OPENING}Imported from Zendesk #\\d+[^<]*?created (\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}) UTC`
);

/**
 * The characters scripts/zendesk-export.mjs replaces with `_` when it saves an
 * attachment; the importer uploads that saved name. Mirrors the exporter
 * exactly (a test compares the two).
 */
export const EXPORT_UNSAFE_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;

/**
 * The key a Zendesk file is dated by: its name as the importer uploaded it
 * (the exporter's rewrite), trimmed and lower-cased. Applied both to the names
 * comments link and to the DevOps attachment name, so `report:final.pdf` and
 * `report_final.pdf`, which both arrive as `report_final.pdf`, share one key
 * and become ambiguous when linked at different times (#821).
 */
export function zendeskFileKey(name: string): string {
  return name.replace(EXPORT_UNSAFE_CHARS, '_').trim().toLowerCase();
}
/**
 * A link to a Zendesk attachment and the name it gives the file, plain
 * (`/attachments/token/x/?name=a.png`) or rewritten by a mail link scanner
 * that turns `/` into `_` and `%` into `-` (`_attachments_token_x_-3Fname-3Da.png`).
 */
const NAMED_LINK = /attachments[/_]token[/_][^"'\s<>]*?(?:\?|-3F)name(=|-3D)([^&"'\s<>]+)/gi;

/** The original time an imported comment or description was written, or null. */
export function importedStamp(html: string): Date | null {
  const match = html.match(COMMENT_STAMP) ?? html.match(DESCRIPTION_STAMP);
  if (!match) return null;
  const date = new Date(`${match[1].replace(' ', 'T')}:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Percent-decode `value` up to `depth` times. A plain link is encoded once, so
 * one pass gives the name (`report%2520final.pdf` is the file
 * `report%20final.pdf`); a scanner encodes the link it wraps once more.
 */
function decode(value: string, depth: number): string {
  let out = value.replace(/\+/g, ' ');
  for (let i = 0; i < depth; i++) {
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch {
      break;
    }
  }
  return out;
}

/** The file names Zendesk attachment links in `html` name, lower-cased. */
export function linkedFileNames(html: string): Set<string> {
  const names = new Set<string>();
  for (const [, sep, raw] of html.replace(/&amp;/g, '&').matchAll(NAMED_LINK)) {
    // A plain link's name already stops at the next `&`, so one decode gives it.
    // A scanner's `-XX` stands for `%XX`, and its link is encoded twice. The
    // first decode restores the original link, whose `&` starts the next query
    // parameter (`name=a.pdf&download=1`); an `&` inside the name is still
    // encoded at that point, so the name is cut there and decoded once more.
    const name =
      sep === '='
        ? decode(raw, 1)
        : decode(decode(raw.replace(/-([0-9A-F]{2})/gi, '%$1'), 1).split('&')[0], 1);
    names.add(name.trim().toLowerCase());
  }
  return names;
}

/**
 * The original time of each file linked from the imported comments (and
 * description) in `htmls`, for the files only one time links, keyed by
 * `zendeskFileKey`: two names the import saves under one name are one file
 * here, so linked at different times they are dropped as ambiguous (#821).
 */
export function zendeskFileTimes(htmls: string[]): Map<string, Date> {
  const times = new Map<string, Date | null>();
  for (const html of htmls) {
    const stamp = importedStamp(html);
    if (!stamp) continue;
    const keys = new Set([...linkedFileNames(html)].map(zendeskFileKey));
    for (const name of keys) {
      const seen = times.get(name);
      if (seen === undefined) times.set(name, stamp);
      else if (seen && seen.getTime() !== stamp.getTime()) times.set(name, null);
    }
  }
  const sure = new Map<string, Date>();
  for (const [name, date] of times) if (date) sure.set(name, date);
  return sure;
}
