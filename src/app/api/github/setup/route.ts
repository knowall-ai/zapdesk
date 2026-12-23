import { NextRequest, NextResponse } from 'next/server';
import { getServerSessionWithToken } from '@/lib/server-session';
import {
  getInstallation,
  gitHubAppConfig,
  readProjectInstallation,
  signInstallationGrant,
  userCanAccessInstallation,
  userGitHub,
  verifyConnectState,
  withProjectLinkLock,
  writeProjectInstallation,
} from '@/lib/github-app';
import { appBaseUrl } from '@/lib/install';

/**
 * GET /api/github/setup - Where GitHub sends the admin after they install the
 * ZapDesk GitHub App (#457). This is the App's callback URL, with "Request
 * user authorization (OAuth) during installation" on, so GitHub adds a code.
 *
 * Before the installation is linked to the project:
 * - the signed state must be ours, unexpired, and started by this user;
 * - the code must belong to a GitHub user who can reach the installation, so
 *   a pasted installation id of another company is useless;
 * - Azure DevOps must accept the write with the user's own token, so only
 *   someone who may edit the project can link it.
 */
/** An id from GitHub's redirect: plain decimal digits only. */
function decimalId(value: string): number | null {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const id = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) ? id : null;
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const session = await getServerSessionWithToken();
  if (!session?.accessToken || !session.user?.id) {
    return NextResponse.redirect(`${appBaseUrl()}/login`);
  }

  const state = verifyConnectState(params.get('state'));
  if (!state || state.user !== session.user.id) {
    // GitHub also comes here when an installation is changed on github.com,
    // without our state; there is nothing to link then.
    return NextResponse.redirect(`${appBaseUrl()}/projects?github=expired`);
  }

  // Back to where the admin started: Settings → GitHub, or the project page
  const back = (result: string) =>
    NextResponse.redirect(
      state.from === 'settings'
        ? `${appBaseUrl()}/setting?github=${result}#github`
        : `${appBaseUrl()}/projects/${encodeURIComponent(state.projectId)}?github=${result}`
    );

  // The App the admin went to GitHub through: the one the signed state names.
  // Only Settings → GitHub picks another App (see /api/github/connect): a
  // project page link skips its every-repository admin check.
  if (state.appId !== undefined && state.from !== 'settings') return back('failed');
  const config = gitHubAppConfig(state.appId);
  if (!config) return back('unavailable');

  // An org member without rights asked their GitHub admin to approve it
  if (params.get('setup_action') === 'request') return back('requested');

  // From Settings → GitHub, after signing in or installing. Nothing is saved yet:
  // the admin first ticks which repositories show, and under which projects.
  // They get a signed grant for the installations on organisations they own,
  // and the one they just installed, which the page sends back when it lists
  // and saves repositories.
  if (state.from === 'settings') {
    const code = params.get('code');
    if (!code) return back('failed');
    try {
      // After installing, GitHub adds the installation id; after signing in, none
      const rawInstalled = params.get('installation_id');
      const installed = rawInstalled === null ? null : decimalId(rawInstalled);
      if (rawInstalled !== null && !installed) return back('failed');

      const github = await userGitHub(config, code);
      if (!github) return back('failed');
      // Only installations whose every repository this user administers. That
      // includes the one just installed, when it is theirs: the id in the URL
      // proves nothing by itself.
      if (installed && !github.manageableInstallationIds.includes(installed)) {
        console.warn(
          `[GitHub App] ${session.user.id} tried to connect installation ${installed} they do not administer`
        );
        return back('forbidden');
      }
      const grant = signInstallationGrant({
        installationIds: github.manageableInstallationIds,
        repoDigests: github.repoDigests,
        login: github.login,
        accounts: github.accounts,
        org: state.org,
        user: session.user.id,
      });
      return NextResponse.redirect(
        `${appBaseUrl()}/setting?github=${installed ? 'connected' : 'signed-in'}&grant=${encodeURIComponent(grant)}#github`
      );
    } catch (error) {
      console.error('[GitHub App] Could not check the GitHub sign-in:', error);
      return back('failed');
    }
  }

  const installationId = Number(params.get('installation_id'));
  const code = params.get('code');
  if (!Number.isInteger(installationId) || installationId <= 0 || !code) return back('failed');

  try {
    if (!(await userCanAccessInstallation(config, code, installationId))) {
      console.warn(
        `[GitHub App] ${session.user.id} tried to link installation ${installationId} they cannot access`
      );
      return back('forbidden');
    }

    const installation = await getInstallation(config, installationId);
    if (!installation) return back('failed');

    // Connecting the same installation again keeps the repositories chosen
    // for this project on the GitHub page. If the link cannot be read, stop:
    // writing without it would turn a choice back into "every repository".
    // Queued behind any other change to this link on this server (#743), so a
    // save on the GitHub page cannot land between this read and the write
    const accessToken = session.accessToken;
    await withProjectLinkLock(state.org, state.projectId, async () => {
      const existing = await readProjectInstallation(state.org, state.projectId, accessToken, {
        fresh: true,
      });
      const repos = existing?.installationId === installationId ? existing.repos : undefined;

      await writeProjectInstallation(state.org, state.projectId, accessToken, {
        installationId,
        account: installation.account,
        ...(repos ? { repos } : {}),
      });
    });
    return back('connected');
  } catch (error) {
    console.error('[GitHub App] Could not connect the installation:', error);
    const status = (error as { status?: number }).status;
    return back(status === 401 || status === 403 ? 'forbidden' : 'failed');
  }
}
