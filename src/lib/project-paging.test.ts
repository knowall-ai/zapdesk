/**
 * Project lists read every page, not just DevOps's default first 100 (#845).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  AzureDevOpsService,
  clearDomainMapCache,
  clearSLAMapCache,
  DevOpsApiError,
  getProjectDomainMap,
  getProjectSLAMap,
} from './devops';
import {
  fetchAllProjectPages,
  MAX_PROJECT_PAGES,
  PROJECT_PAGE_SIZE,
  PROJECT_PAGE_TIMEOUT_MS,
  projectPageUrl,
} from './project-paging';

const projectsNamed = (prefix: string, count: number, description = '') =>
  Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    name: `${prefix} ${i}`,
    description,
  }));

const page = (value: unknown[], continuationToken?: string, status = 200) =>
  new Response(JSON.stringify({ value }), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(continuationToken ? { 'x-ms-continuationtoken': continuationToken } : {}),
    },
  });

/** A first page of 100 projects with a token, then a last page of 5. */
const twoPages = (description = '') =>
  vi.fn(async (url: string) =>
    url.includes('continuationToken=')
      ? page(projectsNamed('Fabrikam', 5, description))
      : page(projectsNamed('Contoso', 100, description), 'next page')
  );

const urlOf = (call: unknown[]) => String(call[0]);

/** A request that never answers, failing only when its signal aborts, as fetch does. */
const neverAnswers = (_url: string, init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });

/**
 * Shortens every AbortSignal.timeout to a few milliseconds, so a caller's real
 * page deadline (#873) runs out quickly in a test.
 */
function shortDeadlines() {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(5));
}

beforeEach(() => {
  process.env.AZURE_DEVOPS_PAT = 'test-pat';
  process.env.AZURE_DEVOPS_ORG = 'Contoso';
  clearDomainMapCache();
  clearSLAMapCache();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearDomainMapCache();
  clearSLAMapCache();
});

describe('projectPageUrl', () => {
  it('asks for a large page and keeps the literal $expand', () => {
    expect(
      projectPageUrl('https://dev.azure.com/c/_apis/projects?api-version=7.0&$expand=description')
    ).toBe(
      `https://dev.azure.com/c/_apis/projects?api-version=7.0&$expand=description&$top=${PROJECT_PAGE_SIZE}`
    );
  });

  it('passes the continuation token back encoded', () => {
    expect(projectPageUrl('https://x/_apis/projects?api-version=7.0', 'a b&c')).toContain(
      '&continuationToken=a%20b%26c'
    );
  });
});

describe('fetchAllProjectPages', () => {
  it('follows the continuation token until DevOps stops sending one', async () => {
    const fetchPage = twoPages();
    const projects = await fetchAllProjectPages(
      'https://x/_apis/projects?api-version=7.0',
      fetchPage
    );
    expect(projects).toHaveLength(105);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(urlOf(fetchPage.mock.calls[1])).toContain('continuationToken=next%20page');
  });

  it('stops at the page bound when the token never runs out', async () => {
    const fetchPage = vi.fn(async () => page(projectsNamed('Contoso', 1), 'same again'));
    const projects = await fetchAllProjectPages(
      'https://x/_apis/projects?api-version=7.0',
      fetchPage
    );
    expect(fetchPage).toHaveBeenCalledTimes(MAX_PROJECT_PAGES);
    expect(projects).toHaveLength(MAX_PROJECT_PAGES);
    expect(console.warn).toHaveBeenCalled();
  });

  it('gives each page its own deadline, defaulting to PROJECT_PAGE_TIMEOUT_MS (#873)', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetchPage = vi.fn(async (url: string, signal: AbortSignal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      return url.includes('continuationToken=')
        ? page(projectsNamed('Fabrikam', 1))
        : page(projectsNamed('Contoso', 1), 'next page');
    });
    await fetchAllProjectPages('https://x/_apis/projects?api-version=7.0', fetchPage);
    expect(timeout).toHaveBeenCalledTimes(2);
    expect(timeout).toHaveBeenCalledWith(PROJECT_PAGE_TIMEOUT_MS);
    expect(fetchPage.mock.calls[0][1]).not.toBe(fetchPage.mock.calls[1][1]);
  });

  it('fails within the deadline when a page never answers (#873)', async () => {
    const started = Date.now();
    const error = await fetchAllProjectPages(
      'https://x/_apis/projects?api-version=7.0',
      (url, signal) => neverAnswers(url, { signal }),
      undefined,
      20
    ).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('TimeoutError');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('fails within the deadline when a page body stalls (#873)', async () => {
    const error = await fetchAllProjectPages(
      'https://x/_apis/projects?api-version=7.0',
      async (_url, signal) =>
        // A body that never ends, cut off by the signal as fetch cuts off its body
        new Response(
          new ReadableStream({
            start(controller) {
              signal.addEventListener('abort', () => controller.error(signal.reason));
            },
          })
        ),
      undefined,
      20
    ).catch((e) => e);
    expect(error.name).toBe('TimeoutError');
  });
});

describe('getProjects', () => {
  it('returns projects from every page', async () => {
    const fetchMock = twoPages();
    vi.stubGlobal('fetch', fetchMock);
    const projects = await new AzureDevOpsService('paging-token', 'Contoso').getProjects();
    expect(projects).toHaveLength(105);
    expect(projects[104].name).toBe('Fabrikam 4');
  });

  it('still throws when a page is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('continuationToken=')
          ? new Response('nope', { status: 401, statusText: 'Unauthorized' })
          : page(projectsNamed('Contoso', 100), 'next page')
      )
    );
    await expect(
      new AzureDevOpsService('paging-token-refused', 'Contoso').getProjects()
    ).rejects.toThrow(/Failed to fetch projects/);
  });

  it('rejects, as it does for any failed page, when a page never answers (#873)', async () => {
    shortDeadlines();
    vi.stubGlobal('fetch', vi.fn(neverAnswers));
    const error = await new AzureDevOpsService('paging-token-stalled', 'Contoso')
      .getProjects()
      .catch((e) => e);
    expect(error.name).toBe('TimeoutError');
  });

  it("stops at the caller's own signal as well as the page deadline (#873)", async () => {
    vi.stubGlobal('fetch', vi.fn(neverAnswers));
    const error = await new AzureDevOpsService('paging-token-caller', 'Contoso')
      .getProjects({ signal: AbortSignal.timeout(5) })
      .catch((e) => e);
    expect(error.name).toBe('TimeoutError');
  });
});

describe('project domain map', () => {
  it('reads email domains from every page, with the same headers on each', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('continuationToken=')
        ? page([{ name: 'Fabrikam', description: 'Email: fabrikam.example' }])
        : page([{ name: 'Contoso', description: 'Email: contoso.example' }], 'next page')
    );
    vi.stubGlobal('fetch', fetchMock);
    const map = await getProjectDomainMap();
    expect(map).toEqual({ 'contoso.example': 'Contoso', 'fabrikam.example': 'Fabrikam' });
    expect(urlOf(fetchMock.mock.calls[1])).toContain('$expand=description');
    for (const call of fetchMock.mock.calls) {
      const init = (call as unknown[])[1] as RequestInit;
      expect((init.headers as Record<string, string>)['X-TFS-FedAuthRedirect']).toBe('Suppress');
      expect(init.redirect).toBe('manual');
    }
  });

  it('throws DevOpsApiError when a later page is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('continuationToken=')
          ? new Response('nope', { status: 401 })
          : page([{ name: 'Contoso', description: 'Email: contoso.example' }], 'next page')
      )
    );
    const error = await getProjectDomainMap().catch((e) => e);
    expect(error).toBeInstanceOf(DevOpsApiError);
    expect(error.status).toBe(401);
  });

  it('throws an unreachable DevOpsApiError when a page never answers (#873)', async () => {
    shortDeadlines();
    vi.stubGlobal('fetch', vi.fn(neverAnswers));
    const error = await getProjectDomainMap().catch((e) => e);
    expect(error).toBeInstanceOf(DevOpsApiError);
    expect(error.status).toBe(0);
    expect(error.message).toMatch(/Could not reach Azure DevOps/);
  });
});

describe('project SLA map', () => {
  it('reads SLA levels from every page', async () => {
    vi.stubGlobal('fetch', twoPages('SLA: Gold'));
    const map = await getProjectSLAMap();
    expect(Object.keys(map)).toHaveLength(105);
    expect(map['Fabrikam 4']).toBe('Gold');
  });

  it('still falls back to an empty map when a page fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('continuationToken=')
          ? new Response('nope', { status: 500 })
          : page(projectsNamed('Contoso', 100, 'SLA: Gold'), 'next page')
      )
    );
    expect(await getProjectSLAMap()).toEqual({});
  });

  it('falls back to an empty map when a page never answers (#873)', async () => {
    shortDeadlines();
    vi.stubGlobal('fetch', vi.fn(neverAnswers));
    expect(await getProjectSLAMap()).toEqual({});
  });
});
