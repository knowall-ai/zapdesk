import { NextRequest, NextResponse } from 'next/server';
import { pollMailbox, pollMailboxFromEnv } from '@/lib/email-poll';
import {
  pollHadServerFailures,
  pollHealth,
  recordPollFailure,
  recordPollSuccess,
} from '@/lib/poll-health';

// Cron-callable inbound email poller. Fetches unread mail in the configured
// mailbox, creates / updates tickets, sends confirmations.
//
// Auth: shared `EMAIL_WEBHOOK_SECRET` header so an external scheduler can call
// without a user session. The same secret already protects the push webhook.

export async function POST(request: NextRequest) {
  const secret = request.headers.get('x-webhook-secret');
  if (secret !== process.env.EMAIL_WEBHOOK_SECRET) {
    return NextResponse.json({ error: 'Invalid webhook secret' }, { status: 401 });
  }

  const mailbox = pollMailboxFromEnv();
  if (!mailbox) {
    return NextResponse.json({ error: 'MAIL_POLL_MAILBOX not configured' }, { status: 500 });
  }

  try {
    const summary = await pollMailbox(mailbox);
    // Reaching the mailbox is not enough: messages failing on ZapDesk's side
    // count as a failed poll, so the health check sees them (#819).
    if (pollHadServerFailures(summary)) {
      recordPollFailure();
      // Non-2xx so the scheduler's own run history and a Runs Failed alert
      // see it too (#880). 424, not 5xx: Logic Apps and most retry policies
      // retry 5xx automatically, and a retried poll could overlap the next
      // scheduled one. The summary stays in the body.
      return NextResponse.json(summary, { status: 424 });
    }
    recordPollSuccess();
    return NextResponse.json(summary);
  } catch (err) {
    recordPollFailure();
    console.error(`[Poll] failed for ${mailbox}:`, err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Poll failed' },
      { status: 500 }
    );
  }
}

// GET — lightweight health/status without triggering a poll. Answers 503 when
// inbound email is configured but the mailbox hasn't been checked successfully
// for 15 minutes, so an availability test on this URL alerts when the
// scheduler stops or its polls fail (#807). Times only: no error text.
export async function GET() {
  const mailbox = pollMailboxFromEnv();
  const configured = Boolean(mailbox && process.env.EMAIL_WEBHOOK_SECRET);
  const health = pollHealth(configured);
  const unhealthy = health.state === 'stale' || health.state === 'failing';
  return NextResponse.json(
    {
      configured,
      mailbox: mailbox ? maskEmail(mailbox) : null,
      health,
    },
    { status: unhealthy ? 503 : 200, headers: { 'Cache-Control': 'no-store' } }
  );
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  if (!local) return `***@${domain}`;
  // Keep the first character so operators can still tell mailboxes apart in
  // the admin UI without exposing the full local-part publicly.
  const visible = local.slice(0, 1);
  return `${visible}***@${domain}`;
}
