import { afterEach, expect, it, vi } from 'vitest';
import { AzureDevOpsService } from './devops';

afterEach(() => vi.unstubAllGlobals());

it('stores pasted screenshots at the work item attachment URL, not the ZapDesk preview URL', async () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
  vi.stubGlobal('fetch', fetchMock);
  const service = new AzureDevOpsService('test', 'contoso');
  await service.addComment(
    'Demo Project',
    1,
    `<p>Screenshot</p><img src="/api/devops/attachments/${id}?fileName=shot.png&amp;org=contoso" alt="shot.png" />`
  );
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).text).toBe(
    `<p>Screenshot</p><img src="https://dev.azure.com/contoso/Demo%20Project/_apis/wit/attachments/${id}?fileName=shot.png" alt="shot.png" />`
  );
});
