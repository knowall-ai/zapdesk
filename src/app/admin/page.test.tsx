// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

/**
 * The checkmarks on /admin (configured, supported, ready) use the KnowAll
 * luminous green brand token, while the failure crosses stay red (#732).
 * Rendered rather than read as source text, so a checkmark that loses its
 * class fails the test instead of being skipped (#835).
 */

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({
    data: { hasDevOpsToken: true, user: { id: 'u' } },
    status: 'authenticated',
  }),
}));
vi.mock('@/components/layout', () => ({
  MainLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import AdminPage from './page';
import { getSupportedTemplates, getTemplateConfig } from '@/config/process-templates';

const FEATURES = {
  inbound: ['Email-to-ticket', 'Thread detection', 'Mailbox polling (1 min)'],
  outbound: ['Confirmation emails', 'Agent reply notifications', 'Status change notifications'],
};

function emailConfig({
  outbound = true,
  inbound = true,
  credentialsOk = true,
}: { outbound?: boolean; inbound?: boolean; credentialsOk?: boolean } = {}) {
  return {
    credentials: credentialsOk
      ? { ok: true }
      : { ok: false, code: 'AADSTS7000222', message: 'The client secret has expired.' },
    outbound: {
      configured: outbound,
      method: 'graph',
      from: outbound ? 'support@example.com' : null,
      fromName: outbound ? 'Contoso Support' : null,
      azureAdConfigured: outbound,
    },
    inbound: {
      webhookConfigured: inbound,
      patConfigured: inbound,
      pollMailbox: inbound ? 'support@example.com' : null,
      pollConfigured: inbound,
      ready: inbound,
    },
  };
}

function answerWith(config: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(config), { status: 200 }))
  );
}

/** The icon is a brand-green checkmark, not a status-green one or a cross. */
function expectBrandCheck(icon: Element) {
  expect(icon.getAttribute('class')).toMatch(/\blucide-circle-check/);
  expect(icon.classList.contains('text-brand')).toBe(true);
  expect(icon.classList.contains('text-success')).toBe(false);
}

/** The icon is a red cross. */
function expectRedCross(icon: Element) {
  expect(icon.getAttribute('class')).toMatch(/\blucide-circle-x\b/);
  expect(icon.classList.contains('text-red-400')).toBe(true);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('/admin checkmark colours', () => {
  it('draws every process template checkmark in the brand green', async () => {
    answerWith(emailConfig());
    render(<AdminPage />);
    await screen.findByTestId('outbound-status');

    for (const name of getSupportedTemplates()) {
      const config = getTemplateConfig(name);
      expectBrandCheck(screen.getByTestId(`template-status-${config.id}`));
      if (config.fields.priority) {
        expectBrandCheck(screen.getByTestId(`template-priority-${config.id}`));
      }
    }
  });

  it('draws the configured email settings and ready features in the brand green', async () => {
    answerWith(emailConfig());
    render(<AdminPage />);

    expectBrandCheck(await screen.findByTestId('outbound-status'));
    for (const id of ['azure-ad-status', 'inbound-status', 'webhook-status', 'pat-status']) {
      expectBrandCheck(screen.getByTestId(id));
    }
    for (const label of [...FEATURES.inbound, ...FEATURES.outbound]) {
      expectBrandCheck(screen.getByTestId(`feature-status-${label}`));
    }
  });

  it('keeps missing settings and unready features red', async () => {
    answerWith(emailConfig({ outbound: false, inbound: false }));
    render(<AdminPage />);

    expectRedCross(await screen.findByTestId('outbound-status'));
    for (const id of ['inbound-status', 'webhook-status', 'pat-status']) {
      expectRedCross(screen.getByTestId(id));
    }
    for (const label of [...FEATURES.inbound, ...FEATURES.outbound]) {
      expectRedCross(screen.getByTestId(`feature-status-${label}`));
    }
  });

  it('shows failed mail credentials as red crosses', async () => {
    answerWith(emailConfig({ credentialsOk: false }));
    render(<AdminPage />);

    expectRedCross(await screen.findByTestId('outbound-status'));
    expectRedCross(screen.getByTestId('azure-ad-status'));
    // The inbound side is configured, so it keeps its brand checkmark.
    expectBrandCheck(screen.getByTestId('inbound-status'));
  });
});
