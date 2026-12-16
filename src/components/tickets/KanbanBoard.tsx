'use client';

import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { toast } from 'sonner';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragStartEvent,
  type DragEndEvent,
  type DragOverEvent,
  type DragCancelEvent,
} from '@dnd-kit/core';
import { kanbanCollision } from '@/lib/kanban-collision';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import KanbanColumn from './KanbanColumn';
import KanbanCard from './KanbanCard';
import type { Ticket, WorkItem, WorkItemState, WorkItemType } from '@/types';
import { ensureActiveState } from '@/types';
import type { GroupByOption } from './WorkItemBoard';
import { debugLog, debugWarn } from '@/lib/debug';
import { gitHubColumnFor, isGitHubItem } from '@/lib/github-kanban';
import SourceLegend from '@/components/common/SourceLegend';
import { sourceKindOf, type SourceKind } from '@/lib/source-colors';
import { dragFailureMessage } from '@/lib/drag-failure';
import { isStateChangeSuperseded } from '@/lib/state-change-cancelled';
import { columnForState, resolveDropState, type StateInfo } from '@/lib/kanban-drop-state';

/** Organisation -> project -> work item type -> that type's states there. */
type TypeStates = Record<string, Record<string, Record<string, StateInfo[]>>>;

/** The most types the states route takes in one request. */
const STATES_TYPES_PER_REQUEST = 20;

/** How many times a batch of states is asked for before the board gives up. */
const MAX_STATES_ATTEMPTS = 3;

/** The work item type of a card, whichever shape it has. */
function itemType(item: KanbanItem): string | undefined {
  return item.workItemType || undefined;
}

// KanbanBoard can work with either Ticket[] or WorkItem[]
// WorkItem uses 'state' while Ticket uses 'devOpsState' for the state name
type KanbanItem = Ticket | WorkItem;

interface KanbanBoardProps {
  tickets?: Ticket[];
  items?: WorkItem[]; // Alternative prop for WorkItem[]
  /**
   * Writes the dropped card's new state. `project` is passed on so the handler
   * can ask that project's process what the transition requires before
   * writing it (#662), and so the route need not scan every project.
   */
  onTicketStateChange?: (ticketId: number, newState: string, project?: string) => Promise<void>;
  /**
   * A card was dropped back in the column it started in. An earlier drag of
   * it may still be waiting on its rules lookup, and must not go on to write
   * the state this drop undid (#663 review).
   */
  onStateChangeAbandoned?: (ticketId: number) => void;
  readOnly?: boolean; // Disable drag-and-drop
  groupBy?: GroupByOption;
  groupedItems?: Record<string, WorkItem[]>; // Pre-grouped items from WorkItemBoard
  typeInfoMap?: Map<string, WorkItemType>; // Work item type icons/colors
  onItemClick?: (item: Ticket | WorkItem) => void; // Open detail dialog instead of navigating
  onZapClick?: (item: Ticket | WorkItem) => void; // Opens ZapDialog for the assignee
  project?: string; // Project name for fetching correct work item states
  organization?: string; // Azure DevOps organization for API calls
}

// Helper to get state from either Ticket or WorkItem
function getItemState(item: KanbanItem): string {
  if ('devOpsState' in item) {
    return item.devOpsState;
  }
  return item.state;
}

// Helper to create updated item with new state
function setItemState<T extends KanbanItem>(item: T, newState: string): T {
  if ('devOpsState' in item) {
    return { ...item, devOpsState: newState } as T;
  }
  return { ...item, state: newState } as T;
}

export default function KanbanBoard({
  tickets,
  items,
  onTicketStateChange,
  onStateChangeAbandoned,
  readOnly = false,
  groupBy = 'none',
  groupedItems,
  typeInfoMap,
  onItemClick,
  onZapClick,
  project,
  organization,
}: KanbanBoardProps) {
  // Use items if provided, otherwise fall back to tickets
  // Wrapped in useMemo to prevent reference changes on every render
  const sourceItems = useMemo<KanbanItem[]>(() => items || tickets || [], [items, tickets]);
  const [localItems, setLocalItems] = useState<KanbanItem[]>(sourceItems);
  const [syncedItems, setSyncedItems] = useState(sourceItems);
  const [activeId, setActiveId] = useState<number | null>(null);
  /**
   * Moves still waiting on their lookup or write. A count, not a flag: a
   * second drag can start while the first is away, and the first one settling
   * must not clear the guard below for the second (#663 review).
   */
  const [pendingMoves, setPendingMoves] = useState(0);
  const isUpdating = pendingMoves > 0;
  const [kanbanStates, setKanbanStates] = useState<WorkItemState[]>([]);
  const [isLoadingStates, setIsLoadingStates] = useState(true);

  // Fetch work item states from API
  useEffect(() => {
    async function fetchStates() {
      try {
        const params = new URLSearchParams();
        if (project) params.set('project', project);
        const qs = params.toString();
        const url = `/api/devops/workitem-states${qs ? `?${qs}` : ''}`;
        const headers: HeadersInit = {};
        if (organization) headers['x-devops-org'] = organization;
        const response = await fetch(url, { headers });
        if (response.ok) {
          const data = await response.json();
          if (data.allStates && data.allStates.length > 0) {
            // Use shared utility to ensure "Active" state exists
            const states = ensureActiveState(data.allStates);
            setKanbanStates(states);
          }
        }
      } catch (error) {
        console.error('Failed to fetch work item states:', error);
      } finally {
        setIsLoadingStates(false);
      }
    }
    fetchStates();
  }, [project, organization]);

  /**
   * Each project's own states for the types on the board.
   *
   * The columns above are one project's process, but a Tickets board holds
   * tickets from every project, and a Scrum project has no "Closed" (it has
   * "Done"). Dropping by column name was refused there, so each drop is
   * translated into the card's own states (`resolveDropState`).
   */
  const [typeStates, setTypeStates] = useState<TypeStates>({});
  const requestedRef = useRef(new Set<string>());
  /** How many times each batch has been asked for. */
  const attemptsRef = useRef(new Map<string, number>());
  const typesByProject = useMemo(() => {
    const byProject = new Map<string, Set<string>>();
    for (const item of sourceItems) {
      const type = itemType(item);
      if (isGitHubItem(item) || !item.project || !type) continue;
      if (!byProject.has(item.project)) byProject.set(item.project, new Set());
      byProject.get(item.project)!.add(type);
    }
    return byProject;
  }, [sourceItems]);

  useEffect(() => {
    // Kept under the organisation they were asked of. The board is not
    // remounted on a switch, and a project of the same name elsewhere can be
    // on another process: a late answer for the old organisation lands under
    // its own key, and is never read for the new one (#687 review).
    const org = organization ?? '';
    for (const [itemProject, types] of typesByProject) {
      const all = [...types].sort();
      // The route takes at most this many types per request.
      for (let i = 0; i < all.length; i += STATES_TYPES_PER_REQUEST) {
        const wanted = all.slice(i, i + STATES_TYPES_PER_REQUEST);
        const key = `${org}|${itemProject}|${wanted.join(',')}`;
        if (requestedRef.current.has(key)) continue;
        requestedRef.current.add(key);
        const attempt = (attemptsRef.current.get(key) ?? 0) + 1;
        attemptsRef.current.set(key, attempt);
        /**
         * Let a later render ask again, a bounded number of times. The route
         * skips a type whose lookup failed and still answers 200, so a batch
         * can come back incomplete as well as fail outright (#687 review).
         */
        const allowRetry = () => {
          if (attempt < MAX_STATES_ATTEMPTS) requestedRef.current.delete(key);
        };
        const params = new URLSearchParams({ project: itemProject, types: wanted.join(',') });
        const headers: HeadersInit = {};
        if (organization) headers['x-devops-org'] = organization;
        fetch(`/api/devops/workitem-states?${params}`, {
          headers,
          signal: AbortSignal.timeout(10_000),
        })
          .then(async (response) => {
            if (!response.ok) throw new Error(`states: ${response.status}`);
            const data = (await response.json()) as {
              statesByType?: { workItemType: string; states: StateInfo[] }[];
            };
            setTypeStates((prev) => {
              const forOrg = { ...(prev[org] ?? {}) };
              const forProject = { ...(forOrg[itemProject] ?? {}) };
              for (const entry of data.statesByType ?? []) {
                forProject[entry.workItemType] = entry.states.map(({ name, category }) => ({
                  name,
                  category,
                }));
              }
              forOrg[itemProject] = forProject;
              return { ...prev, [org]: forOrg };
            });
            const answered = new Set((data.statesByType ?? []).map((e) => e.workItemType));
            if (wanted.some((type) => !answered.has(type))) allowRetry();
          })
          .catch((error) => {
            // Not fatal: without them a drop sends the column name, as before.
            allowRetry();
            console.error('Failed to fetch states for', itemProject, error);
          });
      }
    }
  }, [typesByProject, organization]);

  const statesOf = useCallback(
    (item: KanbanItem): StateInfo[] | undefined => {
      const type = itemType(item);
      if (!item.project || !type) return undefined;
      return typeStates[organization ?? '']?.[item.project]?.[type];
    },
    [typeStates, organization]
  );

  // Adopt new items from the parent as they arrive, but not while a card is
  // being dragged or its move is being saved: a refresh landing then put the
  // card back in its old column mid-drag, and the drop that followed looked
  // like "no change", with no request and no message (#366). Done during
  // render so the board never paints the stale columns first.
  if (syncedItems !== sourceItems && activeId === null && !isUpdating) {
    setSyncedItems(sourceItems);
    setLocalItems(sourceItems);
  }

  /**
   * Put one card back where the parent has it, leaving every other card
   * alone. Resetting the whole board to the props would also undo a move of
   * another card that is still waiting -- even one whose required-fields
   * dialog is open (#663 review).
   */
  const restoreCard = useCallback(
    (itemId: number) => {
      const original = sourceItems.find((t) => t.id === itemId);
      if (!original) return;
      setLocalItems((prev) => prev.map((t) => (t.id === itemId ? original : t)));
    },
    [sourceItems]
  );

  // The column a card sits in. For a DevOps item that is its state. A GitHub
  // issue is only open or closed, so it is placed in the first or last column
  // instead (#447).
  //
  // A DevOps ticket whose state has no column of its own -- a Scrum ticket in
  // Done, on columns drawn from another process -- goes in the column of the
  // same category, rather than the first column.
  const columnOf = useCallback(
    (item: KanbanItem): string => {
      const state = getItemState(item);
      if (isGitHubItem(item)) return gitHubColumnFor(state, kanbanStates) ?? state;
      return columnForState(state, statesOf(item), kanbanStates) ?? state;
    },
    [kanbanStates, statesOf]
  );

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  // Group items by their state and track unrecognized states
  const { itemsByState, itemsWithUnrecognizedState } = useMemo(() => {
    const grouped: Record<string, KanbanItem[]> = {};
    const unrecognizedItemIds = new Set<number>();

    // Initialize all state columns
    kanbanStates.forEach((state) => {
      grouped[state.name] = [];
    });

    // Track unmatched states
    const unmatchedStates = new Set<string>();

    // Group items by their state
    localItems.forEach((item) => {
      const state = columnOf(item);
      if (grouped[state]) {
        grouped[state].push(item);
      } else {
        // Track items with states not in our columns
        unmatchedStates.add(state);
        unrecognizedItemIds.add(item.id);
        // Put them in the first column (usually "New") as fallback
        const firstColumn = kanbanStates[0]?.name;
        if (firstColumn && grouped[firstColumn]) {
          grouped[firstColumn].push(item);
        }
      }
    });

    // Log any unmatched states for debugging
    if (unmatchedStates.size > 0) {
      console.warn(
        '[KanbanBoard] Items with unrecognized states placed in first column:',
        Array.from(unmatchedStates)
      );
    }

    return { itemsByState: grouped, itemsWithUnrecognizedState: unrecognizedItemIds };
  }, [localItems, kanbanStates, columnOf]);

  const activeItem = useMemo(() => {
    if (!activeId) return null;
    return localItems.find((t) => t.id === activeId) || null;
  }, [activeId, localItems]);

  /**
   * The dragged card as it was when this drag began. A drag that goes
   * nowhere -- cancelled, or dropped outside -- puts back only that card,
   * from here. Resetting the board to the props also undid another card's
   * move still waiting on its lookup (#663 review).
   */
  const dragStartRef = useRef<KanbanItem | null>(null);
  const putBackDragged = useCallback((itemId: number) => {
    const start = dragStartRef.current;
    if (start?.id !== itemId) return;
    setLocalItems((prev) => prev.map((t) => (t.id === itemId ? start : t)));
  }, []);
  /**
   * The newest drop of each card. Only the drop that still owns a card may
   * roll it back or report a refusal: an older drop's late failure would
   * otherwise put the card back while a newer one waits on its dialog
   * (#663 review).
   */
  const latestDropRef = useRef(new Map<number, number>());

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      const id = event.active.id as number;
      dragStartRef.current = localItems.find((t) => t.id === id) ?? null;
      setActiveId(id);
    },
    [localItems]
  );

  // Get list of state names for checking if dropping on a column
  const stateNames = useMemo(() => kanbanStates.map((s) => s.name), [kanbanStates]);

  const handleDragOver = useCallback(
    (event: DragOverEvent) => {
      const { active, over } = event;
      if (!over) return;

      const activeItemId = active.id as number;
      const overId = over.id as string;

      // Find the item being dragged
      const item = localItems.find((t) => t.id === activeItemId);
      if (!item) return;

      // Determine the target state
      let targetState: string | null = null;

      // Check if we're over a column (state name)
      // A column carries its state; in swim lanes its id is the lane's own.
      const overColumn = over.data?.current?.columnState as string | undefined;
      if (overColumn !== undefined) {
        targetState = overColumn;
      } else if (stateNames.includes(overId)) {
        targetState = overId;
      } else {
        // We're over another item - find its state
        const overItem = localItems.find((t) => t.id === Number(overId));
        if (overItem) {
          targetState = columnOf(overItem);
        }
      }

      // If moving to a different state, update locally for visual feedback
      if (targetState && getItemState(item) !== targetState) {
        setLocalItems((prev) =>
          prev.map((t) => (t.id === activeItemId ? setItemState(t, targetState!) : t))
        );
      }
    },
    [localItems, stateNames, columnOf]
  );

  const handleDragEnd = useCallback(
    async (event: DragEndEvent) => {
      const { active, over } = event;
      setActiveId(null);

      if (!over) {
        debugLog('[Kanban DnD] drag ended with no drop target');
        // handleDragOver may already have moved the card; put it back.
        putBackDragged(active.id as number);
        return;
      }

      const activeItemId = active.id as number;
      /**
       * Take ownership of the card for this drop. Only a drop that replaces
       * the earlier move -- a new transition, or a drop back where it
       * started -- does; one that goes nowhere leaves the earlier move in
       * charge of its own rollback (#663 review).
       */
      const claim = () => {
        const next = (latestDropRef.current.get(activeItemId) ?? 0) + 1;
        latestDropRef.current.set(activeItemId, next);
        return next;
      };
      const overId = over.id as string;

      // Find the original item (from props, not local state)
      const originalItem = sourceItems.find((t) => t.id === activeItemId);
      if (!originalItem) {
        debugWarn('[Kanban DnD] active item not found in sourceItems', { activeItemId });
        putBackDragged(activeItemId);
        return;
      }

      // Determine the target state
      let targetState: string | null = null;

      // A column carries its state; in swim lanes its id is the lane's own.
      const overColumn = over.data?.current?.columnState as string | undefined;
      if (overColumn !== undefined) {
        targetState = overColumn;
      } else if (stateNames.includes(overId)) {
        targetState = overId;
      } else {
        const overItem = localItems.find((t) => t.id === Number(overId));
        if (overItem) {
          targetState = columnOf(overItem);
        }
      }

      const fromState = columnOf(originalItem);
      debugLog('[Kanban DnD] drag end', {
        itemId: activeItemId,
        overId,
        fromState,
        targetState,
        knownStates: stateNames,
      });

      // Dropped back where it started. A drag of this card that is still
      // waiting on its lookup must not write the state this drop undid.
      if (!targetState || fromState === targetState) {
        claim();
        onStateChangeAbandoned?.(activeItemId);
        restoreCard(activeItemId);
        return;
      }

      // The column is a state of one process; the card may belong to another.
      // Move it to its own matching state, or say plainly that it has none,
      // rather than let DevOps refuse a state the type does not have.
      const column = kanbanStates.find((s) => s.name === targetState);
      const drop = isGitHubItem(originalItem)
        ? { state: targetState }
        : resolveDropState(statesOf(originalItem), {
            name: targetState,
            category: column?.category ?? '',
          });
      if ('blocked' in drop) {
        // This drop replaces any earlier move of the card, which may still be
        // waiting on its required-fields dialog: stand it down, as a drop
        // back where it started does, so it cannot go on to write a state
        // the board no longer shows (#687 review).
        claim();
        onStateChangeAbandoned?.(activeItemId);
        restoreCard(activeItemId);
        const type = itemType(originalItem) ?? 'This item';
        toast.error(
          `${type} in ${originalItem.project ?? 'this project'} has no "${targetState}" state`
        );
        // Open the item, so the user can deal with what stopped the move
        // without leaving the board (#780).
        onItemClick?.(originalItem);
        return;
      }
      const stateToWrite = drop.state;

      // Persist the state change
      if (onTicketStateChange) {
        // Put the card where it was dropped before anything is awaited: the
        // target came from `event.over`, and when no dragOver arrived for it
        // the card would sit in its old column all the while the
        // required-fields prompt is open (#663 review).
        const claimed = claim();
        setLocalItems((prev) =>
          prev.map((t) => (t.id === activeItemId ? setItemState(t, stateToWrite) : t))
        );
        setPendingMoves((count) => count + 1);
        try {
          debugLog('[Kanban DnD] calling onTicketStateChange', {
            itemId: activeItemId,
            fromState,
            targetState,
          });
          await onTicketStateChange(activeItemId, stateToWrite, originalItem.project);
          debugLog('[Kanban DnD] state change succeeded', {
            itemId: activeItemId,
            targetState,
          });
        } catch (error) {
          // A newer drag of this card took over during the lookup: the card is
          // where that drag put it, and its write is still away. Leave it.
          if (isStateChangeSuperseded(error)) return;
          // A later drop of this card owns it now: neither undo that move nor
          // report this older one.
          if (latestDropRef.current.get(activeItemId) !== claimed) return;
          // If the card is being dragged again right now, that drag's
          // fallback is the move that just failed: point it at the server's
          // placement instead, so cancelling cannot bring the refused move
          // back (#663 review).
          if (dragStartRef.current?.id === activeItemId) {
            dragStartRef.current = originalItem;
          }
          // Nothing was written, so the card goes back whatever happened.
          // Process templates often block direct transitions (New → To Do
          // where an intermediate state is required), and without a message
          // the user just sees the card snap back (#391). Only this card:
          // another may be mid-move, with its dialog open.
          restoreCard(activeItemId);
          // Null when the user closed the required-fields dialog, which is a
          // choice rather than a failure (#662).
          const message = dragFailureMessage(error, stateToWrite);
          if (!message) return;
          // Not gated: a rejected transition is rare and its detail is the
          // whole point of issue #391.
          console.error('[Kanban DnD] state change failed — rolling back', {
            itemId: activeItemId,
            fromState,
            targetState,
            error,
          });
          toast.error(message);
          // Open the item's edit form, so the user can deal with what stopped
          // the move without leaving the board (#780). Not on a cancelled
          // move: closing the required-fields dialog was the user's choice.
          onItemClick?.(originalItem);
        } finally {
          setPendingMoves((count) => Math.max(0, count - 1));
        }
      } else {
        debugWarn('[Kanban DnD] no onTicketStateChange handler wired — change will not persist');
      }
    },
    [
      sourceItems,
      localItems,
      onTicketStateChange,
      onStateChangeAbandoned,
      onItemClick,
      restoreCard,
      putBackDragged,
      stateNames,
      columnOf,
      kanbanStates,
      statesOf,
    ]
  );

  const handleDragCancel = useCallback(
    (event: DragCancelEvent) => {
      setActiveId(null);
      putBackDragged(event.active.id as number);
    },
    [putBackDragged]
  );

  // Group items by state for a subset of items (used for swim lanes)
  const localById = useMemo(() => new Map(localItems.map((t) => [t.id, t])), [localItems]);

  const getItemsByStateForGroup = useCallback(
    (groupItems: KanbanItem[]): Record<string, KanbanItem[]> => {
      const grouped: Record<string, KanbanItem[]> = {};
      kanbanStates.forEach((state) => {
        grouped[state.name] = [];
      });
      groupItems.forEach((item) => {
        const state = columnOf(item);
        if (grouped[state]) {
          grouped[state].push(item);
        } else {
          const firstColumn = kanbanStates[0]?.name;
          if (firstColumn && grouped[firstColumn]) {
            grouped[firstColumn].push(item);
          }
        }
      });
      return grouped;
    },
    [kanbanStates, columnOf]
  );

  if (isLoadingStates) {
    return (
      <div className="kanban-board flex items-center justify-center p-8">
        <div className="text-[var(--text-muted)]">Loading board...</div>
      </div>
    );
  }

  // Render columns for a set of items
  const renderColumns = (stateItems: Record<string, KanbanItem[]>, lane?: string) => (
    <div className="kanban-columns">
      {kanbanStates.map((state) => (
        <KanbanColumn
          key={state.name}
          stateName={state.name}
          droppableId={lane === undefined ? undefined : `lane:${lane}:${state.name}`}
          stateColor={state.color}
          items={stateItems[state.name] || []}
          activeId={readOnly ? null : activeId}
          itemsWithUnrecognizedState={itemsWithUnrecognizedState}
          readOnly={readOnly}
          typeInfoMap={typeInfoMap}
          onItemClick={onItemClick}
          onZapClick={onZapClick}
        />
      ))}
    </div>
  );

  // Render columns content (shared between readOnly and interactive modes)
  const columnsContent = renderColumns(itemsByState);

  // Swim lane rendering for grouped mode
  const hasSwimLanes = groupBy !== 'none' && groupedItems && Object.keys(groupedItems).length > 0;

  const swimLaneContent = hasSwimLanes ? (
    <div className="kanban-swim-lanes">
      {Object.entries(groupedItems).map(([groupName, groupItems]) => {
        // The lane decides which cards are in it; `localItems` decides where
        // each one is drawn, so a dropped card sits in its new column while
        // its required-fields dialog is open (#663 review).
        const laneItemsByState = getItemsByStateForGroup(
          groupItems.map((item) => {
            // The lane's own item, with only the optimistic state taken from
            // the board: the rest of the card stays as the lane has it.
            const local = localById.get(item.id);
            return local ? setItemState(item, getItemState(local)) : item;
          })
        );
        return (
          <div key={groupName} className="kanban-swim-lane">
            <div className="kanban-swim-lane-header">
              <span className="text-sm font-semibold text-[var(--text-primary)]">{groupName}</span>
              <span className="rounded-full bg-[var(--surface-hover)] px-2 py-0.5 text-xs text-[var(--text-muted)]">
                {groupItems.length}
              </span>
            </div>
            {renderColumns(laneItemsByState, groupName)}
          </div>
        );
      })}
    </div>
  ) : null;

  const boardContent = hasSwimLanes ? swimLaneContent : columnsContent;

  // Which sources the board is actually showing, read off the cards it
  // renders. In swim lanes those come from `groupedItems`, which the board
  // above may have built from a different set than `items` -- reading
  // `sourceItems` there can show a legend the cards contradict. The legend is
  // only worth the space once there are two to tell apart (#465).
  const renderedItems: readonly { source?: string }[] = hasSwimLanes
    ? Object.values(groupedItems).flat()
    : sourceItems;
  const sourcesOnBoard: SourceKind[] = [
    ...new Set(renderedItems.map((item) => sourceKindOf(item))),
  ];
  const legend = <SourceLegend sources={sourcesOnBoard} className="mb-2 px-1" />;

  // ReadOnly mode: just render columns without drag-and-drop
  if (readOnly) {
    return (
      <div className="kanban-board">
        {legend}
        {boardContent}
      </div>
    );
  }

  // Interactive mode: wrap with DndContext for drag-and-drop
  return (
    <div className="kanban-board">
      {isUpdating && (
        <div className="bg-brand text-brand-foreground fixed top-4 right-4 z-50 rounded-md px-4 py-2 text-sm shadow-lg">
          Updating...
        </div>
      )}

      {legend}

      <DndContext
        sensors={sensors}
        collisionDetection={kanbanCollision}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        {boardContent}

        <DragOverlay>
          {activeItem ? (
            <KanbanCard
              item={activeItem}
              isDragging
              typeInfo={
                'workItemType' in activeItem && typeInfoMap
                  ? typeInfoMap.get(activeItem.workItemType)
                  : undefined
              }
            />
          ) : null}
        </DragOverlay>
      </DndContext>
    </div>
  );
}
