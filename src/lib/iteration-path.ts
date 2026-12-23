/**
 * Whether a work item's iteration path is in the given iteration (#844).
 *
 * In it means the iteration itself or one of its child iterations, so the
 * path must equal it or continue with Azure DevOps' `\` separator. A plain
 * prefix match also took sibling iterations whose name starts with the same
 * text: with `Sprint 1` current, `Sprint 10` to `Sprint 19` showed too.
 * Compared case-insensitively, as Azure DevOps treats paths.
 */
export function isInIteration(iterationPath: string, iteration: string): boolean {
  const path = iterationPath.trim().toLowerCase();
  const parent = iteration.trim().replace(/\\+$/, '').toLowerCase();
  if (!parent) return false;
  return path === parent || path.startsWith(`${parent}\\`);
}
