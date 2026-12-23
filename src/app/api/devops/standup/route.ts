import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { AzureDevOpsService } from '@/lib/devops';
import { normalizeStateName } from '@/lib/kanban-columns';
import { fetchStateMetadata } from '@/lib/state-discovery';
import { createHash } from 'node:crypto';
import { getGitHubTickets } from '@/lib/github-issues';
import { gitHubAvailable, gitHubSourceFor, type GitHubSource } from '@/lib/github-source';
import { gitHubPeopleFor } from '@/lib/github-people';
import { addGitHubTicketsToStandup, boardGitHubTickets } from '@/lib/github-kanban';
import { closedWindowEndDay, closedWindowStartDay, parseClosedWindow } from '@/lib/closed-window';
import { uniqueNames } from '@/lib/unique-names';
import type {
  StandupData,
  StandupWorkItem,
  StandupColumn,
  DevOpsWorkItem,
  TicketPriority,
} from '@/types';
import { isInIteration } from '@/lib/iteration-path';

function mapPriority(priority?: number): TicketPriority | undefined {
  if (!priority) return undefined;
  if (priority === 1) return 'Urgent';
  if (priority === 2) return 'High';
  if (priority === 3) return 'Normal';
  return 'Low';
}

function mapWorkItemToStandupItem(
  wi: DevOpsWorkItem,
  organization: string,
  stateCategories: Record<string, string>
): StandupWorkItem {
  const fields = wi.fields;
  const assignedTo = fields['System.AssignedTo'];
  const remainingWork = fields['Microsoft.VSTS.Scheduling.RemainingWork'] as number | undefined;
  return {
    id: wi.id,
    title: fields['System.Title'],
    state: fields['System.State'],
    stateCategory: stateCategories[fields['System.State']] || 'Proposed',
    workItemType: fields['System.WorkItemType'],
    assignee: assignedTo
      ? {
          id: assignedTo.id,
          displayName: assignedTo.displayName,
          email: assignedTo.uniqueName,
          avatarUrl: assignedTo.imageUrl,
        }
      : undefined,
    priority: mapPriority(fields['Microsoft.VSTS.Common.Priority']),
    updatedAt: fields['System.ChangedDate'],
    createdAt: fields['System.CreatedDate'],
    project: fields['System.TeamProject'],
    devOpsUrl: `https://dev.azure.com/${organization}/${encodeURIComponent(fields['System.TeamProject'])}/_workitems/edit/${wi.id}`,
    tags:
      fields['System.Tags']
        ?.split(';')
        .map((t: string) => t.trim())
        .filter(Boolean) || [],
    iterationPath: (fields['System.IterationPath'] as string) || undefined,
    remainingWork: typeof remainingWork === 'number' ? remainingWork : undefined,
  };
}

/**
 * Who a cached state picture belongs to.
 *
 * Discovery builds its answer from the projects this token can see, so the
 * answer is the caller's and must not be handed to another caller (#608
 * review). A project here is a customer, so its name is the thing least safe
 * to leak to someone without access to it.
 *
 * The address is stable across token refreshes, which is what keeps the cache
 * useful. Without one, the token is hashed instead: that costs cache hits on
 * every refresh, but it never shares an entry between two people, and no token
 * material is kept in the key.
 */
function viewerKey(session: {
  user?: { email?: string | null } | null;
  accessToken?: string;
}): string {
  const email = session.user?.email;
  if (email) return email;
  // No address and no token should not happen on an authenticated route; a
  // distinct constant is still safer than a shared one.
  if (!session.accessToken) return 'anonymous:no-identity';
  return `token:${createHash('sha256').update(session.accessToken).digest('hex').slice(0, 32)}`;
}

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSessionWithToken();
    if (!session?.accessToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const organization = request.headers.get('x-devops-org');
    if (!organization) {
      return NextResponse.json({ error: 'No organization specified' }, { status: 400 });
    }

    const hasAccess = await validateOrganizationAccess(session.accessToken, organization);
    if (!hasAccess) {
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const dateParam = searchParams.get('date');
    const currentSprintOnly = searchParams.get('currentSprintOnly') === 'true';
    // Work nobody owns is off the board unless asked for (#581, #530). Opt-in
    // rather than opt-out, so a caller that says nothing gets the fast board.
    const includeUnassigned = searchParams.get('includeUnassigned') === 'true';
    // How far back the closed columns reach (#6713). Bounded unless the board
    // asked for the whole history, so a caller that says nothing gets the
    // quick board -- the same rule as includeUnassigned above.
    const closedWindow = parseClosedWindow(searchParams.get('closed'));
    // Which sources the header toggle asked for (#447). Anything else is "both".
    const sources = searchParams.get('sources');
    const includeDevOps = sources !== 'github';
    const includeGitHub = sources !== 'devops';
    const targetDate = dateParam ? new Date(dateParam + 'T12:00:00Z') : new Date();

    // Step 1: Fetch state categories dynamically from DevOps (cached + deduped)
    const devopsService = new AzureDevOpsService(session.accessToken, organization);
    const {
      categories: stateCategories,
      statesByProjectType,
      categoriesByProjectType,
      discoveryComplete,
    } = await fetchStateMetadata(
      devopsService,
      session.accessToken,
      organization,
      viewerKey(session)
    );

    if (Object.keys(stateCategories).length === 0) {
      return NextResponse.json({ error: 'Failed to fetch state categories' }, { status: 500 });
    }

    // Step 2: Fetch work items using dynamic state lists
    const { items } = includeDevOps
      ? await devopsService.getStandupData(
          targetDate,
          stateCategories,
          categoriesByProjectType,
          discoveryComplete,
          includeUnassigned,
          closedWindow
        )
      : { items: [] as DevOpsWorkItem[] };

    // Step 2b: If currentSprintOnly, fetch current iterations and filter
    let currentIterations: Map<string, string> | null = null;
    if (currentSprintOnly) {
      currentIterations = await devopsService.getCurrentIterations();
    }

    function isInCurrentSprint(wi: DevOpsWorkItem): boolean {
      if (!currentIterations) return true;
      const project = wi.fields['System.TeamProject'];
      const iterationPath = wi.fields['System.IterationPath'] as string | undefined;
      const currentIteration = currentIterations.get(project);
      // If we can't determine the iteration, don't filter the item out
      if (!currentIteration || !iterationPath) return true;
      return isInIteration(iterationPath, currentIteration);
    }

    const filteredItems = items.filter(isInCurrentSprint);

    // Step 3: Define the 6 display columns and map DevOps states to them
    // Items in states not matching a column are bucketed by their category.
    const displayColumns: { name: string; category: string }[] = [
      { name: 'New', category: 'Proposed' },
      { name: 'To Do', category: 'Proposed' },
      { name: 'Active', category: 'InProgress' },
      { name: 'Blocked', category: 'InProgress' },
      { name: 'Resolved', category: 'Resolved' },
      { name: 'Closed', category: 'Completed' },
    ];

    // Match column names tolerantly. The state is spelled "Todo" in the KnowAll
    // process while the column is labelled "To Do", and a byte-exact comparison
    // sent every one of those items to the category fallback — i.e. into "New",
    // leaving the "To Do" column permanently empty (#395).
    const displayColumnByNormalized = new Map(
      displayColumns.map((c) => [normalizeStateName(c.name), c.name])
    );

    // Map non-display states to the fallback column for their category.
    // 'Removed' is omitted because getStandupData filters those out before
    // we get here (issue #277).
    const categoryFallback: Record<string, string> = {
      Proposed: 'New',
      InProgress: 'Active',
      Resolved: 'Resolved',
      Completed: 'Closed',
    };

    // Resolve any DevOps state to one of the 6 display columns
    function resolveColumn(state: string): string {
      const matched = displayColumnByNormalized.get(normalizeStateName(state));
      if (matched) return matched;
      const category = stateCategories[state] || 'Proposed';
      return categoryFallback[category] || 'New';
    }

    // Step 4: Group work items by project and display column
    const projectMap = new Map<string, Map<string, StandupWorkItem[]>>();

    const ensureProject = (name: string): Map<string, StandupWorkItem[]> => {
      if (!projectMap.has(name)) {
        const colMap = new Map<string, StandupWorkItem[]>();
        for (const col of displayColumns) {
          colMap.set(col.name, []);
        }
        projectMap.set(name, colMap);
      }
      return projectMap.get(name)!;
    };

    // Place items into their resolved column
    for (const wi of filteredItems) {
      const colMap = ensureProject(wi.fields['System.TeamProject']);
      const column = resolveColumn(wi.fields['System.State']);
      colMap.get(column)!.push(mapWorkItemToStandupItem(wi, organization, stateCategories));
    }

    // Build project data sorted alphabetically
    const devOpsProjects = Array.from(projectMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([projectName, colMap]) => ({
        projectName,
        columns: displayColumns.map(
          (col): StandupColumn => ({
            name: col.name,
            category: col.category,
            items: colMap.get(col.name) || [],
          })
        ),
      }));

    // Step 5: Add GitHub issues as read-only cards, each on the board of the
    // project its repository is mapped to (#447). They have no iteration, so
    // the sprint filter leaves them in, as it does a DevOps item whose sprint
    // cannot be determined. GitHub being unreachable must not take the DevOps
    // board down with it.
    let projects = devOpsProjects;
    let failedGitHubRepos: string[] = [];
    let truncatedGitHubRepos: string[] = [];
    let gitHubAppProblems: GitHubSource['problems'] = [];
    if (includeGitHub && gitHubAvailable()) {
      let gitHubConfig: GitHubSource | null = null;
      try {
        const visibleProjects = await devopsService.getProjects();
        gitHubConfig = await gitHubSourceFor(organization, visibleProjects, session.accessToken);
        if (!gitHubConfig) throw new Error('GitHub is not configured');
        // Mapped and linked GitHub accounts take their DevOps name, so grouping
        // by person puts a person's issues with their DevOps work.
        const { devOpsUsers, linkedAccounts } = await gitHubPeopleFor(
          organization,
          gitHubConfig,
          () => devopsService.getOrganizationUsers(),
          session.tenantId
        );
        const gitHub = await getGitHubTickets(
          visibleProjects,
          organization,
          gitHubConfig,
          devOpsUsers,
          linkedAccounts,
          closedWindow,
          // The same day the DevOps half is bounded by, so a historical
          // board reads its own window rather than one counted back from now.
          targetDate
        );
        // The same rules as the DevOps side, so the two sources agree: an
        // unowned issue is left off the board unless asked for, and a closed
        // one only shows inside the board's closed window (#6713).
        const boardTickets = boardGitHubTickets(
          gitHub.tickets,
          includeUnassigned,
          closedWindowStartDay(closedWindow, targetDate),
          // Bounded above as well, and for 'all' too, so a board asked for an
          // earlier date cannot show a GitHub issue closed after it while the
          // DevOps half of the same column excludes one (#603 review).
          closedWindowEndDay(targetDate)
        );
        projects = addGitHubTicketsToStandup(devOpsProjects, displayColumns, boardTickets);
        failedGitHubRepos = uniqueNames([...gitHubConfig.failed, ...gitHub.failedRepos]);
        truncatedGitHubRepos = gitHub.truncatedRepos;
        gitHubAppProblems = gitHubConfig.problems;
      } catch (error) {
        console.error('Error adding GitHub issues to the standup board:', error);
        failedGitHubRepos = gitHubConfig
          ? uniqueNames(Object.values(gitHubConfig.projectRepos).flat())
          : ['GitHub'];
      }
    }

    // Build summary counts per column
    const columnCounts: Record<string, number> = {};
    for (const col of displayColumns) {
      columnCounts[col.name] = projects.reduce(
        (sum, p) => sum + (p.columns.find((c) => c.name === col.name)?.items.length || 0),
        0
      );
    }

    const response: StandupData = {
      date: targetDate.toISOString().split('T')[0],
      projects,
      columns: displayColumns,
      // Lets the board disable drop targets a card's type can't enter, instead
      // of letting DevOps reject the PATCH and snapping the card back (#391).
      allowedStatesByProjectType: statesByProjectType,
      // So a Task whose process closes it as "Done" can be dropped on Closed (#685).
      stateCategoriesByProjectType: categoriesByProjectType,
      ...(failedGitHubRepos.length > 0 ? { failedGitHubRepos } : {}),
      ...(truncatedGitHubRepos.length > 0 ? { truncatedGitHubRepos } : {}),
      ...(gitHubAppProblems.length > 0 ? { gitHubAppProblems } : {}),
      summary: {
        columnCounts,
        projectCount: projects.length,
      },
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('Error fetching standup data:', error);
    return NextResponse.json({ error: 'Failed to fetch standup data' }, { status: 500 });
  }
}
