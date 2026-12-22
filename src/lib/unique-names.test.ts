import { describe, expect, it } from 'vitest';
import { uniqueNames } from './unique-names';

describe('uniqueNames', () => {
  it('lists a repository shared by two projects once', () => {
    expect(uniqueNames(['contoso/*', 'contoso/*'])).toEqual(['contoso/*']);
  });

  it('ignores case and keeps the first spelling', () => {
    expect(uniqueNames(['Contoso/Portal', 'contoso/portal', 'fabrikam/app'])).toEqual([
      'Contoso/Portal',
      'fabrikam/app',
    ]);
  });

  it('keeps order and leaves an empty list empty', () => {
    expect(uniqueNames(['b/x', 'a/y'])).toEqual(['b/x', 'a/y']);
    expect(uniqueNames([])).toEqual([]);
  });
});
