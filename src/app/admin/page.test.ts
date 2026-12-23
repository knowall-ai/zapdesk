import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The checkmarks on /admin (configured, supported, ready) use the KnowAll
 * luminous green brand token, while the failure crosses stay red (#732).
 */

const source = readFileSync(join(__dirname, 'page.tsx'), 'utf8');

/** Every `<Icon ... />` tag for the given lucide icon name. */
function iconTags(name: string): string[] {
  return source.match(new RegExp(`<${name}\\b[^>]*/>`, 'g')) ?? [];
}

describe('/admin checkmark colours', () => {
  it('draws coloured checkmarks in the brand green, not the status green', () => {
    const coloured = iconTags('CheckCircle').filter((tag) => tag.includes('className='));
    expect(coloured.length).toBeGreaterThan(0);
    for (const tag of coloured) {
      expect(tag).toMatch(/\btext-brand\b/);
      expect(tag).not.toMatch(/\btext-success\b/);
    }
  });

  it('keeps failure crosses red', () => {
    const crosses = iconTags('XCircle').filter((tag) => tag.includes('className='));
    expect(crosses.length).toBeGreaterThan(0);
    for (const tag of crosses) {
      expect(tag).toMatch(/\btext-red-400\b/);
    }
  });
});
