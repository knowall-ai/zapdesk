import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// GET /api/email/config shows signed-in admins the full sender and mailbox
// addresses (#733), while the public GET /api/email/poll keeps masking it.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));

const ENV = {
  MAIL_FROM: 'support@contoso.example.com',
  MAIL_FROM_NAME: 'Contoso Support',
  MAIL_CLIENT_ID: 'client-id',
  MAIL_CLIENT_SECRET: 'client-secret-value',
  MAIL_TENANT_ID: 'tenant-id',
  MAIL_POLL_MAILBOX: 'helpdesk@contoso.example.com',
  EMAIL_WEBHOOK_SECRET: 'webhook-secret-value',
  AZURE_DEVOPS_PAT: 'pat-value',
};

const getConfig = async () => {
  const { GET } = await import('@/app/api/email/config/route');
  return GET(new NextRequest('https://zapdesk.test/api/email/config'));
};

describe('GET /api/email/config', () => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shows a signed-in admin the full From and Mailbox addresses', async () => {
    getServerSession.mockResolvedValue({ accessToken: 'token' });
    const response = await getConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.outbound.from).toBe('support@contoso.example.com');
    expect(body.outbound.fromName).toBe('Contoso Support');
    expect(body.inbound.pollMailbox).toBe('helpdesk@contoso.example.com');
  });

  it('never returns the secrets or the PAT, only whether they are set', async () => {
    getServerSession.mockResolvedValue({ accessToken: 'token' });
    const text = await (await getConfig()).text();
    expect(text).not.toContain('client-secret-value');
    expect(text).not.toContain('webhook-secret-value');
    expect(text).not.toContain('pat-value');
    const body = JSON.parse(text);
    expect(body.inbound.webhookConfigured).toBe(true);
    expect(body.inbound.patConfigured).toBe(true);
  });

  it('gives no addresses to someone not signed in', async () => {
    getServerSession.mockResolvedValue(null);
    const response = await getConfig();
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('contoso.example.com');
  });

  it('gives no addresses to a user of an unapproved organisation (no token)', async () => {
    getServerSession.mockResolvedValue({ user: { email: 'alex.morgan@example.com' } });
    const response = await getConfig();
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('contoso.example.com');
  });
});

describe('GET /api/email/poll', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('still masks the mailbox for the unauthenticated health check', async () => {
    vi.stubEnv('MAIL_POLL_MAILBOX', 'helpdesk@contoso.example.com');
    vi.stubEnv('EMAIL_WEBHOOK_SECRET', 'webhook-secret-value');
    const { GET } = await import('@/app/api/email/poll/route');
    const body = await (await GET()).json();
    expect(body.mailbox).toBe('h***@contoso.example.com');
  });
});
