'use client';

import { useSession } from 'next-auth/react';
import { useRouter, useSearchParams } from 'next/navigation';
import { loginHref } from '@/lib/login-redirect';
import { takeOpenRequest } from '@/lib/full-view';
import { useEffect, useRef, useState, Suspense, useCallback } from 'react';
import { toast } from 'sonner';
import { MainLayout } from '@/components/layout';
import { LoadingSpinner } from '@/components/common';
import GitHubLabelNotice from '@/components/common/GitHubLabelNotice';
import { TicketList } from '@/components/tickets';
import WorkItemDetailDialog from '@/components/tickets/WorkItemDetailDialog';
import { APPROVAL_SAVE_TIMEOUT_MS, type ApprovalUpdate } from '@/components/tickets/ApprovalField';
import BoardStateChangeDialog from '@/components/tickets/BoardStateChangeDialog';
import ZapDialog from '@/components/tickets/ZapDialog';
import { useOrganization } from '@/components/providers/OrganizationProvider';
import { useTicketCounts } from '@/components/providers/TicketCountsProvider';
import { useSourceFilter } from '@/components/providers/SourceProvider';
import { useDevOpsApi } from '@/hooks';
import { useBoardStateChange } from '@/hooks/useBoardStateChange';
import { ticketToWorkItem } from '@/lib/devops';
import { useDefaultView, viewToShow } from '@/lib/default-view';
import { readGitHubLabelSummary, type GitHubLabelSummary } from '@/lib/github-label-notice';
import { responseErrorMessage } from '@/lib/response-error';
import {
  MissingFieldsError,
  missingFieldsInBody,
  missingFieldsProjectInBody,
} from '@/lib/missing-fields-error';
import { gitHubTruncationMessage } from '@/lib/github-truncation';
import { gitHubLoadWarning } from '@/lib/github-load-warning';
import type {
  GitHubAppProblem,
  Ticket,
  WorkItem,
  User,
  WorkItemType,
  EffortHoursUpdate,
  WorkItemEdits,
} from '@/types';

type TicketJson = Ticket & { createdAt: string; updatedAt: string };

/** Dates arrive as strings over JSON. */
function reviveTicketDates(tickets: TicketJson[]): Ticket[] {
  return tickets.map((t) => ({
    ...t,
    createdAt: new Date(t.createdAt),
    updatedAt: new Date(t.updatedAt),
  }));
}

const viewTitles: Record<string, string> = {
  'your-active': 'Your active tickets',
  unassigned: 'Unassigned tickets',
  'all-active': 'All open tickets',
  'recently-updated': 'Recently updated tickets',
  'created-today': 'Created today',
  pending: 'Pending tickets',
  'recently-solved': 'Recently solved tickets',
  closed: 'Closed tickets',
  removed: 'Removed tickets',
  kanban: 'Kanban Board',
};

/** The tickets list or Kanban view for the selected sidebar view. */
function TicketsPageContent() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { selectedOrganization } = useOrganization();
  const { refresh: refreshCounts } = useTicketCounts();
  // Only the GET is taken from here; the writes on this page build their own
  // request so their error messages stay as they were.
  const { get: devOpsGet } = useDevOpsApi();
  const { sourceFilter, gitHubConfigured, sourceReady } = useSourceFilter();
  // No view asked for: the one starred in the sidebar, if any (#7729).
  const defaultView = useDefaultView();
  const view = viewToShow(searchParams.get('view'), defaultView);
  const displayParam = searchParams.get('display');
  const isKanbanView = view === 'kanban';

  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedTicket, setSelectedTicket] = useState<Ticket | null>(null);
  const [zapTarget, setZapTarget] = useState<{ agent: User; ticketId: number } | null>(null);
  const [workItemTypes, setWorkItemTypes] = useState<WorkItemType[]>([]);
  // What the GitHub read found before the ticket-label filter (#607)
  const [gitHubLabelSummary, setGitHubLabelSummary] = useState<GitHubLabelSummary | null>(null);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push(loginHref());
    }
  }, [status, router]);

  // Monotonic request id. Change the view, the organization or the source
  // toggle while a load is in flight and the old one can still answer last;
  // without this it would put its tickets under the newer selection.
  const fetchSeqRef = useRef(0);

  // The selection the list on screen was loaded for. A refresh of the same
  // selection (after a save, or the refresh button) updates the rows in place;
  // only a different view, organisation or source shows the spinner. Blanking
  // the list on every save read as the page constantly reloading (#7721).
  const loadedKeyRef = useRef<string | null>(null);

  // A stable signal rather than the session object, which NextAuth replaces on
  // every window focus -- that reloaded the list on each tab switch (#7391).
  const isSignedIn = !!session?.hasDevOpsToken;

  const fetchTickets = useCallback(async () => {
    if (!selectedOrganization) return;
    const mySeq = ++fetchSeqRef.current;
    /** False once a later load has started; nothing from this one may show then. */
    const isCurrent = () => mySeq === fetchSeqRef.current;
    const loadKey = `${selectedOrganization.accountName}|${view}|${sourceFilter}`;
    if (loadedKeyRef.current !== loadKey) setLoading(true);
    try {
      // For kanban view, fetch all active tickets
      const fetchView = isKanbanView ? 'all-active' : view;
      const params = new URLSearchParams({ view: fetchView });
      const headers = { 'x-devops-org': selectedOrganization.accountName };

      // The two sources load side by side and fail separately: GitHub being
      // down must not empty the DevOps list, or the other way round (#447).
      const [devOpsResult, gitHubResult] = await Promise.allSettled([
        sourceFilter === 'github'
          ? null
          : fetch(`/api/devops/tickets?${params.toString()}`, { headers }),
        sourceFilter === 'devops'
          ? null
          : fetch(`/api/github/issues?${params.toString()}`, { headers }),
      ]);

      if (!isCurrent()) return;

      // Read one source's answer. A source that fails, at the request or while
      // its body is read, is reported and counts as empty, so the tickets of
      // the other one are still shown.
      const readSource = async (
        result: PromiseSettledResult<Response | null>,
        failure: string
      ): Promise<{
        tickets: Ticket[];
        failedRepos: string[];
        gitHubAppProblems: GitHubAppProblem[];
        truncatedRepos: string[];
        failedProjects: string[];
        labelSummary: GitHubLabelSummary | null;
      }> => {
        const nothing = {
          tickets: [],
          failedRepos: [],
          gitHubAppProblems: [],
          truncatedRepos: [],
          failedProjects: [],
          labelSummary: null,
        };
        // Not asked for: the source toggle left this one out
        if (result.status === 'fulfilled' && !result.value) return nothing;
        try {
          if (result.status === 'rejected') throw result.reason;
          if (!result.value?.ok) throw new Error(`HTTP ${result.value?.status}`);
          const data = await result.value.json();
          return {
            tickets: reviveTicketDates(data.tickets || []),
            failedRepos: data.failedRepos || [],
            gitHubAppProblems: data.gitHubAppProblems || [],
            truncatedRepos: data.truncatedRepos || [],
            failedProjects: data.failedProjects || [],
            labelSummary: readGitHubLabelSummary(data),
          };
        } catch (error) {
          console.error(`${failure}:`, error);
          // Say so: with the other source still listed, a missing half would
          // otherwise pass for "there are none".
          if (isCurrent()) toast.error(failure);
          return nothing;
        }
      };

      const [devOps, gitHub] = await Promise.all([
        readSource(devOpsResult, 'Could not load tickets from Azure DevOps'),
        readSource(gitHubResult, 'Could not load GitHub issues'),
      ]);
      const devOpsTickets = devOps.tickets;
      const gitHubTickets = gitHub.tickets;

      if (!isCurrent()) return;
      // Says why when the GitHub App was removed or suspended on GitHub (#735)
      const gitHubFailure = gitHubLoadWarning(gitHub.failedRepos, gitHub.gitHubAppProblems);
      if (gitHubFailure) toast.warning(gitHubFailure);
      // An organization read only in part loses its quieter repositories with
      // no error, so a short list would otherwise pass for a complete one (#621).
      const truncation = gitHubTruncationMessage(gitHub.truncatedRepos);
      if (truncation) toast.warning(truncation);
      // A project that failed contributes no tickets, so the list below is
      // short by an unknown amount. Naming the projects beats a list that
      // quietly reads as "nothing open" (#509).
      if (devOps.failedProjects.length > 0) {
        toast.warning(`Could not load tickets from ${devOps.failedProjects.join(', ')}`);
      }
      setTickets([...devOpsTickets, ...gitHubTickets]);
      setGitHubLabelSummary(gitHub.labelSummary);
      loadedKeyRef.current = loadKey;

      // Every type the project defines, for the icons and colours on the
      // board. This used to keep only the types already on it, which meant a
      // ticket changed to a type nothing else had -- Bug, usually -- lost its
      // icon and colour until a hard reload put a Bug in the first fetch
      // (#647). The board narrows its own type *filter* to what it is showing,
      // so excluding User Story, Feature and the rest is no longer this
      // fetch's job.
      const firstProject = devOpsTickets.find((t) => t.project)?.project;
      if (firstProject) {
        fetch(`/api/devops/projects/${encodeURIComponent(firstProject)}/workitemtypes`, {
          headers,
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (d && isCurrent()) {
              setWorkItemTypes(d.types || []);
            }
          })
          .catch(() => {});
      } else {
        setWorkItemTypes([]);
      }
    } catch (error) {
      console.error('Failed to fetch tickets:', error);
    } finally {
      // A superseded load must not clear the spinner the current one set.
      if (isCurrent()) setLoading(false);
    }
  }, [view, isKanbanView, selectedOrganization, sourceFilter]);

  useEffect(() => {
    if (isSignedIn && sourceReady) {
      fetchTickets();
    }
  }, [isSignedIn, sourceReady, fetchTickets]);

  // Coming back from a ticket's full view: reopen its quick view (#7727).
  const currentOrgRef = useRef(selectedOrganization?.accountName);
  useEffect(() => {
    currentOrgRef.current = selectedOrganization?.accountName;
  }, [selectedOrganization]);

  // A ticket of the old organisation must not stay open: its edits would be
  // sent with the new organisation's header.
  const [dialogOrg, setDialogOrg] = useState(selectedOrganization?.accountName);
  if (dialogOrg !== selectedOrganization?.accountName) {
    setDialogOrg(selectedOrganization?.accountName);
    setSelectedTicket(null);
  }

  // The ticket may no longer be in this view's list -- assigning or closing it
  // in full view can move it out -- so it is fetched by id when it isn't.
  const openRequestRef = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    if (openRequestRef.current === undefined) openRequestRef.current = takeOpenRequest();
    const wanted = openRequestRef.current;
    // Wait for the list of the current view, even when it turns out empty.
    if (!wanted || loading || !selectedOrganization) return;
    openRequestRef.current = null;

    const listed = tickets.find((t) => t.id === wanted && t.source !== 'github');
    if (listed) {
      setSelectedTicket(listed);
      return;
    }
    // Not cancelled when this effect re-runs: the request has been taken, so a
    // cancelled fetch would never reopen the dialog. If the user has opened
    // something else by the time it answers, that choice wins.
    const requestedOrg = selectedOrganization.accountName;
    fetch(`/api/devops/tickets/${wanted}`, {
      headers: { 'x-devops-org': requestedOrg },
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        // Dropped if the organisation changed meanwhile: this ticket belongs
        // to the old one, and edits would go to the new.
        if (!data?.ticket || currentOrgRef.current !== requestedOrg) return;
        const [ticket] = reviveTicketDates([data.ticket]);
        setSelectedTicket((current) => current ?? ticket);
      })
      .catch((error) => console.error('Failed to reopen ticket from full view:', error));
  }, [tickets, loading, selectedOrganization]);

  /**
   * The ticket a dialog edit is for. Usually a row of the list, but a ticket
   * reopened from full view may have left this view; it is then only the
   * dialog's ticket, and edits must still work on it.
   */
  // DevOps tickets only: a GitHub issue can have the same number, and its
  // project must never reach a DevOps endpoint. The dialog's own ticket wins.
  const findTicket = useCallback(
    (id: number) =>
      (selectedTicket?.id === id && selectedTicket.source !== 'github'
        ? selectedTicket
        : undefined) ?? tickets.find((t) => t.id === id && t.source !== 'github'),
    [tickets, selectedTicket]
  );

  /**
   * Writes a change to a GitHub issue. The toast for a failure is shown here,
   * then the error is rethrown so the dialog keeps its own state.
   */
  const updateGitHubIssue = useCallback(
    async (ticket: Ticket, change: { status?: string; title?: string }) => {
      try {
        if (!ticket.sourceRef || !selectedOrganization) {
          throw new Error('Failed to update the GitHub issue');
        }
        const response = await fetch('/api/github/issue', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-devops-org': selectedOrganization.accountName,
          },
          body: JSON.stringify({ ref: ticket.sourceRef, ...change }),
        });
        if (!response.ok) {
          const problem = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(problem.error || 'Failed to update the GitHub issue');
        }
      } catch (error) {
        console.error('Failed to update GitHub issue:', error);
        toast.error(error instanceof Error ? error.message : 'Failed to update the GitHub issue');
        throw error;
      }
    },
    [selectedOrganization]
  );

  const handleTicketStateChange = useCallback(
    async (
      ticketId: number,
      newState: string,
      additionalFields?: Record<string, string>,
      /**
       * The board asks for fields a refusal names instead of showing it
       * (#663), so it wants that refusal back quietly: a toast reading
       * "Rule Error for field Approved By" over the dialog asking for Approved
       * By would only contradict it. Other callers keep the toast.
       */
      { askForMissingFields = false }: { askForMissingFields?: boolean } = {}
    ) => {
      try {
        const response = await fetch(`/api/devops/tickets/${ticketId}/state`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(selectedOrganization && {
              'x-devops-org': selectedOrganization.accountName,
            }),
          },
          body: JSON.stringify({ state: newState, additionalFields }),
        });
        if (!response.ok) {
          const message = await responseErrorMessage(response, 'the status', 'update');
          if (askForMissingFields) {
            const body = await response.json().catch(() => null);
            const missing = missingFieldsInBody(body);
            if (missing) {
              throw new MissingFieldsError(message, missing, missingFieldsProjectInBody(body));
            }
          }
          throw new Error(message);
        }
        setTickets((prev) =>
          prev.map((t) => (t.id === ticketId ? { ...t, devOpsState: newState } : t))
        );
        refreshCounts();
        toast.success(`Status updated to "${newState}"`);
      } catch (error) {
        // The board opens the dialog for these, so this is not a failure yet.
        if (error instanceof MissingFieldsError) throw error;
        console.error('Failed to update ticket state:', error);
        toast.error(error instanceof Error ? error.message : 'Failed to update status');
        throw error; // Re-throw so KanbanBoard can handle rollback
      }
    },
    [selectedOrganization, refreshCounts]
  );

  const handleWorkItemClick = useCallback(
    (item: WorkItem) => {
      // Find the full ticket from our state
      const ticket = tickets.find((t) => t.id === item.id);
      if (!ticket) return;

      // A GitHub issue opens in the same pop-up as everything else (#566).
      // The row carries no body and no comments, so they are read first and
      // the pop-up opens with them rather than filling in underneath.
      if (ticket.source === 'github') {
        if (!ticket.sourceRef || !selectedOrganization) return;
        void (async () => {
          try {
            const response = await fetch(
              `/api/github/issue?ref=${encodeURIComponent(ticket.sourceRef!)}`,
              { headers: { 'x-devops-org': selectedOrganization.accountName } }
            );
            if (!response.ok) {
              const problem = (await response.json().catch(() => ({}))) as { error?: string };
              throw new Error(problem.error || 'Failed to open that issue');
            }
            const data = (await response.json()) as { ticket: Ticket };
            setSelectedTicket({
              ...data.ticket,
              createdAt: new Date(data.ticket.createdAt),
              updatedAt: new Date(data.ticket.updatedAt),
            });
          } catch (error) {
            console.error('Failed to open GitHub issue:', error);
            toast.error(error instanceof Error ? error.message : 'Failed to open that issue');
          }
        })();
        return;
      }

      setSelectedTicket(ticket);
    },
    [tickets, selectedOrganization]
  );

  /**
   * The pop-up's own state change.
   *
   * `additionalFields` is forwarded, which it was not before: the dialog from
   * #651 collected Approved By and an Approved Date, this handler took two
   * arguments, and they were dropped on the floor -- so the PATCH went without
   * them and DevOps refused the transition the dialog had just asked about
   * (#662).
   */
  const handleDialogStateChange = useCallback(
    async (workItemId: number, state: string, additionalFields?: Record<string, string>) => {
      const open = selectedTicket?.id === workItemId ? selectedTicket : undefined;

      // A GitHub issue's status is written to GitHub, as the Kanban page does
      // (#566). Sent to the DevOps state route, its negative id was refused
      // with "Invalid ticket ID".
      if (open?.source === 'github') {
        await updateGitHubIssue(open, { status: state });
        const applied = { devOpsState: state, status: state as Ticket['status'] };
        setTickets((prev) =>
          prev.map((t) =>
            t.source === 'github' && t.sourceRef === open.sourceRef ? { ...t, ...applied } : t
          )
        );
        // Only if the issue is still the open one: another may have been
        // opened while this save was on its way.
        setSelectedTicket((prev) =>
          prev?.source === 'github' && prev.sourceRef === open.sourceRef
            ? { ...prev, ...applied }
            : prev
        );
        toast.success(`Status updated to "${state}"`);
        return;
      }

      await handleTicketStateChange(workItemId, state, additionalFields);
      // Update the selected ticket's state in the dialog
      setSelectedTicket((prev) => (prev ? { ...prev, devOpsState: state } : null));
    },
    [handleTicketStateChange, selectedTicket, updateGitHubIssue]
  );

  /**
   * A drag on the board asks the process for its required fields first (#662).
   *
   * The project is used only to look the rules up: the PATCH body deliberately
   * leaves it out, as it always has, so a card carrying a stale project name
   * still goes through the route's own cross-project search rather than 404ing.
   */
  const boardStateChange = useBoardStateChange({
    get: devOpsGet,
    commit: useCallback(
      async (
        itemId: number,
        state: string,
        _project: string | undefined,
        additionalFields?: Record<string, string>
      ) => {
        await handleTicketStateChange(itemId, state, additionalFields, {
          askForMissingFields: true,
        });
      },
      [handleTicketStateChange]
    ),
    // A pending change is dropped if the organisation changes under it.
    scope: selectedOrganization?.accountName,
  });

  const handleDialogAssigneeChange = useCallback(
    async (workItemId: number, assigneeId: string | null) => {
      const ticket = findTicket(workItemId);
      if (!ticket || !selectedOrganization) return;
      try {
        const response = await fetch(`/api/devops/tickets/${workItemId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-devops-org': selectedOrganization.accountName,
          },
          body: JSON.stringify({ assignee: assigneeId, project: ticket.project }),
        });
        if (!response.ok) {
          throw new Error(await responseErrorMessage(response, 'the assignee', 'update'));
        }
        const data = await response.json();
        const updatedTicket = data.ticket;
        if (updatedTicket) {
          setTickets((prev) =>
            prev.map((t) =>
              t.id === updatedTicket.id && t.source !== 'github' ? updatedTicket : t
            )
          );
          setSelectedTicket((prev) =>
            prev && prev.id === updatedTicket.id ? updatedTicket : prev
          );
        }
        refreshCounts();
        toast.success('Assignee updated');
      } catch (error) {
        console.error('Failed to update assignee:', error);
        toast.error(error instanceof Error ? error.message : 'Failed to update assignee');
        throw error;
      }
    },
    [findTicket, selectedOrganization, refreshCounts]
  );

  // Effort hours (#7728). Saved here, like the other fields, so the list row
  // and the open dialog both take the saved values.
  const handleDialogEffortChange = useCallback(
    async (workItemId: number, hours: EffortHoursUpdate) => {
      const ticket = tickets.find((t) => t.id === workItemId);
      if (!ticket || !selectedOrganization) return;
      try {
        const response = await fetch(`/api/devops/tickets/${workItemId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-devops-org': selectedOrganization.accountName,
          },
          body: JSON.stringify({ ...hours, project: ticket.project }),
        });
        if (!response.ok) {
          throw new Error(await responseErrorMessage(response, 'the hours', 'update'));
        }
        const data = await response.json();
        const updated: Ticket | undefined = data.ticket;
        const applied = {
          completedWork: updated?.completedWork ?? hours.completedWork ?? ticket.completedWork,
          remainingWork: updated?.remainingWork ?? hours.remainingWork ?? ticket.remainingWork,
        };
        setTickets((prev) =>
          prev.map((t) => (t.id === workItemId && t.source !== 'github' ? { ...t, ...applied } : t))
        );
        setSelectedTicket((prev) =>
          prev && prev.id === workItemId ? { ...prev, ...applied } : prev
        );
        toast.success('Hours updated');
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to update hours');
        throw error;
      }
    },
    [tickets, selectedOrganization]
  );

  // Approved By / Approved Date, from the details panel. The list row and the
  // open dialog both take what DevOps saved.
  // Read by a save when it completes, to see whether the organisation moved on.
  const organizationRef = useRef(selectedOrganization?.accountName);
  useEffect(() => {
    organizationRef.current = selectedOrganization?.accountName;
  }, [selectedOrganization?.accountName]);

  const handleDialogApprovalChange = useCallback(
    async (workItemId: number, update: ApprovalUpdate) => {
      const ticket = findTicket(workItemId);
      if (!ticket || !selectedOrganization) return;
      // The organisation this save is for. The same id in another
      // organisation is another item, so a result that comes back after a
      // switch is not applied to anything on screen.
      const organization = selectedOrganization.accountName;
      try {
        const response = await fetch(`/api/devops/tickets/${workItemId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-devops-org': organization,
          },
          body: JSON.stringify({ ...update, project: ticket.project }),
          signal: AbortSignal.timeout(APPROVAL_SAVE_TIMEOUT_MS),
        });
        if (!response.ok) {
          throw new Error(await responseErrorMessage(response, 'the approval', 'update'));
        }
        const data = await response.json();
        if (organizationRef.current !== organization) return;
        const updated: Ticket | undefined = data.ticket;
        const applied = {
          approvedBy: updated?.approvedBy,
          approvedDate: updated?.approvedDate,
        };
        setTickets((prev) =>
          prev.map((t) => (t.id === workItemId && t.source !== 'github' ? { ...t, ...applied } : t))
        );
        setSelectedTicket((prev) =>
          prev && prev.id === workItemId ? { ...prev, ...applied } : prev
        );
        toast.success('Approval updated');
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to update approval');
        throw error;
      }
    },
    [findTicket, selectedOrganization]
  );

  const handleDialogPriorityChange = useCallback(
    async (workItemId: number, priority: number) => {
      const ticket = findTicket(workItemId);
      if (!ticket || !selectedOrganization) return;
      try {
        const response = await fetch(`/api/devops/tickets/${workItemId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-devops-org': selectedOrganization.accountName,
          },
          body: JSON.stringify({ priority, project: ticket.project }),
        });
        if (!response.ok) {
          throw new Error(await responseErrorMessage(response, 'the priority', 'update'));
        }
        const data = await response.json();
        const updatedTicket = data.ticket;
        if (updatedTicket) {
          setTickets((prev) =>
            prev.map((t) =>
              t.id === updatedTicket.id && t.source !== 'github' ? updatedTicket : t
            )
          );
          setSelectedTicket((prev) =>
            prev && prev.id === updatedTicket.id ? updatedTicket : prev
          );
        }
        toast.success('Priority updated');
      } catch (error) {
        console.error('Failed to update priority:', error);
        toast.error(error instanceof Error ? error.message : 'Failed to update priority');
        throw error;
      }
    },
    [findTicket, selectedOrganization]
  );

  const handleDialogTypeChange = useCallback(
    async (workItemId: number, newType: string, additionalFields?: Record<string, string>) => {
      const ticket = findTicket(workItemId);
      if (!ticket || !selectedOrganization) return;
      try {
        const response = await fetch(`/api/devops/tickets/${workItemId}/type`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-devops-org': selectedOrganization.accountName,
          },
          body: JSON.stringify({ type: newType, project: ticket.project, additionalFields }),
        });
        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          console.error('Type change failed:', response.status, errorData);
          throw new Error(errorData.error || 'Failed to update work item type');
        }
        const data = await response.json();
        const updatedTicket = data.ticket;
        if (updatedTicket) {
          setTickets((prev) =>
            prev.map((t) =>
              t.id === updatedTicket.id && t.source !== 'github' ? updatedTicket : t
            )
          );
          setSelectedTicket((prev) =>
            prev && prev.id === updatedTicket.id ? updatedTicket : prev
          );
        } else {
          // Fallback: update just the type field
          setTickets((prev) =>
            prev.map((t) => (t.id === workItemId ? { ...t, workItemType: newType } : t))
          );
          setSelectedTicket((prev) => (prev ? { ...prev, workItemType: newType } : null));
        }
        toast.success(`Type changed to "${newType}"`);
      } catch (error) {
        console.error('Failed to change work item type:', error);
        toast.error(error instanceof Error ? error.message : 'Failed to change work item type');
        throw error;
      }
    },
    [findTicket, selectedOrganization]
  );

  const handleZapClick = useCallback((item: WorkItem) => {
    if (item.assignee) {
      setZapTarget({ agent: item.assignee, ticketId: item.id });
    }
  }, []);

  const handleDialogTagsChange = useCallback(
    async (workItemId: number, tags: string[]) => {
      const ticket = findTicket(workItemId);
      if (!ticket || !selectedOrganization) return;
      try {
        const response = await fetch(`/api/devops/tickets/${workItemId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-devops-org': selectedOrganization.accountName,
          },
          body: JSON.stringify({ tags, project: ticket.project }),
        });
        if (!response.ok) {
          throw new Error(await responseErrorMessage(response, 'the tags', 'update'));
        }
        setTickets((prev) =>
          prev.map((t) => (t.id === workItemId && t.source !== 'github' ? { ...t, tags } : t))
        );
        setSelectedTicket((prev) => (prev && prev.id === workItemId ? { ...prev, tags } : prev));
        toast.success('Tags updated');
      } catch (error) {
        console.error('Failed to update tags:', error);
        toast.error(error instanceof Error ? error.message : 'Failed to update tags');
        throw error;
      }
    },
    [findTicket, selectedOrganization]
  );

  const handleWorkItemUpdate = useCallback(
    async (workItemId: number, updates: WorkItemEdits) => {
      // A GitHub issue's title is written to GitHub; its body is not, as on
      // the Kanban page: GitHub keeps Markdown and the editor writes HTML.
      const open = selectedTicket?.id === workItemId ? selectedTicket : undefined;
      if (open?.source === 'github') {
        if (updates.title === undefined) return;
        const title = updates.title;
        await updateGitHubIssue(open, { title });
        setTickets((prev) =>
          prev.map((t) =>
            t.source === 'github' && t.sourceRef === open.sourceRef ? { ...t, title } : t
          )
        );
        setSelectedTicket((prev) =>
          prev?.source === 'github' && prev.sourceRef === open.sourceRef ? { ...prev, title } : prev
        );
        toast.success('Title updated');
        return;
      }

      const ticket = findTicket(workItemId);
      if (!ticket || !selectedOrganization) return;
      try {
        const response = await fetch(`/api/devops/tickets/${workItemId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-devops-org': selectedOrganization.accountName,
          },
          body: JSON.stringify({
            ...updates,
            project: ticket.project,
            workItemType: ticket.workItemType,
          }),
        });
        if (!response.ok) {
          throw new Error(await responseErrorMessage(response, 'the work item', 'update'));
        }
        const applied: Partial<Ticket> = {};
        if (updates.title !== undefined) applied.title = updates.title;
        if (updates.description !== undefined) applied.description = updates.description;
        if (updates.resolution !== undefined) applied.resolution = updates.resolution;
        if (updates.mitigation !== undefined) applied.mitigation = updates.mitigation;
        setTickets((prev) =>
          prev.map((t) => (t.id === workItemId && t.source !== 'github' ? { ...t, ...applied } : t))
        );
        setSelectedTicket((prev) => (prev ? { ...prev, ...applied } : null));
        const fieldLabels: Record<keyof typeof updates, string> = {
          title: 'Title',
          description: 'Description',
          resolution: 'Resolution',
          mitigation: 'Mitigation',
          additionalFields: 'Required fields',
        };
        const changedKey = (Object.keys(updates) as Array<keyof typeof updates>).find(
          (k) => updates[k] !== undefined
        );
        const field = (changedKey && fieldLabels[changedKey]) || 'Work item';
        toast.success(`${field} updated`);
      } catch (error) {
        console.error('Failed to update work item:', error);
        toast.error(error instanceof Error ? error.message : 'Failed to update work item');
        throw error;
      }
    },
    [findTicket, selectedOrganization, selectedTicket, updateGitHubIssue]
  );

  if (status === 'loading' || loading) {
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

  const title = viewTitles[view] || 'Tickets';
  const defaultViewMode = isKanbanView || displayParam === 'kanban' ? 'kanban' : 'list';

  return (
    <MainLayout>
      <div className="flex h-full flex-col">
        {/* No GitHub issue carries the ticket label: say so, naming it (#607) */}
        <GitHubLabelNotice summary={gitHubLabelSummary} className="mx-4 mt-3" />
        {/* TicketList renders WorkItemBoard with built-in filters, group-by, and view toggle */}
        <div className="flex-1 overflow-hidden">
          <TicketList
            tickets={tickets}
            title={title}
            onWorkItemClick={handleWorkItemClick}
            onZapClick={handleZapClick}
            onStatusChange={boardStateChange.requestStateChange}
            onStatusChangeAbandoned={boardStateChange.supersede}
            availableTypes={workItemTypes}
            defaultViewMode={defaultViewMode}
            hideTicketsOnlyToggle
            organization={selectedOrganization?.accountName}
            onRefresh={fetchTickets}
            showSource={gitHubConfigured}
          />
        </div>

        {/* What the process demands for a state a card was dragged to (#662) */}
        <BoardStateChangeDialog
          pending={boardStateChange.pending}
          isSubmitting={boardStateChange.isSubmitting}
          get={devOpsGet}
          onSubmit={boardStateChange.submit}
          onCancel={boardStateChange.cancel}
        />

        {/* Work item detail dialog for list and kanban clicks */}
        <WorkItemDetailDialog
          supportsReturn
          workItem={selectedTicket ? ticketToWorkItem(selectedTicket) : null}
          isOpen={!!selectedTicket}
          onClose={() => setSelectedTicket(null)}
          onDeleted={(workItemId) => {
            setTickets((prev) => prev.filter((t) => t.id !== workItemId));
            fetchTickets();
          }}
          onStateChange={handleDialogStateChange}
          onAssigneeChange={handleDialogAssigneeChange}
          onPriorityChange={handleDialogPriorityChange}
          onEffortChange={handleDialogEffortChange}
          onApprovalChange={handleDialogApprovalChange}
          onTypeChange={handleDialogTypeChange}
          onTagsChange={handleDialogTagsChange}
          onUpdate={handleWorkItemUpdate}
        />

        {/* Zap dialog for lightning tips from list/kanban views */}
        {zapTarget && (
          <ZapDialog
            isOpen={!!zapTarget}
            onClose={() => setZapTarget(null)}
            agent={zapTarget.agent}
            ticketId={zapTarget.ticketId}
          />
        )}
      </div>
    </MainLayout>
  );
}

/** Route entry for the tickets list; Suspense is required because the list reads search params. */
export default function TicketsPage() {
  return (
    <Suspense
      fallback={
        <MainLayout>
          <div className="flex h-full items-center justify-center">
            <LoadingSpinner size="lg" />
          </div>
        </MainLayout>
      }
    >
      <TicketsPageContent />
    </Suspense>
  );
}
