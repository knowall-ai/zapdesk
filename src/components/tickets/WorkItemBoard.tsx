'use client';

import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { format } from 'date-fns';
import {
  ChevronDown,
  ChevronUp,
  X,
  RotateCcw,
  UserCheck,
  PlayCircle,
  CheckCircle,
  Search,
  List,
  LayoutGrid,
  Tag,
  Users,
  Layers,
  Minus,
  Zap,
  Github,
  SquareKanban,
  ExternalLink,
  Columns3,
  Check,
} from 'lucide-react';
import type { Ticket, WorkItem, WorkItemType } from '@/types';
import { TICKET_WORK_ITEM_TYPES } from '@/types';
import { toast } from 'sonner';
import { useClickOutside } from '@/hooks/useClickOutside';
import {
  canHideColumn,
  resetColumns,
  setColumnHidden,
  useHiddenColumns,
  visibleColumns,
} from '@/lib/list-columns';
import { useTicketCounts } from '@/components/providers/TicketCountsProvider';
import StatusBadge from '../common/StatusBadge';
import Avatar from '../common/Avatar';
import KanbanBoard from './KanbanBoard';
import { restoreBoardView, saveBoardView } from '@/lib/full-view';

// The states only feed the Statuses filter, so give up rather than hang
const STATES_FETCH_TIMEOUT_MS = 15_000;

// Column configuration
export type ColumnId =
  | 'checkbox'
  | 'id'
  | 'type'
  | 'source'
  | 'status'
  | 'subject'
  | 'project'
  | 'requester'
  | 'requested'
  | 'priority'
  | 'updated'
  | 'assignee';

export interface ColumnConfig {
  id: ColumnId;
  label: string;
  sortField?: SortField;
  width?: string;
}

// Default columns for tickets view (backwards compatible)
export const TICKET_COLUMNS: ColumnConfig[] = [
  { id: 'checkbox', label: '', width: 'w-10' },
  { id: 'id', label: 'ID', sortField: 'id', width: 'w-16' },
  { id: 'type', label: 'Type', sortField: 'type' },
  { id: 'status', label: 'Ticket Status', sortField: 'status' },
  { id: 'subject', label: 'Subject', sortField: 'subject' },
  // A project is one customer: its email domain comes from the project's
  // description, which is what routes a customer's mail into it (#7385).
  { id: 'project', label: 'Customer', sortField: 'project' },
  { id: 'requester', label: 'Requester', sortField: 'requester' },
  { id: 'requested', label: 'Requested', sortField: 'requested' },
  { id: 'priority', label: 'Priority', sortField: 'priority' },
  { id: 'updated', label: 'Updated', sortField: 'updated' },
  { id: 'assignee', label: 'Assignee', sortField: 'assignee' },
];

// Ticket columns with a Source column, for lists that mix Azure DevOps work
// items with GitHub issues (#447).
export const TICKET_COLUMNS_WITH_SOURCE: ColumnConfig[] = TICKET_COLUMNS.flatMap((column) =>
  column.id === 'type' ? [column, { id: 'source' as const, label: 'Source' }] : [column]
);

/**
 * The number a row is known by: the work item id, or a GitHub issue's own
 * number (its ZapDesk id is GitHub's internal id, negated).
 */
export function itemNumber(item: { id: number; source?: string; sourceRef?: string }): string {
  if (item.source !== 'github') return String(item.id);
  const number = gitHubIssueNumber(item.sourceRef);
  return number === null ? '' : `#${number}`;
}

/** What the ID column sorts on: the number it shows. */
export function itemSortNumber(item: { id: number; source?: string; sourceRef?: string }): number {
  if (item.source !== 'github') return item.id;
  return gitHubIssueNumber(item.sourceRef) ?? 0;
}

/** The issue number after the last `#` of `owner/repo#42`, or null unless it is a positive whole number. */
function gitHubIssueNumber(sourceRef: string | undefined): number | null {
  const digits = /#([0-9]+)$/.exec(sourceRef ?? '')?.[1];
  if (!digits) return null;
  const number = Number.parseInt(digits, 10);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** GitHub issues are read-only here: no selection, bulk actions, drag or tips. */
function isGitHubItem(item: { source?: string }): boolean {
  return item.source === 'github';
}

// Columns for work items view (Feature Explorer)
export const WORKITEM_COLUMNS: ColumnConfig[] = [
  { id: 'checkbox', label: '', width: 'w-10' },
  { id: 'id', label: 'ID', sortField: 'id', width: 'w-16' },
  { id: 'type', label: 'Type', sortField: 'type' },
  { id: 'status', label: 'State', sortField: 'status' },
  { id: 'priority', label: 'Priority', sortField: 'priority' },
  { id: 'subject', label: 'Subject', sortField: 'subject' },
  { id: 'assignee', label: 'Assignee', sortField: 'assignee' },
];

export type GroupByOption = 'none' | 'assignee' | 'userStory';

interface WorkItemBoardProps {
  items: WorkItem[];
  title?: string;
  hideFilters?: boolean;
  hideHeader?: boolean;
  hideViewToggle?: boolean; // Hide the List/Kanban toggle
  hideTicketsOnlyToggle?: boolean; // Hide the "Tickets only" toggle
  readOnlyKanban?: boolean; // Disable drag-and-drop in Kanban view
  columns?: ColumnConfig[];
  /**
   * Which saved column choice the list uses (#7397). Defaults to "workitems"
   * for the work items columns and "tickets" otherwise.
   */
  columnsKey?: string;
  groupBy?: GroupByOption;
  availableGroupBy?: GroupByOption[]; // Which groupBy options to show in the toggle
  compact?: boolean;
  maxHeight?: string;
  availableTypes?: WorkItemType[]; // Work item types with icons from Azure DevOps
  defaultTicketsOnly?: boolean; // Default state of "Tickets only" toggle (default: true)
  /**
   * For drag-and-drop. `project` reaches the handler so it can ask that
   * project's process what the transition requires before writing it (#662).
   */
  onStatusChange?: (itemId: number, newState: string, project?: string) => Promise<void>;
  /** A card dropped back where it started; see `KanbanBoard` (#663). */
  onStatusChangeAbandoned?: (itemId: number) => void;
  onWorkItemClick?: (item: WorkItem) => void; // Click handler for work item subject (opens dialog instead of navigating)
  onZapClick?: (item: WorkItem) => void; // Opens ZapDialog for the work item's assignee
  onRefresh?: () => void; // Called after bulk actions to refresh data without full page reload
  defaultViewMode?: 'list' | 'kanban'; // Initial view mode
  project?: string; // Project name for Kanban state columns
  organization?: string; // Azure DevOps organization for API calls
}

type SortField =
  | 'id'
  | 'type'
  | 'status'
  | 'subject'
  | 'requester'
  | 'requested'
  | 'priority'
  | 'updated'
  | 'assignee'
  | 'project';
type SortDirection = 'asc' | 'desc';

interface Filters {
  status: string[];
  priority: string[];
  assignee: string[];
  requester: string[];
  type: string[];
  /** Project names: one project is one customer (#7385). */
  customer: string[];
}

/**
 * Whether the Tickets-only toggle keeps this item.
 *
 * A GitHub issue is listed because its repository is mapped to the project;
 * a DevOps item needs the `ticket` tag, which is the convention. Shared so
 * the filter options and the rows they filter are drawn from one rule: when
 * they disagreed, a project present only as a non-ticket item was offered as
 * a customer and picking it emptied the list.
 */
/**
 * Whether "Tickets only" keeps an item. A ticket is a work item tagged
 * `ticket` or of the Ticket work item type -- the same rule the server query
 * uses -- so a Ticket-type item without the tag is not hidden here.
 */
export function passesTicketsOnly(item: WorkItem, ticketsOnly: boolean): boolean {
  if (!ticketsOnly || isGitHubItem(item)) return true;
  if (item.workItemType?.toLowerCase() === 'ticket') return true;
  return item.tags?.some((tag) => tag.toLowerCase() === 'ticket') ?? false;
}

const EMPTY_FILTERS: Filters = {
  status: [],
  priority: [],
  assignee: [],
  requester: [],
  type: [],
  customer: [],
};

const SORT_FIELDS: readonly SortField[] = [
  'id',
  'type',
  'status',
  'subject',
  'requester',
  'requested',
  'priority',
  'updated',
  'assignee',
  'project',
];
const GROUP_BY_OPTIONS: readonly GroupByOption[] = ['none', 'assignee', 'userStory'];

/** The board's own controls, kept across a trip to a ticket's full view (#7727). */
interface BoardView {
  sortField: SortField;
  sortDirection: SortDirection;
  groupBy: GroupByOption;
  viewMode: 'list' | 'kanban';
  ticketsOnly: boolean;
  searchQuery: string;
  filters: Partial<Filters>;
}

/**
 * Saved controls, with anything unrecognised dropped. They come from storage,
 * so an old or hand-edited value must not reach the board's state.
 */
function validBoardView(saved: Partial<BoardView> | null): Partial<BoardView> | null {
  if (!saved) return null;
  const filters: Partial<Filters> = {};
  if (saved.filters && typeof saved.filters === 'object') {
    for (const key of Object.keys(EMPTY_FILTERS) as (keyof Filters)[]) {
      const value = (saved.filters as Record<string, unknown>)[key];
      if (Array.isArray(value) && value.every((v) => typeof v === 'string')) filters[key] = value;
    }
  }
  return {
    sortField: SORT_FIELDS.includes(saved.sortField as SortField) ? saved.sortField : undefined,
    sortDirection:
      saved.sortDirection === 'asc' || saved.sortDirection === 'desc'
        ? saved.sortDirection
        : undefined,
    groupBy: GROUP_BY_OPTIONS.includes(saved.groupBy as GroupByOption) ? saved.groupBy : undefined,
    viewMode: saved.viewMode === 'list' || saved.viewMode === 'kanban' ? saved.viewMode : undefined,
    ticketsOnly: typeof saved.ticketsOnly === 'boolean' ? saved.ticketsOnly : undefined,
    searchQuery: typeof saved.searchQuery === 'string' ? saved.searchQuery : undefined,
    filters,
  };
}

interface GroupedItems {
  [key: string]: WorkItem[];
}

// Bulk action definitions
/**
 * Pull an error string out of a response body.
 *
 * Our own routes always send `{ error: string }`, but a gateway, proxy or auth
 * interstitial can answer with JSON of any shape. Without this check a
 * non-string `error` would reach the toast and render as "[object Object]" —
 * the same opaque failure message this component set out to stop showing.
 */
function errorTextFrom(data: unknown): string {
  if (typeof data !== 'object' || data === null) return '';
  const { error } = data as { error?: unknown };
  return typeof error === 'string' ? error : '';
}

/** "1 item" / "2 items" without a dependency. */
function plural(count: number): string {
  return count === 1 ? '' : 's';
}

interface BulkFailure {
  id: number;
  ok: false;
  reason: string;
}

interface BulkOutcome {
  succeeded: number[];
  failed: BulkFailure[];
}

interface BulkAction {
  id: string;
  label: string;
  icon: React.ReactNode;
  handler: (itemIds: number[]) => Promise<BulkOutcome>;
  confirmMessage?: string;
}

function SortIcon({
  field,
  sortField,
  sortDirection,
}: {
  field: SortField;
  sortField: SortField;
  sortDirection: SortDirection;
}) {
  if (sortField !== field) return null;
  return sortDirection === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />;
}

function MultiSelectFilter({
  label,
  selected,
  options,
  onToggle,
  onClear,
}: {
  label: string;
  selected: string[];
  options: string[];
  onToggle: (value: string) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  const dropdownRef = useClickOutside<HTMLDivElement>(() => setOpen(false), open);
  const count = selected.length;

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        onClick={() => setOpen(!open)}
        className="input flex items-center gap-1.5 text-sm"
        style={{ color: count > 0 ? 'var(--text-primary)' : 'var(--text-muted)' }}
      >
        {count > 0 ? `${label} (${count})` : `All ${label}`}
        <ChevronDown size={14} />
      </button>
      {open && (
        <div
          className="absolute top-full left-0 z-50 mt-1 min-w-48 rounded-lg border shadow-lg"
          style={{
            backgroundColor: 'var(--surface)',
            borderColor: 'var(--border)',
          }}
        >
          <div className="max-h-60 overflow-y-auto py-1">
            {options.map((option) => (
              <label
                key={option}
                className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <input
                  type="checkbox"
                  checked={selected.includes(option)}
                  onChange={() => onToggle(option)}
                  className="rounded"
                />
                {option}
              </label>
            ))}
          </div>
          {count > 0 && (
            <button
              onClick={onClear}
              className="flex w-full items-center gap-1.5 border-t px-3 py-1.5 text-xs transition-colors hover:bg-[var(--surface-hover)]"
              style={{ color: 'var(--text-muted)', borderColor: 'var(--border)' }}
            >
              <X size={12} />
              Clear
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default function WorkItemBoard({
  items,
  title,
  hideFilters = false,
  hideHeader = false,
  hideViewToggle = false,
  hideTicketsOnlyToggle = false,
  readOnlyKanban = false,
  columns = TICKET_COLUMNS,
  columnsKey,
  groupBy: initialGroupBy = 'assignee',
  availableGroupBy,
  compact = false,
  maxHeight,
  availableTypes,
  defaultTicketsOnly = true,
  onStatusChange,
  onStatusChangeAbandoned,
  onWorkItemClick,
  onZapClick,
  onRefresh,
  defaultViewMode = 'list',
  project,
  organization,
}: WorkItemBoardProps) {
  // Coming back from a ticket's full view: start from the controls the board
  // had when the ticket was opened, not the defaults (#7727).
  const [restored] = useState(() => validBoardView(restoreBoardView<BoardView>()));
  const [sortField, setSortField] = useState<SortField>(restored?.sortField ?? 'updated');
  const [sortDirection, setSortDirection] = useState<SortDirection>(
    restored?.sortDirection ?? 'desc'
  );
  const [selectedItems, setSelectedItems] = useState<Set<number>>(new Set());
  const [groupBy, setGroupBy] = useState<GroupByOption>(restored?.groupBy ?? initialGroupBy);
  const [viewMode, setViewMode] = useState<'list' | 'kanban'>(
    restored?.viewMode ?? defaultViewMode
  );
  const [ticketsOnly, setTicketsOnly] = useState(restored?.ticketsOnly ?? defaultTicketsOnly);
  const [searchQuery, setSearchQuery] = useState(restored?.searchQuery ?? '');
  const [filters, setFilters] = useState<Filters>(() => ({
    ...EMPTY_FILTERS,
    ...restored?.filters,
  }));

  useEffect(() => {
    saveBoardView({
      sortField,
      sortDirection,
      groupBy,
      viewMode,
      ticketsOnly,
      searchQuery,
      filters,
    });
  }, [sortField, sortDirection, groupBy, viewMode, ticketsOnly, searchQuery, filters]);
  const [showBulkMenu, setShowBulkMenu] = useState(false);
  const [showGroupByMenu, setShowGroupByMenu] = useState(false);
  const [showColumnsMenu, setShowColumnsMenu] = useState(false);
  const columnsMenuRef = useClickOutside<HTMLDivElement>(
    () => setShowColumnsMenu(false),
    showColumnsMenu
  );
  const [bulkActionLoading, setBulkActionLoading] = useState(false);
  const { refresh: refreshCounts } = useTicketCounts();
  const bulkMenuRef = useRef<HTMLDivElement>(null);
  const groupByMenuRef = useClickOutside<HTMLDivElement>(
    () => setShowGroupByMenu(false),
    showGroupByMenu
  );

  // Close bulk menu when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (bulkMenuRef.current && !bulkMenuRef.current.contains(event.target as Node)) {
        setShowBulkMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Bulk action handler
  const handleBulkAction = async (action: BulkAction) => {
    if (selectedItems.size === 0) return;

    const itemIds = Array.from(selectedItems);

    if (action.confirmMessage) {
      const confirmed = window.confirm(action.confirmMessage);
      if (!confirmed) return;
    }

    setBulkActionLoading(true);
    setShowBulkMenu(false);

    try {
      const { succeeded, failed } = await action.handler(itemIds);

      // Keep the ones that failed selected, so the user can retry or fix them
      // without hunting through the list to re-tick them.
      setSelectedItems(new Set(failed.map((f) => f.id)));

      if (failed.length === 0) {
        toast.success(
          `${action.label}: ${succeeded.length} item${plural(succeeded.length)} updated`
        );
      } else {
        console.error(`Bulk action ${action.id} had failures:`, failed);
        // Distinct reasons, not one line per item: a workflow rule usually
        // rejects every item of the same type for the same reason, and twenty
        // copies of it tells the user nothing extra.
        const reasons = [...new Set(failed.map((f) => f.reason))];
        const detail = reasons.slice(0, 2).join(' · ');
        const more = reasons.length > 2 ? ` (+${reasons.length - 2} more)` : '';
        const prefix =
          succeeded.length > 0
            ? `${succeeded.length} updated, ${failed.length} failed`
            : `${failed.length} item${plural(failed.length)} failed`;
        toast.error(`${prefix}: ${detail}${more}`, { duration: 8000 });
      }

      onRefresh?.();
    } catch (error) {
      // Only reached if the handler itself threw — the per-item path reports
      // its own failures.
      console.error(`Bulk action ${action.id} failed:`, error);
      toast.error(
        error instanceof Error && error.message
          ? `Failed to ${action.label.toLowerCase()}: ${error.message}`
          : `Failed to ${action.label.toLowerCase()}`
      );
    } finally {
      setBulkActionLoading(false);
      // In the finally, not the success path: a bulk handler throws if *any*
      // request failed, but the ones that succeeded have already moved between
      // states or been reassigned, so the counts are stale either way (#404).
      // Coalesced to a single recount.
      refreshCounts();
    }
  };

  // One request per selected item, reporting each outcome individually.
  //
  // The four bulk actions used to carry four copies of this, and each of them
  // collapsed every failure into "Please try again". A bulk action is
  // partially-succeeding by nature — some items move, some are rejected by
  // their own workflow rules — so telling the user only that "something
  // failed" hides both which items moved and why the rest did not (#297).
  const runBulkRequests = useCallback(
    async (
      itemIds: number[],
      buildRequest: (
        item: Ticket | WorkItem | undefined,
        id: number
      ) => { url: string; body: unknown }
    ): Promise<BulkOutcome> => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (organization) {
        headers['x-devops-org'] = organization;
      }

      const settled = await Promise.all(
        itemIds.map(async (id) => {
          const item = items.find((i) => i.id === id);
          const { url, body } = buildRequest(item, id);
          try {
            const response = await fetch(url, {
              method: 'PATCH',
              headers,
              body: JSON.stringify(body),
            });
            if (response.ok) return { id, ok: true as const };
            const data: unknown = await response.json().catch(() => null);
            return {
              id,
              ok: false as const,
              reason: errorTextFrom(data) || `${response.status} ${response.statusText}`,
            };
          } catch (error) {
            return {
              id,
              ok: false as const,
              reason: error instanceof Error ? error.message : 'Request failed',
            };
          }
        })
      );

      return {
        succeeded: settled.filter((r) => r.ok).map((r) => r.id),
        failed: settled.filter((r) => !r.ok) as BulkFailure[],
      };
    },
    [items, organization]
  );

  // Define bulk actions
  const bulkActions: BulkAction[] = [
    {
      id: 'set-in-progress',
      label: 'Set to In Progress',
      icon: <PlayCircle size={16} />,
      handler: (itemIds) =>
        runBulkRequests(itemIds, (item, id) => ({
          url: `/api/devops/tickets/${id}/status`,
          body: { status: 'In Progress', project: item?.project },
        })),
    },
    {
      id: 'reopen',
      label: 'Re-open',
      icon: <RotateCcw size={16} />,
      handler: (itemIds) =>
        runBulkRequests(itemIds, (item, id) => ({
          url: `/api/devops/tickets/${id}/status`,
          body: { status: 'Open', project: item?.project },
        })),
    },
    {
      id: 'close',
      label: 'Close',
      icon: <CheckCircle size={16} />,
      confirmMessage: 'Are you sure you want to close the selected items?',
      handler: (itemIds) =>
        runBulkRequests(itemIds, (item, id) => ({
          url: `/api/devops/tickets/${id}/status`,
          body: { status: 'Closed', project: item?.project },
        })),
    },
    {
      id: 'assign-to-me',
      label: 'Assign to me',
      icon: <UserCheck size={16} />,
      handler: (itemIds) =>
        runBulkRequests(itemIds, (item, id) => ({
          url: `/api/devops/tickets/${id}`,
          body: { assignToMe: true, project: item?.project },
        })),
    },
  ];

  // States the project's work item types define. The Statuses filter used to
  // list only states some loaded item happened to be in, so a state with no
  // items yet — typically Resolved — couldn't be selected at all (#278).
  // Without a project the route falls back to an arbitrary one, whose states
  // may not match a cross-project list, so only fetch for a known project.
  const statesKey = hideFilters || !project ? null : `${organization ?? ''}/${project}`;
  const [fetchedStates, setFetchedStates] = useState<{ key: string; names: string[] } | null>(null);
  // Keyed by project, so a failed fetch for the next project never leaves the
  // previous project's states in the filter.
  const definedStates = useMemo(
    () => (fetchedStates && fetchedStates.key === statesKey ? fetchedStates.names : []),
    [fetchedStates, statesKey]
  );
  useEffect(() => {
    if (!statesKey || !project) return;
    const controller = new AbortController();
    (async () => {
      try {
        const headers: HeadersInit = {};
        if (organization) headers['x-devops-org'] = organization;
        const response = await fetch(
          `/api/devops/workitem-states?project=${encodeURIComponent(project)}`,
          {
            headers,
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(STATES_FETCH_TIMEOUT_MS),
            ]),
          }
        );
        if (!response.ok) return;
        const data = (await response.json()) as { allStates?: { name: string }[] };
        if (controller.signal.aborted) return;
        setFetchedStates({ key: statesKey, names: (data.allStates || []).map((s) => s.name) });
      } catch (error) {
        // Aborted by cleanup: the project changed or the board unmounted
        if (controller.signal.aborted) return;
        console.error('Failed to fetch work item states for filter:', error);
      }
    })();
    return () => {
      controller.abort();
    };
  }, [statesKey, project, organization]);

  // Get unique values for filter dropdowns
  const filterOptions = useMemo(() => {
    const assignees = new Set<string>();
    const requesters = new Set<string>();
    const customers = new Set<string>();
    const statuses = new Set<string>(definedStates);
    const types = new Set<string>();

    items.forEach((item) => {
      if (item.assignee?.displayName) {
        assignees.add(item.assignee.displayName);
      }
      if (item.requester?.displayName) {
        requesters.add(item.requester.displayName);
      }
      if (item.project && passesTicketsOnly(item, ticketsOnly)) {
        customers.add(item.project);
      }
      if (item.state) {
        statuses.add(item.state);
      }
      if (item.workItemType) {
        types.add(item.workItemType);
      }
    });

    // The types on the board, which is what a filter over the board should
    // offer. `availableTypes` is every type the project defines, so it is the
    // source for icons and colours (see `typeInfoMap`) but not for this: using
    // it here listed types nothing on the board had -- User Story, Feature and
    // the rest -- and tied the icons to the filter, so a type had to be
    // present before it could be drawn (#647).
    const typeOptions = Array.from(types).sort();

    return {
      assignees: Array.from(assignees).sort(),
      requesters: Array.from(requesters).sort(),
      customers: Array.from(customers).sort(),
      statuses: Array.from(statuses).sort(),
      types: typeOptions,
    };
  }, [items, definedStates, ticketsOnly]);

  // A customer can be chosen and then vanish from the options: the list
  // narrows to one project, or a saved choice is restored on a board that
  // no longer has it. The filter still applies, so hiding the control would
  // empty the board with nothing on screen to say why, and Kanban has no
  // Clear all. Keep the choice in the list so it can always be unticked.
  const customerOptions = useMemo(
    () => Array.from(new Set([...filterOptions.customers, ...filters.customer])).sort(),
    [filterOptions.customers, filters.customer]
  );

  // The same trap for types, now that the options come from the board rather
  // than from every type the project defines (#647): choose Bug, let a refresh
  // empty the board, and the option it was chosen from is gone while the
  // filter still applies. The control would then be hidden, and Kanban has no
  // Clear all -- so the choice could not be undone without switching to list
  // view (raised in review on #649).
  const typeOptions = useMemo(
    () => Array.from(new Set([...filterOptions.types, ...filters.type])).sort(),
    [filterOptions.types, filters.type]
  );

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    filters.status.length > 0 ||
    filters.priority.length > 0 ||
    filters.assignee.length > 0 ||
    filters.requester.length > 0 ||
    filters.customer.length > 0 ||
    filters.type.length > 0;

  // Apply filters
  const filteredItems = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      // Tickets only filter - check for "ticket" tag (case-insensitive). The tag
      // is a DevOps convention; a GitHub issue is listed because its repository
      // is mapped to the project.
      if (!passesTicketsOnly(item, ticketsOnly)) return false;
      // Text search filter
      if (query) {
        const matchesSearch =
          item.title.toLowerCase().includes(query) ||
          (isGitHubItem(item)
            ? item.sourceRef?.toLowerCase().includes(query)
            : item.id.toString().includes(query)) ||
          item.assignee?.displayName?.toLowerCase().includes(query) ||
          item.requester?.displayName?.toLowerCase().includes(query) ||
          item.state.toLowerCase().includes(query) ||
          item.workItemType?.toLowerCase().includes(query);
        if (!matchesSearch) return false;
      }
      if (filters.status.length > 0 && !filters.status.includes(item.state)) return false;
      if (
        filters.priority.length > 0 &&
        (!item.priority || !filters.priority.includes(item.priority))
      )
        return false;
      if (
        filters.assignee.length > 0 &&
        (!item.assignee?.displayName || !filters.assignee.includes(item.assignee.displayName))
      )
        return false;
      if (
        filters.requester.length > 0 &&
        (!item.requester?.displayName || !filters.requester.includes(item.requester.displayName))
      )
        return false;
      // One project is one customer (#7385). An item with no project cannot
      // belong to the customer that was picked, so it drops out as well.
      if (
        filters.customer.length > 0 &&
        (!item.project || !filters.customer.includes(item.project))
      )
        return false;
      if (
        filters.type.length > 0 &&
        (!item.workItemType || !filters.type.includes(item.workItemType))
      )
        return false;
      return true;
    });
  }, [items, filters, ticketsOnly, searchQuery]);

  // Only ticket-level types (Task, Bug, Enhancement, etc.) can be selected for bulk actions
  const bulkSelectableItems = useMemo(
    () =>
      filteredItems.filter(
        (item) =>
          !isGitHubItem(item) &&
          (!item.workItemType || TICKET_WORK_ITEM_TYPES.includes(item.workItemType))
      ),
    [filteredItems]
  );

  const toggleItemSelection = (itemId: number) => {
    const item = filteredItems.find((i) => i.id === itemId);
    if (item && isGitHubItem(item)) return;
    // Prevent selection of non-ticket types (Epic, Feature, User Story)
    if (item?.workItemType && !TICKET_WORK_ITEM_TYPES.includes(item.workItemType)) return;

    const newSelection = new Set(selectedItems);
    if (newSelection.has(itemId)) {
      newSelection.delete(itemId);
    } else {
      newSelection.add(itemId);
    }
    setSelectedItems(newSelection);
  };

  const toggleAllSelection = () => {
    if (selectedItems.size === bulkSelectableItems.length) {
      setSelectedItems(new Set());
    } else {
      setSelectedItems(new Set(bulkSelectableItems.map((t) => t.id)));
    }
  };

  // Sort items
  const itemsToSort = hideFilters ? items : filteredItems;
  const sortedItems = [...itemsToSort].sort((a, b) => {
    const multiplier = sortDirection === 'asc' ? 1 : -1;

    switch (sortField) {
      case 'id':
        return multiplier * (itemSortNumber(a) - itemSortNumber(b));
      case 'type':
        return multiplier * (a.workItemType || '').localeCompare(b.workItemType || '');
      case 'status':
        return multiplier * a.state.localeCompare(b.state);
      case 'subject':
        return multiplier * a.title.localeCompare(b.title);
      case 'requester':
        return (
          multiplier *
          (a.requester?.displayName || '').localeCompare(b.requester?.displayName || '')
        );
      case 'requested':
        const aCreated = a.createdAt instanceof Date ? a.createdAt : new Date(a.createdAt);
        const bCreated = b.createdAt instanceof Date ? b.createdAt : new Date(b.createdAt);
        return multiplier * (aCreated.getTime() - bCreated.getTime());
      case 'priority':
        const priorityOrder: Record<string, number> = { Urgent: 0, High: 1, Normal: 2, Low: 3 };
        const aPriority = a.priority ? priorityOrder[a.priority] : 4;
        const bPriority = b.priority ? priorityOrder[b.priority] : 4;
        return multiplier * (aPriority - bPriority);
      case 'updated':
        const aUpdated = a.updatedAt instanceof Date ? a.updatedAt : new Date(a.updatedAt);
        const bUpdated = b.updatedAt instanceof Date ? b.updatedAt : new Date(b.updatedAt);
        return multiplier * (aUpdated.getTime() - bUpdated.getTime());
      case 'assignee':
        const aName = a.assignee?.displayName || 'zzz';
        const bName = b.assignee?.displayName || 'zzz';
        return multiplier * aName.localeCompare(bName);
      case 'project':
        return multiplier * (a.project || '').localeCompare(b.project || '');
      default:
        return 0;
    }
  });

  // Group items based on groupBy mode
  const groupedItems: GroupedItems = useMemo(() => {
    // Identify User Stories that serve as containers (have children in the data)
    const userStoryMap = new Map<number, { title: string; id: number }>();
    for (const item of sortedItems) {
      if (item.workItemType?.toLowerCase() === 'user story') {
        userStoryMap.set(item.id, { title: item.title, id: item.id });
      }
    }
    const containerStoryIds = new Set<number>();
    for (const item of sortedItems) {
      if (item.parentId && userStoryMap.has(item.parentId)) {
        containerStoryIds.add(item.parentId);
      }
    }

    // Exclude container User Stories from visible rows in all modes
    const displayItems = sortedItems.filter(
      (item) =>
        !(item.workItemType?.toLowerCase() === 'user story' && containerStoryIds.has(item.id))
    );

    if (groupBy === 'assignee') {
      return displayItems.reduce((groups, item) => {
        const key = item.assignee?.displayName || 'Unassigned';
        if (!groups[key]) groups[key] = [];
        groups[key].push(item);
        return groups;
      }, {} as GroupedItems);
    } else if (groupBy === 'userStory') {
      // Group items by their parent User Story
      return displayItems.reduce((groups, item) => {
        const parentInfo =
          item.parentId && userStoryMap.has(item.parentId)
            ? userStoryMap.get(item.parentId)!
            : null;
        const groupKey = parentInfo ? `${parentInfo.title} (#${parentInfo.id})` : 'Ungrouped';
        if (!groups[groupKey]) groups[groupKey] = [];
        groups[groupKey].push(item);
        return groups;
      }, {} as GroupedItems);
    }
    return { 'All Items': displayItems };
  }, [sortedItems, groupBy]);

  // The columns offered, minus those this person hid (#7397).
  const listKey = columnsKey ?? (columns === WORKITEM_COLUMNS ? 'workitems' : 'tickets');
  const hiddenColumns = useHiddenColumns(listKey);
  const shownColumns = useMemo(
    () => visibleColumns(columns, hiddenColumns),
    [columns, hiddenColumns]
  );
  const choosableColumns = columns.filter((c) => c.label && canHideColumn(c.id));

  // Check which columns are visible
  const hasColumn = (id: ColumnId) => shownColumns.some((c) => c.id === id);
  const columnCount = shownColumns.length;

  const cellPadding = compact ? 'px-3 py-2' : 'px-4 py-3';

  // Build a lookup map for work item type icons/colors
  const typeInfoMap = useMemo(() => {
    const map = new Map<string, WorkItemType>();
    availableTypes?.forEach((t) => map.set(t.name, t));
    return map;
  }, [availableTypes]);

  const toggleFilter = useCallback((key: keyof Filters, value: string) => {
    setFilters((prev) => {
      const current = prev[key];
      const next = current.includes(value)
        ? current.filter((v) => v !== value)
        : [...current, value];
      return { ...prev, [key]: next };
    });
  }, []);

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      {!hideHeader && (title || selectedItems.size > 0 || !hideFilters) && (
        <div className="border-b px-6 py-4" style={{ borderColor: 'var(--border)' }}>
          {/* Title row */}
          {title && (
            <div className="mb-3 flex items-center justify-between">
              <h1
                className={compact ? 'text-base font-semibold' : 'text-xl font-semibold'}
                style={{ color: 'var(--text-primary)' }}
              >
                {title}
              </h1>
            </div>
          )}

          {/* Filters and view toggle row */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
              {filteredItems.length} item{filteredItems.length !== 1 ? 's' : ''}
              {hasActiveFilters && ` (filtered from ${items.length})`}
            </span>

            <div className="flex flex-wrap items-center gap-3">
              {/* Bulk actions (when items selected) */}
              {selectedItems.size > 0 && (
                <>
                  <div className="relative" ref={bulkMenuRef}>
                    <button
                      onClick={() => setShowBulkMenu(!showBulkMenu)}
                      disabled={bulkActionLoading}
                      className="btn-secondary flex items-center gap-2"
                    >
                      {bulkActionLoading ? 'Processing...' : 'Bulk Action'}{' '}
                      <ChevronDown size={16} />
                    </button>
                    {showBulkMenu && (
                      <div
                        className="absolute top-full right-0 z-50 mt-1 min-w-48 rounded-lg border shadow-lg"
                        style={{
                          backgroundColor: 'var(--surface)',
                          borderColor: 'var(--border)',
                        }}
                      >
                        {bulkActions.map((action) => (
                          <button
                            key={action.id}
                            onClick={() => handleBulkAction(action)}
                            className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {action.icon}
                            {action.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* Filter dropdowns */}
              {!hideFilters && (
                <>
                  {/* Search input */}
                  <div className="relative">
                    <Search
                      size={14}
                      className="absolute top-1/2 left-3 -translate-y-1/2"
                      style={{ color: 'var(--text-muted)' }}
                    />
                    <input
                      type="text"
                      placeholder="Search items..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      className="input pl-8 text-sm"
                      style={{ minWidth: '160px' }}
                    />
                    {searchQuery && (
                      <button
                        onClick={() => setSearchQuery('')}
                        className="absolute top-1/2 right-2 -translate-y-1/2"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>
                  <MultiSelectFilter
                    label="Statuses"
                    selected={filters.status}
                    options={filterOptions.statuses}
                    onToggle={(v) => toggleFilter('status', v)}
                    onClear={() => setFilters((prev) => ({ ...prev, status: [] }))}
                  />

                  {typeOptions.length > 0 && (
                    <MultiSelectFilter
                      label="Types"
                      selected={filters.type}
                      options={typeOptions}
                      onToggle={(v) => toggleFilter('type', v)}
                      onClear={() => setFilters((prev) => ({ ...prev, type: [] }))}
                    />
                  )}

                  <MultiSelectFilter
                    label="Priorities"
                    selected={filters.priority}
                    options={['Urgent', 'High', 'Normal', 'Low']}
                    onToggle={(v) => toggleFilter('priority', v)}
                    onClear={() => setFilters((prev) => ({ ...prev, priority: [] }))}
                  />

                  <MultiSelectFilter
                    label="Assignees"
                    selected={filters.assignee}
                    options={filterOptions.assignees}
                    onToggle={(v) => toggleFilter('assignee', v)}
                    onClear={() => setFilters((prev) => ({ ...prev, assignee: [] }))}
                  />

                  {filterOptions.requesters.length > 0 && (
                    <MultiSelectFilter
                      label="Requesters"
                      selected={filters.requester}
                      options={filterOptions.requesters}
                      onToggle={(v) => toggleFilter('requester', v)}
                      onClear={() => setFilters((prev) => ({ ...prev, requester: [] }))}
                    />
                  )}

                  {/* Who the ticket is for, next to who raised it (#7385). Only
                      worth offering when the list spans more than one. */}
                  {(customerOptions.length > 1 || filters.customer.length > 0) && (
                    <MultiSelectFilter
                      label="Customers"
                      selected={filters.customer}
                      options={customerOptions}
                      onToggle={(v) => toggleFilter('customer', v)}
                      onClear={() => setFilters((prev) => ({ ...prev, customer: [] }))}
                    />
                  )}

                  {/* Tickets only toggle */}
                  {!hideTicketsOnlyToggle && (
                    <button
                      onClick={() => setTicketsOnly(!ticketsOnly)}
                      className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                        ticketsOnly
                          ? 'bg-brand text-brand-foreground'
                          : 'bg-[var(--surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                      title={
                        ticketsOnly
                          ? 'Showing only items tagged "ticket"'
                          : 'Showing all work items'
                      }
                    >
                      <Tag size={14} />
                      Tickets Only
                    </button>
                  )}

                  {/* Group by dropdown */}
                  {availableGroupBy && availableGroupBy.length > 1 && (
                    <div className="relative" ref={groupByMenuRef}>
                      <button
                        onClick={() => setShowGroupByMenu(!showGroupByMenu)}
                        className="input flex items-center gap-1.5 text-sm"
                        style={{
                          color: groupBy !== 'none' ? 'var(--text-primary)' : 'var(--text-muted)',
                        }}
                      >
                        <Layers size={14} />
                        {groupBy === 'none'
                          ? 'Group'
                          : groupBy === 'assignee'
                            ? 'Assignee'
                            : 'User Story'}
                        <ChevronDown size={14} />
                      </button>
                      {showGroupByMenu && (
                        <div
                          className="absolute top-full right-0 z-50 mt-1 min-w-40 rounded-lg border shadow-lg"
                          style={{
                            backgroundColor: 'var(--surface)',
                            borderColor: 'var(--border)',
                          }}
                        >
                          {availableGroupBy.map((option) => {
                            const label =
                              option === 'none'
                                ? 'None'
                                : option === 'assignee'
                                  ? 'Assignee'
                                  : 'User Story';
                            const Icon =
                              option === 'none' ? Minus : option === 'assignee' ? Users : Layers;
                            return (
                              <button
                                key={option}
                                onClick={() => {
                                  setGroupBy(option);
                                  setShowGroupByMenu(false);
                                }}
                                className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                                style={{
                                  color:
                                    groupBy === option
                                      ? 'var(--color-brand)'
                                      : 'var(--text-primary)',
                                }}
                              >
                                <Icon size={14} />
                                {label}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Column picker (#7397) */}
                  {viewMode === 'list' && choosableColumns.length > 0 && (
                    <div className="relative" ref={columnsMenuRef}>
                      <button
                        type="button"
                        onClick={() => setShowColumnsMenu(!showColumnsMenu)}
                        className="input flex items-center gap-1.5 text-sm"
                        style={{
                          color:
                            shownColumns.length < columns.length
                              ? 'var(--text-primary)'
                              : 'var(--text-muted)',
                        }}
                        aria-expanded={showColumnsMenu}
                        aria-haspopup="true"
                        title="Choose the columns to show"
                      >
                        <Columns3 size={14} />
                        Columns
                        <ChevronDown size={14} />
                      </button>
                      {showColumnsMenu && (
                        <div
                          className="absolute top-full right-0 z-50 mt-1 min-w-44 rounded-lg border py-1 shadow-lg"
                          style={{
                            backgroundColor: 'var(--surface)',
                            borderColor: 'var(--border)',
                          }}
                        >
                          {choosableColumns.map((column) => {
                            const shown = !hiddenColumns.has(column.id);
                            return (
                              <button
                                key={column.id}
                                type="button"
                                role="menuitemcheckbox"
                                aria-checked={shown}
                                onClick={() => setColumnHidden(listKey, column.id, shown)}
                                className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                <span
                                  className="flex h-4 w-4 items-center justify-center rounded border"
                                  style={{
                                    borderColor: shown
                                      ? 'var(--color-brand)'
                                      : 'var(--border-light)',
                                    backgroundColor: shown ? 'var(--color-brand)' : 'transparent',
                                  }}
                                >
                                  {shown && (
                                    <Check size={12} color="var(--color-brand-foreground)" />
                                  )}
                                </span>
                                {column.label}
                              </button>
                            );
                          })}
                          {shownColumns.length < columns.length && (
                            <button
                              type="button"
                              onClick={() => resetColumns(listKey)}
                              className="mt-1 w-full border-t px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--surface-hover)]"
                              style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                            >
                              Show all columns
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* View toggle */}
                  {!hideViewToggle && (
                    <div className="flex items-center gap-1 rounded-lg bg-[var(--surface)] p-1">
                      <button
                        onClick={() => setViewMode('list')}
                        className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                          viewMode === 'list'
                            ? 'bg-brand text-brand-foreground'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                        title="List view"
                      >
                        <List size={16} />
                        List
                      </button>
                      <button
                        onClick={() => setViewMode('kanban')}
                        className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                          viewMode === 'kanban'
                            ? 'bg-brand text-brand-foreground'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                        title="Kanban view"
                      >
                        <LayoutGrid size={16} />
                        Kanban
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Kanban View */}
      {viewMode === 'kanban' && (
        <div className="flex-1 overflow-auto" style={maxHeight ? { maxHeight } : {}}>
          <KanbanBoard
            items={filteredItems}
            readOnly={readOnlyKanban}
            onTicketStateChange={onStatusChange}
            onStateChangeAbandoned={onStatusChangeAbandoned}
            groupBy={groupBy}
            groupedItems={groupBy !== 'none' ? groupedItems : undefined}
            typeInfoMap={typeInfoMap}
            onItemClick={onWorkItemClick as ((item: Ticket | WorkItem) => void) | undefined}
            onZapClick={onZapClick as ((item: Ticket | WorkItem) => void) | undefined}
            project={project}
            organization={organization}
          />
        </div>
      )}

      {/* List View (Table) */}
      {viewMode === 'list' && (
        <div className="flex-1 overflow-auto" style={maxHeight ? { maxHeight } : {}}>
          <table className="w-full">
            <thead className="table-header sticky top-0">
              <tr>
                {hasColumn('checkbox') && (
                  <th className="w-10 px-4 py-3">
                    <input
                      type="checkbox"
                      checked={
                        selectedItems.size === bulkSelectableItems.length &&
                        bulkSelectableItems.length > 0
                      }
                      onChange={toggleAllSelection}
                      className="rounded"
                    />
                  </th>
                )}
                {shownColumns
                  .filter((col) => col.id !== 'checkbox')
                  .map((col) => (
                    <th
                      key={col.id}
                      className={`${col.sortField ? 'cursor-pointer' : ''} ${cellPadding} text-left text-xs font-medium uppercase`}
                      style={{ color: 'var(--text-muted)' }}
                      onClick={() => col.sortField && handleSort(col.sortField)}
                    >
                      <div className="flex items-center gap-1">
                        {col.label}
                        {col.sortField && (
                          <SortIcon
                            field={col.sortField}
                            sortField={sortField}
                            sortDirection={sortDirection}
                          />
                        )}
                      </div>
                    </th>
                  ))}
              </tr>
            </thead>
            <tbody>
              {Object.entries(groupedItems).map(([groupName, groupItems]) => (
                <React.Fragment key={groupName}>
                  {groupBy !== 'none' && (
                    <tr>
                      <td
                        colSpan={columnCount}
                        className="px-4 py-2 text-sm font-medium"
                        style={{
                          backgroundColor: 'var(--surface)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <div className="flex items-center gap-2">
                          {groupBy === 'assignee' && (
                            <>
                              <Avatar
                                name={groupName === 'Unassigned' ? '?' : groupName}
                                image={groupItems[0]?.assignee?.avatarUrl}
                                size="sm"
                              />
                              {groupName}
                            </>
                          )}
                          {groupBy === 'userStory' && groupName}
                        </div>
                      </td>
                    </tr>
                  )}
                  {groupItems.map((item) => (
                    <tr key={item.id} className="table-row">
                      {hasColumn('checkbox') && (
                        <td className={cellPadding}>
                          <input
                            type="checkbox"
                            checked={selectedItems.has(item.id)}
                            onChange={() => toggleItemSelection(item.id)}
                            disabled={
                              isGitHubItem(item) ||
                              (!!item.workItemType &&
                                !TICKET_WORK_ITEM_TYPES.includes(item.workItemType))
                            }
                            title={
                              isGitHubItem(item) ? 'GitHub issues are read-only here' : undefined
                            }
                            className="rounded disabled:opacity-30"
                          />
                        </td>
                      )}
                      {hasColumn('id') && (
                        <td
                          className={`${cellPadding} text-sm`}
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {itemNumber(item)}
                        </td>
                      )}
                      {hasColumn('type') && (
                        <td className={cellPadding}>
                          {(() => {
                            const typeInfo = typeInfoMap.get(item.workItemType);
                            const typeColor = typeInfo?.color ? `#${typeInfo.color}` : undefined;
                            return (
                              <span
                                className="flex items-center gap-1.5 rounded px-2 py-0.5 text-xs font-medium"
                                style={{
                                  backgroundColor: 'var(--surface-hover)',
                                  color: 'var(--text-secondary)',
                                  display: 'inline-flex',
                                  borderLeft: typeColor ? `3px solid ${typeColor}` : undefined,
                                }}
                              >
                                {typeInfo?.icon && (
                                  <img src={typeInfo.icon} alt="" className="h-3.5 w-3.5" />
                                )}
                                {item.workItemType}
                              </span>
                            );
                          })()}
                        </td>
                      )}
                      {hasColumn('source') && (
                        <td className={cellPadding}>
                          <span
                            className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-xs font-medium"
                            style={{
                              backgroundColor: 'var(--surface-hover)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            {isGitHubItem(item) ? <Github size={12} /> : <SquareKanban size={12} />}
                            {isGitHubItem(item) ? 'GitHub' : 'DevOps'}
                          </span>
                        </td>
                      )}
                      {hasColumn('status') && (
                        <td className={cellPadding}>
                          <StatusBadge status={item.state} />
                        </td>
                      )}
                      {hasColumn('subject') && (
                        <td className={`${cellPadding} max-w-xs`}>
                          {isGitHubItem(item) && item.sourceUrl && !onWorkItemClick ? (
                            // Nothing here opens a pop-up, so GitHub is still
                            // better than nothing. With a handler the issue
                            // opens in ZapDesk like every other row (#566).
                            <>
                              <a
                                href={item.sourceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="line-clamp-2 text-sm hover:underline"
                                title={item.title + ' (opens on GitHub)'}
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {item.title}
                                <ExternalLink
                                  size={12}
                                  className="ml-1 inline-block align-baseline"
                                  style={{ color: 'var(--text-muted)' }}
                                  aria-hidden="true"
                                />
                              </a>
                              {item.sourceRef && (
                                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                  {item.sourceRef}
                                </span>
                              )}
                            </>
                          ) : onWorkItemClick ? (
                            // The `font: inherit` this had overrode text-sm, so
                            // subjects were larger than every other column, and
                            // line-clamp does not apply to a button itself, so
                            // long subjects ran to many lines (#7392). The
                            // clamp now sits on an inner span.
                            <button
                              onClick={() => onWorkItemClick(item)}
                              className="text-left text-sm hover:underline"
                              title={item.title}
                              style={{
                                color: 'var(--text-primary)',
                                cursor: 'pointer',
                                background: 'none',
                                border: 'none',
                                padding: 0,
                                fontFamily: 'inherit',
                              }}
                            >
                              <span className="line-clamp-2">{item.title}</span>
                              {/* A GitHub row has no work item id to show, so
                                  the reference is how a reader tells which
                                  repository it came from. */}
                              {isGitHubItem(item) && item.sourceRef && (
                                <span
                                  className="block text-xs"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  {item.sourceRef}
                                </span>
                              )}
                            </button>
                          ) : (
                            <Link
                              href={`/tickets/${item.id}`}
                              className="line-clamp-2 text-sm hover:underline"
                              title={item.title}
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {item.title}
                            </Link>
                          )}
                        </td>
                      )}
                      {hasColumn('project') && (
                        <td className={cellPadding}>
                          <Link
                            href={`/projects/${item.organization?.id || ''}`}
                            className="text-sm hover:underline"
                            // Same colour as the other text columns; brand green
                            // singled the project out for no reason (#7392).
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {item.project || '-'}
                          </Link>
                        </td>
                      )}
                      {hasColumn('requester') && (
                        <td className={cellPadding}>
                          {item.requester ? (
                            <div className="flex items-center gap-2">
                              <Avatar
                                name={item.requester.displayName}
                                image={item.requester.avatarUrl}
                                size="sm"
                              />
                              <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                                {item.requester.displayName}
                              </span>
                            </div>
                          ) : (
                            <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                              -
                            </span>
                          )}
                        </td>
                      )}
                      {hasColumn('requested') && (
                        <td
                          className={`${cellPadding} text-sm`}
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {format(
                            item.createdAt instanceof Date
                              ? item.createdAt
                              : new Date(item.createdAt),
                            'dd MMM yyyy, HH:mm'
                          )}
                        </td>
                      )}
                      {hasColumn('priority') && (
                        <td
                          className={`${cellPadding} text-sm`}
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {item.priority || '-'}
                        </td>
                      )}
                      {hasColumn('updated') && (
                        <td
                          className={`${cellPadding} text-sm`}
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {format(
                            item.updatedAt instanceof Date
                              ? item.updatedAt
                              : new Date(item.updatedAt),
                            'dd MMM yyyy, HH:mm'
                          )}
                        </td>
                      )}
                      {hasColumn('assignee') && (
                        <td className={cellPadding}>
                          <div className="flex items-center gap-2">
                            {item.assignee ? (
                              <>
                                <Avatar
                                  name={item.assignee.displayName}
                                  image={item.assignee.avatarUrl}
                                  size="sm"
                                />
                                <span
                                  className="text-sm"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  {item.assignee.displayName}
                                </span>
                              </>
                            ) : (
                              <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                                Unassigned
                              </span>
                            )}
                            {onZapClick && !isGitHubItem(item) && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (item.assignee) onZapClick(item);
                                }}
                                disabled={!item.assignee}
                                className="rounded p-0.5 transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-30"
                                style={{ color: 'var(--warning)' }}
                                title={item.assignee ? 'Send a Zap tip' : 'Assign someone first'}
                              >
                                <Zap size={14} />
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                </React.Fragment>
              ))}
            </tbody>
          </table>

          {filteredItems.length === 0 && (
            <div className="flex flex-col items-center justify-center py-16">
              <p className="mb-2 text-lg" style={{ color: 'var(--text-muted)' }}>
                {hasActiveFilters ? 'No items match your filters' : 'No items found'}
              </p>
              {hasActiveFilters && (
                <button
                  onClick={() => {
                    setSearchQuery('');
                    // EMPTY_FILTERS rather than a second list of every filter:
                    // this copy had already fallen behind when customer was
                    // added, and Clear all silently stopped clearing it.
                    setFilters(EMPTY_FILTERS);
                  }}
                  className="mt-2 text-sm transition-colors hover:underline"
                  style={{ color: 'var(--color-brand)' }}
                >
                  Clear all filters
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
