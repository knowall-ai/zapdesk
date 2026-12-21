'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  Home,
  Ticket,
  Users,
  Users2,
  Building2,
  Activity,
  Settings,
  Plus,
  Inbox,
  Clock,
  UserCheck,
  AlertCircle,
  Archive,
  CheckCircle,
  CalendarCheck,
  ClipboardList,
  PlusCircle,
  X,
  ChevronsLeft,
  ChevronsRight,
  Star,
  Github,
  GitPullRequest,
} from 'lucide-react';
import ZapDeskIcon from '@/components/common/ZapDeskIcon';
import {
  FALLBACK_VIEW,
  isDefaultViewId,
  saveDefaultView,
  useDefaultView,
} from '@/lib/default-view';

interface ViewItem {
  id: string;
  name: string;
  icon: React.ReactNode;
  href: string;
  count?: number;
}

const mainNavItems = [
  { id: 'home', name: 'Home', icon: <Home size={20} />, href: '/' },
  { id: 'tickets', name: 'Tickets', icon: <Ticket size={20} />, href: '/tickets' },
  { id: 'users', name: 'Users', icon: <Users size={20} />, href: '/users' },
  {
    id: 'projects',
    name: 'Projects',
    icon: <Building2 size={20} />,
    href: '/projects',
  },
  {
    id: 'pull-requests',
    name: 'Pull requests',
    icon: <GitPullRequest size={20} />,
    href: '/pull-requests',
  },
  { id: 'team', name: 'Team', icon: <Users2 size={20} />, href: '/team' },
  {
    id: 'live-dashboard',
    name: 'Live Dashboard',
    icon: <Activity size={20} />,
    href: '/reporting',
  },
  {
    id: 'kanban',
    name: 'Kanban Board',
    icon: <ClipboardList size={20} />,
    href: '/kanban',
  },
  {
    id: 'monthly-checkpoint',
    name: 'Monthly Checkpoint',
    icon: <CalendarCheck size={20} />,
    href: '/monthly-checkpoint',
  },
  { id: 'github', name: 'GitHub', icon: <Github size={20} />, href: '/setting' },
  { id: 'admin', name: 'Admin', icon: <Settings size={20} />, href: '/admin' },
];

interface SidebarProps {
  ticketCounts?: {
    yourActive: number;
    unassigned: number;
    allActive: number;
    recentlyUpdated: number;
    pending: number;
    recentlySolved: number;
    closed: number;
    createdToday: number;
    failedProjects?: string[];
  };
  onNewTicket?: () => void;
  isOpen?: boolean;
  onClose?: () => void;
  /** Desktop only: shrink to an icon rail. The mobile drawer always opens full width. */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
}

export default function Sidebar({
  ticketCounts,
  onNewTicket,
  isOpen = false,
  onClose,
  collapsed = false,
  onToggleCollapsed,
}: SidebarProps) {
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // Collapsing is a desktop affordance (#410), so every collapsed-only class is
  // md-prefixed: below md the drawer keeps its full layout whatever is stored.
  const hideWhenCollapsed = collapsed ? 'md:hidden' : '';

  const counts = ticketCounts || {
    yourActive: 0,
    unassigned: 0,
    allActive: 0,
    recentlyUpdated: 0,
    pending: 0,
    recentlySolved: 0,
    closed: 0,
    createdToday: 0,
  };

  // The view the Tickets page opens on (#7729), starred in the list below.
  const defaultView = useDefaultView();

  const viewItems: ViewItem[] = [
    {
      id: 'your-active',
      name: 'Your active tickets',
      icon: <Inbox size={16} />,
      href: '/tickets?view=your-active',
      count: counts.yourActive,
    },
    {
      id: 'unassigned',
      name: 'Unassigned tickets',
      icon: <UserCheck size={16} />,
      href: '/tickets?view=unassigned',
      count: counts.unassigned,
    },
    {
      id: 'all-active',
      name: 'All open tickets',
      icon: <AlertCircle size={16} />,
      href: '/tickets?view=all-active',
      count: counts.allActive,
    },
    {
      id: 'recently-updated',
      name: 'Recently updated tickets',
      icon: <Clock size={16} />,
      href: '/tickets?view=recently-updated',
      count: counts.recentlyUpdated,
    },
    {
      id: 'created-today',
      name: 'Created today',
      icon: <PlusCircle size={16} />,
      href: '/tickets?view=created-today',
      count: counts.createdToday,
    },
    {
      id: 'pending',
      name: 'Pending tickets',
      icon: <Clock size={16} />,
      href: '/tickets?view=pending',
      count: counts.pending,
    },
    {
      id: 'recently-solved',
      name: 'Recently solved tickets',
      icon: <CheckCircle size={16} />,
      href: '/tickets?view=recently-solved',
      count: counts.recentlySolved,
    },
    {
      id: 'closed',
      name: 'Closed tickets',
      icon: <Archive size={16} />,
      href: '/tickets?view=closed',
      count: counts.closed,
    },
  ];

  return (
    <aside
      className={`fixed inset-y-0 left-0 z-50 flex h-screen w-64 shrink-0 transform flex-col transition-[transform,width] duration-300 ease-in-out ${isOpen ? 'translate-x-0' : '-translate-x-full'} md:relative md:translate-x-0 ${collapsed ? 'md:w-16' : ''}`}
      style={{ backgroundColor: 'var(--sidebar-bg)' }}
    >
      {/* Logo with mobile close button */}
      <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
        <div
          className={`flex items-center justify-between ${collapsed ? 'md:flex-col md:gap-3' : ''}`}
        >
          <Link href="/" className="flex items-center gap-2" onClick={() => onClose?.()}>
            <ZapDeskIcon size={32} />
            <span
              className={`text-xl font-semibold ${hideWhenCollapsed}`}
              style={{ color: 'var(--color-brand)' }}
            >
              ZapDesk
            </span>
          </Link>
          {onToggleCollapsed && (
            <button
              type="button"
              onClick={onToggleCollapsed}
              className="hidden rounded-md p-1 transition-colors hover:bg-[var(--surface-hover)] md:block"
              style={{ color: 'var(--text-muted)' }}
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              aria-expanded={!collapsed}
              title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              {collapsed ? <ChevronsRight size={18} /> : <ChevronsLeft size={18} />}
            </button>
          )}
          <button
            onClick={() => onClose?.()}
            className="rounded-md p-1 transition-colors hover:bg-[var(--surface-hover)] md:hidden"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Close sidebar"
          >
            <X size={20} />
          </button>
        </div>
      </div>

      {/* Add button */}
      <div className="border-b p-3" style={{ borderColor: 'var(--border)' }}>
        <button
          onClick={() => {
            onNewTicket?.();
            onClose?.();
          }}
          className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors hover:bg-[var(--surface-hover)] ${collapsed ? 'md:justify-center md:px-0' : ''}`}
          style={{ color: 'var(--text-secondary)', cursor: 'pointer' }}
          title={collapsed ? 'Add' : undefined}
          aria-label="Add"
        >
          <Plus size={16} />
          <span className={hideWhenCollapsed}>Add</span>
        </button>
      </div>

      {/* Main navigation */}
      <nav className="py-2">
        {mainNavItems.map((item) => {
          const isActive = pathname === item.href || pathname.startsWith(item.href + '/');

          return (
            <Link
              key={item.id}
              href={item.href}
              className={`nav-item mx-2 ${isActive ? 'active' : ''} ${collapsed ? 'md:justify-center md:px-0' : ''}`}
              onClick={() => onClose?.()}
              title={collapsed ? item.name : undefined}
              aria-label={collapsed ? item.name : undefined}
            >
              {item.icon}
              <span className={`text-sm ${hideWhenCollapsed}`}>{item.name}</span>
            </Link>
          );
        })}
      </nav>

      {/* Views section */}
      <div className="flex-1 overflow-y-auto border-t" style={{ borderColor: 'var(--border)' }}>
        <div className={`p-3 ${hideWhenCollapsed}`}>
          <div className="mb-2 flex items-center">
            <span
              className="text-xs font-semibold uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              Views
            </span>
          </div>

          <div className="space-y-1">
            {viewItems.map((view) => {
              const currentSearch = searchParams.toString();
              const currentUrl = pathname + (currentSearch ? `?${currentSearch}` : '');
              const isDefault = defaultView === view.id;
              // "/tickets" with no view shows the starred view, or All open tickets
              // when none is starred, so that row is current too.
              const isActive =
                currentUrl === view.href ||
                ((defaultView ?? FALLBACK_VIEW) === view.id &&
                  pathname === '/tickets' &&
                  !searchParams.get('view'));
              const starLabel = isDefault
                ? `Stop opening "${view.name}" by default`
                : `Open "${view.name}" by default`;
              return (
                <div key={view.id} className="flex items-center gap-1">
                  <Link
                    href={view.href}
                    className={`flex min-w-0 flex-1 items-center justify-between rounded px-2 py-1.5 text-sm transition-colors ${
                      isActive
                        ? 'bg-brand/15 text-brand'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                    onClick={() => onClose?.()}
                  >
                    <span className="truncate">{view.name}</span>
                    {view.count !== undefined && (
                      <span
                        className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                          isActive
                            ? 'badge-brand'
                            : view.count > 0
                              ? 'badge-brand-subtle'
                              : 'bg-[var(--surface)] text-[var(--text-muted)]'
                        }`}
                      >
                        {view.count}
                      </span>
                    )}
                  </Link>
                  {isDefaultViewId(view.id) && (
                    <button
                      type="button"
                      onClick={() =>
                        saveDefaultView(isDefault ? null : (view.id as typeof defaultView))
                      }
                      // Always drawn, never revealed on hover. Hidden until
                      // hover it could not be found (#7729), and on a touch
                      // screen there is no hover to reveal it with at all.
                      className="shrink-0 rounded p-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                      title={starLabel}
                      aria-label={starLabel}
                      aria-pressed={isDefault}
                    >
                      <Star
                        size={14}
                        fill={isDefault ? 'var(--warning)' : 'none'}
                        style={{ color: isDefault ? 'var(--warning)' : 'var(--text-muted)' }}
                      />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* A failed project makes every number above short, which would
              otherwise read as a quiet week (#509). */}
          {ticketCounts?.failedProjects && ticketCounts.failedProjects.length > 0 && (
            <p
              role="status"
              className="mt-2 flex items-start gap-1.5 px-2 text-xs"
              style={{ color: 'var(--warning)' }}
              title={ticketCounts.failedProjects.join(', ')}
            >
              <AlertCircle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>
                Counts are incomplete: could not load {ticketCounts.failedProjects.join(', ')}.
              </span>
            </p>
          )}
        </div>

        {/* Bottom section */}
        <div
          className={`border-t p-3 ${hideWhenCollapsed}`}
          style={{ borderColor: 'var(--border)' }}
        >
          <Link
            href="/tickets?view=removed"
            className="flex items-center justify-between rounded px-2 py-1.5 text-sm text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            onClick={() => onClose?.()}
          >
            <span>Removed tickets</span>
            <span className="rounded bg-[var(--surface)] px-1.5 py-0.5 text-xs">0</span>
          </Link>
        </div>
      </div>

      {/* Branding footer */}
      <div
        className={`border-t p-3 text-center ${hideWhenCollapsed}`}
        style={{ borderColor: 'var(--border)' }}
      >
        <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
          <div>v{process.env.NEXT_PUBLIC_APP_VERSION || '0.0.0'}</div>
          <div className="mt-1">
            Built by{' '}
            <a
              href="https://knowall.ai"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-brand"
              aria-label="KnowAll AI (opens in new tab)"
            >
              KnowAll AI
            </a>
          </div>
          <div className="mt-0.5">Powered by Bitcoin Lightning ⚡</div>
        </div>
      </div>
    </aside>
  );
}
