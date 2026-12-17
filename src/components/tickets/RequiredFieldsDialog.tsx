'use client';

import { useEffect, useId, useRef } from 'react';
import { focusReturnTarget } from '@/components/common/ImageViewer';
import { X, Loader2, Search } from 'lucide-react';
import type { RequiredField } from '@/hooks/useWorkItemActions';
import type { User } from '@/types';
import { buildIdentityString, getDisplayNameFromIdentity } from '@/lib/identity';

interface RequiredFieldsDialogProps {
  /** What the change is to: a work item type, or a state. */
  targetType: string;
  /**
   * What is being changed, for the heading and the sentence above the fields.
   * A process can require fields on a state transition as well as on a type
   * (#651), and "Change to Todo … required for Todo work items" would be a
   * lie about what the user is doing.
   */
  changing?: 'type' | 'state' | 'fields';
  requiredFields: RequiredField[];
  fieldValues: Record<string, string>;
  onFieldChange: (fieldRef: string, value: string) => void;
  /**
   * Make the change. `skipOptional` is Skip: go ahead without the optional
   * fields, whatever was typed into them. The caller decides what to send,
   * through `valuesToSend`.
   */
  onConfirm: (options?: { skipOptional?: boolean }) => Promise<void>;
  onCancel: () => void;
  isUpdating: boolean;
  /** Why the last attempt was refused, shown above the buttons. */
  error?: string | null;
  // People picker support
  members: User[];
  /**
   * Whether the member list is still being fetched. Without it an empty list
   * was indistinguishable from a pending one, so a failed request showed
   * "Loading..." for ever (raised in review on #652).
   */
  membersLoading?: boolean;
  memberSearch: string;
  onMemberSearchChange: (search: string) => void;
  filteredMembers: User[];
}

const PEOPLE_PICKER_FIELDS = new Set(['Custom.FoundBy']);

/**
 * Whether a field is drawn as a people picker. The field says so itself when
 * its metadata could be read; the name list covers a field whose metadata
 * says nothing -- the type endpoint, which does not report it yet, and a
 * state change whose refused field could only be offered by name.
 *
 * Exported so a caller loading the member list asks the same question the
 * form does. Asking only `isIdentity` left a field offered by name -- with
 * no metadata -- drawn as a picker with nobody in it (#663 review).
 */
export function isPeoplePickerField(field: RequiredField): boolean {
  return field.isIdentity === true || PEOPLE_PICKER_FIELDS.has(field.referenceName);
}

/** A field's label: required ones are starred, optional ones say so. */
function fieldLabel(field: RequiredField): string {
  return field.optional ? `${field.name} (optional)` : `${field.name} *`;
}

/** What can take keyboard focus inside the dialog. */
const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

export default function RequiredFieldsDialog({
  targetType,
  changing = 'type',
  requiredFields,
  fieldValues,
  onFieldChange,
  onConfirm,
  onCancel,
  isUpdating,
  error,
  members,
  membersLoading = false,
  memberSearch,
  onMemberSearchChange,
  filteredMembers,
}: RequiredFieldsDialogProps) {
  const isFilled = (field: RequiredField) => !!fieldValues[field.referenceName]?.trim();
  const requiredFilled = requiredFields.filter((f) => !f.optional).every(isFilled);
  // Fields from a switched-off rule are offered, not demanded (#7747 follow-up):
  // the user can fill them in, or skip them and move anyway.
  const hasOptional = requiredFields.some((f) => f.optional);
  const allOptional = requiredFields.length > 0 && requiredFields.every((f) => f.optional);
  // With nothing but optional fields, the main button means "with these
  // values", so it waits for one; Skip is the way to move without them.
  const canConfirm = requiredFilled && (!allOptional || requiredFields.some(isFilled));

  /**
   * Both ways out are shut while the write is away.
   *
   * Cancelling then would put the card back in its old column while the PATCH
   * carried on and very likely succeeded, leaving the board and the server
   * telling different stories (#663 review). `useBoardStateChange` refuses a
   * cancel mid-write as well; this is so nothing invites one.
   */
  const canLeave = !isUpdating;

  /**
   * One verb for the whole dialog.
   *
   * The heading became state-aware with #651 and the button did not, so a card
   * dragged to Todo was headed "Move to Todo" above a button reading "Change
   * to Todo", and "Changing…" while it ran. Two words for one action in a box
   * four lines tall; seen in the screenshots taken for #663.
   */
  const verb = changing === 'state' ? 'Move' : 'Change';
  /**
   * Filling in the fields an existing item is missing (#781) changes neither
   * its type nor its state, so it is headed and confirmed as a save.
   */
  const heading = changing === 'fields' ? 'Fill in required fields' : `${verb} to ${targetType}`;
  const confirmLabel = changing === 'fields' ? 'Save' : heading;

  const headingId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  /**
   * Move focus into the dialog, and put it back where it came from on close.
   *
   * This had none of a dialog's semantics: no role, no name, no focus. A
   * screen reader announced nothing when it opened, and a keyboard user was
   * left on the card behind it (raised in review on #663). Focus is also kept
   * inside while it is open: see the trap below.
   */
  useEffect(() => {
    // Not simply the focused element: if this opened over the image viewer,
    // that closes itself, and focus goes back to the picture it came from.
    const previous = focusReturnTarget();
    dialogRef.current?.focus();
    return () => {
      // The trigger can be gone by now -- a card that moved column, say -- so
      // this is only ever a best effort.
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  /**
   * Escape closes this prompt, and only this prompt.
   *
   * `TicketDialogShell` listens for Escape on `document` too, and when the
   * pop-up opens this prompt both are mounted at once -- so one press closed
   * the ticket dialog underneath as well, and did it even mid-write, when this
   * prompt itself refuses to close (raised in review on #663).
   *
   * Listening in the capture phase and stopping the event there means the
   * innermost dialog is the one that answers, which is what a modal should do.
   * Nothing nested here handles Escape of its own -- the people picker is a
   * search box and a list -- so nothing else is swallowed.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Stopped whether or not it acts: while a write is away this prompt
      // stays put, and the dialog behind it must not close either.
      event.stopPropagation();
      if (!isUpdating) onCancel();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [isUpdating, onCancel]);

  /**
   * Keep keyboard focus inside the dialog while it is open.
   *
   * `aria-modal` tells assistive technology the page behind is unavailable,
   * but Tab still walked out past the last button -- onto the organisation
   * switcher, among other things, where a keypress could throw away the
   * pending move and everything typed into it (raised in review on #663).
   *
   * Tab and Shift+Tab wrap between the first and last control that can take
   * focus right now (disabled ones are skipped, so it still works mid-write),
   * and focus that lands behind the dialog by any other route is pulled back.
   * Both listen in the capture phase, like Escape above, so the innermost
   * dialog decides -- `TicketDialogShell` can be open underneath this one.
   */
  useEffect(() => {
    const focusable = (): HTMLElement[] => {
      const dialog = dialogRef.current;
      if (!dialog) return [];
      return [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (element) => !element.hasAttribute('disabled') && element.tabIndex >= 0
      );
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      const controls = focusable();
      if (!dialog) return;
      if (controls.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = controls[0];
      const last = controls[controls.length - 1];
      const active = document.activeElement;
      const inside = active instanceof Node && dialog.contains(active);
      if (event.shiftKey && (!inside || active === first || active === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      const dialog = dialogRef.current;
      if (!dialog || !(event.target instanceof Node) || dialog.contains(event.target)) return;
      (focusable()[0] ?? dialog).focus();
    };

    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, []);

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/50">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        className="mx-4 w-full max-w-md rounded-lg shadow-xl outline-none"
        style={{ backgroundColor: 'var(--background)' }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between border-b px-4 py-3"
          style={{ borderColor: 'var(--border)' }}
        >
          <h3
            id={headingId}
            className="text-base font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {heading}
          </h3>
          <button
            type="button"
            onClick={onCancel}
            disabled={!canLeave}
            aria-label="Close"
            className="rounded p-1 transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
            style={{ color: 'var(--text-muted)' }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 p-4">
          <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
            {allOptional
              ? 'Add these now if you have them, or skip them and move the ticket:'
              : changing === 'state'
                ? `${targetType} requires these before the ticket can move:`
                : changing === 'fields'
                  ? `Azure DevOps requires these on every ${targetType} before it will save other changes:`
                  : `The following fields are required for ${targetType} work items:`}
          </p>

          {requiredFields.map((field, index) => {
            // Ties each visible field name to its control, so a screen
            // reader says which field it is in (#663 review).
            const inputId = `${headingId}-field-${index}`;
            // The field says whether it holds a person. The name list is kept
            // only for the type endpoint, which does not report it yet.
            const isPeoplePicker = isPeoplePickerField(field);

            if (isPeoplePicker) {
              const selectedValue = fieldValues[field.referenceName];
              return (
                <div key={field.referenceName}>
                  <label
                    htmlFor={inputId}
                    className="mb-1 block text-xs uppercase"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {fieldLabel(field)}
                  </label>
                  {members.length === 0 && membersLoading ? (
                    <div
                      className="flex items-center gap-2 text-sm"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Loader2 className="animate-spin" size={14} />
                      Loading...
                    </div>
                  ) : members.length === 0 ? (
                    <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Nobody could be loaded for this field. Close this and try again, or set{' '}
                      {field.name} in Azure DevOps.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {/* Search input */}
                      <div className="relative">
                        <Search
                          size={14}
                          className="absolute top-1/2 left-2 -translate-y-1/2"
                          style={{ color: 'var(--text-muted)' }}
                        />
                        <input
                          id={inputId}
                          type="text"
                          placeholder="Search users..."
                          value={memberSearch}
                          onChange={(e) => onMemberSearchChange(e.target.value)}
                          className="input w-full pl-7 text-sm"
                        />
                      </div>
                      {/* Selected user or member list */}
                      {selectedValue && selectedValue.trim() ? (
                        <div
                          className="flex items-center justify-between rounded p-2"
                          style={{ backgroundColor: 'var(--surface-hover)' }}
                        >
                          <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                            {getDisplayNameFromIdentity(selectedValue)}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              onFieldChange(field.referenceName, '');
                              onMemberSearchChange('');
                            }}
                            className="text-xs hover:underline"
                            style={{ color: 'var(--text-muted)', cursor: 'pointer' }}
                          >
                            clear
                          </button>
                        </div>
                      ) : (
                        <div
                          className="max-h-32 overflow-auto rounded"
                          style={{ border: '1px solid var(--border)' }}
                        >
                          {filteredMembers.length === 0 ? (
                            <p
                              className="p-2 text-center text-xs"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              No users found
                            </p>
                          ) : (
                            filteredMembers.map((member) => (
                              <button
                                key={member.id}
                                type="button"
                                onClick={() => {
                                  onFieldChange(field.referenceName, buildIdentityString(member));
                                  onMemberSearchChange('');
                                }}
                                className="block w-full px-2 py-1.5 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                                style={{ color: 'var(--text-primary)', cursor: 'pointer' }}
                              >
                                {member.displayName}
                              </button>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            }

            // Dropdown for fields with allowed values
            if (field.allowedValues && field.allowedValues.length > 0) {
              return (
                <div key={field.referenceName}>
                  <label
                    htmlFor={inputId}
                    className="mb-1 block text-xs uppercase"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {fieldLabel(field)}
                  </label>
                  <select
                    id={inputId}
                    value={fieldValues[field.referenceName] || ''}
                    onChange={(e) => onFieldChange(field.referenceName, e.target.value)}
                    className="input w-full text-sm"
                  >
                    <option value="">Select {field.name}...</option>
                    {field.allowedValues.map((val) => (
                      <option key={val} value={val}>
                        {val}
                      </option>
                    ))}
                  </select>
                </div>
              );
            }

            // A date field gets a date control. Typing one into a text box
            // meant guessing the format DevOps would accept, and getting it
            // wrong is only found out when the update is refused.
            if (field.type === 'dateTime' || field.type === 'date') {
              return (
                <div key={field.referenceName}>
                  <label
                    htmlFor={inputId}
                    className="mb-1 block text-xs uppercase"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {fieldLabel(field)}
                  </label>
                  <input
                    id={inputId}
                    type="date"
                    value={(fieldValues[field.referenceName] || '').slice(0, 10)}
                    onChange={(e) => onFieldChange(field.referenceName, e.target.value)}
                    className="input w-full text-sm"
                  />
                </div>
              );
            }

            // Text input fallback
            return (
              <div key={field.referenceName}>
                <label
                  htmlFor={inputId}
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {fieldLabel(field)}
                </label>
                <input
                  id={inputId}
                  type="text"
                  value={fieldValues[field.referenceName] || ''}
                  onChange={(e) => onFieldChange(field.referenceName, e.target.value)}
                  placeholder={`Enter ${field.name}...`}
                  className="input w-full text-sm"
                />
              </div>
            );
          })}
        </div>

        {error && (
          <p role="alert" className="px-4 pb-3 text-sm" style={{ color: 'var(--priority-urgent)' }}>
            {error}
          </p>
        )}

        {/* Footer */}
        <div
          className="flex items-center justify-end gap-2 border-t px-4 py-3"
          style={{ borderColor: 'var(--border)' }}
        >
          <button
            type="button"
            onClick={onCancel}
            disabled={!canLeave}
            className="rounded-md px-4 py-2 text-sm transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
            style={{ color: 'var(--text-secondary)' }}
          >
            Cancel
          </button>
          {hasOptional && (
            <button
              type="button"
              onClick={() => onConfirm({ skipOptional: true })}
              disabled={!requiredFilled || isUpdating}
              className="rounded-md px-4 py-2 text-sm transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
              style={{ color: 'var(--text-secondary)', border: '1px solid var(--border)' }}
            >
              {`Skip and ${verb.toLowerCase()}`}
            </button>
          )}
          <button
            type="button"
            onClick={() => onConfirm()}
            disabled={!canConfirm || isUpdating}
            className="btn-primary rounded-md px-4 py-2 text-sm disabled:opacity-50"
          >
            {isUpdating ? (
              <span className="flex items-center gap-2">
                <Loader2 size={14} className="animate-spin" />
                {changing === 'state' ? 'Moving…' : changing === 'fields' ? 'Saving…' : 'Changing…'}
              </span>
            ) : (
              confirmLabel
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
