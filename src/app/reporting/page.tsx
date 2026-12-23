'use client';

import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { loginHref } from '@/lib/login-redirect';
import { useEffect, useState, useCallback, useMemo } from 'react';
import { format, subDays, startOfWeek } from 'date-fns';
import Link from 'next/link';
import { MainLayout } from '@/components/layout';
import { LoadingSpinner } from '@/components/common';
import { useDevOpsApi } from '@/hooks';
import {
  RefreshCw,
  Clock,
  Ticket,
  CheckCircle,
  AlertCircle,
  TrendingUp,
  Loader2,
  ArrowUpRight,
  Zap,
} from 'lucide-react';
import { StatusBadge, Avatar } from '@/components/common';
import {
  TicketVolumeChart,
  ResponseTimeChart,
  TeamPerformanceChart,
  PullRequestHistoryCard,
  PriorityDistributionChart,
} from '@/components/reporting';
import { priorityDistribution } from '@/lib/priority-distribution';
import type { Ticket as TicketType } from '@/types';
import FailedProjectsNotice from '@/components/common/FailedProjectsNotice';

type DateRange = 7 | 30 | 90 | 365;

interface LiveStats {
  totalTickets: number;
  openTickets: number;
  pendingTickets: number;
  inProgressTickets: number;
  resolvedToday: number;
  createdToday: number;
  avgResponseTime: string;
  failedProjects?: string[];
}

interface ProjectStats {
  name: string;
  openCount: number;
  pendingCount: number;
  resolvedToday: number;
}

/** Live reporting dashboard across projects. */
export default function LiveDashboardPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const { get: devOpsGet, hasOrganization } = useDevOpsApi();
  const [stats, setStats] = useState<LiveStats | null>(null);
  const [allTickets, setAllTickets] = useState<TicketType[]>([]);
  const [recentTickets, setRecentTickets] = useState<TicketType[]>([]);
  const [projectStats, setProjectStats] = useState<ProjectStats[]>([]);
  // The charts and project figures come from the tickets request, which can
  // miss a project the stats request read (or the other way round) (#509).
  const [ticketsFailedProjects, setTicketsFailedProjects] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [dateRange, setDateRange] = useState<DateRange>(365);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push(loginHref());
    }
  }, [status, router]);

  const fetchData = useCallback(async () => {
    if (!session?.hasDevOpsToken || !hasOrganization) {
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      // Fetch stats
      const statsResponse = await devOpsGet('/api/devops/stats');
      if (statsResponse.ok) {
        const statsData = await statsResponse.json();
        setStats(statsData);
      }

      // Fetch all tickets (including resolved/closed) for charts and activity
      const ticketsResponse = await devOpsGet('/api/devops/tickets?view=all');
      if (ticketsResponse.ok) {
        const ticketsData = await ticketsResponse.json();
        setTicketsFailedProjects(ticketsData.failedProjects ?? []);
        const tickets: TicketType[] = (ticketsData.tickets || []).map(
          (t: TicketType & { createdAt: string; updatedAt: string; resolvedAt?: string }) => ({
            ...t,
            createdAt: new Date(t.createdAt),
            updatedAt: new Date(t.updatedAt),
            resolvedAt: t.resolvedAt ? new Date(t.resolvedAt) : undefined,
          })
        );

        setAllTickets(tickets);

        // Sort by updated date for recent activity
        const sorted = [...tickets].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        setRecentTickets(sorted.slice(0, 10));

        // Calculate project stats
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const projectMap = new Map<string, ProjectStats>();
        tickets.forEach((ticket) => {
          const projectName = ticket.project || 'Unknown';
          if (!projectMap.has(projectName)) {
            projectMap.set(projectName, {
              name: projectName,
              openCount: 0,
              pendingCount: 0,
              resolvedToday: 0,
            });
          }
          const ps = projectMap.get(projectName)!;
          if (['New', 'Open', 'In Progress'].includes(ticket.status)) {
            ps.openCount++;
          }
          if (ticket.status === 'Pending') {
            ps.pendingCount++;
          }
          if (
            (ticket.status === 'Resolved' || ticket.status === 'Closed') &&
            ticket.updatedAt >= today
          ) {
            ps.resolvedToday++;
          }
        });

        setProjectStats(Array.from(projectMap.values()).sort((a, b) => b.openCount - a.openCount));

        // Calculate additional live stats
        const createdToday = tickets.filter((t) => t.createdAt >= today).length;
        const inProgressTickets = tickets.filter((t) => t.status === 'In Progress').length;

        setStats((prev) =>
          prev
            ? {
                ...prev,
                createdToday,
                inProgressTickets,
              }
            : null
        );
      }

      setLastUpdated(new Date());
    } catch (error) {
      console.error('Failed to fetch data:', error);
    } finally {
      setLoading(false);
    }
  }, [session?.hasDevOpsToken, hasOrganization, devOpsGet]);

  useEffect(() => {
    if (session?.hasDevOpsToken && hasOrganization) {
      fetchData();
    }
  }, [session?.hasDevOpsToken, session?.user?.id, hasOrganization, fetchData]);

  // Auto-refresh every 30 seconds
  useEffect(() => {
    if (!autoRefresh || !session?.hasDevOpsToken || !hasOrganization) return;

    const interval = setInterval(() => {
      fetchData();
    }, 30000);

    return () => clearInterval(interval);
  }, [autoRefresh, session?.hasDevOpsToken, session?.user?.id, hasOrganization, fetchData]);

  // Compute chart data from tickets filtered by date range
  const chartData = useMemo(() => {
    const now = new Date();
    const cutoff = subDays(now, dateRange);
    const filtered = allTickets.filter((t) => t.createdAt >= cutoff);
    const useWeekly = dateRange >= 90;

    // Helper: get a sortable ISO date key for a given date bucket
    const bucketKey = (date: Date) =>
      useWeekly
        ? startOfWeek(date, { weekStartsOn: 1 }).toISOString()
        : new Date(date.getFullYear(), date.getMonth(), date.getDate()).toISOString();
    const bucketLabel = (isoKey: string) => format(new Date(isoKey), 'dd MMM');

    // --- Ticket Volume ---
    const volumeMap = new Map<string, { created: number; resolved: number }>();
    filtered.forEach((t) => {
      const key = bucketKey(t.createdAt);
      if (!volumeMap.has(key)) volumeMap.set(key, { created: 0, resolved: 0 });
      volumeMap.get(key)!.created++;
    });
    // Count resolved tickets in the same buckets (use resolvedAt when available)
    allTickets
      .filter((t) => {
        const resolutionDate = t.resolvedAt ?? t.updatedAt;
        return (t.status === 'Resolved' || t.status === 'Closed') && resolutionDate >= cutoff;
      })
      .forEach((t) => {
        const resolutionDate = t.resolvedAt ?? t.updatedAt;
        const key = bucketKey(resolutionDate);
        if (!volumeMap.has(key)) volumeMap.set(key, { created: 0, resolved: 0 });
        volumeMap.get(key)!.resolved++;
      });

    const volumeData = Array.from(volumeMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, counts]) => ({ label: bucketLabel(key), ...counts }));

    // --- Response Time (time to last change) ---
    const responseMap = new Map<string, { totalHours: number; count: number }>();
    filtered.forEach((t) => {
      const hours = (t.updatedAt.getTime() - t.createdAt.getTime()) / (1000 * 60 * 60);
      if (hours < 0) return;
      const key = bucketKey(t.createdAt);
      if (!responseMap.has(key)) responseMap.set(key, { totalHours: 0, count: 0 });
      const entry = responseMap.get(key)!;
      entry.totalHours += hours;
      entry.count++;
    });

    const responseData = Array.from(responseMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, { totalHours, count }]) => ({
        label: bucketLabel(key),
        avgHours: count > 0 ? totalHours / count : 0,
      }));

    // --- Team Performance (use resolvedAt when available) ---
    const teamMap = new Map<string, number>();
    allTickets
      .filter((t) => {
        const resolutionDate = t.resolvedAt ?? t.updatedAt;
        return (
          (t.status === 'Resolved' || t.status === 'Closed') &&
          resolutionDate >= cutoff &&
          t.assignee
        );
      })
      .forEach((t) => {
        const name = t.assignee!.displayName;
        teamMap.set(name, (teamMap.get(name) || 0) + 1);
      });

    const teamData = Array.from(teamMap.entries())
      .sort(([, a], [, b]) => b - a)
      .slice(0, 10)
      .map(([name, resolved]) => ({ name, resolved }));

    return { volumeData, responseData, teamData };
  }, [allTickets, dateRange]);

  // A snapshot of what is open now, so it ignores the date range (#217).
  const priorityData = useMemo(() => priorityDistribution(allTickets), [allTickets]);

  const dateRangeOptions: { value: DateRange; label: string }[] = [
    { value: 7, label: '7d' },
    { value: 30, label: '30d' },
    { value: 90, label: '90d' },
    { value: 365, label: '365d' },
  ];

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

  const statCards = [
    {
      title: 'Open Tickets',
      value: stats?.openTickets ?? '-',
      icon: <AlertCircle size={24} />,
      color: 'var(--status-open)',
      subtitle: 'Require attention',
    },
    {
      title: 'In Progress',
      value: stats?.inProgressTickets ?? '-',
      icon: <TrendingUp size={24} />,
      color: 'var(--status-progress)',
      subtitle: 'Being worked on',
    },
    {
      title: 'Pending',
      value: stats?.pendingTickets ?? '-',
      icon: <Clock size={24} />,
      color: 'var(--status-pending)',
      subtitle: 'Awaiting response',
    },
    {
      title: 'Created Today',
      value: stats?.createdToday ?? '-',
      icon: <Ticket size={24} />,
      color: 'var(--status-new)',
      subtitle: 'New tickets',
    },
    {
      title: 'Resolved Today',
      value: stats?.resolvedToday ?? '-',
      icon: <CheckCircle size={24} />,
      color: 'var(--status-resolved)',
      subtitle: 'Completed',
    },
    {
      title: 'Avg Response',
      value: stats?.avgResponseTime ?? '-',
      icon: <Zap size={24} />,
      color: 'var(--color-brand)',
      subtitle: 'First response',
    },
  ];

  return (
    <MainLayout>
      <div className="flex h-full flex-col">
        {/* Header */}
        <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
          {/* Wraps rather than overflowing (#6539). At a tablet width the
              sidebar takes 16rem and the padding another 2rem, leaving about
              30rem for a title and a control row that together want closer to
              50rem. Flex items do not shrink past their content by default,
              so without this the row stayed on one line, pushed Refresh past
              the right edge and gave the whole page a horizontal scrollbar. */}
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
                Live Dashboard
              </h1>
              <p className="mt-1 text-sm" style={{ color: 'var(--text-muted)' }}>
                Real-time overview across all projects
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-4">
              <div
                role="group"
                aria-label="Date range"
                className="flex items-center rounded-lg border"
                style={{ borderColor: 'var(--border)' }}
              >
                {dateRangeOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={dateRange === opt.value}
                    onClick={() => setDateRange(opt.value)}
                    className="px-3 py-1.5 text-xs font-medium transition-colors"
                    style={{
                      backgroundColor:
                        dateRange === opt.value ? 'var(--color-brand)' : 'transparent',
                      color:
                        dateRange === opt.value
                          ? 'var(--color-brand-foreground)'
                          : 'var(--text-secondary)',
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {lastUpdated && (
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Updated {format(lastUpdated, 'HH:mm:ss')}
                </span>
              )}
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={autoRefresh}
                  onChange={(e) => setAutoRefresh(e.target.checked)}
                  className="rounded"
                />
                <span style={{ color: 'var(--text-secondary)' }}>Auto-refresh</span>
              </label>
              <button
                onClick={fetchData}
                disabled={loading}
                className="btn-secondary flex items-center gap-2"
              >
                <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                Refresh
              </button>
            </div>
          </div>
        </div>

        {/* Content */}
        {/* The page itself does not scroll -- the app shell is `h-screen
            overflow-hidden` -- so this is the only scroll path to Team
            Performance, Recent Activity and Projects Overview. A scrollable
            div is not focusable in Chromium, so Page Down and the arrow keys
            did nothing unless focus happened to be inside it, and there is no
            document scrollbar to fall back on (#6538). Named, because a
            region a screen reader can land in should say what it holds. */}
        <div
          className="flex-1 overflow-auto p-4"
          tabIndex={0}
          role="region"
          aria-label="Dashboard content"
        >
          <FailedProjectsNotice
            projects={[...new Set([...(stats?.failedProjects ?? []), ...ticketsFailedProjects])]}
            className="mb-4"
          />

          {/* Stats cards */}
          <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-6">
            {statCards.map((stat) => (
              <div key={stat.title} className="card p-4">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
                    {stat.title}
                  </span>
                  <div style={{ color: stat.color }}>{stat.icon}</div>
                </div>
                <p className="text-3xl font-bold" style={{ color: stat.color }}>
                  {loading ? '-' : stat.value}
                </p>
                <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
                  {stat.subtitle}
                </p>
              </div>
            ))}
          </div>

          {/* Charts */}
          {!loading && (
            <div className="mb-6">
              <div className="mb-4 grid grid-cols-1 gap-6 lg:grid-cols-2">
                {/* Ticket Volume */}
                <div className="card">
                  <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
                    <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Ticket Volume
                    </h2>
                    <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Created vs resolved over time
                    </p>
                  </div>
                  <div className="p-4">
                    <TicketVolumeChart data={chartData.volumeData} />
                  </div>
                </div>

                {/* Response Time */}
                <div className="card">
                  <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
                    <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Response Time
                    </h2>
                    <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Average time to last change
                    </p>
                  </div>
                  <div className="p-4">
                    <ResponseTimeChart data={chartData.responseData} />
                  </div>
                </div>
              </div>

              {/* Team Performance beside Priority Distribution (#217) */}
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
                <div className="card lg:col-span-2">
                  <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
                    <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Team Performance
                    </h2>
                    <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Tickets resolved per team member
                    </p>
                  </div>
                  <div className="p-4">
                    <TeamPerformanceChart data={chartData.teamData} />
                  </div>
                </div>

                <div className="card">
                  <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
                    <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Priority Distribution
                    </h2>
                    <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Open tickets by priority
                    </p>
                  </div>
                  <div className="p-4">
                    <PriorityDistributionChart data={priorityData} />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Pull Requests: follows the date range above and the header's source toggle.
              Outside the !loading branch so a ticket refresh doesn't remount it and refetch. */}
          <PullRequestHistoryCard range={dateRange} />

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            {/* Recent Activity */}
            <div className="card lg:col-span-2">
              <div
                className="flex items-center justify-between border-b p-4"
                style={{ borderColor: 'var(--border)' }}
              >
                <div>
                  <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Recent Activity
                  </h2>
                  <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                    Latest ticket updates
                  </p>
                </div>
                <Link
                  href="/tickets?view=recently-updated"
                  className="flex items-center gap-1 text-sm hover:underline"
                  style={{ color: 'var(--color-brand)' }}
                >
                  View all <ArrowUpRight size={14} />
                </Link>
              </div>
              <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
                {loading ? (
                  <div className="flex items-center justify-center p-8">
                    <Loader2 className="animate-spin" style={{ color: 'var(--text-muted)' }} />
                  </div>
                ) : recentTickets.length === 0 ? (
                  <div className="p-8 text-center" style={{ color: 'var(--text-muted)' }}>
                    No recent tickets
                  </div>
                ) : (
                  recentTickets.map((ticket) => (
                    <Link
                      key={ticket.id}
                      href={`/tickets/${ticket.id}`}
                      className="flex items-center gap-4 p-3 transition-colors hover:bg-[var(--surface-hover)]"
                    >
                      <StatusBadge status={ticket.status} />
                      <div className="min-w-0 flex-1">
                        <p
                          className="truncate text-sm font-medium"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {ticket.title}
                        </p>
                        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                          {ticket.project} · {format(ticket.updatedAt, 'dd MMM HH:mm')}
                        </p>
                      </div>
                      {ticket.assignee && <Avatar name={ticket.assignee.displayName} size="sm" />}
                    </Link>
                  ))
                )}
              </div>
            </div>

            {/* Projects Overview */}
            <div className="card">
              <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
                <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Projects Overview
                </h2>
                <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                  Tickets by project
                </p>
              </div>
              <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
                {loading ? (
                  <div className="flex items-center justify-center p-8">
                    <Loader2 className="animate-spin" style={{ color: 'var(--text-muted)' }} />
                  </div>
                ) : projectStats.length === 0 ? (
                  <div className="p-8 text-center" style={{ color: 'var(--text-muted)' }}>
                    No projects found
                  </div>
                ) : (
                  projectStats.map((project) => (
                    <Link
                      key={project.name}
                      href={`/monthly-checkpoint?project=${encodeURIComponent(project.name)}`}
                      className="block p-3 transition-colors hover:bg-[var(--surface-hover)]"
                    >
                      <div className="mb-2 flex items-center justify-between">
                        <span
                          className="text-sm font-medium"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {project.name}
                        </span>
                        <ArrowUpRight size={14} style={{ color: 'var(--text-muted)' }} />
                      </div>
                      <div className="flex gap-4 text-xs">
                        <span style={{ color: 'var(--status-open)' }}>
                          {project.openCount} open
                        </span>
                        <span style={{ color: 'var(--status-pending)' }}>
                          {project.pendingCount} pending
                        </span>
                        <span style={{ color: 'var(--status-resolved)' }}>
                          {project.resolvedToday} resolved today
                        </span>
                      </div>
                    </Link>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </MainLayout>
  );
}
