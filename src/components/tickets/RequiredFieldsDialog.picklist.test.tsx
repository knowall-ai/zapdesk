// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import RequiredFieldsDialog from './RequiredFieldsDialog';
import type { RequiredField } from '@/hooks/useWorkItemActions';

/**
 * A field with a fixed list of values is chosen from that list, as in Azure
 * DevOps; typing one meant knowing the exact text, and a near miss was
 * refused (#801). A field without allowed values is still typed.
 */

afterEach(() => {
  cleanup();
});

function renderWith(field: RequiredField) {
  render(
    <RequiredFieldsDialog
      targetType="To Do"
      changing="state"
      requiredFields={[field]}
      fieldValues={{}}
      onFieldChange={() => {}}
      onConfirm={async () => {}}
      onCancel={() => {}}
      isUpdating={false}
      members={[]}
      memberSearch=""
      onMemberSearchChange={() => {}}
      filteredMembers={[]}
    />
  );
}

describe('RequiredFieldsDialog picklist fields', () => {
  it('draws Severity as a dropdown of its allowed values', () => {
    renderWith({
      referenceName: 'Microsoft.VSTS.Common.Severity',
      name: 'Severity',
      type: 'string',
      allowedValues: ['1 - Critical', '2 - High', '3 - Medium', '4 - Low'],
    });
    const control = screen.getByLabelText('Severity *');
    expect(control.tagName).toBe('SELECT');
    const options = [...(control as HTMLSelectElement).options].map((o) => o.value);
    expect(options).toEqual(['', '1 - Critical', '2 - High', '3 - Medium', '4 - Low']);
  });

  it('falls back to a text box when the field has no allowed values', () => {
    renderWith({
      referenceName: 'Microsoft.VSTS.Common.Severity',
      name: 'Severity',
      type: 'string',
    });
    const control = screen.getByLabelText('Severity *');
    expect(control.tagName).toBe('INPUT');
    expect(control).toHaveProperty('type', 'text');
  });

  it('treats an empty allowed-values list as no list', () => {
    renderWith({
      referenceName: 'Custom.Reason',
      name: 'Reason',
      type: 'string',
      allowedValues: [],
    });
    expect(screen.getByLabelText('Reason *').tagName).toBe('INPUT');
  });
});
