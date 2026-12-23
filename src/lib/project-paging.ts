/**
 * Reads every page of an Azure DevOps project list (#845).
 *
 * `_apis/projects` returns 100 projects unless asked for more, and an
 * organisation with more gets the rest only by following the continuation
 * token DevOps sends in the `x-ms-continuationtoken` response header. Without
 * this, projects after the first 100 silently dropped out of the ticket lists,
 * the email domain map and the SLA map.
 */

/** Projects asked for per page. */
export const PROJECT_PAGE_SIZE = 500;

/**
 * Most pages read for one list (25,000 projects). A token that never runs out,
 * or a proxy that echoes the same one back, would otherwise loop forever.
 */
export const MAX_PROJECT_PAGES = 50;

/**
 * Adds `$top` and, after the first page, `continuationToken` to a
 * `_apis/projects` URL. Appended as text rather than through `URL` so the
 * caller's `$expand=description` keeps its literal `$`.
 */
export function projectPageUrl(url: string, continuationToken?: string | null): string {
  let pageUrl = `${url}${url.includes('?') ? '&' : '?'}$top=${PROJECT_PAGE_SIZE}`;
  if (continuationToken) {
    pageUrl += `&continuationToken=${encodeURIComponent(continuationToken)}`;
  }
  return pageUrl;
}

/**
 * Fetches every page of a project list and returns the projects in order.
 *
 * `fetchPage` makes the request with the caller's own headers and options and
 * checks the status, throwing however the caller already does. `readPage`
 * parses the body; it defaults to `response.json()` so a caller that needs a
 * friendlier parse error can supply its own.
 */
export async function fetchAllProjectPages<T>(
  url: string,
  fetchPage: (pageUrl: string) => Promise<Response>,
  readPage: (response: Response) => Promise<{ value?: T[] }> = (response) => response.json()
): Promise<T[]> {
  const projects: T[] = [];
  let continuationToken: string | null = null;

  for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
    const response = await fetchPage(projectPageUrl(url, continuationToken));
    const data = await readPage(response);
    projects.push(...(data.value || []));

    continuationToken = response.headers?.get('x-ms-continuationtoken') ?? null;
    if (!continuationToken) return projects;
  }

  console.warn(
    `Stopped reading the Azure DevOps project list after ${MAX_PROJECT_PAGES} pages (${projects.length} projects)`
  );
  return projects;
}
