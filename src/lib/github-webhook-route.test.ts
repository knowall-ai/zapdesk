import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';

// POST /api/github/webhook: with more than one GitHub App, a delivery signed
// with any of their webhook secrets is taken; anything else is refused.

const deliver = async (secret: string) => {
  const { POST } = await import('@/app/api/github/webhook/route');
  const body = JSON.stringify({ repository: { full_name: 'contoso/portal' } });
  const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  return POST(
    new NextRequest('https://zapdesk.test/api/github/webhook', {
      method: 'POST',
      headers: { 'x-github-event': 'issues', 'x-hub-signature-256': signature },
      body,
    })
  );
};

describe('POST /api/github/webhook', () => {
  afterEach(() => vi.unstubAllEnvs());

  function twoApps() {
    vi.stubEnv('GITHUB_APP_ID', '1');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', 'key');
    vi.stubEnv('GITHUB_APP_SLUG', 'zapdesk');
    vi.stubEnv('GITHUB_APP_CLIENT_ID', 'cid');
    vi.stubEnv('GITHUB_APP_CLIENT_SECRET', 'csecret');
    vi.stubEnv('GITHUB_APP_WEBHOOK_SECRET', 'first-secret');
    vi.stubEnv(
      'GITHUB_APPS',
      JSON.stringify([
        {
          appId: '2',
          privateKey: 'key',
          slug: 'zapdesk-fabrikam',
          clientId: 'cid2',
          clientSecret: 'csecret2',
          webhookSecret: 'second-secret',
        },
      ])
    );
  }

  it("takes a delivery signed with either App's secret", async () => {
    twoApps();
    expect((await deliver('first-secret')).status).toBe(202);
    expect((await deliver('second-secret')).status).toBe(202);
  });

  it('refuses a delivery signed with any other secret', async () => {
    twoApps();
    expect((await deliver('guessed-secret')).status).toBe(401);
  });
});
