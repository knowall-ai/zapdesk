// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

/**
 * #781: an existing Bug with no Severity refused every save, a resolution
 * included, and the edit form had nowhere to fill the field in. The form now
 * says which required fields are missing and asks for them.
 */

const get = vi.fn();
vi.mock('@/hooks/useDevOpsApi', () => ({
  useDevOpsApi: () => ({ get, selectedOrganization: { accountName: 'KnowAllTest' } }),
}));

import MissingRequiredFields from './MissingRequiredFields';

const severity = {
  referenceName: 'Microsoft.VSTS.Common.Severity',
  name: 'Severity',
  type: 'string',
  allowedValues: ['1 - Critical', '2 - High', '3 - Medium', '4 - Low'],
};

function answer(fields: unknown[]) {
  get.mockImplementation(async (url: string) => {
    if (url.includes('/missing-fields')) return new Response(JSON.stringify({ fields }));
    return new Response('{}', { status: 404 });
  });
}

afterEach(() => {
  cleanup();
  get.mockReset();
});

describe('MissingRequiredFields', () => {
  it('names the missing fields and saves what the user fills in', async () => {
    answer([severity]);
    const onSave = vi.fn(async () => {});
    render(
      <MissingRequiredFields
        workItemId={7}
        project="Contoso"
        workItemType="Bug"
        checkKey={0}
        onSave={onSave}
      />
    );

    expect(await screen.findByText('This Bug is missing required fields: Severity.')).toBeTruthy();
    expect(get).toHaveBeenCalledWith(
      '/api/devops/tickets/7/missing-fields?project=Contoso',
      expect.anything()
    );

    fireEvent.click(screen.getByRole('button', { name: 'Fill in' }));
    fireEvent.change(screen.getByLabelText('Severity *'), { target: { value: '3 - Medium' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith({ 'Microsoft.VSTS.Common.Severity': '3 - Medium' })
    );
    await waitFor(() => expect(screen.queryByText(/missing required fields/)).toBeNull());
  });

  it('keeps the form open and says why when the save is refused', async () => {
    answer([severity]);
    const onSave = vi.fn(async () => {
      throw new Error('Azure DevOps rejected the change: TF401320');
    });
    render(
      <MissingRequiredFields
        workItemId={7}
        project="Contoso"
        workItemType="Bug"
        checkKey={0}
        openWhenFound
        onSave={onSave}
      />
    );

    // Opened at once: a save was just refused.
    fireEvent.change(await screen.findByLabelText('Severity *'), {
      target: { value: '2 - High' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect((await screen.findByRole('alert')).textContent).toContain('TF401320');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  // #782 review: a draft for a field no longer shown must not be saved.
  it('saves only the fields shown now, not a draft for one filled in since', async () => {
    const environment = {
      referenceName: 'Custom.Environment',
      name: 'Environment',
      type: 'string',
    };
    answer([severity]);
    const onSave = vi.fn(async () => {});
    const props = { workItemId: 7, project: 'Contoso', workItemType: 'Bug', onSave };
    const { rerender } = render(<MissingRequiredFields {...props} checkKey={0} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Fill in' }));
    fireEvent.change(screen.getByLabelText('Severity *'), { target: { value: '2 - High' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // Someone else sets Severity; only Environment is missing now.
    answer([environment]);
    rerender(<MissingRequiredFields {...props} checkKey={1} />);
    await screen.findByText('This Bug is missing required fields: Environment.');

    fireEvent.click(screen.getByRole('button', { name: 'Fill in' }));
    fireEvent.change(screen.getByLabelText('Environment *'), { target: { value: 'Production' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith({ 'Custom.Environment': 'Production' })
    );
  });

  it('shows nothing for an item that is complete', async () => {
    answer([]);
    const { container } = render(
      <MissingRequiredFields
        workItemId={7}
        project="Contoso"
        workItemType="Bug"
        checkKey={0}
        onSave={vi.fn()}
      />
    );
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});
