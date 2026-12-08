import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { AzureDevOpsService } from '@/lib/devops';
import {
  getInstallation,
  gitHubAppConfig,
  installationRepoDetails,
  installationSettingsUrl,
  manageableProjects,
  readProjectInstallation,
  verifyInstallationGrant,
  writeProjectInstallation,
  type GitHubAppConfig,
} from '@/lib/github-app';
import { planRepoChoice, repoProjects, type ProjectLink } from '@/lib/github-repo-settings';

/**
 * /api/github/repos - Settings → GitHub, for the organization in `x-devops-org`.
 *
 * GET: every GitHub App installation connected to a project the user can see,
 * each repository it may read, and the project that repository shows under.
 * PUT: change which repositories show, and where.
 *
 * Only installations already connected to a project the user can see are
 * listed or changed, so nobody reaches another organisation's installation
 * by its id. Each change is written with the user's own Azure DevOps token,
 * so DevOps refuses it unless they may edit every project it touches.
 */

type Context = { error: NextResponse } | { accessToken: string; org: string; user: string };

async function context(request: NextRequest): Promise<Context> {
  const session = await getServerSessionWithToken();
  if (!session?.accessToken || !session.user?.id) {
    return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }
  const org = request.headers.get('x-devops-org') || '';
  if (!org) {
    return { error: NextResponse.json({ error: 'No organization specified' }, { status: 400 }) };
  }
  if (!(await validateOrganizationAccess(session.accessToken, org))) {
    return {
      error: NextResponse.json(
        { error: 'Access denied to the specified organization' },
        { status: 403 }
      ),
    };
  }
  return { accessToken: session.accessToken, org, user: session.user.id };
}

/**
 * True when the user may see and change an installation's repositories: they
 * can edit a project already connected to it, or a fresh GitHub sign-in on
 * this page showed they own it (the grant). Merely seeing a connected project
 * is not enough: its unticked repositories are not theirs to show.
 */
function mayManage(
  installationId: number,
  links: ProjectLink[],
  manageable: Set<string>,
  grant: { installationIds: number[] } | null
): boolean {
  if (grant?.installationIds.includes(installationId)) return true;
  return links.some(
    (entry) => entry.link?.installationId === installationId && manageable.has(entry.projectId)
  );
}

/** Said when a grant was sent but is no longer valid. */
const SIGN_IN_EXPIRED = 'Your GitHub sign-in has expired. Click Connect GitHub account again.';

/** The projects the user can see, with their GitHub links, sorted by name. */
async function projectLinks(org: string, accessToken: string): Promise<ProjectLink[]> {
  const projects = await new AzureDevOpsService(accessToken, org).getProjects();
  const sorted = [...projects].sort((a, b) => a.name.localeCompare(b.name));
  const links = await Promise.all(
    sorted.map((project) => readProjectInstallation(org, project.id, accessToken).catch(() => null))
  );
  return sorted.map((project, index) => ({
    projectId: project.id,
    projectName: project.name,
    link: links[index],
  }));
}

async function installationView(
  config: GitHubAppConfig,
  installationId: number,
  links: ProjectLink[]
) {
  try {
    // Asked first: once the App is uninstalled, listing its repositories fails
    // too, and "removed on GitHub" is the message that helps
    const installation = await getInstallation(config, installationId);
    if (!installation) {
      return {
        id: installationId,
        removed: true,
        error: 'This installation was removed on GitHub.',
      };
    }
    const repos = await installationRepoDetails(config, installationId);
    const where = repoProjects(
      installationId,
      repos.map((repo) => repo.fullName),
      links
    );
    return {
      id: installationId,
      account: installation.account,
      accountType: installation.accountType,
      repositorySelection: installation.repositorySelection,
      settingsUrl: installationSettingsUrl(installation),
      repos: repos
        .map((repo) => ({ ...repo, projectId: where[repo.fullName.toLowerCase()] ?? null }))
        .sort((a, b) => a.fullName.localeCompare(b.fullName)),
    };
  } catch (error) {
    console.error(`[GitHub App] Could not read installation ${installationId}:`, error);
    return { id: installationId, error: 'GitHub could not be reached for this installation.' };
  }
}

export async function GET(request: NextRequest) {
  const ctx = await context(request);
  if ('error' in ctx) return ctx.error;

  const config = gitHubAppConfig();
  if (!config) return NextResponse.json({ app: false });

  try {
    const links = await projectLinks(ctx.org, ctx.accessToken);
    const manageable = await manageableProjects(
      ctx.org,
      links.map((entry) => entry.projectId),
      ctx.accessToken
    );
    // Organisations the user just showed GitHub they own, from this page
    const grantParam = request.nextUrl.searchParams.get('grant');
    const grant = verifyInstallationGrant(grantParam, ctx);
    // Connected installations, only where the user may manage them
    const ids = [
      ...new Set(links.flatMap((entry) => (entry.link ? [entry.link.installationId] : []))),
    ].filter((id) => mayManage(id, links, manageable, grant));
    const pending = (grant?.installationIds ?? []).filter((id) => !ids.includes(id));
    const installations = await Promise.all(
      [...ids, ...pending].map(async (id) => ({
        ...(await installationView(config, id, links)),
        ...(pending.includes(id) ? { pending: true } : {}),
      }))
    );

    // The signed-in user's GitHub account and organisations, from the same
    // sign-in, each with the App's installation when it has one
    const byAccount = new Map(
      installations
        .filter((installation) => installation.account)
        .map((installation) => [String(installation.account).toLowerCase(), installation.id])
    );
    const accounts = (grant?.accounts ?? []).map((account) => ({
      ...account,
      installationId: account.installationId ?? byAccount.get(account.login.toLowerCase()),
    }));

    return NextResponse.json({
      app: true,
      github: grant ? { login: grant.login ?? '' } : null,
      // A sign-in was sent but has expired: the page asks for a new one
      ...(grantParam && !grant ? { signInExpired: true } : {}),
      accounts,
      installations,
      projects: links.map((entry) => ({
        id: entry.projectId,
        name: entry.projectName,
        canManage: manageable.has(entry.projectId),
        installationId: entry.link?.installationId ?? null,
      })),
    });
  } catch (error) {
    console.error('[GitHub App] Could not load the repository settings:', error);
    return NextResponse.json({ error: 'Could not load the GitHub settings' }, { status: 502 });
  }
}

/**
 * DELETE ?installationId=<id>: forget an installation in this organization,
 * e.g. after it was uninstalled on GitHub. Every link to it on a project the
 * user can see is removed; Azure DevOps checks they may edit each one.
 */
export async function DELETE(request: NextRequest) {
  const ctx = await context(request);
  if ('error' in ctx) return ctx.error;

  const installationId = Number(request.nextUrl.searchParams.get('installationId'));
  if (!Number.isInteger(installationId) || installationId <= 0) {
    return NextResponse.json({ error: 'Expected installationId' }, { status: 400 });
  }

  try {
    const links = await projectLinks(ctx.org, ctx.accessToken);
    const linked = links.filter((entry) => entry.link?.installationId === installationId);
    if (linked.length === 0) {
      return NextResponse.json(
        { error: 'You need permission to edit a project connected to this GitHub organisation' },
        { status: 404 }
      );
    }

    // Check every project first, so a refusal changes nothing rather than half
    const manageable = await manageableProjects(
      ctx.org,
      linked.map((entry) => entry.projectId),
      ctx.accessToken
    );
    const refused = linked.filter((entry) => !manageable.has(entry.projectId));
    if (refused.length > 0) {
      return NextResponse.json(
        {
          error: `You need permission to edit ${refused.map((entry) => entry.projectName).join(', ')} in Azure DevOps`,
        },
        { status: 403 }
      );
    }

    for (const entry of linked) {
      await writeProjectInstallation(ctx.org, entry.projectId, ctx.accessToken, null);
    }
    return NextResponse.json({ success: true, changed: linked.length });
  } catch (error) {
    console.error('[GitHub App] Could not remove the installation:', error);
    return NextResponse.json(
      { error: 'Could not remove it. Some projects may still be connected; reload to check.' },
      { status: 502 }
    );
  }
}

export async function PUT(request: NextRequest) {
  const ctx = await context(request);
  if ('error' in ctx) return ctx.error;

  const config = gitHubAppConfig();
  if (!config) {
    return NextResponse.json({ error: 'The GitHub App is not set up' }, { status: 404 });
  }

  const body = (await request.json().catch(() => null)) as {
    installationId?: unknown;
    assignments?: unknown;
    grant?: unknown;
  } | null;
  const installationId = Number(body?.installationId);
  const assignments = body?.assignments;
  if (
    !Number.isInteger(installationId) ||
    installationId <= 0 ||
    !assignments ||
    typeof assignments !== 'object' ||
    Array.isArray(assignments) ||
    !Object.values(assignments).every((value) => value === null || typeof value === 'string')
  ) {
    return NextResponse.json({ error: 'Expected installationId and assignments' }, { status: 400 });
  }

  try {
    const links = await projectLinks(ctx.org, ctx.accessToken);
    // The user must edit a project already connected to it, or have just
    // shown GitHub they own it, from this page (the grant proves it)
    const sentGrant = typeof body?.grant === 'string' ? body.grant : null;
    const grant = verifyInstallationGrant(sentGrant, ctx);
    const linkedProjects = await manageableProjects(
      ctx.org,
      links
        .filter((entry) => entry.link?.installationId === installationId)
        .map((entry) => entry.projectId),
      ctx.accessToken
    );
    if (!mayManage(installationId, links, linkedProjects, grant)) {
      if (sentGrant && !grant) {
        return NextResponse.json({ error: SIGN_IN_EXPIRED }, { status: 401 });
      }
      return NextResponse.json(
        { error: 'You need permission to edit a project connected to this GitHub organisation' },
        { status: 404 }
      );
    }

    const [installation, repos] = await Promise.all([
      getInstallation(config, installationId),
      installationRepoDetails(config, installationId),
    ]);
    if (!installation) {
      return NextResponse.json(
        { error: 'This installation was removed on GitHub' },
        { status: 404 }
      );
    }

    const plan = planRepoChoice({
      installationId,
      account: installation.account,
      repos: repos.map((repo) => repo.fullName),
      links,
      assignments: assignments as Record<string, string | null>,
    });
    if (!plan.ok) return NextResponse.json({ error: plan.error }, { status: plan.status });

    // Check every project first, so a refusal changes nothing rather than half
    const manageable = await manageableProjects(
      ctx.org,
      plan.writes.map((write) => write.projectId),
      ctx.accessToken
    );
    const refused = plan.writes.filter((write) => !manageable.has(write.projectId));
    if (refused.length > 0) {
      const names = refused
        .map((write) => links.find((entry) => entry.projectId === write.projectId)?.projectName)
        .join(', ');
      return NextResponse.json(
        { error: `You need permission to edit ${names} in Azure DevOps` },
        { status: 403 }
      );
    }

    for (const write of plan.writes) {
      await writeProjectInstallation(ctx.org, write.projectId, ctx.accessToken, write.value);
    }
    return NextResponse.json({ success: true, changed: plan.writes.length });
  } catch (error) {
    console.error('[GitHub App] Could not save the repository settings:', error);
    const status = (error as { status?: number }).status;
    if (status === 401 || status === 403) {
      return NextResponse.json(
        { error: 'Azure DevOps refused the change. Some of it may not have been saved.' },
        { status: 403 }
      );
    }
    return NextResponse.json(
      { error: 'Could not save. Some of the change may not have been saved; reload to check.' },
      { status: 502 }
    );
  }
}
