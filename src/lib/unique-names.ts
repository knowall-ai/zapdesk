/**
 * The names once each, ignoring case, first spelling kept. Warnings list the
 * repositories GitHub could not be read from, and several projects can share
 * one, such as two projects connected to the same `owner/*`.
 */
export function uniqueNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.filter((name) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
