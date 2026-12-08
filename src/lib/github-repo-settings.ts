/**
 * Settings → GitHub: which of a GitHub App installation's repositories ZapDesk
 * shows, and under which DevOps project.
 *
 * GitHub decides which repositories the App may read; only an organisation
 * owner or a repository admin can change that, on GitHub. This decides which
 * of those ZapDesk shows. The choice is kept where the connection already is:
 * the `repos` of each project's installation link (a project property), so
 * Azure DevOps checks that whoever saves it may edit each project it changes.
 *
 * Pure: the routes read and write, this works out what to write.
 */

import type { ProjectInstallation } from '@/lib/github-app';

/** A visible DevOps project and its GitHub link, as the settings read them. */
export interface ProjectLink {
  projectId: string;
  projectName: string;
  link: ProjectInstallation | null;
}

/**
 * The project each of the installation's repositories shows under, keyed by
 * lower-case `owner/repo`. Projects are taken in the order given, and a
 * repository two projects claim stays with the first: the same rule the issue
 * list follows, so the page shows what the lists do.
 */
export function repoProjects(
  installationId: number,
  repos: string[],
  links: ProjectLink[]
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const { projectId, link } of links) {
    if (link?.installationId !== installationId) continue;
    const chosen = link.repos?.map((repo) => repo.toLowerCase());
    for (const repo of repos) {
      const key = repo.toLowerCase();
      if (key in result) continue;
      if (!chosen || chosen.includes(key)) result[key] = projectId;
    }
  }
  return result;
}

export interface RepoChoice {
  installationId: number;
  /** The installation's GitHub account, kept on new links for display. */
  account: string;
  /** Every repository the installation may read, as GitHub names them. */
  repos: string[];
  /** The projects the saver can see, with their links. */
  links: ProjectLink[];
  /** `owner/repo` to the project it shows under, or null for not shown. */
  assignments: Record<string, string | null>;
}

export type RepoChoicePlan =
  | { ok: true; writes: Array<{ projectId: string; value: ProjectInstallation }> }
  | { ok: false; status: number; error: string };

/** Lower-cased and sorted, so two lists can be compared. */
const normalised = (repos: string[]) => repos.map((repo) => repo.toLowerCase()).sort();

/**
 * The project links to write so the installation's repositories show where
 * `assignments` says. Only links that change are written.
 *
 * A project already linked to the installation keeps its link even when it
 * now shows nothing (`repos: []`), so the installation stays known to this
 * organisation and its repositories stay on the page to be ticked again.
 */
export function planRepoChoice(choice: RepoChoice): RepoChoicePlan {
  const byLower = new Map(choice.repos.map((repo) => [repo.toLowerCase(), repo]));
  const projects = new Map(choice.links.map((entry) => [entry.projectId, entry]));
  const shown = new Map<string, string[]>();

  // One repository written twice in different cases would go to two projects
  const keys = Object.keys(choice.assignments).map((repo) => repo.toLowerCase());
  if (new Set(keys).size !== keys.length) {
    return { ok: false, status: 400, error: 'A repository is listed more than once' };
  }

  for (const [repo, projectId] of Object.entries(choice.assignments)) {
    // A repository the App can no longer read (removed from it on GitHub since
    // the page loaded) is skipped: it would not show anyway
    const name = byLower.get(repo.toLowerCase());
    if (!name) continue;
    if (projectId === null) continue;
    const project = projects.get(projectId);
    if (!project) return { ok: false, status: 400, error: 'Unknown project' };
    if (project.link && project.link.installationId !== choice.installationId) {
      return {
        ok: false,
        status: 409,
        error: `${project.projectName} is already connected to another GitHub account. Disconnect it there first.`,
      };
    }
    shown.set(projectId, [...(shown.get(projectId) ?? []), name]);
  }

  const writes: Array<{ projectId: string; value: ProjectInstallation }> = [];
  for (const { projectId, link } of choice.links) {
    const linked = link?.installationId === choice.installationId;
    const repos = shown.get(projectId) ?? [];
    if (!linked && repos.length === 0) continue;

    // Absent `repos` on an old link means every repository it can read
    const before = linked ? normalised(link.repos ?? choice.repos) : null;
    const after = normalised(repos);
    if (before && before.length === after.length && before.every((r, i) => r === after[i])) {
      // Same repositories; an old "all" link is still made explicit, so a
      // repository added to the installation later is not shown unticked
      if (link?.repos) continue;
    }

    writes.push({
      projectId,
      value: { installationId: choice.installationId, account: choice.account, repos },
    });
  }

  return { ok: true, writes };
}
