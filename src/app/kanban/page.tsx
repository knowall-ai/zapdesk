'use client';

import { useSession } from 'next-auth/react';
import { useRouter, useSearchParams } from 'next/navigation';
import { loginHref } from '@/lib/login-redirect';
import { takeOpenRequest } from '@/lib/full-view';
import {
  Suspense,
  useEffect,
  useLayoutEffect,
  useState,
  useCallback,
  useRef,
  useMemo,
} from 'react';
import { toast } from 'sonner';
import { isGitHubItem } from '@/lib/github-kanban';
import { gitHubTruncationMessage } from '@/lib/github-truncation';
import { gitHubLoadWarning } from '@/lib/github-load-warning';
import Link from 'next/link';
import { RefreshCw, FolderOpen, User, Radio } from 'lucide-react';
import { MainLayout } from '@/components/layout';
import { LoadingSpinner } from '@/components/common';
import ErrorBoundary from '@/components/common/ErrorBoundary';
import { StandupSummaryCards, KanbanGroupSection } from '@/components/standup';
import type { GroupActivity } from '@/components/standup/KanbanGroupSection';
import type { PullRequestLoadState } from '@/components/standup/ActivitySummaryBar';
import WorkItemDetailDialog from '@/components/tickets/WorkItemDetailDialog';
import { APPROVAL_SAVE_TIMEOUT_MS, type ApprovalUpdate } from '@/components/tickets/ApprovalField';
import BoardStateChangeDialog from '@/components/tickets/BoardStateChangeDialog';
import { useDevOpsApi } from '@/hooks';
import { useBoardStateChange } from '@/hooks/useBoardStateChange';
import {
  CLOSED_WINDOW_DAYS,
  CLOSED_WINDOW_LABELS,
  CLOSED_WINDOW_TITLES,
  closedWindowParam,
  parseClosedWindow,
  type ClosedWindow,
} from '@/lib/closed-window';
import { useSourceFilter } from '@/components/providers/SourceProvider';
import SourceLegend from '@/components/common/SourceLegend';
import ActivityLegend from '@/components/standup/ActivityLegend';
import { sourceKindOf, type SourceKind } from '@/lib/source-colors';
import { readScrollTop, sessionPositionStorage, writeScrollTop } from '@/lib/kanban-position';
import { ticketToWorkItem } from '@/lib/devops';
import { debugLog } from '@/lib/debug';
import { groupsWithColumn } from '@/lib/kanban-summary';
import { personGroupName, UNASSIGNED_GROUP } from '@/lib/kanban-person';
import { responseErrorMessage } from '@/lib/response-error';
import {
  MissingFieldsError,
  missingFieldsInBody,
  missingFieldsProjectInBody,
} from '@/lib/missing-fields-error';
import { canonicalProject, filterStandupByProject } from '@/lib/kanban-project';
import { kanbanGroupByParam, parseKanbanGroupBy, type KanbanGroupBy } from '@/lib/kanban-group-by';
import { createBoardCache } from '@/lib/standup-board-cache';
import { MAXIMISE_PARAM, resolveMaximisedGroup, showCardAssignee } from '@/lib/kanban-maximise';
import {
  activityWindowStart,
  RECENT_ACTIVITY_WINDOW_MS,
  pullRequestsForGroup,
  assigneeEmails,
  summariseGroupActivity,
} from '@/lib/activity-summary';
import type {
  PullRequestActivityResponse,
  SourceFilter,
  StandupData,
  StandupColumn,
  StandupWorkItem,
  Ticket,
  EffortHoursUpdate,
  WorkItemEdits,
} from '@/types';

type GroupBy = KanbanGroupBy;

// Module-level cache: navigating away and back to /kanban returns instantly
// from the previous fetch (within TTL) instead of re-hitting the API. It also
// dedupes concurrent calls (e.g. mount + auto-refresh tick).
const STANDUP_CACHE_TTL_MS = 30 * 1000;
const standupCache = createBoardCache<StandupData>(STANDUP_CACHE_TTL_MS);

// How often the "Live update" toggle polls for changes. Tied to the cache
// TTL so the two stay in sync — every tick will bypass the cache (force
// refresh) but the cadence still matches when data is considered fresh.
// The interval is started/stopped based on visibility (see effect below),
// and an extra fetch fires on tab-return so the board catches up.
const LIVE_UPDATE_INTERVAL_MS = STANDUP_CACHE_TTL_MS;
const LIVE_UPDATE_STORAGE_KEY = 'zapdesk:kanban:liveUpdate';

// Pull request activity for the 24-hour summary. It fans out across every
// project and repository, so it's held longer than the board: live-update
// ticks reuse it and only refetch once it's this old.
const PR_ACTIVITY_CACHE_TTL_MS = 2 * 60 * 1000;
const prActivityCache = createBoardCache<PullRequestActivityResponse>(PR_ACTIVITY_CACHE_TTL_MS);

function cacheKey(
  organization: string,
  currentSprintOnly: boolean,
  sources: SourceFilter,
  showUnassigned: boolean,
  closedWindow: ClosedWindow
): string {
  // showUnassigned and closedWindow are part of the key: each pair of boards
  // holds different items, so sharing a key would show one of them the other's
  // cached answer (#581, #6713).
  return `${organization}::${currentSprintOnly ? 'sprint' : 'all'}::${sources}::${
    showUnassigned ? 'with-unassigned' : 'assigned'
  }::closed-${closedWindow}`;
}

/** Every board setting that lives in the URL. */
interface BoardSettings {
  groupBy: GroupBy;
  sprint: boolean;
  project: string | null;
  column: string | null;
  showUnassigned: boolean;
  closedWindow: ClosedWindow;
  /** The one group shown on its own, filling the board (#814). */
  focus: string | null;
}

/**
 * Build a /kanban URL from the board's settings.
 *
 * Named rather than positional: there are six settings now, three of them
 * boolean or string-union, and a positional call reads as
 * `(groupBy, false, null, null, true, 'all')` -- which says nothing about
 * which flag is which and swaps two of them without a type error.
 */
function buildKanbanUrl(settings: BoardSettings): string {
  const params = new URLSearchParams();
  // Only when it is not the default (person, #799), so an explicit project
  // grouping survives every link the board builds.
  const groupBy = kanbanGroupByParam(settings.groupBy);
  if (groupBy) params.set('groupBy', groupBy);
  if (settings.sprint) params.set('sprint', 'true');
  // Only in the URL when on, so the ordinary board keeps a clean link.
  if (settings.showUnassigned) params.set('unassigned', 'true');
  // One project's board (#7377), e.g. a support board.
  if (settings.project) params.set('project', settings.project);
  if (settings.column) params.set('column', settings.column);
  // Likewise only when it is not the default (#6713).
  const closed = closedWindowParam(settings.closedWindow);
  if (closed) params.set('closed', closed);
  if (settings.focus) params.set(MAXIMISE_PARAM, settings.focus);
  const qs = params.toString();
  return `/kanban${qs ? `?${qs}` : ''}`;
}

interface GroupData {
  groupName: string;
  columns: StandupColumn[];
}

function regroupByPerson(data: StandupData): GroupData[] {
  const columnDefs = data.columns;
  const personMap = new Map<string, Map<string, StandupWorkItem[]>>();

  for (const project of data.projects) {
    for (const col of project.columns) {
      for (const item of col.items) {
        // Kept rather than removed with the fetch filter (#581). The group is
        // empty on the ordinary board, holds everything when "Show unassigned"
        // is ticked, and still catches anything that arrives without an
        // assignee -- a GitHub issue whose assignee ZapDesk cannot map to a
        // DevOps person reaches here with none, and dropping the group would
        // have dropped those items off the board silently.
        const personName = personGroupName(item.assignee);
        if (!personMap.has(personName)) {
          const colMap = new Map<string, StandupWorkItem[]>();
          for (const def of columnDefs) {
            colMap.set(def.name, []);
          }
          personMap.set(personName, colMap);
        }
        personMap.get(personName)!.get(col.name)?.push(item);
      }
    }
  }

  return Array.from(personMap.entries())
    .sort(([a], [b]) => {
      if (a === UNASSIGNED_GROUP) return 1;
      if (b === UNASSIGNED_GROUP) return -1;
      return a.localeCompare(b);
    })
    .map(([personName, colMap]) => ({
      groupName: personName,
      columns: columnDefs.map((def) => ({
        name: def.name,
        category: def.category,
        items: colMap.get(def.name) || [],
      })),
    }));
}

/**
 * Which sources have at least one card on the board.
 *
 * Read off the cards rather than guessed from the source filter -- the filter
 * can ask for both while only one has any items, and a legend for a colour
 * nobody can see is noise (#465). A module-level function rather than inline
 * work in a `useMemo`, which the React Compiler cannot preserve.
 */
function sourceKindsOnBoard(data: StandupData | null): SourceKind[] {
  const kinds = new Set<SourceKind>();
  for (const project of data?.projects ?? []) {
    for (const column of project.columns) {
      for (const item of column.items) {
        kinds.add(sourceKindOf(item));
        if (kinds.size === 2) return [...kinds];
      }
    }
  }
  return [...kinds];
}

/** Route entry for the Kanban board; Suspense is required because the board reads search params. */
export default function StandupPage() {
  return (
    <Suspense
      fallback={
        <MainLayout>
          <LoadingSpinner />
        </MainLayout>
      }
    >
      <StandupPageContent />
    </Suspense>
  );
}

/** The Kanban board: work items grouped by project or person, with pull request activity. */
function StandupPageContent() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    get: devOpsGet,
    patch: devOpsPatch,
    hasOrganization,
    selectedOrganization,
  } = useDevOpsApi();

  // Derive from URL — single source of truth
  // Person when the URL names no grouping (#799).
  const groupBy: GroupBy = parseKanbanGroupBy(searchParams.get('groupBy'));
  const currentSprintOnly = searchParams.get('sprint') === 'true';
  // Work nobody owns, off by default (#581, #530). In the URL with the other
  // board settings so it survives a reload and can be linked to -- the same
  // way the sprint toggle works.
  const showUnassigned = searchParams.get('unassigned') === 'true';
  // The state the board is narrowed to by a pressed KPI tile (#320). In the URL
  // with the others, so the narrowed board can be linked to and survives a
  // reload. Checked against the board's real columns below, before use.
  const columnParam = searchParams.get('column');
  // Only this project's items, when chosen (#7377).
  const requestedProject = searchParams.get('project');
  // How far back the closed columns reach (#6713). In the URL with the other
  // board settings, so a board showing the whole closed history can be linked
  // to and survives a reload.
  const closedWindow = parseClosedWindow(searchParams.get('closed'));
  // The group maximised to fill the board (#814). In the URL so the view
  // survives a reload and can be shared; checked against the real groups below.
  const focusParam = searchParams.get(MAXIMISE_PARAM);
  // Azure DevOps, GitHub or both, from the header toggle (#447)
  const { sourceFilter, sourceReady } = useSourceFilter();

  const [standupData, setStandupData] = useState<StandupData | null>(null);
  // When the board on screen was loaded; the 24-hour window ends here.
  const [boardLoadedAt, setBoardLoadedAt] = useState(0);
  const [loadedActivity, setPrActivity] = useState<{
    org: string;
    sources: SourceFilter;
    data: PullRequestActivityResponse;
  } | null>(null);
  // A source or organisation change can leave the previous response in state until the next fetch.
  const org = selectedOrganization?.accountName ?? '';
  const prActivity =
    loadedActivity?.org === org && loadedActivity.sources === sourceFilter
      ? loadedActivity.data
      : null;
  const [prState, setPrState] = useState<PullRequestLoadState>('loading');
  const prFetchSeqRef = useRef(0);
  // The cache key of the board currently on screen, readable from inside
  // `fetchStandupData` without putting `standupData` in its dependency list —
  // which would rebuild the callback on every poll and re-subscribe the
  // live-update effect along with it. A key rather than a boolean because the
  // key carries the org and the sprint filter: after switching either, the
  // board still rendered is the *previous* one, and treating it as a fallback
  // would leave the user reading data for a filter they've moved off.
  const loadedKeyRef = useRef<string | null>(null);
  // Monotonic request id for the board, mirroring ticketFetchSeqRef below.
  // Switch org while a fetch is in flight and the old one can still resolve
  // last; without this it would commit its data, and its loading/error state,
  // over the board the user actually asked for.
  const boardFetchSeqRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [liveUpdate, setLiveUpdate] = useState(false);
  // Whether we've finished reading the persisted value from localStorage. This
  // is state rather than a ref on purpose: a ref is set synchronously, so the
  // persist effect would see "hydrated" in the same flush while `liveUpdate`
  // was still the default `false` and write `'false'` over a stored `'true'` —
  // briefly, but long enough to emit a wrong `storage` event to other tabs.
  // As state it commits together with `setLiveUpdate` below, so the first
  // persist run already sees the restored value.
  const [hydrated, setHydrated] = useState(false);

  // Restore the user's last "Live update" choice on mount so they don't have
  // to re-enable it every visit. Done in an effect to keep SSR stable.
  useEffect(() => {
    try {
      if (window.localStorage.getItem(LIVE_UPDATE_STORAGE_KEY) === 'true') {
        setLiveUpdate(true);
      }
    } catch {
      // localStorage may throw in private/sandboxed contexts — ignore
    }
    setHydrated(true);
  }, []);

  // Detail dialog state — clicking a card fetches the full ticket and
  // opens it in a dialog rather than navigating to the full page (#368).
  const [selectedTicket, setSelectedTicket] = useState<Ticket | null>(null);
  const [isLoadingTicket, setIsLoadingTicket] = useState(false);
  // Monotonic request id so a slow first click can't overwrite the dialog
  // when a second card is clicked before the first response arrives.
  const ticketFetchSeqRef = useRef(0);

  const fetchStandupData = useCallback(
    async (isAutoRefresh = false, forceRefresh = false, afterChange = false) => {
      if (!session?.hasDevOpsToken || !hasOrganization || !selectedOrganization?.accountName) {
        setLoading(false);
        return;
      }

      const organization = selectedOrganization.accountName;
      const key = cacheKey(
        organization,
        currentSprintOnly,
        sourceFilter,
        showUnassigned,
        closedWindow
      );
      // A work item was just changed. Any request already in flight read the
      // board before that, so it must not answer for this refresh (#366).
      if (afterChange) standupCache.invalidate(organization);
      const mySeq = ++boardFetchSeqRef.current;
      /** False once a later call has started; nothing stale may commit then. */
      const isCurrent = () => mySeq === boardFetchSeqRef.current;

      // Serve fresh cached data instantly (back-navigation case)
      if (!forceRefresh) {
        const cached = standupCache.getFresh(key);
        if (cached) {
          loadedKeyRef.current = key;
          setStandupData(cached);
          setBoardLoadedAt(Date.now());
          setLoading(false);
          setRefreshing(false);
          setError(null);
          return;
        }
      }

      if (isAutoRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        // Dedupe concurrent requests for the same cache key. forceRefresh
        // bypasses the cache TTL above but still coalesces with any
        // in-flight request so a tick + visibilitychange don't double-hit
        // the API simultaneously. The cache keeps the answer for its key even
        // if we've since moved on, so a later switch back gets the benefit.
        const { data, superseded } = await standupCache.load(key, organization, async () => {
          const params = new URLSearchParams();
          if (currentSprintOnly) {
            params.set('currentSprintOnly', 'true');
          }
          if (sourceFilter !== 'both') {
            params.set('sources', sourceFilter);
          }
          if (showUnassigned) {
            params.set('includeUnassigned', 'true');
          }
          // Only when it is not the default, so the ordinary board's request
          // is unchanged (#6713).
          const closedParam = closedWindowParam(closedWindow);
          if (closedParam) {
            params.set('closed', closedParam);
          }
          const queryString = params.toString();
          const url = `/api/devops/standup${queryString ? `?${queryString}` : ''}`;
          const response = await devOpsGet(url);
          if (!response.ok) {
            // The status and the server's own message, not a fixed string
            // (#606): this error is what the toast shows, and "Failed to
            // fetch standup data" cannot tell an expired session from a
            // gateway timeout.
            throw new Error(await responseErrorMessage(response, 'the board'));
          }
          return (await response.json()) as StandupData;
        });
        // Superseded: a work item changed while this was in flight, and the
        // refresh that change started will bring the board that includes it.
        if (superseded || !isCurrent()) return;
        loadedKeyRef.current = key;
        setStandupData(data);
        setBoardLoadedAt(Date.now());
        // Says why when the GitHub App was removed or suspended on GitHub (#735)
        const gitHubFailure = gitHubLoadWarning(
          data.failedGitHubRepos ?? [],
          data.gitHubAppProblems ?? []
        );
        if (gitHubFailure) {
          // Fixed id, so a repository that keeps failing does not stack a
          // message on every live-update tick.
          toast.warning(gitHubFailure, { id: 'kanban-github-failed' });
        }
        const truncation = gitHubTruncationMessage(data.truncatedGitHubRepos ?? []);
        if (truncation) toast.warning(truncation, { id: 'kanban-github-truncated' });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to load standup data';
        // `error` swaps the whole board out for the error screen, which is
        // right on first load but destructive for a refresh that happens over
        // a board the user is already reading — a failed live-update tick
        // would blank it. Those paths report the failure and keep the data
        // they have, stale as it may be. The fixed toast id means a poll that
        // keeps failing replaces its message instead of stacking up.
        // The Refresh button is in the header, which renders on the error
        // screen too — so "is this a background refresh?" isn't enough on its
        // own. Falling back to the board on screen is only honest when that
        // board is for the same key; with nothing to fall back on, or with a
        // board belonging to a filter the user has moved off, the error state
        // has to stand or the page lies or goes blank with no way back.
        if (!isCurrent()) return;
        if (isAutoRefresh && loadedKeyRef.current === key) {
          toast.error(`Couldn't refresh the board: ${message}`, { id: 'kanban-refresh-error' });
        } else {
          setError(message);
        }
      } finally {
        // A superseded request must not clear the spinner the current one set.
        if (isCurrent()) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [
      session?.hasDevOpsToken,
      hasOrganization,
      selectedOrganization?.accountName,
      devOpsGet,
      currentSprintOnly,
      sourceFilter,
      showUnassigned,
      closedWindow,
    ]
  );

  // The newest `fetchStandupData`, for refreshes that begin inside an action
  // rather than from a render. A PATCH can still be in flight when the dialog
  // closes and a board setting changes -- "Show unassigned" (#581), the sprint
  // filter or the source toggle -- and the callback captured when the click
  // happened would refetch, and cache, under the settings that applied then,
  // committing data for a filter the user has already moved off.
  const fetchStandupDataRef = useRef(fetchStandupData);
  useEffect(() => {
    fetchStandupDataRef.current = fetchStandupData;
  }, [fetchStandupData]);

  // Stable on purpose: the action callbacks below only ever need "refresh the
  // board as it is now", so they are not rebuilt on every settings change.
  //
  // The edited organisation is passed in rather than read from the latest
  // callback, because the two can differ: switch organisation while the PATCH
  // is in flight and the newest callback would invalidate the organisation
  // just switched *to*, leaving the edited one's cached board to be restored
  // unchanged on switching back within the TTL. So invalidate the one that was
  // edited, then refresh whichever board is on screen now.
  const refreshBoardAfterChange = useCallback((editedOrganization?: string) => {
    if (editedOrganization) standupCache.invalidate(editedOrganization);
    void fetchStandupDataRef.current(true, true, true);
  }, []);

  // Pull requests from Azure DevOps and GitHub (#483), following the header
  // toggle. A failure leaves the board alone and just marks the PR counts
  // unavailable.
  const fetchPrActivity = useCallback(
    async (forceRefresh = false) => {
      if (!session?.hasDevOpsToken || !hasOrganization || !selectedOrganization?.accountName)
        return;
      const mySeq = ++prFetchSeqRef.current;
      const isCurrent = () => mySeq === prFetchSeqRef.current;

      const organization = selectedOrganization.accountName;
      // Cached per toggle setting: each asks for different pull requests.
      const cacheKey = `${organization}|${sourceFilter}`;
      if (!forceRefresh) {
        const cached = prActivityCache.getFresh(cacheKey);
        if (cached) {
          setPrActivity({ org: organization, sources: sourceFilter, data: cached });
          setPrState('ready');
          return;
        }
      }

      try {
        const { data } = await prActivityCache.load(cacheKey, organization, async () => {
          const since = activityWindowStart(new Date()).toISOString();
          const sources = sourceFilter === 'both' ? '' : `&sources=${sourceFilter}`;
          const response = await devOpsGet(
            `/api/devops/pr-activity?since=${encodeURIComponent(since)}${sources}`
          );
          if (!response.ok) {
            throw new Error(await responseErrorMessage(response, 'pull request activity'));
          }
          return (await response.json()) as PullRequestActivityResponse;
        });
        if (!isCurrent()) return;
        setPrActivity({ org: organization, sources: sourceFilter, data });
        setPrState('ready');
      } catch (err) {
        if (!isCurrent()) return;
        const message =
          err instanceof Error && err.message
            ? err.message
            : 'Could not load pull request activity.';
        console.error('Failed to load pull request activity:', err);
        // Say it, rather than only logging it. Extracting the status and the
        // server's reason is pointless if the only place it lands is the
        // console. Fixed id, like the board's own failures above: a poll that
        // keeps failing replaces its message instead of stacking one per tick.
        // The board itself is untouched -- only the activity strip goes to its
        // error state, so a failure here never costs the cards on screen.
        toast.error(message, { id: 'kanban-pr-activity-error' });
        setPrState('error');
      }
    },
    [
      session?.hasDevOpsToken,
      hasOrganization,
      selectedOrganization?.accountName,
      devOpsGet,
      sourceFilter,
    ]
  );

  // Wait until the source toggle is known, so the board loads once with the
  // right sources instead of DevOps first and then everything again.
  useEffect(() => {
    if (session?.hasDevOpsToken && hasOrganization && sourceReady) {
      fetchStandupData();
      fetchPrActivity();
    }
  }, [
    session?.hasDevOpsToken,
    session?.user?.id,
    hasOrganization,
    sourceReady,
    fetchStandupData,
    fetchPrActivity,
  ]);

  // Live update: while the tab is visible, run a poll on the cache TTL
  // cadence. When the tab is hidden the interval is cleared so no timer
  // is alive in the background. When the tab returns we trigger an
  // immediate refetch and restart the interval, so the board catches up
  // without waiting for the next tick.
  useEffect(() => {
    if (!liveUpdate) return;

    let intervalId: ReturnType<typeof setInterval> | null = null;

    // No need to re-check the toggle in here: this effect only runs while
    // `liveUpdate` is true and its cleanup tears the timer down the moment
    // it flips, so reaching this point already means live update is on.
    // Pull requests are left to their own, longer cache.
    const tick = () => {
      fetchStandupData(true, true);
      fetchPrActivity();
    };

    const startInterval = () => {
      if (intervalId === null) {
        intervalId = setInterval(tick, LIVE_UPDATE_INTERVAL_MS);
      }
    };

    const stopInterval = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        tick();
        startInterval();
      } else {
        stopInterval();
      }
    };

    if (document.visibilityState === 'visible') {
      startInterval();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      stopInterval();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [liveUpdate, fetchStandupData, fetchPrActivity]);

  // Persist the toggle so it carries across page reloads. Skipped until
  // after the restore effect has hydrated the value, so we don't briefly
  // overwrite a stored `'true'` with the initial `false`.
  useEffect(() => {
    if (!hydrated) return;
    try {
      window.localStorage.setItem(LIVE_UPDATE_STORAGE_KEY, liveUpdate ? 'true' : 'false');
    } catch {
      // ignore — non-fatal
    }
  }, [hydrated, liveUpdate]);

  // Generic state-change. Pass `project` when known to avoid an
  // expensive cross-project scan on the server.
  /**
   * Write the state, with whatever fields the process required for it.
   *
   * `additionalFields` used to be missing from this path entirely. The pop-up
   * collects them (#651) and hands them over, and they were dropped on the way
   * here -- so the dialog asked for Approved By and an Approved Date, the user
   * filled them in, and the PATCH went without them and was refused (#662).
   */
  const commitStateChange = useCallback(
    async (
      itemId: number,
      targetState: string,
      project?: string,
      additionalFields?: Record<string, string>
    ) => {
      const body: Record<string, unknown> = { state: targetState };
      if (project) body.project = project;
      if (additionalFields && Object.keys(additionalFields).length > 0) {
        body.additionalFields = additionalFields;
      }
      debugLog('[Kanban] PATCH /state', { itemId, targetState, project });
      const response = await devOpsPatch(`/api/devops/tickets/${itemId}/state`, body);

      if (!response.ok) {
        // Pull the upstream reason out of the route response so callers
        // (KanbanBoard drag, dialog state dropdown) can show the actual
        // workflow-rule message — not just "Failed to update state".
        const data = await response.json().catch(() => ({}));
        // DevOps named fields it wanted filled in. A board asks for them
        // rather than showing the rule error; the pop-up shows the message
        // as before (#663).
        const missing = missingFieldsInBody(data);
        if (missing) {
          debugLog('[Kanban] state PATCH needs fields', {
            itemId,
            targetState,
            fields: missing.map((field) => field.referenceName),
          });
          throw new MissingFieldsError(
            data.error || 'Failed to update state',
            missing,
            missingFieldsProjectInBody(data)
          );
        }
        // Not gated: this only fires on a rejected transition, and the status
        // plus upstream reason is the whole point of issue #391.
        console.error('[Kanban] state PATCH rejected', {
          itemId,
          targetState,
          project,
          status: response.status,
          statusText: response.statusText,
          error: data.error,
        });
        throw new Error(data.error || 'Failed to update state');
      }

      refreshBoardAfterChange(selectedOrganization?.accountName);
    },
    [refreshBoardAfterChange, devOpsPatch, selectedOrganization?.accountName]
  );

  /**
   * A drag asks the process for its required fields first (#662).
   *
   * Dragging a Bug out of New used to PATCH straight through and be refused by
   * the "Approval Needed" rule, so the card sprang back wearing a raw DevOps
   * error and the board gave you no way to satisfy it. The dialog the detail
   * page has had since #651 opens here now instead.
   */
  const boardStateChange = useBoardStateChange({
    get: devOpsGet,
    commit: commitStateChange,
    // A pending change is dropped if the organisation changes under it.
    scope: selectedOrganization?.accountName,
  });
  const handleStateChange = boardStateChange.requestStateChange;

  // Fetch the full Ticket on card click and open the detail dialog.
  // Uses a monotonic seq id so out-of-order responses from rapid clicks
  // can't overwrite the dialog with a stale ticket.
  const currentOrgRef = useRef(selectedOrganization?.accountName);
  useEffect(() => {
    currentOrgRef.current = selectedOrganization?.accountName;
  }, [selectedOrganization]);

  // A ticket of the old organisation must not stay open after a switch: its
  // edits would be sent with the new organisation's header.
  const [dialogOrg, setDialogOrg] = useState(selectedOrganization?.accountName);
  if (dialogOrg !== selectedOrganization?.accountName) {
    setDialogOrg(selectedOrganization?.accountName);
    setSelectedTicket(null);
    setIsLoadingTicket(false);
  }

  const handleItemClick = useCallback(
    async (item: StandupWorkItem) => {
      const mySeq = ++ticketFetchSeqRef.current;
      const requestedOrg = selectedOrganization?.accountName;
      // Superseded by a newer click, or by an organisation switch.
      const isStale = () =>
        mySeq !== ticketFetchSeqRef.current || currentOrgRef.current !== requestedOrg;
      setIsLoadingTicket(true);
      try {
        // A GitHub issue is not in DevOps: its body, comments and status are
        // read from GitHub, by the reference the card carries (#566).
        const gitHubRef = isGitHubItem(item) ? item.sourceRef : undefined;
        const response = await devOpsGet(
          gitHubRef
            ? `/api/github/issue?ref=${encodeURIComponent(gitHubRef)}`
            : `/api/devops/tickets/${item.id}`
        );
        if (isStale()) return;
        if (!response.ok) {
          const problem = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(problem.error || 'Failed to fetch ticket');
        }
        const data = (await response.json()) as {
          ticket: Ticket & { createdAt: string; updatedAt: string };
        };
        if (isStale()) return;
        setSelectedTicket({
          ...data.ticket,
          createdAt: new Date(data.ticket.createdAt),
          updatedAt: new Date(data.ticket.updatedAt),
        });
      } catch (err) {
        if (isStale()) return;
        console.error('Failed to load ticket for dialog:', err);
        toast.error(err instanceof Error ? err.message : 'Failed to open that item');
      } finally {
        if (!isStale()) {
          setIsLoadingTicket(false);
        }
      }
    },
    [devOpsGet, selectedOrganization?.accountName]
  );

  // Coming back from a ticket's full view: reopen its quick view (#7727).
  const openRequestRef = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    if (openRequestRef.current === undefined) openRequestRef.current = takeOpenRequest();
    const wanted = openRequestRef.current;
    if (!wanted || !hasOrganization) return;
    openRequestRef.current = null;
    handleItemClick({ id: wanted } as StandupWorkItem);
  }, [hasOrganization, handleItemClick]);

  // Dialog state-change: reuse existing kanban state-change logic, then
  // mirror the new state on selectedTicket so the dialog UI updates.
  // Pass project so the server doesn't have to scan every project to find
  // the work item.
  const handleDialogStateChange = useCallback(
    async (workItemId: number, state: string, additionalFields?: Record<string, string>) => {
      const open = selectedTicket?.id === workItemId ? selectedTicket : undefined;

      // A GitHub issue's status is written back to GitHub as a state and a
      // label, through the GitHub process template (#566, #567).
      if (open?.source === 'github' && open.sourceRef) {
        const response = await devOpsPatch('/api/github/issue', {
          ref: open.sourceRef,
          status: state,
        });
        if (!response.ok) {
          const problem = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(problem.error || 'Failed to update the GitHub issue');
        }
        setSelectedTicket((prev) =>
          prev ? { ...prev, devOpsState: state, status: state as Ticket['status'] } : null
        );
        refreshBoardAfterChange(selectedOrganization?.accountName);
        return;
      }

      // Straight to the write, not through `handleStateChange`: the pop-up has
      // already asked for these fields with its own dialog, and routing it
      // through the drag path would ask a second time for the same transition.
      await commitStateChange(workItemId, state, open?.project, additionalFields);
      setSelectedTicket((prev) => (prev ? { ...prev, devOpsState: state } : null));
    },
    [
      commitStateChange,
      selectedTicket,
      devOpsPatch,
      refreshBoardAfterChange,
      selectedOrganization?.accountName,
    ]
  );

  // Generic PATCH helper used by the dialog's assignee/priority/tags/update handlers.
  // The standup data refresh happens after the patch so the board stays in sync.
  const patchTicket = useCallback(
    async (workItemId: number, body: Record<string, unknown>, signal?: AbortSignal) => {
      const response = await devOpsPatch(`/api/devops/tickets/${workItemId}`, body, { signal });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to update work item');
      }
      const data = await response.json().catch(() => ({}));
      const updated = data.ticket as Ticket | undefined;
      if (updated) {
        setSelectedTicket((prev) =>
          prev && prev.id === updated.id
            ? {
                ...updated,
                createdAt: new Date(updated.createdAt),
                updatedAt: new Date(updated.updatedAt),
              }
            : prev
        );
      }
      refreshBoardAfterChange(selectedOrganization?.accountName);
      return updated;
    },
    [devOpsPatch, refreshBoardAfterChange, selectedOrganization?.accountName]
  );

  const handleDialogAssigneeChange = useCallback(
    async (workItemId: number, assigneeId: string | null) => {
      const project = selectedTicket?.id === workItemId ? selectedTicket.project : undefined;
      try {
        await patchTicket(workItemId, { assignee: assigneeId, project });
        toast.success(assigneeId ? 'Assignee updated' : 'Assignee cleared');
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to update assignee');
        throw err;
      }
    },
    [patchTicket, selectedTicket]
  );

  // Effort hours (#7728). Through patchTicket like the other fields, so the
  // open dialog takes the saved values and the board's cards refresh.
  const handleDialogEffortChange = useCallback(
    async (workItemId: number, hours: EffortHoursUpdate) => {
      const project = selectedTicket?.id === workItemId ? selectedTicket.project : undefined;
      try {
        await patchTicket(workItemId, { ...hours, project });
        toast.success('Hours updated');
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to update hours');
        throw err;
      }
    },
    [patchTicket, selectedTicket]
  );

  // Approved By / Approved Date, from the details panel. Through patchTicket,
  // so the open dialog shows the saved values.
  const handleDialogApprovalChange = useCallback(
    async (workItemId: number, update: ApprovalUpdate) => {
      const project = selectedTicket?.id === workItemId ? selectedTicket.project : undefined;
      try {
        await patchTicket(
          workItemId,
          { ...update, project },
          AbortSignal.timeout(APPROVAL_SAVE_TIMEOUT_MS)
        );
        toast.success('Approval updated');
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to update approval');
        throw err;
      }
    },
    [patchTicket, selectedTicket]
  );

  const handleDialogPriorityChange = useCallback(
    async (workItemId: number, priority: number) => {
      const project = selectedTicket?.id === workItemId ? selectedTicket.project : undefined;
      try {
        await patchTicket(workItemId, { priority, project });
        toast.success('Priority updated');
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to update priority');
        throw err;
      }
    },
    [patchTicket, selectedTicket]
  );

  const handleDialogTagsChange = useCallback(
    async (workItemId: number, tags: string[]) => {
      const project = selectedTicket?.id === workItemId ? selectedTicket.project : undefined;
      try {
        await patchTicket(workItemId, { tags, project });
        // Optimistic update for the tags field if the PATCH didn't return the ticket
        setSelectedTicket((prev) => (prev && prev.id === workItemId ? { ...prev, tags } : prev));
        toast.success('Tags updated');
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to update tags');
        throw err;
      }
    },
    [patchTicket, selectedTicket]
  );

  const handleDialogUpdate = useCallback(
    async (workItemId: number, updates: WorkItemEdits) => {
      if (!selectedTicket || selectedTicket.id !== workItemId) return;

      // A GitHub issue's title is written back to GitHub. Its body is not:
      // GitHub stores Markdown and the editor here writes HTML, so saving one
      // as the other would mangle the issue for everyone reading it on
      // GitHub. The description stays read-only until there is a Markdown
      // path for it.
      if (selectedTicket.source === 'github' && selectedTicket.sourceRef) {
        if (updates.title === undefined) return;
        const response = await devOpsPatch('/api/github/issue', {
          ref: selectedTicket.sourceRef,
          title: updates.title,
        });
        if (!response.ok) {
          const problem = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(problem.error || 'Failed to update the GitHub issue');
        }
        setSelectedTicket((prev) => (prev ? { ...prev, title: updates.title! } : null));
        refreshBoardAfterChange(selectedOrganization?.accountName);
        return;
      }

      await patchTicket(workItemId, {
        ...updates,
        project: selectedTicket.project,
        workItemType: selectedTicket.workItemType,
      });
    },
    [
      patchTicket,
      selectedTicket,
      devOpsPatch,
      refreshBoardAfterChange,
      selectedOrganization?.accountName,
    ]
  );

  const handleDialogTypeChange = useCallback(
    async (workItemId: number, newType: string, additionalFields?: Record<string, string>) => {
      if (!selectedTicket || selectedTicket.id !== workItemId) return;
      const response = await devOpsPatch(`/api/devops/tickets/${workItemId}/type`, {
        type: newType,
        project: selectedTicket.project,
        additionalFields,
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to update work item type');
      }
      const data = await response.json().catch(() => ({}));
      const updated = data.ticket as Ticket | undefined;
      setSelectedTicket((prev) =>
        prev && prev.id === workItemId
          ? updated
            ? {
                ...updated,
                createdAt: new Date(updated.createdAt),
                updatedAt: new Date(updated.updatedAt),
              }
            : { ...prev, workItemType: newType }
          : prev
      );
      refreshBoardAfterChange(selectedOrganization?.accountName);
    },
    [devOpsPatch, selectedTicket, refreshBoardAfterChange, selectedOrganization?.accountName]
  );

  const projectNames = useMemo(
    () =>
      (standupData?.projects ?? []).map((p) => p.projectName).sort((a, b) => a.localeCompare(b)),
    [standupData]
  );
  // The project as the board names it, so ?project=internal and the picker agree.
  const projectFilter = useMemo(
    () => canonicalProject(requestedProject, projectNames),
    [requestedProject, projectNames]
  );
  // Every setting a /kanban link carries, in one object, so changing one of
  // them is `{ ...boardSettings, sprint: true }` and cannot silently drop
  // another.
  const boardSettings: BoardSettings = useMemo(
    () => ({
      groupBy,
      sprint: currentSprintOnly,
      project: projectFilter,
      column: columnParam,
      showUnassigned,
      closedWindow,
      focus: focusParam,
    }),
    [
      groupBy,
      currentSprintOnly,
      projectFilter,
      columnParam,
      showUnassigned,
      closedWindow,
      focusParam,
    ]
  );
  const boardData = useMemo(
    () => filterStandupByProject(standupData, projectFilter),
    [standupData, projectFilter]
  );

  const sourcesOnBoard = useMemo<SourceKind[]>(() => sourceKindsOnBoard(boardData), [boardData]);

  const groups: GroupData[] = useMemo(() => {
    const standupData = boardData;
    if (!standupData) return [];

    if (groupBy === 'person') {
      return regroupByPerson(standupData);
    }

    return standupData.projects.map((p) => ({
      groupName: p.projectName,
      columns: p.columns,
    }));
  }, [boardData, groupBy]);

  // Each group's last-24-working-hours summary, keyed by group name.
  const groupActivity = useMemo(() => {
    const map = new Map<string, GroupActivity>();
    if (!boardLoadedAt) return map;
    const since = activityWindowStart(new Date(boardLoadedAt)).getTime();
    // The amber tier (#586): older activity, still inside 72 working hours.
    const recentSince = activityWindowStart(
      new Date(boardLoadedAt),
      RECENT_ACTIVITY_WINDOW_MS
    ).getTime();
    const allPullRequests = (prActivity?.pullRequests ?? []).filter(
      (pr) => !projectFilter || pr.project.toLowerCase() === projectFilter.toLowerCase()
    );
    // A project whose pull requests couldn't be read makes its own group's
    // count unknown, and every person's too: anyone may have worked there.
    const failedProjects = new Set(
      (prActivity?.failedProjects ?? []).filter(
        // Another project's failure says nothing about the chosen one.
        (name) => !projectFilter || name.toLowerCase() === projectFilter.toLowerCase()
      )
    );
    const incomplete = (groupName: string) =>
      groupBy === 'project' ? failedProjects.has(groupName) : failedProjects.size > 0;
    for (const group of groups) {
      const pullRequests = pullRequestsForGroup(
        allPullRequests,
        groupBy,
        group.groupName,
        groupBy === 'person' ? assigneeEmails(group.columns) : undefined
      );
      map.set(group.groupName, {
        scope: {
          org,
          sources: sourceFilter,
          since: prActivity?.since ?? new Date(since).toISOString(),
          project: groupBy === 'project' ? group.groupName : projectFilter,
          person: groupBy === 'person' ? group.groupName : undefined,
        },
        summary: summariseGroupActivity(group.columns, pullRequests, since, recentSince),
        since,
        pullRequests,
        pullRequestState:
          prState !== 'ready'
            ? prState
            : !prActivity
              ? 'loading'
              : incomplete(group.groupName)
                ? 'error'
                : 'ready',
      });
    }
    return map;
  }, [groups, groupBy, prActivity, prState, boardLoadedAt, projectFilter, org, sourceFilter]);

  // A column name from the URL counts only if the board has that column.
  const focusedColumn =
    columnParam && standupData?.columns.some((c) => c.name === columnParam) ? columnParam : null;
  // A group name from the URL counts only if the board has that group: a
  // stale or shared link to someone who isn't on this board shows them all.
  const maximisedGroup = useMemo(
    () =>
      resolveMaximisedGroup(
        groups.map((g) => g.groupName),
        focusParam
      ),
    [groups, focusParam]
  );
  const visibleGroups = useMemo(
    () =>
      maximisedGroup
        ? groups.filter((g) => g.groupName === maximisedGroup)
        : groupsWithColumn(groups, focusedColumn),
    [groups, focusedColumn, maximisedGroup]
  );
  /** Show one group on its own, or -- given null -- every group again (#814). */
  const setMaximisedGroup = useCallback(
    (groupName: string | null) => {
      router.replace(buildKanbanUrl({ ...boardSettings, focus: groupName }), {
        scroll: false,
      });
    },
    [router, boardSettings]
  );
  // Escape goes back to the grouped board -- unless a dialog is open, whose
  // own Escape closes it and must not also leave the maximised view.
  const dialogOpen = !!selectedTicket || isLoadingTicket || !!boardStateChange.pending;
  useEffect(() => {
    if (!maximisedGroup || dialogOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      setMaximisedGroup(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [maximisedGroup, dialogOpen, setMaximisedGroup]);
  const handleColumnClick = useCallback(
    (columnName: string) => {
      // Pressing the pressed tile again shows every group.
      const next = columnName === focusedColumn ? null : columnName;
      router.replace(buildKanbanUrl({ ...boardSettings, column: next }), {
        scroll: false,
      });
    },
    // boardSettings, not its parts: the callback reads the whole object now, and
    // listing the parts would leave a tile click building a URL from the settings
    // that applied when the callback was last built -- silently resetting
    // whichever one had changed since (#6713).
    [router, boardSettings, focusedColumn]
  );

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push(loginHref());
    }
  }, [status, router]);

  // Remember where the user was on the board, so opening a work item's full
  // page and coming back lands on the same cards (#318). The open groups are
  // remembered by each group; this is the scroll position of the board.
  const organizationName = selectedOrganization?.accountName ?? '';
  const groupScope = `${organizationName}:${groupBy}`;
  // A board narrowed to one state, or to one project, keeps a position of its
  // own. Narrowing shortens the board, which clamps the scroll position;
  // sharing one record would lose where the user was on the whole board when
  // they went back.
  const scrollScope = `${groupScope}:${currentSprintOnly ? 'sprint' : 'all'}:${showUnassigned ? 'unassigned' : 'assigned'}:${projectFilter ?? '*'}:${focusedColumn ?? ''}:closed-${closedWindow}:${maximisedGroup ?? ''}`;
  const boardRef = useRef<HTMLDivElement>(null);
  // The scope whose position has been put back. The saved position is applied
  // each time a board comes on screen (first load, or after the loading
  // spinner replaced it); after that the user's own scrolling is the truth,
  // and a background refresh must not move them.
  const restoredScopeRef = useRef<string | null>(null);
  const boardReady = !loading && !error && standupData !== null;

  // A layout effect, so the position is back before the board is painted and
  // the user never sees it jump from the top.
  useLayoutEffect(() => {
    if (!boardReady) {
      restoredScopeRef.current = null;
      return;
    }
    if (restoredScopeRef.current === scrollScope) return;
    restoredScopeRef.current = scrollScope;
    const top = readScrollTop(sessionPositionStorage(), scrollScope);
    if (boardRef.current) boardRef.current.scrollTop = top;
  }, [boardReady, scrollScope]);

  const handleBoardScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      // Only the board's own scrolling counts. The spinner and the error
      // screen are short, so the browser scrolls to the top when they replace
      // the board, and saving that would throw the real position away. Nor
      // may anything be saved before the saved position has been put back.
      if (!boardReady || restoredScopeRef.current !== scrollScope) return;
      writeScrollTop(sessionPositionStorage(), scrollScope, event.currentTarget.scrollTop);
    },
    [boardReady, scrollScope]
  );

  if (status === 'loading') {
    return (
      <MainLayout>
        <LoadingSpinner />
      </MainLayout>
    );
  }

  return (
    <MainLayout>
      {/* One scrollbar, the board's own. The page fills the space under the
          header exactly and clips anything that would spill past it: a
          positioned element (a tooltip, a menu, a screen-reader-only label)
          reaching below the bottom made the layout's <main> scroll as well,
          so the board showed a second scrollbar outside its own. `relative`
          makes this the containing block for those, so the clip applies to
          them too.

          On a short window the toolbar and the board cannot both fit. The
          page then grows to the toolbar plus the board's 16rem minimum
          (`min-h-fit`: the board's zero flex basis keeps its cards out of
          that sum), and <main> scrolls to reach everything rather than the
          clip hiding toolbar controls or squeezing the board to nothing
          (#671 review).

          The height is the window less the layout's h-14 (3.5rem) header,
          not `h-full`. A percentage height of <main>'s child only resolves
          when the browser treats <main>'s flexed height as definite; where
          it doesn't, `h-full` falls back to `auto`, the page shrinks to the
          toolbar plus the board's 16rem minimum, and a blank strip opens
          below the cut-off cards (#818). Keep it in step with
          MainLayout's `h-screen` and the Header's `h-14`. */}
      <div
        data-testid="kanban-page"
        className="relative flex h-[calc(100vh-3.5rem)] min-h-fit flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="shrink-0 border-b p-4 md:p-6" style={{ borderColor: 'var(--border)' }}>
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <div>
              <h1 className="text-xl font-bold" style={{ color: 'var(--text-primary)' }}>
                Kanban Board
              </h1>
              <p
                className="flex flex-wrap items-center gap-1 text-sm"
                style={{ color: 'var(--text-muted)' }}
              >
                <label htmlFor="kanban-project" className="sr-only">
                  Project
                </label>
                <select
                  id="kanban-project"
                  value={projectFilter ?? ''}
                  onChange={(e) =>
                    router.replace(
                      buildKanbanUrl({ ...boardSettings, project: e.target.value || null }),
                      {
                        scroll: false,
                      }
                    )
                  }
                  className="rounded border bg-transparent px-1 py-0.5 text-sm"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  title="Show one project's items only"
                >
                  <option value="">All projects</option>
                  {projectFilter &&
                    !projectNames.some((n) => n.toLowerCase() === projectFilter.toLowerCase()) && (
                      <option value={projectFilter}>{projectFilter}</option>
                    )}
                  {projectNames.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                &middot;{' '}
                {new Date().toLocaleDateString('en-GB', {
                  weekday: 'long',
                  day: 'numeric',
                  month: 'long',
                  year: 'numeric',
                })}
              </p>
              <SourceLegend sources={sourcesOnBoard} className="mt-2" />
              {/* What the green, amber and purple card rings mean (#684). */}
              <ActivityLegend className="mt-2" />
            </div>

            <div className="flex flex-wrap items-center gap-3 md:ml-auto">
              {/* Group By toggle */}
              <div className="flex rounded-md border" style={{ borderColor: 'var(--border)' }}>
                <Link
                  href={buildKanbanUrl({ ...boardSettings, groupBy: 'project', focus: null })}
                  replace
                  className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors ${
                    groupBy === 'project'
                      ? 'bg-brand text-brand-foreground'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                  }`}
                  style={{ borderRadius: '0.375rem 0 0 0.375rem' }}
                >
                  <FolderOpen size={14} />
                  Project
                </Link>
                <Link
                  href={buildKanbanUrl({ ...boardSettings, groupBy: 'person', focus: null })}
                  replace
                  className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors ${
                    groupBy === 'person'
                      ? 'bg-brand text-brand-foreground'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                  }`}
                  style={{ borderRadius: '0 0.375rem 0.375rem 0' }}
                >
                  <User size={14} />
                  Person
                </Link>
              </div>

              {/* Current Sprint Only toggle */}
              <label
                className="flex cursor-pointer items-center gap-2 text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                <input
                  type="checkbox"
                  checked={currentSprintOnly}
                  onChange={(e) =>
                    router.replace(buildKanbanUrl({ ...boardSettings, sprint: e.target.checked }), {
                      scroll: false,
                    })
                  }
                  className="accent-brand"
                />
                Current Sprint
              </label>

              {/* Show unassigned toggle (#581, #530).
                  Off by default: the unassigned group is often the largest in a
                  busy organisation, and leaving it out is what makes the board
                  quick. Worded as what ticking it does, not as a filter being
                  removed, because "Unassigned" alone would not say whether it
                  shows or hides them. Both sources drop them on the server --
                  DevOps in the WIQL, GitHub issues in `boardGitHubTickets` once
                  the API has returned them -- so ticking this refetches rather
                  than revealing cards the browser was already holding. */}
              <label
                className="flex cursor-pointer items-center gap-2 text-xs"
                style={{ color: 'var(--text-muted)' }}
                title="Work nobody is assigned to is left off the board to keep it quick. Tick to fetch it as well."
              >
                <input
                  type="checkbox"
                  checked={showUnassigned}
                  onChange={(e) =>
                    router.replace(
                      buildKanbanUrl({ ...boardSettings, showUnassigned: e.target.checked }),
                      { scroll: false }
                    )
                  }
                  className="accent-brand"
                />
                Show unassigned
              </label>

              {/* How far back the closed columns reach (#6713).
                  Two buttons rather than a checkbox, because the choice is
                  between two spans and a tick box could not say which one it
                  meant -- "Closed" alone would not tell you whether ticking it
                  showed more or less. The label names the column it governs,
                  so it cannot be read as filtering the whole board, and each
                  option says its span rather than the word "filter" (which
                  would not say what the control does).
                  Both sources are bounded on the server -- DevOps in the WIQL
                  and then per item on ClosedDate, GitHub issues by `since` and
                  then on the issue's closed date -- so switching refetches
                  rather than revealing cards the browser already held. */}
              <div
                className="flex items-center gap-2 text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                <span id="closed-window-label">Closed</span>
                <div
                  role="group"
                  aria-labelledby="closed-window-label"
                  className="flex rounded-md border"
                  style={{ borderColor: 'var(--border)' }}
                >
                  {(['recent', 'all'] as const).map((option, index) => (
                    <Link
                      key={option}
                      href={buildKanbanUrl({ ...boardSettings, closedWindow: option })}
                      replace
                      scroll={false}
                      aria-current={closedWindow === option ? 'true' : undefined}
                      title={CLOSED_WINDOW_TITLES[option]}
                      className={`px-3 py-1.5 font-medium transition-colors ${
                        closedWindow === option
                          ? 'bg-brand text-brand-foreground'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                      }`}
                      style={{
                        borderRadius:
                          index === 0 ? '0.375rem 0 0 0.375rem' : '0 0.375rem 0.375rem 0',
                      }}
                    >
                      {CLOSED_WINDOW_LABELS[option]}
                    </Link>
                  ))}
                </div>
              </div>

              {/* Live update toggle. A broadcast icon that pulses while polling
                  reads as "live" at a glance in a way a checkbox doesn't, and it
                  doubles as the status indicator — if it isn't pulsing, the board
                  isn't refreshing itself. role="switch" keeps the semantics a
                  checkbox gave us for free. */}
              <button
                type="button"
                role="switch"
                aria-checked={liveUpdate}
                onClick={() => setLiveUpdate((on) => !on)}
                className={`flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                  liveUpdate
                    ? 'bg-brand text-brand-foreground border-transparent'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
                }`}
                style={liveUpdate ? undefined : { borderColor: 'var(--border)' }}
                title={
                  liveUpdate
                    ? `Live: refreshing every ${Math.round(LIVE_UPDATE_INTERVAL_MS / 1000)} seconds while this tab is visible`
                    : `Refresh the board automatically every ${Math.round(LIVE_UPDATE_INTERVAL_MS / 1000)} seconds while this tab is visible`
                }
              >
                <Radio size={14} className={liveUpdate ? 'animate-pulse' : ''} />
                Live update
              </button>

              {/* Manual refresh */}
              <button
                onClick={() => {
                  fetchStandupData(true, true);
                  fetchPrActivity(true);
                }}
                disabled={refreshing}
                className="rounded-md p-2 transition-colors hover:bg-white/10"
                style={{ color: refreshing ? 'var(--text-muted)' : 'var(--text-secondary)' }}
                title="Refresh"
              >
                <RefreshCw size={18} className={refreshing ? 'animate-spin' : ''} />
              </button>
            </div>
          </div>
        </div>

        {/* Content */}
        {/* The scroller carries no padding of its own (#622). A sticky
            element sticks to its scrolling ancestor's *padding* edge, so
            `p-4 md:p-6` here left the state headers hanging 16px -- 24px on
            desktop -- below the toolbar, with a strip of cards scrolling
            through the gap above them. The padding lives on the wrapper
            inside instead, which spaces the content identically while
            leaving the scroller's top edge where the headers can reach it. */}
        <div
          ref={boardRef}
          onScroll={handleBoardScroll}
          className="min-h-64 grow basis-0 overflow-auto"
        >
          <div className="p-4 md:p-6">
            {loading ? (
              <LoadingSpinner />
            ) : error ? (
              <div
                className="card flex flex-col items-center gap-4 p-8 text-center"
                style={{ color: 'var(--text-muted)' }}
              >
                <p className="text-sm">{error}</p>
                <button
                  onClick={() => fetchStandupData()}
                  className="rounded-md px-4 py-2 text-sm"
                  style={{
                    backgroundColor: 'var(--color-brand)',
                    color: 'var(--color-brand-foreground)',
                  }}
                >
                  Retry
                </button>
              </div>
            ) : standupData ? (
              <div className="space-y-6">
                {/* Maximised, the group has the board to itself (#814): the
                    board-wide tiles give way to a line saying so, with the
                    way back. */}
                {maximisedGroup ? (
                  <div
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm"
                    style={{ color: 'var(--text-secondary)' }}
                    role="status"
                  >
                    <span>Showing only {maximisedGroup}.</span>
                    <button
                      type="button"
                      onClick={() => setMaximisedGroup(null)}
                      className="underline"
                      style={{ color: 'var(--color-brand)' }}
                    >
                      Back to all {groupBy === 'person' ? 'people' : 'projects'}
                    </button>
                  </div>
                ) : (
                  <StandupSummaryCards
                    columns={standupData.columns}
                    summary={(boardData ?? standupData).summary}
                    activeColumn={focusedColumn}
                    onColumnClick={handleColumnClick}
                  />
                )}

                {focusedColumn && !maximisedGroup && (
                  <div
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm"
                    style={{ color: 'var(--text-secondary)' }}
                    role="status"
                  >
                    <span>
                      Showing {visibleGroups.length} of {groups.length}{' '}
                      {groupBy === 'person' ? 'people' : 'projects'}: those with {focusedColumn}{' '}
                      items.
                    </span>
                    <button
                      type="button"
                      onClick={() => handleColumnClick(focusedColumn)}
                      className="underline"
                      style={{ color: 'var(--color-brand)' }}
                    >
                      Show all
                    </button>
                  </div>
                )}

                {visibleGroups.length > 0 ? (
                  visibleGroups.map((group) => (
                    // One group that fails to render shows a note in its place
                    // instead of replacing the whole board with Next.js's
                    // client-side exception page (#792). It tries again when
                    // the group's data changes, e.g. on the next refresh.
                    <ErrorBoundary
                      // The narrowed state is part of the key: a group opens
                      // itself when the board is narrowed, and goes back to how
                      // the user left it when the board is whole again.
                      key={`${groupScope}:${focusedColumn ?? ''}:${group.groupName}`}
                      label={`Kanban group ${group.groupName}`}
                      resetKey={group.columns}
                      fallback={
                        <div
                          className="card p-4 text-sm"
                          style={{ color: 'var(--text-muted)' }}
                          role="alert"
                        >
                          {group.groupName}: this group could not be shown. Refresh to try again.
                        </div>
                      }
                    >
                      <KanbanGroupSection
                        groupName={group.groupName}
                        positionScope={groupScope}
                        focusedColumn={focusedColumn}
                        columns={group.columns}
                        allowedStatesByProjectType={standupData.allowedStatesByProjectType}
                        stateCategoriesByProjectType={standupData.stateCategoriesByProjectType}
                        onStateChange={handleStateChange}
                        onStateChangeAbandoned={boardStateChange.supersede}
                        onItemClick={handleItemClick}
                        activity={groupActivity.get(group.groupName)}
                        closedWindow={closedWindow}
                        hideCardAssignee={!showCardAssignee(groupBy)}
                        maximised={group.groupName === maximisedGroup}
                        onToggleMaximise={() =>
                          setMaximisedGroup(
                            group.groupName === maximisedGroup ? null : group.groupName
                          )
                        }
                      />
                    </ErrorBoundary>
                  ))
                ) : (
                  <div
                    className="card p-8 text-center text-sm"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {focusedColumn ? `No ${focusedColumn} items.` : 'No work items found.'}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>

        {/* Loading indicator while fetching the clicked ticket */}
        {isLoadingTicket && !selectedTicket && (
          <div
            className="fixed inset-0 z-40 flex items-center justify-center"
            style={{ backgroundColor: 'rgba(0, 0, 0, 0.4)' }}
          >
            <LoadingSpinner />
          </div>
        )}

        {/* What the process demands for a state a card was dragged to (#662) */}
        <BoardStateChangeDialog
          pending={boardStateChange.pending}
          isSubmitting={boardStateChange.isSubmitting}
          get={devOpsGet}
          onSubmit={boardStateChange.submit}
          onCancel={boardStateChange.cancel}
        />

        {/* Detail dialog (issue #368) */}
        <WorkItemDetailDialog
          supportsReturn
          workItem={selectedTicket ? ticketToWorkItem(selectedTicket) : null}
          isOpen={!!selectedTicket}
          onClose={() => setSelectedTicket(null)}
          onStateChange={handleDialogStateChange}
          onAssigneeChange={handleDialogAssigneeChange}
          onPriorityChange={handleDialogPriorityChange}
          onEffortChange={handleDialogEffortChange}
          onApprovalChange={handleDialogApprovalChange}
          onTypeChange={handleDialogTypeChange}
          onTagsChange={handleDialogTagsChange}
          onUpdate={handleDialogUpdate}
        />
      </div>
    </MainLayout>
  );
}
