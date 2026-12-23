import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { AzureDevOpsService } from '@/lib/devops';
import { getGitHubTickets, gitHubTicketLabel, isGitHubSupportTicket } from '@/lib/github-issues';
import { gitHubAvailable, gitHubSourceFor } from '@/lib/github-source';
import { gitHubPeopleFor } from '@/lib/github-people';
import { filterTicketsByView } from '@/lib/ticket-views';
import { uniqueNames } from '@/lib/unique-names';

/**
 * GitHub issues as tickets, for the same views as /api/devops/tickets (#447).
 *
 * The issues are read with the server's token, so access is decided here: a
 * user only gets issues mapped to DevOps projects they can see in the selected
 * organization.
 *
 * Only issues labelled `ticket` are returned (#568), matching the `ticket`
 * tag DevOps work items need to appear here. `GITHUB_TICKET_LABEL` changes
 * which label that is.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getServerSessionWithToken();

    if (!session?.accessToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!gitHubAvailable()) {
      return NextResponse.json({
        configured: false,
        tickets: [],
        total: 0,
        failedRepos: [],
        truncatedRepos: [],
      });
    }

    const organization = request.headers.get('x-devops-org');
    if (!organization) {
      return NextResponse.json({ error: 'No organization specified' }, { status: 400 });
    }

    const hasAccess = await validateOrganizationAccess(session.accessToken, organization);
    if (!hasAccess) {
      return NextResponse.json(
        { error: 'Access denied to the specified organization' },
        { status: 403 }
      );
    }

    const devopsService = new AzureDevOpsService(session.accessToken, organization);
    const projects = await devopsService.getProjects();
    // Server mapping and/or each project's connected GitHub App installation
    const config = await gitHubSourceFor(organization, projects, session.accessToken);
    if (!config) {
      return NextResponse.json({
        configured: false,
        tickets: [],
        total: 0,
        failedRepos: [],
        truncatedRepos: [],
      });
    }
    // Show mapped and linked GitHub accounts as their DevOps user
    const { devOpsUsers, linkedAccounts } = await gitHubPeopleFor(
      organization,
      config,
      () => devopsService.getOrganizationUsers(),
      session.tenantId
    );
    const view = request.nextUrl.searchParams.get('view') || 'all-unsolved';
    // Closed issues are normally read only for the recent window, which keeps
    // every view quick. The Closed tickets view lists them however old, so it
    // alone reads the whole history (#705).
    const closedWindow = view === 'closed' ? 'all' : 'recent';
    const {
      tickets,
      failedRepos: failedReads,
      truncatedRepos,
    } = await getGitHubTickets(
      projects,
      organization,
      config,
      devOpsUsers,
      linkedAccounts,
      closedWindow,
      new Date(),
      // Closed issues without the ticket label never reach this list, so they
      // are not read (#708).
      gitHubTicketLabel()
    );

    const failedRepos = uniqueNames([...config.failed, ...failedReads]);

    // Only support tickets reach the Tickets views (#568). The Kanban boards
    // read their issues through /api/devops/standup, which is left alone, so
    // development issues stay on the boards and off this list.
    const supportTickets = tickets.filter(isGitHubSupportTicket);

    // GitHub has no Removed state, and the shared filter returns everything for
    // a view it does not know.
    const filtered =
      view === 'removed' ? [] : filterTicketsByView(supportTickets, view, session.user?.email);

    return NextResponse.json({
      configured: true,
      tickets: filtered,
      total: filtered.length,
      failedRepos,
      // So the warning can say why an installation fails and what to do (#735)
      gitHubAppProblems: config.problems,
      // Lets the Tickets tab say "no issue carries the label" instead of
      // showing an empty list that looks like a failed connection (#607).
      ticketLabel: gitHubTicketLabel(),
      fetchedCount: tickets.length,
      labelledCount: supportTickets.length,
      // Organizations read only in part, so the page can say so (#621)
      truncatedRepos,
    });
  } catch (error) {
    console.error('Error fetching GitHub issues:', error);
    return NextResponse.json({ error: 'Failed to fetch GitHub issues' }, { status: 500 });
  }
}
