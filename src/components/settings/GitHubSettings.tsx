'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ExternalLink, Github, Loader2, Lock, RefreshCw, Search, Unplug, X } from 'lucide-react';

/**
 * Settings → GitHub, in three steps:
 * 1. Connect a GitHub account (sign in through the ZapDesk GitHub App).
 * 2. Choose one of its organisations: connect (install the App) or pick it.
 * 3. Tick which repositories show in ZapDesk, and under which project.
 *
 * Which repositories the App may read is GitHub's decision, made by an
 * organisation owner or repository admin; the page links there for that.
 */

interface RepoRow {
  fullName: string;
  private: boolean;
  archived: boolean;
  openItems: number;
  projectId: string | null;
}

interface InstallationView {
  id: number;
  account?: string;
  accountType?: string;
  repositorySelection?: string;
  settingsUrl?: string;
  repos?: RepoRow[];
  /** True when the App was uninstalled on GitHub. */
  removed?: boolean;
  /** Just installed from this page; nothing saved on a project yet. */
  pending?: boolean;
  error?: string;
}

interface ProjectView {
  id: string;
  name: string;
  canManage: boolean;
  installationId: number | null;
}

/** A GitHub organisation or account the signed-in user can use. */
interface AccountView {
  id: number;
  login: string;
  type: string;
  admin: boolean | null;
  installationId?: number;
  /** The ZapDesk app installed there, when the server has more than one. */
  appId?: string;
}

/** One of the server's GitHub Apps, listed when it has more than one. */
interface AppView {
  appId: string;
  name: string;
  /** The GitHub account that owns it: a private app installs only there. */
  owner: string;
}

interface Settings {
  app: boolean;
  /** The signed-in GitHub user, or null when not connected in this browser. */
  github?: { login: string } | null;
  /** The sign-in kept in this browser was sent but has expired. */
  signInExpired?: boolean;
  accounts?: AccountView[];
  /** Empty with a single app; otherwise every app, to choose which to use. */
  apps?: AppView[];
  installations?: InstallationView[];
  projects?: ProjectView[];
}

/** Outcomes of the GitHub install round trip, passed back as ?github=. */
const RESULT_MESSAGES: Record<string, { text: string; ok: boolean }> = {
  connected: {
    text: 'The app is installed. Click Choose repositories (or Change repositories) next to the organisation, tick the ones to show, then save.',
    ok: true,
  },
  'signed-in': {
    text: 'Your GitHub account is connected. Now choose an organisation in step 2.',
    ok: true,
  },
  requested: {
    text: 'Your GitHub organisation owner has been asked to approve the app. Install again once they have.',
    ok: true,
  },
  forbidden: {
    text: 'GitHub was not connected: you need to be able to edit the project in Azure DevOps, and to see the installation on GitHub.',
    ok: false,
  },
  expired: { text: 'That GitHub link has expired. Please start again.', ok: false },
  failed: { text: 'GitHub could not be connected. Please try again.', ok: false },
  unavailable: { text: 'The GitHub App is not set up on this ZapDesk.', ok: false },
};

/** Past this many repositories, a search box is shown. */
const SEARCH_FROM = 10;

/** How long to wait for the settings to load before showing an error. */
const LOAD_TIMEOUT_MS = 30_000;
/**
 * How long to wait for a save or disconnect, which writes to several projects.
 * Longer than the server's own limit (it starts no write after 40 seconds and
 * finishes the last one by about 70), so once the page gives up, nothing from
 * that request can still be saved and undo a later change.
 */
const SAVE_TIMEOUT_MS = 90_000;

/** Said when a save or disconnect got no answer in time: it may still finish. */
const UNSURE =
  'ZapDesk did not hear back in time, so part of the change may not have been saved. Reload the page to see what was saved before changing anything else.';

/**
 * True when the server failed partway (5xx). Azure DevOps may still have
 * saved some of the change, so the page waits for a reload, as after a timeout.
 */
function serverFailed(response: Response): boolean {
  return response.status >= 500;
}

/** True for a request that was given up on (timed out or cancelled), not one that failed. */
function gaveUp(error: unknown): boolean {
  return (
    error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

/**
 * The JSON body of a response, or {} when it is not JSON. A body that stops
 * arriving is not "not JSON": that is passed on, so it is not taken for success.
 */
async function readJson(response: Response): Promise<{ error?: string }> {
  try {
    return (await response.json()) as { error?: string };
  } catch (error) {
    if (gaveUp(error)) throw error;
    return {};
  }
}

const messageStyle = (ok: boolean) => ({
  backgroundColor: ok
    ? 'color-mix(in srgb, var(--color-success) 10%, transparent)'
    : 'rgba(239, 68, 68, 0.1)',
  color: ok ? 'var(--color-success)' : 'var(--priority-urgent)',
});

/** Where the GitHub sign-in is kept in this browser, so a reload does not lose it. */
const GRANT_KEY = 'zapdesk.github.grant';

/** One numbered step on the page. */
function Step({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="card p-4">
      <h3
        className="mb-2 flex items-center gap-2 font-medium"
        style={{ color: 'var(--text-primary)' }}
      >
        <span
          className="bg-brand text-brand-foreground flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold"
          aria-hidden
        >
          {number}
        </span>
        {title}
      </h3>
      {children}
    </div>
  );
}

/**
 * A link to GitHub: one button with a single ZapDesk app, or one per app when
 * the server has several. A private app installs only on the organisation
 * that owns it, so each button names its owner.
 */
function AppLinks({
  apps,
  href,
  appHref,
  label,
  primary = false,
}: {
  apps: AppView[];
  href: string;
  appHref: (href: string, appId?: string) => string;
  label: string;
  primary?: boolean;
}) {
  const style = `${primary ? 'btn-primary' : 'btn-secondary'} inline-flex items-center gap-2 text-sm`;
  if (apps.length <= 1) {
    return (
      <a href={href} className={style}>
        <Github size={primary ? 16 : 14} />
        {label}
      </a>
    );
  }
  return (
    <div>
      <p className="mb-2 text-xs" style={{ color: 'var(--text-muted)' }}>
        {label} with the ZapDesk app of your organisation:
      </p>
      <div className="flex flex-wrap gap-2">
        {apps.map((app) => (
          <a key={app.appId} href={appHref(href, app.appId)} className={style}>
            <Github size={primary ? 16 : 14} />
            {app.name}
            {app.owner && <span className="text-xs opacity-75">({app.owner})</span>}
          </a>
        ))}
      </div>
    </div>
  );
}

export default function GitHubSettings({ org }: { org: string }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [grant, setGrant] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  // A save, removal or disconnect got no answer in time and may still finish
  // on the server. Kept for the whole page, not one card, so nothing at all can
  // be changed until a reload shows what was saved.
  const [unsure, setUnsure] = useState(false);

  // The outcome of a GitHub round trip, then drop it from the address bar.
  // Signing in or installing returns a grant: proof of what this user can
  // reach on GitHub, kept in this browser for an hour.
  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get('github');
    const returned = url.searchParams.get('grant');
    if (returned) sessionStorage.setItem(GRANT_KEY, returned);
    const kept = returned ?? sessionStorage.getItem(GRANT_KEY);
    queueMicrotask(() => setGrant(kept));
    if (!outcome && !returned) return;
    url.searchParams.delete('github');
    url.searchParams.delete('grant');
    window.history.replaceState(null, '', url.toString());
    const message = outcome ? RESULT_MESSAGES[outcome] : undefined;
    if (message) queueMicrotask(() => setResult(message));
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Cancelled when the page moves on, and given up on if it never answers
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), LOAD_TIMEOUT_MS);
    (async () => {
      let loaded: Settings | null = null;
      let error: string | null = null;
      try {
        const query = grant ? `?grant=${encodeURIComponent(grant)}` : '';
        const response = await fetch(`/api/github/repos${query}`, {
          headers: { 'x-devops-org': org },
          signal: controller.signal,
        });
        if (response.ok) loaded = (await response.json()) as Settings;
        else error = 'Could not load the GitHub settings';
      } catch {
        error = 'Could not load the GitHub settings';
      } finally {
        clearTimeout(timeout);
      }
      if (cancelled) return;
      // An hour has passed since signing in to GitHub: forget it and say so
      if (loaded?.signInExpired) {
        sessionStorage.removeItem(GRANT_KEY);
        setGrant(null);
        setResult({
          text: 'Your GitHub sign-in has expired. Click Connect GitHub account again.',
          ok: false,
        });
      }
      setSettings(loaded);
      setLoadError(error);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [org, reloadKey, grant]);

  const reload = () => {
    setLoading(true);
    setReloadKey((key) => key + 1);
  };

  // ZapDesk keeps no GitHub token, so disconnecting only forgets the sign-in
  // in this browser. Repositories already saved keep showing.
  const disconnect = () => {
    sessionStorage.removeItem(GRANT_KEY);
    setGrant(null);
    setSelectedId(null);
    setLoading(true);
    setResult({
      text: 'Your GitHub account is disconnected from ZapDesk in this browser. Saved repositories keep showing.',
      ok: true,
    });
  };

  // Disconnect an organisation from ZapDesk: its issues stop showing on every
  // project. The app stays installed on GitHub until it is uninstalled there.
  const disconnectOrganisation = async (installationId: number, name: string) => {
    if (
      !window.confirm(`Disconnect ${name} from ZapDesk? Its issues stop showing on every project.`)
    ) {
      return;
    }
    try {
      const response = await fetch(
        `/api/github/repos?installationId=${encodeURIComponent(String(installationId))}`,
        {
          method: 'DELETE',
          headers: { 'x-devops-org': org },
          signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
        }
      );
      const data = await readJson(response);
      // A server error may have come after part of the change was saved
      if (serverFailed(response)) setUnsure(true);
      setResult(
        response.ok
          ? { text: `${name} is disconnected from ZapDesk.`, ok: true }
          : { text: data.error || 'Could not disconnect it', ok: false }
      );
      if (response.ok) {
        setSelectedId(null);
        reload();
      }
    } catch (failure) {
      if (gaveUp(failure)) setUnsure(true);
      setResult({ text: gaveUp(failure) ? UNSURE : 'Could not disconnect it', ok: false });
    }
  };

  const projects = useMemo(() => settings?.projects ?? [], [settings]);
  const installations = useMemo(() => settings?.installations ?? [], [settings]);
  const accounts = useMemo(() => settings?.accounts ?? [], [settings]);
  const connected = settings?.github ?? null;
  const canManage = projects.some((p) => p.canManage);
  const connectHref = `/api/github/connect?org=${encodeURIComponent(org)}&from=settings`;
  // With more than one ZapDesk app, every trip to GitHub says which app
  const apps = settings?.apps ?? [];
  const appHref = (href: string, appId?: string) =>
    appId ? `${href}&app=${encodeURIComponent(appId)}` : href;

  // Step 2's list: the signed-in user's organisations, then any organisation
  // already connected to ZapDesk that is not among them (someone else's)
  const rows = [
    ...accounts.map((account) => ({
      key: `a${account.id}`,
      accountId: account.id,
      login: account.login,
      type: account.type,
      installationId: account.installationId ?? null,
      appId: account.appId,
    })),
    ...installations
      .filter((i) => !accounts.some((a) => a.installationId === i.id))
      .map((i) => ({
        key: `i${i.id}`,
        accountId: null,
        login: i.account || `Installation ${i.id}`,
        type: i.accountType ?? 'Organization',
        installationId: i.id,
        appId: undefined,
      })),
  ];
  const selected = installations.find((i) => i.id === selectedId);

  return (
    <section id="github" className="mb-8">
      <div className="mb-4 flex items-center gap-2">
        <Github size={20} style={{ color: 'var(--text-muted)' }} />
        <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
          GitHub
        </h2>
      </div>
      <p className="mb-4 text-sm" style={{ color: 'var(--text-muted)' }}>
        Show issues from GitHub repositories in ZapDesk. Their issues appear on the Kanban board,
        and in Tickets when labelled <code>ticket</code>.
      </p>

      {result && (
        <div className="mb-4 rounded-md p-3 text-sm" style={messageStyle(result.ok)}>
          {result.text}
        </div>
      )}
      {unsure && (
        <div className="mb-4 rounded-md p-3 text-sm" style={messageStyle(false)}>
          {UNSURE}
          <button
            onClick={() => window.location.reload()}
            className="btn-secondary mt-2 flex items-center gap-2 text-sm"
          >
            <RefreshCw size={14} />
            Reload page
          </button>
        </div>
      )}
      {loadError && (
        <div className="mb-4 rounded-md p-3 text-sm" style={messageStyle(false)}>
          {loadError}
        </div>
      )}

      {loading ? (
        <Loader2 className="animate-spin" size={18} style={{ color: 'var(--text-muted)' }} />
      ) : settings && !settings.app ? (
        <div className="card p-4 text-sm" style={{ color: 'var(--text-secondary)' }}>
          The ZapDesk GitHub App is not set up on this server. See the GitHub App section of the
          setup guide.
        </div>
      ) : settings ? (
        <div className="space-y-4">
          <Step number={1} title="Connect your GitHub account">
            {connected ? (
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                  Connected as{' '}
                  <strong style={{ color: 'var(--text-primary)' }}>
                    {connected.login || 'your GitHub account'}
                  </strong>
                </span>
                <button
                  onClick={disconnect}
                  className="btn-secondary inline-flex items-center gap-2 text-sm"
                >
                  <Unplug size={14} />
                  Disconnect
                </button>
              </div>
            ) : canManage ? (
              <>
                <p className="mb-3 text-sm" style={{ color: 'var(--text-secondary)' }}>
                  {apps.length > 1
                    ? 'Sign in to GitHub through the ZapDesk app of your organisation, so ZapDesk can show the organisations that have it.'
                    : 'Sign in to GitHub so ZapDesk can show your organisations that have the ZapDesk app.'}
                </p>
                <AppLinks
                  apps={apps}
                  href={`${connectHref}&action=signin`}
                  appHref={appHref}
                  label="Connect GitHub account"
                  primary
                />
              </>
            ) : (
              <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                You need permission to edit a project in Azure DevOps to connect GitHub.
              </p>
            )}
          </Step>

          <Step number={2} title="Choose a GitHub organisation">
            {rows.length === 0 ? (
              <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                {connected
                  ? 'The ZapDesk app is not on any of your GitHub organisations yet. Click Connect a new organisation below.'
                  : 'Connect your GitHub account first.'}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr
                      className="text-left text-xs uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <th className="py-2 pr-2">Organisation</th>
                      <th className="py-2 pr-2">ZapDesk app</th>
                      <th className="py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const installation = installations.find((i) => i.id === row.installationId);
                      // Repositories already shown on a project: once there are
                      // some, the button changes them rather than choosing them
                      const shown = (installation?.repos ?? []).filter((r) => r.projectId).length;
                      const isOpen = !!row.installationId && row.installationId === selectedId;
                      const status = !row.installationId
                        ? 'Not installed'
                        : installation?.pending
                          ? 'Installed, not saved yet'
                          : installation?.error
                            ? 'Needs attention'
                            : shown > 0
                              ? `Connected, ${shown} ${shown === 1 ? 'repository' : 'repositories'} shown`
                              : 'Connected, no repositories chosen';
                      return (
                        <tr
                          key={row.key}
                          className="border-t"
                          style={{
                            borderColor: 'var(--border)',
                            backgroundColor:
                              row.installationId && row.installationId === selectedId
                                ? 'var(--surface-hover)'
                                : undefined,
                          }}
                        >
                          <td className="py-2 pr-2" style={{ color: 'var(--text-primary)' }}>
                            {row.login}{' '}
                            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                              ({row.type === 'User' ? 'personal account' : 'organisation'})
                            </span>
                          </td>
                          <td className="py-2 pr-2" style={{ color: 'var(--text-secondary)' }}>
                            {status}
                          </td>
                          <td className="py-2 text-right">
                            {row.installationId ? (
                              <div className="flex flex-wrap justify-end gap-2">
                                {!installation?.error && !isOpen && (
                                  <button
                                    onClick={() => setSelectedId(row.installationId)}
                                    disabled={unsure}
                                    className="btn-secondary text-sm disabled:opacity-50"
                                  >
                                    {shown > 0 ? 'Change repositories' : 'Choose repositories'}
                                  </button>
                                )}
                                {installation && !installation.pending && (
                                  <button
                                    onClick={() =>
                                      disconnectOrganisation(installation.id, row.login)
                                    }
                                    disabled={unsure}
                                    className="btn-secondary inline-flex items-center gap-2 text-sm disabled:opacity-50"
                                  >
                                    <Unplug size={14} />
                                    Disconnect
                                  </button>
                                )}
                                {installation?.settingsUrl && (
                                  <a
                                    href={installation.settingsUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="btn-secondary inline-flex items-center gap-2 text-sm"
                                    title="Change its repositories, or uninstall the app, on GitHub"
                                  >
                                    Manage on GitHub <ExternalLink size={14} />
                                  </a>
                                )}
                              </div>
                            ) : row.accountId && canManage && !unsure ? (
                              <a
                                href={appHref(
                                  `${connectHref}&target=${encodeURIComponent(String(row.accountId))}`,
                                  apps.length > 1 ? row.appId : undefined
                                )}
                                className="btn-primary inline-flex items-center gap-2 text-sm"
                              >
                                <Github size={14} />
                                Connect
                              </a>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {/* GitHub only shows the app the organisations that already have it,
                so one without it is reached through GitHub's own install page */}
            {connected && canManage && !unsure && (
              <div className="mt-3">
                <AppLinks
                  apps={apps}
                  href={connectHref}
                  appHref={appHref}
                  label="Connect a new organisation"
                />
              </div>
            )}
            {(rows.length > 0 || connected) && (
              <p className="mt-3 text-xs" style={{ color: 'var(--text-muted)' }}>
                <strong>Connect a new organisation</strong> opens GitHub, where you choose the
                organisation and the repositories the app may read, then brings you back.{' '}
                <strong>Disconnect</strong> stops an organisation&apos;s issues showing in ZapDesk.{' '}
                <strong>Manage on GitHub</strong> changes its repositories, or uninstalls the app.
              </p>
            )}
          </Step>

          <Step number={3} title="Choose repositories to show in ZapDesk">
            {selected ? (
              <InstallationCard
                key={selected.id}
                org={org}
                // Always sent: it may be the only proof the user may change an
                // installation connected to projects they cannot edit
                grant={grant}
                installation={selected}
                projects={projects}
                unsure={unsure}
                onUnsure={() => setUnsure(true)}
                onClose={() => setSelectedId(null)}
                onSaved={(text) => {
                  setResult({ text, ok: true });
                  reload();
                }}
              />
            ) : (
              <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                Click <strong>Choose repositories</strong> (or <strong>Change repositories</strong>)
                next to an organisation above.
              </p>
            )}
          </Step>
        </div>
      ) : null}
    </section>
  );
}

function InstallationCard({
  org,
  grant,
  installation,
  projects,
  unsure,
  onUnsure,
  onClose,
  onSaved,
}: {
  org: string;
  /** Proof this user may connect a new installation, sent with the save. */
  grant: string | null;
  installation: InstallationView;
  projects: ProjectView[];
  /** Something on the page may still be saving: change nothing until a reload. */
  unsure: boolean;
  /** Tell the page a request got no answer in time. */
  onUnsure: () => void;
  /** Close the panel, back to step 3's prompt. */
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const repos = useMemo(() => installation.repos ?? [], [installation.repos]);
  const saved = useMemo(
    () => Object.fromEntries(repos.map((repo) => [repo.fullName, repo.projectId])),
    [repos]
  );
  const [draft, setDraft] = useState<Record<string, string | null>>(saved);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const frozen = busy || unsure;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    queueMicrotask(() => setDraft(saved));
  }, [saved]);

  // Projects a repository can go to: editable, and not on another GitHub account
  const choices = projects.filter(
    (p) => p.canManage && (p.installationId === null || p.installationId === installation.id)
  );
  const nameOf = (id: string | null) => projects.find((p) => p.id === id)?.name ?? '';
  // Where a newly ticked repository goes first: the project holding the connection
  const defaultProject =
    choices.find((p) => p.installationId === installation.id)?.id ?? choices[0]?.id ?? null;

  const changed = repos.filter((repo) => draft[repo.fullName] !== saved[repo.fullName]).length;
  const shownCount = repos.filter((repo) => draft[repo.fullName]).length;
  const visible = query
    ? repos.filter((repo) => repo.fullName.toLowerCase().includes(query.toLowerCase()))
    : repos;

  // A repository on a project the user cannot edit stays as it is
  const editable = (repo: RepoRow) => {
    const projectId = draft[repo.fullName] ?? null;
    return projectId === null || choices.some((p) => p.id === projectId);
  };
  /**
   * Change every repository in the list as shown (all of them, or the ones the
   * search matches) that the user may change.
   */
  const changeVisible = (next: (projectId: string | null) => string | null) =>
    setDraft((d) => {
      const updated = { ...d };
      for (const repo of visible) {
        if (editable(repo)) updated[repo.fullName] = next(d[repo.fullName] ?? null);
      }
      return updated;
    });
  const tickedVisible = visible.filter((repo) => draft[repo.fullName] && editable(repo));

  const close = () => {
    if (changed > 0 && !window.confirm('Close without saving your changes?')) return;
    onClose();
  };

  const save = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/github/repos', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-devops-org': org },
        signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
        body: JSON.stringify({
          installationId: installation.id,
          assignments: draft,
          ...(grant ? { grant } : {}),
        }),
      });
      const data = await readJson(response);
      if (response.ok) onSaved('Saved. GitHub issues update within a minute.');
      else {
        // A server error may have come after part of the change was saved
        if (serverFailed(response)) onUnsure();
        setError(data.error || 'Could not save');
      }
    } catch (failure) {
      // Given up on is not failed: the server may still finish it, so a second
      // save now could be overtaken by the first. Wait for a reload.
      if (gaveUp(failure)) {
        onUnsure();
        setError(UNSURE);
      } else {
        setError('Could not save');
      }
    } finally {
      setBusy(false);
    }
  }, [org, installation.id, draft, grant, onSaved, onUnsure]);

  // Forget this installation in ZapDesk: its issues stop showing on every
  // project. The App stays installed on GitHub until it is uninstalled there.
  const remove = useCallback(async () => {
    const name = installation.account || 'this GitHub account';
    if (!window.confirm(`Remove ${name} from ZapDesk? Its issues stop showing on every project.`)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/github/repos?installationId=${encodeURIComponent(String(installation.id))}`,
        {
          method: 'DELETE',
          headers: { 'x-devops-org': org },
          signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
        }
      );
      const data = await readJson(response);
      if (response.ok) onSaved(`Removed ${name} from ZapDesk.`);
      else {
        if (serverFailed(response)) onUnsure();
        setError(data.error || 'Could not remove it');
      }
    } catch (failure) {
      if (gaveUp(failure)) {
        onUnsure();
        setError(UNSURE);
      } else {
        setError('Could not remove it');
      }
    } finally {
      setBusy(false);
    }
  }, [org, installation.id, installation.account, onSaved, onUnsure]);

  const removeButton = (
    <button
      onClick={remove}
      disabled={frozen}
      className="btn-secondary flex items-center gap-2 text-sm disabled:opacity-50"
    >
      {busy ? <Loader2 className="animate-spin" size={14} /> : <Unplug size={14} />}
      Remove from ZapDesk
    </button>
  );

  if (installation.error) {
    return (
      <div className="card p-4">
        <p className="mb-3 rounded-md p-3 text-sm" style={messageStyle(false)}>
          GitHub installation {installation.id}: {installation.error}
          {installation.removed && ' Remove it here to clear it from ZapDesk.'}
        </p>
        {error && (
          <p className="mb-3 text-sm" style={{ color: 'var(--priority-urgent)' }}>
            {error}
          </p>
        )}
        {removeButton}
      </div>
    );
  }

  return (
    <div className="card p-4">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-medium" style={{ color: 'var(--text-primary)' }}>
            {installation.account}{' '}
            <span className="text-xs font-normal" style={{ color: 'var(--text-muted)' }}>
              ({installation.accountType === 'User' ? 'personal account' : 'organisation'})
            </span>
          </h3>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            The app can read {repos.length} {repos.length === 1 ? 'repository' : 'repositories'}
            {installation.repositorySelection === 'all' ? ' (all of them)' : ''}. {shownCount} shown
            in ZapDesk.
          </p>
          {installation.pending && (
            <p className="mt-2 text-sm font-medium" style={{ color: 'var(--color-brand)' }}>
              Not saved yet: tick the repositories to show, choose their projects, and save within
              an hour.
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={close}
            disabled={busy}
            className="btn-secondary order-last flex items-center gap-2 text-sm disabled:opacity-50"
            title="Close this list"
            aria-label="Close"
          >
            <X size={14} />
            Close
          </button>
          {installation.settingsUrl && (
            <a
              href={installation.settingsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-secondary flex items-center gap-2 text-sm"
              title="Only an owner of the GitHub organisation, or an admin of a repository, can change this"
            >
              Add or remove repositories on GitHub <ExternalLink size={14} />
            </a>
          )}
        </div>
      </div>

      {repos.length >= SEARCH_FROM && (
        <div className="relative mb-3 max-w-sm">
          <Search
            size={14}
            className="absolute top-1/2 left-3 -translate-y-1/2"
            style={{ color: 'var(--text-muted)' }}
          />
          <input
            className="input w-full pl-9 text-sm"
            placeholder="Search repositories"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}

      {repos.length > 0 && defaultProject && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <button
            onClick={() => changeVisible((projectId) => projectId ?? defaultProject)}
            disabled={frozen}
            className="btn-secondary text-sm disabled:opacity-50"
          >
            {query ? 'Tick all found' : 'Tick all'}
          </button>
          <button
            onClick={() => changeVisible(() => null)}
            disabled={frozen}
            className="btn-secondary text-sm disabled:opacity-50"
          >
            {query ? 'Untick all found' : 'Untick all'}
          </button>
          {choices.length > 1 && (
            <label
              className="flex items-center gap-2 text-sm"
              style={{ color: 'var(--text-secondary)' }}
            >
              Set project for all ticked:
              <select
                className="input py-1 text-sm"
                aria-label="Project for all ticked repositories"
                value=""
                disabled={frozen || tickedVisible.length === 0}
                onChange={(e) => {
                  const projectId = e.target.value;
                  if (projectId) changeVisible((current) => (current ? projectId : null));
                }}
              >
                <option value="">Choose a project</option>
                {choices.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {repos.length === 0 ? (
        <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
          The app cannot read any repositories yet. Add some on GitHub, then reload.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr style={{ color: 'var(--text-muted)' }} className="text-left text-xs uppercase">
                <th className="w-16 py-2 pr-2">Show</th>
                <th className="py-2 pr-2">Repository</th>
                <th className="py-2 pr-2">Open items</th>
                <th className="py-2">Project</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((repo) => {
                const projectId = draft[repo.fullName] ?? null;
                const locked = projectId !== null && !choices.some((p) => p.id === projectId);
                return (
                  <tr
                    key={repo.fullName}
                    className="border-t"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <td className="py-2 pr-2">
                      <input
                        type="checkbox"
                        aria-label={`Show ${repo.fullName}`}
                        checked={projectId !== null}
                        disabled={frozen || locked || (projectId === null && !defaultProject)}
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            [repo.fullName]: e.target.checked ? defaultProject : null,
                          }))
                        }
                      />
                    </td>
                    <td className="py-2 pr-2" style={{ color: 'var(--text-primary)' }}>
                      <a
                        href={`https://github.com/${repo.fullName}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="hover:underline"
                      >
                        {repo.fullName}
                      </a>
                      {repo.private && (
                        <Lock
                          size={12}
                          className="ml-1 inline"
                          style={{ color: 'var(--text-muted)' }}
                          aria-label="Private"
                        />
                      )}
                      {repo.archived && (
                        <span className="ml-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                          archived
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-2" style={{ color: 'var(--text-secondary)' }}>
                      {repo.openItems}
                    </td>
                    <td className="py-2">
                      {projectId === null ? (
                        <span style={{ color: 'var(--text-muted)' }}>Not shown</span>
                      ) : locked ? (
                        <span
                          style={{ color: 'var(--text-secondary)' }}
                          title="You cannot edit this project in Azure DevOps"
                        >
                          {nameOf(projectId)}
                        </span>
                      ) : (
                        <select
                          className="input py-1 text-sm"
                          aria-label={`Project for ${repo.fullName}`}
                          value={projectId}
                          // Locked while saving, so no change is lost when the page reloads
                          disabled={frozen}
                          onChange={(e) =>
                            setDraft((d) => ({ ...d, [repo.fullName]: e.target.value }))
                          }
                        >
                          {choices.map((project) => (
                            <option key={project.id} value={project.id}>
                              {project.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {error && (
        <div className="mt-3 rounded-md p-3 text-sm" style={messageStyle(false)}>
          {error}
        </div>
      )}

      {repos.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            onClick={save}
            disabled={frozen || changed === 0}
            className="btn-primary flex items-center gap-2 text-sm disabled:opacity-50"
          >
            {busy && <Loader2 className="animate-spin" size={14} />}
            Save{changed > 0 ? ` (${changed} ${changed === 1 ? 'change' : 'changes'})` : ''}
          </button>
          <button
            onClick={() => setDraft(saved)}
            disabled={frozen || changed === 0}
            className="btn-secondary flex items-center gap-2 text-sm disabled:opacity-50"
          >
            <RefreshCw size={14} />
            Undo changes
          </button>
        </div>
      )}
    </div>
  );
}
