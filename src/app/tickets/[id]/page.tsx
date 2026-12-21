'use client';

import { useSession } from 'next-auth/react';
import { useRouter, useParams, usePathname } from 'next/navigation';
import { loginHref } from '@/lib/login-redirect';
import { useEffect, useState, useCallback, useRef } from 'react';
import { toast } from 'sonner';
import { MainLayout } from '@/components/layout';
import { LoadingSpinner } from '@/components/common';
import { TicketDetail } from '@/components/tickets';
import { APPROVAL_SAVE_TIMEOUT_MS, type ApprovalUpdate } from '@/components/tickets/ApprovalField';
import { useOrganization } from '@/components/providers/OrganizationProvider';
import { useTicketCounts } from '@/components/providers/TicketCountsProvider';
import { hasTicketTag } from '@/lib/tags';
import { responseErrorMessage } from '@/lib/response-error';
import type { Ticket, TicketComment, Attachment, WorkItemUpdate, EffortHoursUpdate } from '@/types';

/** Full view of one ticket or work item. */
/** How long saving the required fields may take before the form reports it (#781). */
const REQUIRED_FIELDS_SAVE_TIMEOUT_MS = 20_000;

export default function TicketDetailPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const params = useParams();
  const pathname = usePathname();
  const ticketId = params.id as string;
  const { selectedOrganization } = useOrganization();
  const { refresh: refreshCounts } = useTicketCounts();

  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [comments, setComments] = useState<TicketComment[]>([]);
  const [history, setHistory] = useState<WorkItemUpdate[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  // The ticket (organisation and id) whose first load has finished. Only the
  // first load of a ticket shows the full-page spinner. Every save (comment,
  // status, priority...) refetches, and blanking the page each time read as
  // the page constantly reloading and lost the reader's place (#7721).
  const loadedForRef = useRef<string | null>(null);
  // Refreshes run in the background while the page stays editable, so two can
  // overlap (change the status while a priority save is still refetching).
  // Only the latest may update the page: a slower, older answer landing last
  // would otherwise put back the state from before the newer edit.
  const fetchSeqRef = useRef(0);
  // A stable signal, not the session object: NextAuth refetches the session
  // whenever the window regains focus, so keying on it reloaded the ticket on
  // every tab switch and after every download (#7391, #7719).
  const isSignedIn = !!session?.hasDevOpsToken;

  // Helper to build headers with org
  const orgHeaders = useCallback(
    (extra?: Record<string, string>) => ({
      ...(selectedOrganization && { 'x-devops-org': selectedOrganization.accountName }),
      ...extra,
    }),
    [selectedOrganization]
  );

  // Reset when navigating to a different ticket, or when the same id is opened
  // in another organisation -- it is a different ticket, and the old one must
  // not stay on screen while the new one loads. Done while rendering, not in
  // an effect, so the old ticket is never painted under the new address.
  const orgName = selectedOrganization?.accountName;
  const loadKey = `${orgName ?? ''}|${ticketId}`;
  const [shownKey, setShownKey] = useState(loadKey);
  if (shownKey !== loadKey) {
    setShownKey(loadKey);
    setTicket(null);
    setComments([]);
    setHistory([]);
    setLoading(true);
  }

  // The organisation and ticket on screen now, for a fetch that finishes late.
  const currentLoadKeyRef = useRef(loadKey);
  useEffect(() => {
    currentLoadKeyRef.current = loadKey;
  }, [loadKey]);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push(loginHref());
    }
  }, [status, router]);

  const fetchTicket = useCallback(async () => {
    if (!selectedOrganization) return;
    // A refresh for a ticket no longer on screen -- one a save started before
    // an organisation switch -- stops before it touches anything shared.
    // Bumping the sequence first would supersede the current ticket's fetch,
    // and setting `loading` would leave Full View on its spinner.
    if (currentLoadKeyRef.current !== loadKey) return;
    const seq = ++fetchSeqRef.current;
    // Newest, and still for the organisation and ticket on screen. A refresh
    // started after a save can finish after the user switched organisation;
    // its answer is the old organisation's ticket and must not be shown under
    // the new one.
    const isLatest = () => seq === fetchSeqRef.current && currentLoadKeyRef.current === loadKey;
    if (loadedForRef.current !== loadKey) setLoading(true);
    // Track whether we kicked off a route-replace so the finally block knows
    // not to flip loading off — otherwise we render `null` (blank page) for
    // a beat until the new route mounts.
    let isRedirecting = false;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        headers: orgHeaders(),
      });
      if (!isLatest()) return;
      if (response.ok) {
        const data = await response.json();
        if (!isLatest()) return;
        // Issue #372: route ticket vs internal work item to the URL that
        // matches its identity, so the sidebar highlight reflects reality.
        const isTicket = hasTicketTag(data.ticket.tags);
        const onTicketsRoute = pathname?.startsWith('/tickets/');
        const onWorkItemsRoute = pathname?.startsWith('/workitems/');
        if (isTicket && onWorkItemsRoute) {
          isRedirecting = true;
          // Keep the query: it carries where full view was opened from (#7727).
          router.replace(`/tickets/${ticketId}` + window.location.search);
          return;
        }
        if (!isTicket && onTicketsRoute) {
          isRedirecting = true;
          router.replace(`/workitems/${ticketId}` + window.location.search);
          return;
        }
        setTicket({
          ...data.ticket,
          createdAt: new Date(data.ticket.createdAt),
          updatedAt: new Date(data.ticket.updatedAt),
        });
        setComments(
          data.comments
            .map((c: TicketComment & { createdAt: string }) => ({
              ...c,
              createdAt: new Date(c.createdAt),
            }))
            // Sort by date ascending (oldest first, newest at bottom)
            .sort(
              (a: TicketComment, b: TicketComment) => a.createdAt.getTime() - b.createdAt.getTime()
            )
        );
      } else {
        isRedirecting = true;
        // Send users back to a sensible list for whichever route they were on
        // — Kanban Board is the natural home for internal work items.
        router.push(pathname?.startsWith('/workitems/') ? '/kanban' : '/tickets');
      }
    } catch (error) {
      if (!isLatest()) return;
      console.error('Failed to fetch ticket:', error);
      isRedirecting = true;
      router.push(pathname?.startsWith('/workitems/') ? '/kanban' : '/tickets');
    } finally {
      // A superseded request leaves the loading state to the latest one.
      if (!isRedirecting && isLatest()) {
        loadedForRef.current = loadKey;
        setLoading(false);
      }
    }
  }, [ticketId, router, selectedOrganization, orgHeaders, pathname, loadKey]);

  const fetchHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}/history`, {
        headers: orgHeaders(),
      });
      if (response.ok) {
        const data = await response.json();
        setHistory(
          (data.updates || []).map((u: WorkItemUpdate & { revisedDate: string }) => ({
            ...u,
            revisedDate: new Date(u.revisedDate),
          }))
        );
      }
    } catch (error) {
      console.error('Failed to fetch ticket history:', error);
    } finally {
      setHistoryLoading(false);
    }
  }, [ticketId, orgHeaders]);

  useEffect(() => {
    if (isSignedIn && ticketId && selectedOrganization) {
      fetchTicket();
      fetchHistory();
    }
  }, [isSignedIn, ticketId, fetchTicket, fetchHistory, selectedOrganization]);

  // Re-verify ticket exists when user tabs back (e.g., after deleting in DevOps)
  useEffect(() => {
    if (!ticket || !selectedOrganization) return;

    const handleVisibilityChange = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const response = await fetch(`/api/devops/tickets/${ticketId}/exists`, {
          headers: orgHeaders(),
        });
        if (response.status === 404) {
          router.push('/tickets');
        }
        // Ignore other errors (auth, throttling, 5xx) — don't redirect on transient failures
      } catch {
        // Network error — don't redirect on transient failures
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [ticket, selectedOrganization, ticketId, orgHeaders, router]);

  const handleAddComment = async (comment: string, isInternal = false) => {
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}/comments`, {
        method: 'POST',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ comment, isInternal }),
      });
      if (!response.ok) throw new Error('Failed to add comment');
      await fetchTicket();
      toast.success('Comment added');
    } catch (error) {
      console.error('Failed to add comment:', error);
      toast.error('Failed to add comment');
      throw error;
    }
  };

  const handleStateChange = async (newState: string, additionalFields?: Record<string, string>) => {
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}/state`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ state: newState, additionalFields }),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the status', 'update'));
      }
      await fetchTicket();
      refreshCounts();
      toast.success(`Status updated to "${newState}"`);
    } catch (error) {
      console.error('Failed to update state:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update status');
      throw error;
    }
  };

  const handleAssigneeChange = async (assigneeId: string | null) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          assignee: assigneeId,
          project: ticket.project,
        }),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the assignee', 'update'));
      }
      await fetchTicket();
      refreshCounts();
      toast.success('Assignee updated');
    } catch (error) {
      console.error('Failed to update assignee:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update assignee');
      throw error;
    }
  };

  const handlePriorityChange = async (priority: number) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          priority,
          project: ticket.project,
        }),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the priority', 'update'));
      }
      await fetchTicket();
      toast.success('Priority updated');
    } catch (error) {
      console.error('Failed to update priority:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update priority');
      throw error;
    }
  };

  const handleTypeChange = async (newType: string, additionalFields?: Record<string, string>) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}/type`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: newType, project: ticket.project, additionalFields }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || data.message || 'Failed to change work item type');
      }
      await fetchTicket();
      toast.success(`Type changed to "${newType}"`);
    } catch (error) {
      console.error('Failed to change work item type:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to change work item type');
      throw error;
    }
  };

  const handleDescriptionChange = async (description: string) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          description,
          project: ticket.project,
        }),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the description', 'update'));
      }
      await fetchTicket();
      toast.success('Description updated');
    } catch (error) {
      console.error('Failed to update description:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update description');
      throw error;
    }
  };

  const handleTitleChange = async (title: string) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ title, project: ticket.project }),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the title', 'update'));
      }
      await fetchTicket();
      toast.success('Title updated');
    } catch (error) {
      console.error('Failed to update title:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update title');
      throw error;
    }
  };

  const handleTagsChange = async (tags: string[]) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ tags, project: ticket.project }),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the tags', 'update'));
      }
      await fetchTicket();
      toast.success('Tags updated');
    } catch (error) {
      console.error('Failed to update tags:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update tags');
      throw error;
    }
  };

  const handleResolutionChange = async (resolution: string) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          resolution,
          project: ticket.project,
          workItemType: ticket.workItemType,
        }),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the resolution', 'update'));
      }
      await fetchTicket();
      toast.success('Resolution updated');
    } catch (error) {
      console.error('Failed to update resolution:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update resolution');
      throw error;
    }
  };

  const handleMitigationChange = async (mitigation: string) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          mitigation,
          project: ticket.project,
          workItemType: ticket.workItemType,
        }),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the mitigation', 'update'));
      }
      await fetchTicket();
      toast.success('Mitigation updated');
    } catch (error) {
      console.error('Failed to update mitigation:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update mitigation');
      throw error;
    }
  };

  // Required fields the item is missing, without which DevOps refuses every
  // other save to it (#781). The form shows why a refusal happened itself, so
  // there is no toast for one.
  const handleRequiredFieldsSave = async (additionalFields: Record<string, string>) => {
    if (!ticket) return;
    // Bounded, so a request that never answers ends in the form's error
    // rather than a form that cannot be closed (#782 review).
    const response = await fetch(`/api/devops/tickets/${ticketId}`, {
      method: 'PATCH',
      headers: orgHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        additionalFields,
        project: ticket.project,
        workItemType: ticket.workItemType,
      }),
      signal: AbortSignal.timeout(REQUIRED_FIELDS_SAVE_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(await responseErrorMessage(response, 'the required fields', 'update'));
    }
    toast.success('Required fields saved');
    // The save is done; the refresh only shows it, and is not waited for.
    void fetchTicket();
  };

  const handleApprovalChange = async (update: ApprovalUpdate) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ ...update, project: ticket.project }),
        signal: AbortSignal.timeout(APPROVAL_SAVE_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the approval', 'update'));
      }
      await fetchTicket();
      toast.success('Approval updated');
    } catch (error) {
      console.error('Failed to update approval:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update approval');
      throw error;
    }
  };

  const handleEffortChange = async (hours: EffortHoursUpdate) => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'PATCH',
        headers: orgHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ ...hours, project: ticket.project }),
      });
      if (!response.ok) {
        throw new Error(await responseErrorMessage(response, 'the hours', 'update'));
      }
      await fetchTicket();
      toast.success('Hours updated');
    } catch (error) {
      console.error('Failed to update hours:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update hours');
      throw error;
    }
  };

  // Delete (Recycle Bin) — issue #374. Confirmation is rendered by TicketDetail.
  // Errors are surfaced via toast here; do not rethrow — the caller invokes
  // this from an onClick handler that React doesn't await, so a rejection
  // would land as an unhandled promise rejection in the browser console.
  const handleDelete = async () => {
    if (!ticket) return;
    try {
      const response = await fetch(`/api/devops/tickets/${ticketId}`, {
        method: 'DELETE',
        headers: orgHeaders(),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to delete');
      }
      toast.success(`Deleted #${ticketId}`);
      refreshCounts();
      router.push('/tickets');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete');
    }
  };

  const handleUploadAttachment = async (file: File): Promise<Attachment> => {
    const formData = new FormData();
    formData.append('file', file);

    const response = await fetch(`/api/devops/tickets/${ticketId}/attachments`, {
      method: 'POST',
      headers: orgHeaders(),
      body: formData,
    });

    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error || 'Failed to upload attachment');
    }

    const data = await response.json();
    return data.attachment;
  };

  if (status === 'loading' || loading) {
    return (
      <MainLayout>
        <div className="flex h-full items-center justify-center">
          <LoadingSpinner size="lg" />
        </div>
      </MainLayout>
    );
  }

  if (!session || !ticket) {
    return null;
  }

  return (
    <MainLayout>
      <TicketDetail
        key={ticketId}
        ticket={ticket}
        comments={comments}
        history={history}
        historyLoading={historyLoading}
        onAddComment={handleAddComment}
        onStateChange={handleStateChange}
        onAssigneeChange={handleAssigneeChange}
        onPriorityChange={handlePriorityChange}
        onTypeChange={handleTypeChange}
        onTagsChange={handleTagsChange}
        onDescriptionChange={handleDescriptionChange}
        onTitleChange={handleTitleChange}
        onResolutionChange={handleResolutionChange}
        onMitigationChange={handleMitigationChange}
        onRequiredFieldsSave={ticket.source === 'github' ? undefined : handleRequiredFieldsSave}
        onEffortChange={handleEffortChange}
        onApprovalChange={handleApprovalChange}
        onUploadAttachment={handleUploadAttachment}
        onRefreshTicket={fetchTicket}
        onDelete={handleDelete}
      />
    </MainLayout>
  );
}
