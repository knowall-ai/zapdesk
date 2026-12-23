import { describe, it, expect } from 'vitest';
import { isInIteration } from './iteration-path';

describe('isInIteration (#844)', () => {
  const current = 'Contoso\\Sprint 1';

  it('keeps the current iteration itself', () => {
    expect(isInIteration('Contoso\\Sprint 1', current)).toBe(true);
  });

  it('keeps a child iteration of the current one', () => {
    expect(isInIteration('Contoso\\Sprint 1\\Week 2', current)).toBe(true);
  });

  it('drops a sibling iteration whose name starts with the same text', () => {
    expect(isInIteration('Contoso\\Sprint 10', current)).toBe(false);
    expect(isInIteration('Contoso\\Sprint 1a', current)).toBe(false);
  });

  it('drops other iterations and the project root', () => {
    expect(isInIteration('Contoso\\Sprint 2', current)).toBe(false);
    expect(isInIteration('Contoso', current)).toBe(false);
  });

  it('compares case-insensitively and ignores a trailing separator', () => {
    expect(isInIteration('contoso\\SPRINT 1', current)).toBe(true);
    expect(isInIteration('Contoso\\Sprint 1\\Week 2', 'Contoso\\Sprint 1\\')).toBe(true);
  });

  it('matches nothing for an empty iteration', () => {
    expect(isInIteration('Contoso\\Sprint 1', '')).toBe(false);
  });
});
