import { describe, it, expect, vi, afterEach } from 'vitest';
import { AzureDevOpsService, CURRENT_ITERATIONS_CONCURRENCY } from './devops';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

describe('getCurrentIterations concurrency (#845)', () => {
  it('looks up a large organisation a batch at a time and still maps every project', async () => {
    const projects = Array.from({ length: 25 }, (_, i) => ({ id: `p${i}`, name: `Contoso ${i}` }));
    let inFlight = 0;
    let peak = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/_apis/projects?')) return answer({ value: projects, count: 25 });
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        if (url.includes('/teams?')) return answer({ value: [{ name: 'Team' }] });
        const name = decodeURIComponent(url.split('/')[4]);
        return answer({ value: [{ path: `${name}\\Sprint 1` }] });
      })
    );

    // A fresh organisation name so the module-level cache is empty
    const service = new AzureDevOpsService('token', 'contoso-concurrency');
    const result = await service.getCurrentIterations();

    expect(result.size).toBe(25);
    expect(result.get('Contoso 24')).toBe('Contoso 24\\Sprint 1');
    // Two requests per project, run one after the other within a batch
    expect(peak).toBeLessThanOrEqual(CURRENT_ITERATIONS_CONCURRENCY);
  });
});
