import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import { AzureDevOpsService } from '@/lib/devops';
import {
  findInstallation,
  gitHubAppConfig,
  gitHubAppConfigs,
  gitHubAppDetails,
  installationRepoDetails,
  installationSettingsUrl,
  manageableProjects,
  readProjectInstallation,
  repoListDigest,
  verifyInstallationGrant,
  withProjectLinkLock,
  writeProjectInstallation,
  type ProjectInstallation,
} from '@/lib/github-app';
import { planRepoChoice, repoProjects, type ProjectLink } from '@/lib/github-repo-settings';

/**
 * /api/github/repos - Settings → GitHub, for the organization in `x-devops-org`.
 *
 * GET: the GitHub App installations the user may manage, each repository they
 * can read, and the project each repository shows under.
 * PUT: change which repositories show, and where.
 * DELETE: disconnect an installation from every project.
 *
 * A user may manage an installation when they can edit a project already
 * connected to it, or a fresh GitHub sign-in showed they administer it (the
 * grant). Each change is written with the user's own Azure DevOps token, so
 * DevOps refuses it unless they may edit every project it touches.
 */

type Context = { error: NextResponse } | { accessToken: string; org: string; user: string };

/** The settings are the user's own: no browser or proxy may keep a copy. */
const NO_STORE = { 'Cache-Control': 'no-store' };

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

/** An installation id from a JSON body: a positive whole number, nothing else. */
function bodyId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** An installation id from the query string: plain decimal digits only. */
function queryId(value: string | null): number | null {
  if (!value || !/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const id = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * True when the user may see and change an installation's repositories: they
 * can edit a project already connected to it, or a fresh GitHub sign-in on
 * this page showed they administer it (the grant). Merely seeing a connected
 * project is not enough: its unticked repositories are not theirs to show.
 */
function mayManage(
  installationId: number,
  links: ProjectLink[],
  manageable: Set<string>,
  grant: { installationIds: number[] } | null
): boolean {
  return (
    viaProject(installationId, links, manageable) ||
    Boolean(grant?.installationIds.includes(installationId))
  );
}

/** True when the user edits a project already connected to the installation. */
function viaProject(installationId: number, links: ProjectLink[], manageable: Set<string>) {
  return links.some(
    (entry) => entry.link?.installationId === installationId && manageable.has(entry.projectId)
  );
}

/**
 * True when a grant still covers the installation's repositories: the App
 * reads the same ones it did when the user signed in. A repository added since
 * was not part of the check that the user administers them all.
 */
function grantStillCovers(
  grant: { repoDigests?: Record<string, string> } | null,
  installationId: number,
  repoIds: number[]
): boolean {
  return grant?.repoDigests?.[String(installationId)] === repoListDigest(repoIds);
}

const ACCESS_CHANGED =
  "The app's repositories on GitHub changed since you signed in. Click Connect GitHub account again.";

const SIGN_IN_EXPIRED = 'Your GitHub sign-in has expired. Click Connect GitHub account again.';
const NOT_YOURS = 'You need permission to edit a project connected to this GitHub organisation';
const CHANGED = 'The GitHub connection changed while saving. Reload the page and try again.';

/** Thrown when a project's link is not what the change was planned against. */
class LinkChangedError extends Error {}

/**
 * How long after a save or disconnect starts it may still begin writing.
 *
 * One write takes at most two Azure DevOps calls of 15 seconds each, so
 * nothing is written later than about 70 seconds after the request started.
 * The GitHub page gives up after 90 seconds, so once it says it gave up, no
 * write from that request can land afterwards and undo a later save.
 */
const WRITE_BUDGET_MS = 40_000;

/** Thrown when a change runs out of time, or its caller has gone, before a write. */
class StoppedError extends Error {}

const STOPPED =
  'This took too long, so ZapDesk stopped before saving everything. Reload the page to see what was saved.';

/** Stop before the next write when the time is up or the browser gave up. */
function checkStillWanted(request: NextRequest, startedAt: number): void {
  if (request.signal.aborted || Date.now() - startedAt > WRITE_BUDGET_MS) {
    throw new StoppedError();
  }
}

/** The same installation and the same chosen repositories (order and case aside). */
function sameLink(a: ProjectInstallation | null, b: ProjectInstallation | null): boolean {
  if ((a?.installationId ?? null) !== (b?.installationId ?? null)) return false;
  const list = (link: ProjectInstallation | null) =>
    link?.repos
      ? link.repos
          .map((repo) => repo.toLowerCase())
          .sort()
          .join('\n')
      : null;
  return list(a) === list(b);
}

/**
 * The projects the user can see, with their GitHub links, sorted by name (the
 * order the issue list uses for a repository two projects claim).
 *
 * `strict` is for changes: a link that could not be read stops the change,
 * since treating it as "not connected" could overwrite or skip it. A page
 * view shows it as not connected instead.
 */
async function projectLinks(
  org: string,
  accessToken: string,
  strict: boolean
): Promise<ProjectLink[]> {
  const projects = await new AzureDevOpsService(accessToken, org).getProjects();
  const sorted = [...projects].sort((a, b) => a.name.localeCompare(b.name));
  const links = await Promise.all(
    sorted.map((project) => {
      // A change is planned against what Azure DevOps holds now, not a copy
      // cached by this server, which another server may have made out of date
      const read = readProjectInstallation(org, project.id, accessToken, { fresh: strict });
      return strict ? read : read.catch(() => null);
    })
  );
  return sorted.map((project, index) => ({
    projectId: project.id,
    projectName: project.name,
    link: links[index],
  }));
}

/**
 * Write a project's link, but only if it is still the one the change was
 * planned against. Azure DevOps has no conditional write for project
 * properties, so this reads it fresh first; a change made in between is
 * reported rather than overwritten.
 */
async function writeChecked(
  org: string,
  projectId: string,
  accessToken: string,
  expected: ProjectInstallation | null,
  value: ProjectInstallation | null,
  /** Checked again right before the write: the fresh read can take a while. */
  stillWanted: () => void
): Promise<void> {
  // Queued behind any other change to this link on this server (#743), so two
  // saves cannot both pass the check below and then overwrite each other
  await withProjectLinkLock(org, projectId, async () => {
    const current = await readProjectInstallation(org, projectId, accessToken, { fresh: true });
    if (!sameLink(current, expected)) throw new LinkChangedError();
    stillWanted();
    await writeProjectInstallation(org, projectId, accessToken, value);
  });
}

async function installationView(
  installationId: number,
  links: ProjectLink[],
  /** Shown only through a grant: it must still cover these repositories. */
  grant: { repoDigests?: Record<string, string> } | null = null
) {
  try {
    // Asked first: once the App is uninstalled, listing its repositories fails
    // too, and "removed on GitHub" is the message that helps. It is read
    // through whichever of the server's Apps it belongs to.
    const found = await findInstallation(installationId);
    if (!found) {
      return {
        id: installationId,
        removed: true,
        error: 'This installation was removed on GitHub.',
      };
    }
    const { config, installation } = found;
    const { repos, complete } = await installationRepoDetails(config, installationId);
    if (
      grant &&
      !grantStillCovers(
        grant,
        installationId,
        repos.map((repo) => repo.id)
      )
    ) {
      return { id: installationId, error: ACCESS_CHANGED };
    }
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
      appId: config.appId,
      settingsUrl: installationSettingsUrl(installation),
      // False past 1,000 repositories: the list is cut short, and saving is refused
      complete,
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

  if (!gitHubAppConfig()) return NextResponse.json({ app: false }, { headers: NO_STORE });

  try {
    const links = await projectLinks(ctx.org, ctx.accessToken, false);
    const manageable = await manageableProjects(
      ctx.org,
      links.map((entry) => entry.projectId),
      ctx.accessToken
    );
    // Organisations a fresh GitHub sign-in on this page showed the user administers
    const grantParam = request.nextUrl.searchParams.get('grant');
    const grant = verifyInstallationGrant(grantParam, ctx);
    // Connected installations, only where the user may manage them
    const ids = [
      ...new Set(links.flatMap((entry) => (entry.link ? [entry.link.installationId] : []))),
    ].filter((id) => mayManage(id, links, manageable, grant));
    const pending = (grant?.installationIds ?? []).filter((id) => !ids.includes(id));
    // The Apps' names are read alongside the installations, not after them
    const appsRead = gitHubAppConfigs().length > 1 ? gitHubAppDetails() : Promise.resolve([]);
    const installations = await Promise.all(
      [...ids, ...pending].map(async (id) => ({
        // Reached only through the grant: its repositories must not have changed
        ...(await installationView(id, links, viaProject(id, links, manageable) ? null : grant)),
        ...(pending.includes(id) ? { pending: true } : {}),
      }))
    );

    return NextResponse.json(
      {
        app: true,
        github: grant ? { login: grant.login ?? '' } : null,
        // A sign-in was sent but has expired: the page asks for a new one
        ...(grantParam && !grant ? { signInExpired: true } : {}),
        accounts: grant?.accounts ?? [],
        // With more than one App, the page asks which to go to GitHub through
        apps: await appsRead,
        installations,
        projects: links.map((entry) => ({
          id: entry.projectId,
          name: entry.projectName,
          canManage: manageable.has(entry.projectId),
          installationId: entry.link?.installationId ?? null,
        })),
      },
      { headers: NO_STORE }
    );
  } catch (error) {
    console.error('[GitHub App] Could not load the repository settings:', error);
    return NextResponse.json(
      { error: 'Could not load the GitHub settings' },
      { status: 502, headers: NO_STORE }
    );
  }
}

/**
 * DELETE ?installationId=<id>: forget an installation in this organization,
 * e.g. after it was uninstalled on GitHub. Every link to it on a project the
 * user can see is removed; Azure DevOps checks they may edit each one.
 */
export async function DELETE(request: NextRequest) {
  const startedAt = Date.now();
  const ctx = await context(request);
  if ('error' in ctx) return ctx.error;

  const installationId = queryId(request.nextUrl.searchParams.get('installationId'));
  if (!installationId) {
    return NextResponse.json({ error: 'Expected installationId' }, { status: 400 });
  }

  try {
    const links = await projectLinks(ctx.org, ctx.accessToken, true);
    const linked = links.filter((entry) => entry.link?.installationId === installationId);
    if (linked.length === 0) {
      return NextResponse.json({ error: NOT_YOURS }, { status: 404 });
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
      const stillWanted = () => checkStillWanted(request, startedAt);
      stillWanted();
      await writeChecked(ctx.org, entry.projectId, ctx.accessToken, entry.link, null, stillWanted);
    }
    return NextResponse.json({ success: true, changed: linked.length });
  } catch (error) {
    if (error instanceof LinkChangedError) {
      return NextResponse.json({ error: CHANGED }, { status: 409 });
    }
    if (error instanceof StoppedError) {
      return NextResponse.json({ error: STOPPED }, { status: 503 });
    }
    console.error('[GitHub App] Could not remove the installation:', error);
    return NextResponse.json(
      { error: 'Could not remove it. Some projects may still be connected; reload to check.' },
      { status: 502 }
    );
  }
}

/** The fields a PUT body may have. */
const PUT_FIELDS = new Set(['installationId', 'assignments', 'grant']);

export async function PUT(request: NextRequest) {
  const startedAt = Date.now();
  const ctx = await context(request);
  if ('error' in ctx) return ctx.error;

  if (!gitHubAppConfig()) {
    return NextResponse.json({ error: 'The GitHub App is not set up' }, { status: 404 });
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const installationId = bodyId(body?.installationId);
  const assignments = body?.assignments;
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !Object.keys(body).every((key) => PUT_FIELDS.has(key)) ||
    !installationId ||
    !assignments ||
    typeof assignments !== 'object' ||
    Array.isArray(assignments) ||
    !Object.values(assignments).every((value) => value === null || typeof value === 'string') ||
    (body.grant !== undefined && typeof body.grant !== 'string')
  ) {
    return NextResponse.json({ error: 'Expected installationId and assignments' }, { status: 400 });
  }

  try {
    const links = await projectLinks(ctx.org, ctx.accessToken, true);
    // The user must edit a project already connected to it, or have just
    // shown GitHub they administer it, from this page (the grant proves it)
    const sentGrant = typeof body.grant === 'string' ? body.grant : null;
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
      return NextResponse.json({ error: NOT_YOURS }, { status: 404 });
    }

    // Asked first, so an uninstalled App says so rather than failing the list
    const found = await findInstallation(installationId);
    if (!found) {
      return NextResponse.json(
        { error: 'This installation was removed on GitHub' },
        { status: 404 }
      );
    }
    const { installation } = found;
    const { repos, complete } = await installationRepoDetails(found.config, installationId);
    // Reached only through the grant: the App must read the same repositories
    // it did when the user showed they administer them all
    if (
      !viaProject(installationId, links, linkedProjects) &&
      !grantStillCovers(
        grant,
        installationId,
        repos.map((repo) => repo.id)
      )
    ) {
      return NextResponse.json({ error: ACCESS_CHANGED }, { status: 401 });
    }
    if (!complete) {
      // Repositories past the read would look unticked and lose their project
      return NextResponse.json(
        {
          error:
            'This GitHub organisation gives the app more than 1,000 repositories, more than ZapDesk can list. Choose fewer repositories for the app on GitHub.',
        },
        { status: 409 }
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

    const stillWanted = () => checkStillWanted(request, startedAt);
    for (const write of plan.writes) {
      stillWanted();
      const before = links.find((entry) => entry.projectId === write.projectId)?.link ?? null;
      await writeChecked(
        ctx.org,
        write.projectId,
        ctx.accessToken,
        before,
        write.value,
        stillWanted
      );
    }
    return NextResponse.json({ success: true, changed: plan.writes.length });
  } catch (error) {
    if (error instanceof LinkChangedError) {
      return NextResponse.json({ error: CHANGED }, { status: 409 });
    }
    if (error instanceof StoppedError) {
      return NextResponse.json({ error: STOPPED }, { status: 503 });
    }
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
