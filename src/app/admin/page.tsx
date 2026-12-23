'use client';

import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { loginHref } from '@/lib/login-redirect';
import { useCallback, useEffect, useState } from 'react';
import { MainLayout } from '@/components/layout';
import { LoadingSpinner, AzureDevOpsIcon } from '@/components/common';
import {
  Settings,
  Code2,
  CheckCircle,
  XCircle,
  Mail,
  Send,
  ArrowDownToLine,
  ArrowUpFromLine,
  Loader2,
  Inbox,
} from 'lucide-react';
import { getSupportedTemplates, getTemplateConfig } from '@/config/process-templates';
// Type-only, so the server module never reaches the client bundle. Declaring
// a second copy here would let the two drift the moment a field is added.
import type { MailCredentialCheck } from '@/lib/mail-credentials';
import type { PollHealth } from '@/lib/poll-health';

interface EmailConfig {
  /** Present only when the config was fetched with `?verify=1`. */
  credentials?: MailCredentialCheck;
  outbound: {
    configured: boolean;
    method: string;
    from: string | null;
    fromName: string | null;
    azureAdConfigured: boolean;
  };
  inbound: {
    webhookConfigured: boolean;
    patConfigured: boolean;
    pollMailbox: string | null;
    pollConfigured: boolean;
    /** When the mailbox was last checked (#807). Absent from older servers. */
    pollHealth?: PollHealth;
    ready: boolean;
  };
}

/** "3 min ago" style age of an ISO time, or "never". */
function ago(iso: string | null): string {
  if (!iso) return 'never';
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/** Admin settings for the organisation, including the email configuration. */
export default function AdminPage() {
  const { data: session, status } = useSession();
  // Stable across NextAuth's refetch on window focus, unlike the session
  // object, so switching tabs does not reload the page (#7391).
  const isSignedIn = !!session?.hasDevOpsToken;
  const router = useRouter();

  const [emailConfig, setEmailConfig] = useState<EmailConfig | null>(null);
  const [emailConfigLoading, setEmailConfigLoading] = useState(true);
  const [testEmail, setTestEmail] = useState('');
  const [testSending, setTestSending] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);

  const fetchEmailConfig = useCallback(async () => {
    try {
      const res = await fetch('/api/email/config?verify=1');
      if (res.ok) {
        setEmailConfig(await res.json());
      }
    } catch {
      // section will show as unconfigured
    } finally {
      setEmailConfigLoading(false);
    }
  }, []);

  const handleSendTestEmail = async () => {
    if (!testEmail || testSending) return;
    setTestSending(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/email/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: testEmail }),
      });
      const data = await res.json();
      if (res.ok) {
        setTestResult({ success: true, message: data.message });
      } else {
        setTestResult({ success: false, message: data.error || 'Failed to send test email' });
      }
    } catch {
      setTestResult({ success: false, message: 'Network error' });
    } finally {
      setTestSending(false);
    }
  };

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push(loginHref());
    }
  }, [status, router]);

  useEffect(() => {
    if (isSignedIn) fetchEmailConfig();
  }, [isSignedIn, fetchEmailConfig]);

  if (status === 'loading') {
    return (
      <MainLayout>
        <div className="flex h-full items-center justify-center">
          <LoadingSpinner size="lg" />
        </div>
      </MainLayout>
    );
  }

  if (!session) {
    return null;
  }

  const supportedTemplates = getSupportedTemplates();

  return (
    <MainLayout>
      <div className="p-6">
        {/* Header */}
        <div className="mb-6">
          <div className="flex items-center gap-3">
            <Settings size={28} style={{ color: 'var(--color-brand)' }} />
            <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
              Admin Settings
            </h1>
          </div>
          <p className="mt-2" style={{ color: 'var(--text-secondary)' }}>
            System configuration and process template management. GitHub repositories are under
            Settings → GitHub.
          </p>
        </div>

        {/* Process Templates Section */}
        <section className="mb-8">
          <div className="mb-4 flex items-center gap-2">
            <Code2 size={20} style={{ color: 'var(--text-muted)' }} />
            <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
              Process Template Configurations
            </h2>
          </div>
          <p className="mb-4 text-sm" style={{ color: 'var(--text-muted)' }}>
            ZapDesk supports the following Azure DevOps process templates. Projects using
            unsupported templates will display a warning.
          </p>

          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {supportedTemplates.map((templateName) => {
              const config = getTemplateConfig(templateName);
              return (
                <div key={config.id} className="card p-4" style={{ borderColor: 'var(--border)' }}>
                  <div className="mb-3 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <AzureDevOpsIcon size={20} />
                      <h3 className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        {config.name}
                      </h3>
                    </div>
                    <CheckCircle
                      size={18}
                      className="text-brand"
                      data-testid={`template-status-${config.id}`}
                    />
                  </div>

                  {/* Ticket Types */}
                  <div className="mb-3">
                    <p
                      className="mb-1 text-xs font-medium uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Ticket Work Item Types
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {config.workItemTypes.ticketTypes.map((type) => (
                        <span
                          key={type}
                          className={`rounded px-1.5 py-0.5 text-xs ${
                            type === config.workItemTypes.defaultTicketType
                              ? 'bg-brand/15 font-medium'
                              : 'bg-[var(--surface-hover)]'
                          }`}
                          style={{
                            color:
                              type === config.workItemTypes.defaultTicketType
                                ? 'var(--color-brand)'
                                : 'var(--text-muted)',
                          }}
                        >
                          {type}
                          {type === config.workItemTypes.defaultTicketType && ' (default)'}
                        </span>
                      ))}
                    </div>
                    <p className="mt-1 text-xs italic" style={{ color: 'var(--text-muted)' }}>
                      Must be tagged with &quot;ticket&quot; tag
                    </p>
                  </div>

                  {/* Feature Type */}
                  <div className="mb-3">
                    <p
                      className="mb-1 text-xs font-medium uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Feature Work Item Type
                    </p>
                    {config.workItemTypes.featureType ? (
                      <span
                        className="rounded bg-[var(--surface-hover)] px-1.5 py-0.5 text-xs"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {config.workItemTypes.featureType}
                      </span>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <XCircle size={14} className="text-red-400" />
                        <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                          Not available
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Epic Type */}
                  <div className="mb-3">
                    <p
                      className="mb-1 text-xs font-medium uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Epic Work Item Type
                    </p>
                    {config.workItemTypes.epicType ? (
                      <span
                        className="rounded bg-[var(--surface-hover)] px-1.5 py-0.5 text-xs"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {config.workItemTypes.epicType}
                      </span>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <XCircle size={14} className="text-red-400" />
                        <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                          Not available
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Priority Field */}
                  <div className="mb-3">
                    <p
                      className="mb-1 text-xs font-medium uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Priority Field
                    </p>
                    {config.fields.priority ? (
                      <div className="flex items-center gap-1.5">
                        <CheckCircle
                          size={14}
                          className="text-brand"
                          data-testid={`template-priority-${config.id}`}
                        />
                        <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                          Supported
                        </span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <XCircle size={14} className="text-red-400" />
                        <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                          Not available
                        </span>
                      </div>
                    )}
                  </div>

                  {/* States */}
                  <div>
                    <p
                      className="mb-1 text-xs font-medium uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      State Mappings
                    </p>
                    <div className="space-y-1 text-xs">
                      {config.states.new.length > 0 && (
                        <div className="flex gap-2">
                          <span style={{ color: 'var(--text-muted)' }}>New:</span>
                          <span style={{ color: 'var(--text-secondary)' }}>
                            {config.states.new.join(', ')}
                          </span>
                        </div>
                      )}
                      {config.states.active.length > 0 && (
                        <div className="flex gap-2">
                          <span style={{ color: 'var(--text-muted)' }}>Active:</span>
                          <span style={{ color: 'var(--text-secondary)' }}>
                            {config.states.active.join(', ')}
                          </span>
                        </div>
                      )}
                      <div className="flex gap-2">
                        <span style={{ color: 'var(--text-muted)' }}>Resolved:</span>
                        <span style={{ color: 'var(--text-secondary)' }}>
                          {config.states.resolved.length > 0
                            ? config.states.resolved.join(', ')
                            : 'N/A'}
                        </span>
                      </div>
                      {config.states.closed.length > 0 && (
                        <div className="flex gap-2">
                          <span style={{ color: 'var(--text-muted)' }}>Closed:</span>
                          <span style={{ color: 'var(--text-secondary)' }}>
                            {config.states.closed.join(', ')}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Request new template link */}
          <div className="mt-4">
            <a
              href="https://github.com/knowall-ai/zapdesk/issues/new?title=Support%20for%20new%20process%20template&labels=enhancement"
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm hover:underline"
              style={{ color: 'var(--color-brand)' }}
            >
              Request support for a new process template &rarr;
            </a>
          </div>
        </section>

        {/* Email Channel Section */}
        <section className="mb-8">
          <div className="mb-4 flex items-center gap-2">
            <Mail size={20} style={{ color: 'var(--text-muted)' }} />
            <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
              Email Channel
            </h2>
          </div>
          <p className="mb-4 text-sm" style={{ color: 'var(--text-muted)' }}>
            Customers raise tickets by emailing the support mailbox. Replies on existing tickets are
            added as comments. The inbound poller checks for new mail every minute.
          </p>

          {emailConfigLoading ? (
            <div className="flex items-center gap-2 py-8">
              <LoadingSpinner size="sm" />
              <span style={{ color: 'var(--text-muted)' }}>Loading email configuration...</span>
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {/* Outbound Card */}
              <div className="card p-4" style={{ borderColor: 'var(--border)' }}>
                <div className="mb-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <ArrowUpFromLine size={18} style={{ color: 'var(--text-muted)' }} />
                    <h3 className="font-medium" style={{ color: 'var(--text-primary)' }}>
                      Outbound (Graph API)
                    </h3>
                  </div>
                  {emailConfig?.outbound.configured && emailConfig?.credentials?.ok !== false ? (
                    <CheckCircle size={18} className="text-brand" data-testid="outbound-status" />
                  ) : (
                    <XCircle size={18} className="text-red-400" data-testid="outbound-status" />
                  )}
                </div>

                {emailConfig?.outbound.configured ? (
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span style={{ color: 'var(--text-muted)' }}>Method</span>
                      <span style={{ color: 'var(--text-secondary)' }}>Microsoft Graph API</span>
                    </div>
                    <div className="flex justify-between">
                      <span style={{ color: 'var(--text-muted)' }}>From</span>
                      <span style={{ color: 'var(--text-secondary)' }}>
                        {emailConfig.outbound.fromName} &lt;{emailConfig.outbound.from}&gt;
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span style={{ color: 'var(--text-muted)' }}>Azure AD App</span>
                      {emailConfig.credentials?.ok === false ? (
                        <XCircle size={14} className="text-red-400" data-testid="azure-ad-status" />
                      ) : (
                        <CheckCircle
                          size={14}
                          className="text-brand"
                          data-testid="azure-ad-status"
                        />
                      )}
                    </div>
                    {emailConfig.credentials?.ok === false && (
                      <div
                        className="rounded-md p-3 text-xs"
                        style={{
                          backgroundColor: 'var(--warning-bg-hover)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <p className="font-medium">
                          {emailConfig.credentials.code ? `${emailConfig.credentials.code}: ` : ''}
                          {emailConfig.credentials.message}
                        </p>
                        {emailConfig.credentials.hint && (
                          <p className="mt-1" style={{ color: 'var(--text-muted)' }}>
                            {emailConfig.credentials.hint}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                    Set <code className="text-xs">MAIL_FROM</code> (shared mailbox address) and
                    ensure the Azure AD app has <code className="text-xs">Mail.Send</code>{' '}
                    permission with admin consent.
                  </p>
                )}
              </div>

              {/* Inbound (Polling) Card */}
              <div className="card p-4" style={{ borderColor: 'var(--border)' }}>
                <div className="mb-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <ArrowDownToLine size={18} style={{ color: 'var(--text-muted)' }} />
                    <h3 className="font-medium" style={{ color: 'var(--text-primary)' }}>
                      Inbound (Mailbox Poll)
                    </h3>
                  </div>
                  {emailConfig?.inbound.pollConfigured ? (
                    <CheckCircle size={18} className="text-brand" data-testid="inbound-status" />
                  ) : (
                    <XCircle size={18} className="text-red-400" data-testid="inbound-status" />
                  )}
                </div>

                <div className="space-y-2 text-sm">
                  <div className="flex items-center justify-between">
                    <span style={{ color: 'var(--text-muted)' }}>Mailbox</span>
                    <span style={{ color: 'var(--text-secondary)' }}>
                      {emailConfig?.inbound.pollMailbox || (
                        <span style={{ color: 'var(--text-muted)' }}>not set</span>
                      )}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span style={{ color: 'var(--text-muted)' }}>Webhook Secret</span>
                    {emailConfig?.inbound.webhookConfigured ? (
                      <CheckCircle size={14} className="text-brand" data-testid="webhook-status" />
                    ) : (
                      <XCircle size={14} className="text-red-400" data-testid="webhook-status" />
                    )}
                  </div>
                  <div className="flex items-center justify-between">
                    <span style={{ color: 'var(--text-muted)' }}>Service Account (PAT)</span>
                    {emailConfig?.inbound.patConfigured ? (
                      <CheckCircle size={14} className="text-brand" data-testid="pat-status" />
                    ) : (
                      <XCircle size={14} className="text-red-400" data-testid="pat-status" />
                    )}
                  </div>
                  {emailConfig?.inbound.pollHealth &&
                    emailConfig.inbound.pollHealth.state !== 'disabled' && (
                      <div className="flex items-center justify-between">
                        <span style={{ color: 'var(--text-muted)' }}>Mailbox last checked</span>
                        <span
                          className={
                            emailConfig.inbound.pollHealth.state === 'ok'
                              ? 'text-success'
                              : 'text-red-400'
                          }
                          title={
                            emailConfig.inbound.pollHealth.state === 'ok'
                              ? undefined
                              : 'No successful check for 15 minutes: the poller has stopped or is failing'
                          }
                        >
                          {emailConfig.inbound.pollHealth.state === 'failing'
                            ? `failing since ${ago(emailConfig.inbound.pollHealth.failingSince)}`
                            : ago(emailConfig.inbound.pollHealth.lastSuccessAt)}
                        </span>
                      </div>
                    )}
                  {emailConfig?.inbound.pollConfigured ? (
                    <p className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                      Poll endpoint: <code className="text-xs">/api/email/poll</code> — drive from a
                      1-minute cron.
                    </p>
                  ) : (
                    <p className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                      Set <code className="text-xs">MAIL_POLL_MAILBOX</code>,{' '}
                      <code className="text-xs">EMAIL_WEBHOOK_SECRET</code>, and{' '}
                      <code className="text-xs">AZURE_DEVOPS_PAT</code> to enable inbound email.
                    </p>
                  )}
                </div>
              </div>

              {/* Send Test Email Card */}
              <div className="card p-4" style={{ borderColor: 'var(--border)' }}>
                <div className="mb-3 flex items-center gap-2">
                  <Send size={18} style={{ color: 'var(--text-muted)' }} />
                  <h3 className="font-medium" style={{ color: 'var(--text-primary)' }}>
                    Send Test Email
                  </h3>
                </div>

                {emailConfig?.outbound.configured ? (
                  <div className="space-y-3">
                    <input
                      type="email"
                      placeholder="recipient@example.com"
                      value={testEmail}
                      onChange={(e) => setTestEmail(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleSendTestEmail()}
                      className="w-full rounded-md border px-3 py-2 text-sm"
                      style={{
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <button
                      onClick={handleSendTestEmail}
                      disabled={!testEmail || testSending}
                      className="btn-primary flex w-full items-center justify-center gap-2 px-3 py-2 text-sm"
                    >
                      {testSending ? (
                        <>
                          <Loader2 size={14} className="animate-spin" />
                          Sending...
                        </>
                      ) : (
                        <>
                          <Send size={14} />
                          Send Test
                        </>
                      )}
                    </button>
                    {testResult && (
                      <div
                        className="flex items-center gap-2 rounded-md px-3 py-2 text-xs"
                        style={{
                          backgroundColor: testResult.success
                            ? 'color-mix(in srgb, var(--color-success) 10%, transparent)'
                            : 'rgba(239,68,68,0.1)',
                          color: testResult.success ? 'var(--color-success)' : '#ef4444',
                        }}
                      >
                        {testResult.success ? <CheckCircle size={14} /> : <XCircle size={14} />}
                        {testResult.message}
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                    Configure outbound email to send a test message.
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Email features summary */}
          <div className="mt-4 rounded-lg p-4" style={{ backgroundColor: 'var(--surface-hover)' }}>
            <p
              className="mb-2 text-xs font-medium uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              Email Features
            </p>
            <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-3">
              {[
                { label: 'Email-to-ticket', ready: emailConfig?.inbound.pollConfigured },
                { label: 'Thread detection', ready: emailConfig?.inbound.pollConfigured },
                {
                  label: 'Mailbox polling (1 min)',
                  ready: emailConfig?.inbound.pollConfigured,
                  icon: Inbox,
                },
                {
                  label: 'Confirmation emails',
                  ready: emailConfig?.outbound.configured,
                },
                {
                  label: 'Agent reply notifications',
                  ready: emailConfig?.outbound.configured,
                },
                {
                  label: 'Status change notifications',
                  ready: emailConfig?.outbound.configured,
                },
              ].map((feature) => (
                <div key={feature.label} className="flex items-center gap-1.5">
                  {feature.ready ? (
                    <CheckCircle
                      size={12}
                      className="text-brand shrink-0"
                      data-testid={`feature-status-${feature.label}`}
                    />
                  ) : (
                    <XCircle
                      size={12}
                      className="shrink-0 text-red-400"
                      data-testid={`feature-status-${feature.label}`}
                    />
                  )}
                  <span style={{ color: 'var(--text-secondary)' }}>{feature.label}</span>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </MainLayout>
  );
}
