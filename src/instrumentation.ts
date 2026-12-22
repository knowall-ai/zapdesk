/**
 * Runs once when the server starts (Next.js instrumentation hook).
 *
 * Starts the mailbox poller's health clock (#807), so a poller that never
 * runs after a deploy goes stale 15 minutes after app start.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startPollHealthClock } = await import('@/lib/poll-health');
    startPollHealthClock();
  }
}
