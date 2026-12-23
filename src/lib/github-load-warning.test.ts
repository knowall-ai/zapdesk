import { describe, it, expect } from 'vitest';
import { gitHubLoadWarning } from './github-load-warning';

// The warning for GitHub issues that could not be loaded (#735).

describe('gitHubLoadWarning', () => {
  it('says nothing when every read worked', () => {
    expect(gitHubLoadWarning([])).toBeNull();
  });

  it('keeps the plain message for a failure that may pass', () => {
    expect(gitHubLoadWarning(['contoso/portal', 'fabrikam/*'])).toBe(
      'Could not load GitHub issues from contoso/portal, fabrikam/*. Try again in a moment.'
    );
  });

  it('says the App was uninstalled, and what to do, instead of "could not load"', () => {
    const message = gitHubLoadWarning(['contoso/*'], [{ name: 'contoso/*', reason: 'removed' }]);
    expect(message).toBe(
      'The ZapDesk GitHub App is no longer installed on contoso, so those issues are not shown. ' +
        'Install it again on GitHub, or remove it from ZapDesk on the GitHub page.'
    );
    expect(message).not.toContain('Could not load');
  });

  it('says the App was suspended, and who can undo it', () => {
    expect(
      gitHubLoadWarning(['Contoso/*'], [{ name: 'contoso/*', reason: 'suspended' }])
    ).toContain('The ZapDesk GitHub App is suspended on Contoso');
  });

  it('explains each kind once, and lists only the rest as failed reads', () => {
    const message = gitHubLoadWarning(
      ['contoso/*', 'fabrikam/*', 'abc-inc/site'],
      [
        { name: 'contoso/*', reason: 'removed' },
        { name: 'fabrikam/*', reason: 'suspended' },
      ]
    );
    expect(message).toContain('no longer installed on contoso,');
    expect(message).toContain('suspended on fabrikam,');
    expect(message).toContain('Could not load GitHub issues from abc-inc/site.');
  });
});
