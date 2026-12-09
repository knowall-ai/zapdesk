import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import { validateOrganizationAccess } from '@/lib/devops-auth';
import {
  authorizeUrl,
  canManageProject,
  gitHubAppConfig,
  installUrl,
  signConnectState,
} from '@/lib/github-app';
import { appBaseUrl } from '@/lib/install';

/**
 * GET /api/github/connect?org=<devops org>&project=<project id> - Start
 * connecting a DevOps project to GitHub (#457).
 *
 * `app=<App ID>` picks one of the server's GitHub Apps when it has more than
 * one: a private App can only be installed on the organisation that owns it.
 *
 * Only someone who may edit the project gets the link. The state names the
 * organization, project and user, and is signed, so the setup callback can
 * trust where the installation is meant to go.
 */
export async function GET(request: NextRequest) {
  const session = await getServerSessionWithToken();
  if (!session?.accessToken || !session.user?.id) {
    return NextResponse.redirect(`${appBaseUrl()}/login`);
  }

  const org = request.nextUrl.searchParams.get('org') || '';
  const projectId = request.nextUrl.searchParams.get('project') || '';
  // Started from Settings → GitHub rather than a project page
  const fromSettings = request.nextUrl.searchParams.get('from') === 'settings';
  const back = (reason: string) =>
    NextResponse.redirect(
      fromSettings
        ? `${appBaseUrl()}/setting?github=${reason}#github`
        : `${appBaseUrl()}/projects/${encodeURIComponent(projectId)}?github=${reason}`
    );

  // The App to use: the default one, or the one asked for, which must be set up
  const appParam = request.nextUrl.searchParams.get('app');
  // Only Settings → GitHub may pick another App: it checks the admin owns
  // every repository the App reads before anything is linked. A project
  // page links an installation outright, so it keeps to the default App.
  if (appParam !== null && !fromSettings) {
    return NextResponse.json(
      { error: 'Another app can only be chosen on the GitHub page' },
      { status: 400 }
    );
  }
  const config = gitHubAppConfig(appParam ?? undefined);
  if (!config) {
    if (appParam !== null && gitHubAppConfig()) {
      return NextResponse.json({ error: 'Unknown app' }, { status: 400 });
    }
    return back('unavailable');
  }
  // From Settings → GitHub the project comes later, per repository
  if (!org || (!projectId && !fromSettings)) {
    return NextResponse.json({ error: 'org and project are required' }, { status: 400 });
  }

  if (!(await validateOrganizationAccess(session.accessToken, org))) return back('forbidden');
  if (projectId && !(await canManageProject(org, projectId, session.accessToken))) {
    return back('forbidden');
  }

  const state = signConnectState({
    org,
    projectId,
    user: session.user.id,
    ...(fromSettings ? { from: 'settings' as const } : {}),
    ...(appParam !== null ? { appId: config.appId } : {}),
  });
  // "Connect my GitHub account": sign in only, to list the organisations that
  // already have the App. Otherwise install it on another organisation.
  const signIn = fromSettings && request.nextUrl.searchParams.get('action') === 'signin';
  // An organisation chosen in ZapDesk: GitHub goes straight to it. A target
  // that is not a plain positive number is refused, not ignored.
  const rawTarget = request.nextUrl.searchParams.get('target');
  let targetId: number | undefined;
  if (rawTarget !== null) {
    const parsed = /^[1-9][0-9]{0,15}$/.test(rawTarget) ? Number.parseInt(rawTarget, 10) : NaN;
    if (!Number.isSafeInteger(parsed)) {
      return NextResponse.json({ error: 'Invalid target' }, { status: 400 });
    }
    targetId = parsed;
  }
  return NextResponse.redirect(
    signIn ? authorizeUrl(config, state) : installUrl(config, state, targetId)
  );
}
