'use client';

import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { loginHref } from '@/lib/login-redirect';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { MainLayout } from '@/components/layout';
import { PullRequestHistoryCard } from '@/components/reporting';
import { LoadingSpinner, Avatar } from '@/components/common';
import {
  Users2,
  Ticket,
  AlertCircle,
  Clock,
  Activity,
  ChevronUp,
  ChevronDown,
  Tag,
} from 'lucide-react';
import { ActivityCalendar, type Activity as CalendarActivity } from 'react-activity-calendar';
import { Tooltip } from 'react-tooltip';
import type { TeamMember, TeamStats } from '@/types';
import { useOrganization } from '@/components/providers/OrganizationProvider';
import FailedProjectsNotice from '@/components/common/FailedProjectsNotice';

interface TeamData {
  members: TeamMember[];
  stats: TeamStats;
  failedProjects?: string[];
}

interface ActivityData {
  activities: CalendarActivity[];
  totalActivities: number;
  failedProjects?: string[];
}

type SortColumn =
  | 'name'
  | 'assigned'
  | 'resolved'
  | 'weeklyResolved'
  | 'avgResponse'
  | 'avgResolution';
type SortDirection = 'asc' | 'desc';

/** What the Avg Response figure is based on (#179), for its hover text. */
function responseTimeTooltip(member: TeamMember): string {
  if (member.avgResponseTimeEstimated) {
    return 'Estimated from workload: none of these tickets could be measured (comments unreadable, or beyond the sample of recent tickets)';
  }
  const parts: string[] = [];
  if (member.respondedTickets) {
    parts.push(
      `Mean time to the first public reply by someone other than the requester, over ${member.respondedTickets} ticket(s)`
    );
  }
  if (member.awaitingFirstResponse) {
    parts.push(`${member.awaitingFirstResponse} ticket(s) with no reply yet, not counted`);
  }
  return parts.join('. ') || 'No tickets to measure';
}

/** The team's workload and recent activity. */
export default function TeamPage() {
  const { data: session, status } = useSession();
  const { selectedOrganization } = useOrganization();
  const org = selectedOrganization?.accountName;
  const router = useRouter();
  const [teamData, setTeamData] = useState<TeamData | null>(null);
  const [activityData, setActivityData] = useState<ActivityData | null>(null);
  const [loading, setLoading] = useState(true);
  const [activityLoading, setActivityLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sortColumn, setSortColumn] = useState<SortColumn>('resolved');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');
  const [isMobile, setIsMobile] = useState(false);
  const [ticketsOnly, setTicketsOnly] = useState(true);
  const [timePeriod, setTimePeriod] = useState<number | null>(30);

  // Detect mobile screen size
  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 640);
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push(loginHref());
    }
  }, [status, router]);

  // Only the latest request of each kind may update the page: a slower one
  // for an organization or filter no longer selected is ignored
  const teamRequest = useRef(0);
  const activityRequest = useRef(0);

  const fetchTeamData = useCallback(async () => {
    const request = ++teamRequest.current;
    const isCurrent = () => request === teamRequest.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (!ticketsOnly) {
        params.set('ticketsOnly', 'false');
      }
      if (timePeriod) {
        params.set('days', String(timePeriod));
      }
      const response = await fetch(`/api/devops/team?${params.toString()}`, {
        headers: { 'x-devops-org': org || '' },
      });
      if (response.ok) {
        const data = await response.json();
        if (isCurrent()) setTeamData(data);
      } else {
        const errorData = await response.json().catch(() => ({}));
        if (isCurrent()) {
          // The error renders beside the stat cards, not instead of them, so
          // leaving the old figures there would show them under the message
          // saying they could not be loaded.
          setTeamData(null);
          setError(errorData.error || 'Failed to load team data');
        }
      }
    } catch (err) {
      console.error('Failed to fetch team data:', err);
      if (isCurrent()) {
        setTeamData(null);
        setError('Unable to connect to the server. Please try again.');
      }
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [ticketsOnly, timePeriod, org]);

  // Drop the previous organisation's answers the moment the organisation
  // changes. Both fetches only ever write on success, so without this the old
  // org's figures stay on screen while the new ones load -- and stay for good
  // if the new request fails, naming a project that belongs to a different
  // organisation entirely. Raised by CodeRabbit on #520.
  useEffect(() => {
    setTeamData(null);
    setActivityData(null);
  }, [org]);

  const fetchActivityData = useCallback(async () => {
    const request = ++activityRequest.current;
    const isCurrent = () => request === activityRequest.current;
    setActivityLoading(true);
    try {
      const params = new URLSearchParams();
      if (!ticketsOnly) {
        params.set('ticketsOnly', 'false');
      }
      const response = await fetch(`/api/devops/team-activity?${params.toString()}`, {
        headers: { 'x-devops-org': org || '' },
      });
      if (response.ok) {
        const data = await response.json();
        if (isCurrent()) setActivityData(data);
      } else if (isCurrent()) {
        // No error state is rendered for the calendar, so a failure used to
        // leave the previous answer in place, failed-project names included.
        setActivityData(null);
      }
    } catch (err) {
      console.error('Failed to fetch activity data:', err);
      if (isCurrent()) setActivityData(null);
    } finally {
      if (isCurrent()) setActivityLoading(false);
    }
  }, [ticketsOnly, org]);

  useEffect(() => {
    if (session?.hasDevOpsToken && org) {
      fetchTeamData();
      fetchActivityData();
    }
  }, [session?.hasDevOpsToken, session?.user?.id, org, fetchTeamData, fetchActivityData]);

  // Pre-calculate max values once for workload distribution (must be before conditional returns)
  const maxAssigned = React.useMemo(() => {
    return teamData?.members ? Math.max(...teamData.members.map((m) => m.ticketsAssigned), 1) : 1;
  }, [teamData?.members]);

  const maxResolved = React.useMemo(() => {
    return teamData?.members ? Math.max(...teamData.members.map((m) => m.ticketsResolved), 1) : 1;
  }, [teamData?.members]);

  // Filter activity data - show only last 3 months on mobile
  const filteredActivityData = React.useMemo(() => {
    if (!activityData?.activities) return null;

    if (isMobile) {
      const threeMonthsAgo = new Date();
      threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
      const cutoffDate = threeMonthsAgo.toISOString().split('T')[0];

      const filteredActivities = activityData.activities.filter(
        (activity) => activity.date >= cutoffDate
      );

      return {
        activities: filteredActivities,
        totalActivities: filteredActivities.reduce((sum, a) => sum + a.count, 0),
      };
    }

    return activityData;
  }, [activityData, isMobile]);

  // Sort members (must be before conditional returns)
  const sortedMembers = React.useMemo(() => {
    if (!teamData?.members) return [];
    const members = [...teamData.members];

    members.sort((a, b) => {
      let aVal: number | string;
      let bVal: number | string;

      switch (sortColumn) {
        case 'name':
          aVal = a.displayName.toLowerCase();
          bVal = b.displayName.toLowerCase();
          break;
        case 'assigned':
          aVal = a.ticketsAssigned;
          bVal = b.ticketsAssigned;
          break;
        case 'resolved':
          aVal = a.ticketsResolved;
          bVal = b.ticketsResolved;
          break;
        case 'weeklyResolved':
          aVal = a.weeklyResolutions;
          bVal = b.weeklyResolutions;
          break;
        case 'avgResponse':
          // The measured minutes, not the label: "45m" vs "3h" sorts wrongly
          // as text. Unmeasured members sort after every measured one.
          aVal = a.avgResponseMinutes ?? Number.POSITIVE_INFINITY;
          bVal = b.avgResponseMinutes ?? Number.POSITIVE_INFINITY;
          break;
        case 'avgResolution':
          aVal = a.avgResolutionTime;
          bVal = b.avgResolutionTime;
          break;
        default:
          return 0;
      }

      if (aVal < bVal) return sortDirection === 'asc' ? -1 : 1;
      if (aVal > bVal) return sortDirection === 'asc' ? 1 : -1;
      return 0;
    });

    return members;
  }, [teamData?.members, sortColumn, sortDirection]);

  const handleSort = (column: SortColumn) => {
    if (sortColumn === column) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortColumn(column);
      setSortDirection('desc');
    }
  };

  const SortIcon = ({ column }: { column: SortColumn }) => {
    if (sortColumn !== column) return null;
    return sortDirection === 'asc' ? (
      <ChevronUp size={14} className="ml-1 inline" />
    ) : (
      <ChevronDown size={14} className="ml-1 inline" />
    );
  };

  // Stats cards configuration using team data
  const statCards = [
    {
      title: 'Team Members',
      value: teamData?.stats.totalMembers ?? 0,
      icon: <Users2 size={24} />,
      color: 'var(--color-brand)',
    },
    {
      title: 'Open Tickets',
      value: teamData?.stats.openTickets ?? 0,
      icon: <Ticket size={24} />,
      color: 'var(--status-open)',
    },
    {
      title: 'In Progress',
      value: teamData?.stats.inProgressTickets ?? 0,
      icon: <Clock size={24} />,
      color: 'var(--status-in-progress)',
    },
    {
      title: 'Needs Attention',
      value: teamData?.stats.needsAttention ?? 0,
      icon: <AlertCircle size={24} />,
      color: 'var(--priority-urgent)',
    },
  ];

  return (
    <MainLayout>
      <div className="p-6">
        {/* Header */}
        <div className="mb-6">
          <div className="flex items-center justify-between">
            <div>
              <h1 className="mb-2 text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
                Team
              </h1>
              <p style={{ color: 'var(--text-secondary)' }}>
                Monitor team performance, workload distribution, and individual KPIs.
              </p>
            </div>
            <button
              onClick={() => setTicketsOnly(!ticketsOnly)}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                ticketsOnly
                  ? 'bg-brand text-brand-foreground'
                  : 'bg-[var(--surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title={ticketsOnly ? 'Showing only items tagged "ticket"' : 'Showing all work items'}
            >
              <Tag size={14} />
              Tickets Only
            </button>
          </div>
        </div>

        {/* Every count below is short by whatever a failed project holds, which
            reads as someone having done less work than they did (#516). */}
        <FailedProjectsNotice
          projects={[
            ...new Set([
              ...(teamData?.failedProjects ?? []),
              ...(activityData?.failedProjects ?? []),
            ]),
          ]}
          subject="These figures"
          className="mb-4"
        />

        {/* Stats cards */}
        <div className="mb-6 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
          {statCards.map((stat) => (
            <div key={stat.title} className="card p-6">
              <div className="flex items-start justify-between">
                <div>
                  <p className="mb-1 text-sm" style={{ color: 'var(--text-muted)' }}>
                    {stat.title}
                  </p>
                  <p className="text-3xl font-bold" style={{ color: stat.color }}>
                    {loading ? '-' : stat.value}
                  </p>
                </div>
                <div
                  className="rounded-lg p-3"
                  style={{ backgroundColor: `${stat.color}20`, color: stat.color }}
                >
                  {stat.icon}
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Team Activity Chart */}
        <div className="card mb-6">
          <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Team Activity
                </h2>
                <p className="hidden text-sm sm:block" style={{ color: 'var(--text-muted)' }}>
                  {filteredActivityData?.totalActivities || 0} activities in{' '}
                  {new Date().getFullYear()}
                </p>
              </div>
              <div className="bg-brand/20 text-brand rounded-lg p-3">
                <Activity size={24} />
              </div>
            </div>
          </div>
          <div className="p-4">
            {activityLoading ? (
              <div className="flex h-32 items-center justify-center">
                <LoadingSpinner size="md" message="Loading activity data..." />
              </div>
            ) : filteredActivityData?.activities && filteredActivityData.activities.length > 0 ? (
              <div className="activity-calendar-wrapper w-full">
                <div className="flex min-w-0 justify-center">
                  <ActivityCalendar
                    data={filteredActivityData.activities}
                    blockSize={12}
                    blockMargin={4}
                    blockRadius={3}
                    fontSize={12}
                    colorScheme="dark"
                    theme={{
                      dark: [
                        'var(--surface)',
                        'color-mix(in srgb, var(--color-brand) 30%, var(--surface))',
                        'color-mix(in srgb, var(--color-brand) 55%, var(--surface))',
                        'color-mix(in srgb, var(--color-brand) 80%, var(--surface))',
                        'var(--color-brand)',
                      ],
                    }}
                    labels={{
                      totalCount: isMobile ? ' ' : '{{count}} activities in {{year}}',
                    }}
                    showWeekdayLabels
                    renderBlock={(block, activity) =>
                      React.cloneElement(block, {
                        'data-tooltip-id': 'activity-tooltip',
                        'data-tooltip-content': `${activity.count} activities on ${activity.date}`,
                      })
                    }
                  />
                  <Tooltip id="activity-tooltip" />
                </div>
              </div>
            ) : (
              <div
                className="flex h-32 items-center justify-center rounded-lg"
                style={{ backgroundColor: 'var(--surface-hover)' }}
              >
                <div className="text-center">
                  <Activity size={32} style={{ color: 'var(--text-muted)', margin: '0 auto' }} />
                  <p className="mt-2 text-sm" style={{ color: 'var(--text-muted)' }}>
                    No activity data available
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Pull Requests - follows the DevOps / GitHub toggle */}
        <PullRequestHistoryCard />

        {/* Team Members Table */}
        <div className="card">
          <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Team Members
                </h2>
                <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                  Individual performance metrics and workload
                </p>
              </div>
              <select
                value={timePeriod ?? ''}
                onChange={(e) => {
                  const val = e.target.value;
                  setTimePeriod(val ? Number(val) : null);
                }}
                className="input cursor-pointer text-sm"
              >
                <option value="1" className="bg-[var(--surface)] text-[var(--text-primary)]">
                  Today
                </option>
                <option value="7" className="bg-[var(--surface)] text-[var(--text-primary)]">
                  Last 7 days
                </option>
                <option value="30" className="bg-[var(--surface)] text-[var(--text-primary)]">
                  Last 30 days
                </option>
                <option value="90" className="bg-[var(--surface)] text-[var(--text-primary)]">
                  Last 90 days
                </option>
                <option value="" className="bg-[var(--surface)] text-[var(--text-primary)]">
                  All time
                </option>
              </select>
            </div>
          </div>

          {loading ? (
            <div className="flex h-48 items-center justify-center">
              <LoadingSpinner size="lg" />
            </div>
          ) : error ? (
            <div className="flex h-48 items-center justify-center">
              <div className="text-center">
                <AlertCircle
                  size={48}
                  style={{ color: 'var(--priority-urgent)', margin: '0 auto' }}
                />
                <p className="mt-4 text-sm" style={{ color: 'var(--text-secondary)' }}>
                  {error}
                </p>
                <button
                  onClick={fetchTeamData}
                  className="btn-secondary mt-4"
                  style={{ cursor: 'pointer' }}
                >
                  Try again
                </button>
              </div>
            </div>
          ) : teamData?.members.length === 0 ? (
            <div className="flex h-48 items-center justify-center">
              <div className="text-center">
                <Users2 size={48} style={{ color: 'var(--text-muted)', margin: '0 auto' }} />
                <p className="mt-4 text-sm" style={{ color: 'var(--text-muted)' }}>
                  No team members found
                </p>
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full table-fixed" aria-label="Team members performance metrics">
                <thead>
                  <tr className="table-header">
                    <th
                      className="cursor-pointer px-4 py-3 text-left text-xs font-medium tracking-wider uppercase hover:bg-[var(--surface-hover)]"
                      onClick={() => handleSort('name')}
                    >
                      Member
                      <SortIcon column="name" />
                    </th>
                    <th
                      className="hidden w-64 cursor-pointer px-4 py-3 text-left text-xs font-medium tracking-wider uppercase hover:bg-[var(--surface-hover)] md:table-cell"
                      onClick={() => handleSort('resolved')}
                    >
                      <div className="flex items-center gap-2">
                        Workload
                        <SortIcon column="resolved" />
                        <span className="flex items-center gap-1 text-[10px] font-normal normal-case">
                          <span
                            className="inline-block h-2 w-2 rounded"
                            style={{ backgroundColor: 'var(--status-open)' }}
                          />
                          Assigned
                          <span
                            className="ml-1 inline-block h-2 w-2 rounded"
                            style={{ backgroundColor: 'var(--status-resolved)' }}
                          />
                          Resolved
                        </span>
                      </div>
                    </th>
                    <th
                      className="hidden cursor-pointer px-4 py-3 text-center text-xs font-medium tracking-wider uppercase hover:bg-[var(--surface-hover)] md:table-cell"
                      onClick={() => handleSort('weeklyResolved')}
                    >
                      Resolved
                      <SortIcon column="weeklyResolved" />
                    </th>
                    <th
                      className="hidden cursor-pointer px-4 py-3 text-center text-xs font-medium tracking-wider uppercase hover:bg-[var(--surface-hover)] md:table-cell"
                      onClick={() => handleSort('avgResponse')}
                    >
                      Avg Response
                      <SortIcon column="avgResponse" />
                    </th>
                    <th
                      className="hidden cursor-pointer px-4 py-3 text-center text-xs font-medium tracking-wider uppercase hover:bg-[var(--surface-hover)] md:table-cell"
                      onClick={() => handleSort('avgResolution')}
                    >
                      Avg Resolution
                      <SortIcon column="avgResolution" />
                    </th>
                    <th
                      className="cursor-pointer px-4 py-3 text-center text-xs font-medium tracking-wider uppercase hover:bg-[var(--surface-hover)]"
                      onClick={() => handleSort('assigned')}
                    >
                      Assigned
                      <SortIcon column="assigned" />
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {sortedMembers.map((member) => {
                    const assignedPct = (member.ticketsAssigned / maxAssigned) * 100;
                    const resolvedPct = (member.ticketsResolved / maxResolved) * 100;
                    return (
                      <tr key={member.id} className="table-row">
                        <td className="px-4 py-4">
                          <div className="flex min-w-0 items-center gap-3">
                            <Avatar name={member.displayName} size="md" image={member.avatarUrl} />
                            <div className="min-w-0 flex-1">
                              <p
                                className="truncate font-medium"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {member.displayName}
                              </p>
                              <p
                                className="truncate text-sm"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                {member.email}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="hidden px-4 py-4 md:table-cell">
                          <div className="space-y-1">
                            {/* Assigned bar */}
                            <div
                              className="h-4 rounded"
                              style={{ backgroundColor: 'var(--surface-hover)' }}
                            >
                              <div
                                className="flex h-4 items-center justify-end rounded px-2"
                                style={{
                                  width: `${Math.max(assignedPct, 8)}%`,
                                  backgroundColor: 'var(--status-open)',
                                }}
                              >
                                <span className="text-[10px] font-medium text-white">
                                  {member.ticketsAssigned}
                                </span>
                              </div>
                            </div>
                            {/* Resolved bar */}
                            <div
                              className="h-4 rounded"
                              style={{ backgroundColor: 'var(--surface-hover)' }}
                            >
                              <div
                                className="flex h-4 items-center justify-end rounded px-2"
                                style={{
                                  width: `${Math.max(resolvedPct, 8)}%`,
                                  backgroundColor: 'var(--status-resolved)',
                                }}
                              >
                                <span className="text-[10px] font-medium text-white">
                                  {member.ticketsResolved}
                                </span>
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="hidden px-4 py-4 text-center md:table-cell">
                          <div className="flex items-center justify-center gap-2">
                            <span style={{ color: 'var(--text-primary)' }}>
                              {member.weeklyResolutions}
                            </span>
                            {member.weeklyTrend && (
                              <span
                                className="text-xs"
                                style={{
                                  color: member.weeklyTrend.startsWith('+')
                                    ? 'var(--status-resolved)'
                                    : 'var(--priority-urgent)',
                                }}
                              >
                                ({member.weeklyTrend})
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="hidden px-4 py-4 text-center md:table-cell">
                          <div
                            className="flex flex-col items-center"
                            title={responseTimeTooltip(member)}
                          >
                            <span style={{ color: 'var(--text-secondary)' }}>
                              {member.avgResponseTime}
                              {member.avgResponseTimeEstimated && (
                                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                  {' '}
                                  (est.)
                                </span>
                              )}
                            </span>
                            {!!member.awaitingFirstResponse && (
                              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                {member.awaitingFirstResponse} awaiting reply
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="hidden px-4 py-4 text-center md:table-cell">
                          <span style={{ color: 'var(--text-secondary)' }}>
                            {member.avgResolutionTime}
                          </span>
                        </td>
                        <td className="px-4 py-4 text-center">
                          <span style={{ color: 'var(--text-primary)' }}>
                            {member.ticketsAssigned}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </MainLayout>
  );
}
