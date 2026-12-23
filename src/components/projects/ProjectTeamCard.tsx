'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight, Users } from 'lucide-react';
import { Avatar, LoadingSpinner, StatusBadge } from '@/components/common';
import type { User, WorkItem } from '@/types';

/**
 * The project's team on its project page. Click a member to see the work
 * items they are assigned in this project and the hours they logged against
 * each (#282), without leaving the page or picking filters elsewhere.
 */

type MemberWork =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'loaded'; workItems: WorkItem[]; truncated: boolean };

/** Hours as Azure DevOps shows them: whole numbers bare, otherwise one decimal. */
export function formatHours(hours: number): string {
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`;
}

export default function ProjectTeamCard({ org, project }: { org: string; project: string }) {
  const [members, setMembers] = useState<User[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [openMember, setOpenMember] = useState<string | null>(null);
  const [work, setWork] = useState<Record<string, MemberWork>>({});
  // Ignore answers for a project or organisation we have since moved off.
  const scopeRef = useRef(`${org}/${project}`);

  useEffect(() => {
    const scope = `${org}/${project}`;
    scopeRef.current = scope;
    queueMicrotask(() => {
      setMembers(null);
      setFailed(false);
      setOpenMember(null);
      setWork({});
    });

    fetch(`/api/devops/projects/${encodeURIComponent(project)}/team`, {
      headers: { 'x-devops-org': org },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (scopeRef.current === scope) setMembers(data.members || []);
      })
      .catch((error) => {
        console.error('Failed to fetch project team:', error);
        if (scopeRef.current === scope) setFailed(true);
      });
  }, [org, project]);

  function toggleMember(member: User) {
    const key = member.email;
    if (openMember === key) {
      setOpenMember(null);
      return;
    }
    setOpenMember(key);
    if (work[key]?.status === 'loaded' || work[key]?.status === 'loading') return;

    const scope = scopeRef.current;
    setWork((prev) => ({ ...prev, [key]: { status: 'loading' } }));
    fetch(
      `/api/devops/projects/${encodeURIComponent(project)}/assigned-work?assignee=${encodeURIComponent(key)}`,
      { headers: { 'x-devops-org': org } }
    )
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (scopeRef.current !== scope) return;
        setWork((prev) => ({
          ...prev,
          [key]: {
            status: 'loaded',
            workItems: data.workItems || [],
            truncated: Boolean(data.truncated),
          },
        }));
      })
      .catch((error) => {
        console.error('Failed to fetch assigned work items:', error);
        if (scopeRef.current !== scope) return;
        setWork((prev) => ({ ...prev, [key]: { status: 'error' } }));
      });
  }

  return (
    <div className="card">
      <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center gap-2">
          <Users size={18} style={{ color: 'var(--color-brand)' }} />
          <h2 className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            Team {members && `(${members.length})`}
          </h2>
        </div>
      </div>
      <div className="p-4">
        {failed ? (
          <p className="text-center text-sm" style={{ color: 'var(--text-muted)' }}>
            Could not load the team
          </p>
        ) : !members ? (
          <LoadingSpinner size="md" message="Loading team..." />
        ) : members.length === 0 ? (
          <p className="text-center text-sm" style={{ color: 'var(--text-muted)' }}>
            No team members for this project
          </p>
        ) : (
          <ul className="space-y-1">
            {members.map((member) => {
              const isOpen = openMember === member.email;
              const memberWork = work[member.email];
              return (
                <li key={member.id}>
                  <button
                    type="button"
                    onClick={() => toggleMember(member)}
                    aria-expanded={isOpen}
                    className="flex w-full items-center gap-3 rounded-md p-2 text-left transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    {isOpen ? (
                      <ChevronDown size={16} style={{ color: 'var(--text-muted)' }} />
                    ) : (
                      <ChevronRight size={16} style={{ color: 'var(--text-muted)' }} />
                    )}
                    <Avatar name={member.displayName} image={member.avatarUrl} size="sm" />
                    <span className="truncate text-sm" style={{ color: 'var(--text-primary)' }}>
                      {member.displayName}
                    </span>
                  </button>
                  {isOpen && <MemberWorkList work={memberWork} name={member.displayName} />}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function MemberWorkList({ work, name }: { work: MemberWork | undefined; name: string }) {
  if (!work || work.status === 'loading') {
    return <LoadingSpinner size="sm" message="Loading tasks..." />;
  }
  if (work.status === 'error') {
    return (
      <p className="py-2 pl-9 text-sm" style={{ color: 'var(--text-muted)' }}>
        Could not load {name}&rsquo;s tasks
      </p>
    );
  }
  if (work.workItems.length === 0) {
    return (
      <p className="py-2 pl-9 text-sm" style={{ color: 'var(--text-muted)' }}>
        Nothing assigned to {name} in this project
      </p>
    );
  }

  const totalHours = work.workItems.reduce((sum, item) => sum + (item.completedWork || 0), 0);
  return (
    <div className="pb-2 pl-9">
      <p className="mb-1 text-xs" style={{ color: 'var(--text-muted)' }}>
        {work.truncated
          ? // Older items were not read, so say the total is partial (#282)
            `${formatHours(totalHours)} logged on the most recent ${work.workItems.length} items only`
          : `${work.workItems.length} ${work.workItems.length === 1 ? 'item' : 'items'}, ${formatHours(totalHours)} logged`}
      </p>
      <ul className="space-y-1">
        {work.workItems.map((item) => (
          <li key={item.id}>
            <Link
              href={`/tickets/${item.id}`}
              className="flex items-center gap-2 rounded px-2 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
            >
              <span className="shrink-0 text-xs" style={{ color: 'var(--text-muted)' }}>
                #{item.id}
              </span>
              <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-primary)' }}>
                {item.title}
              </span>
              <span className="shrink-0 text-xs" style={{ color: 'var(--text-muted)' }}>
                {item.workItemType}
              </span>
              <StatusBadge status={item.state} size="sm" />
              <span
                className="w-12 shrink-0 text-right text-xs"
                style={{ color: 'var(--text-secondary)' }}
                title="Hours logged (Completed Work)"
              >
                {formatHours(item.completedWork || 0)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
