'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useDevOpsApi } from '@/hooks/useDevOpsApi';
import { matchingMembers, valuesToSend, type RequiredField } from '@/hooks/useWorkItemActions';
import type { User } from '@/types';
import RequiredFieldsDialog, { isPeoplePickerField } from './RequiredFieldsDialog';

interface MissingRequiredFieldsProps {
  workItemId: number;
  project?: string;
  workItemType: string;
  /**
   * Changes whenever the item may have changed -- after a save, or after one
   * was refused -- so the check runs again.
   */
  checkKey: string | number;
  /**
   * Open the form as soon as the check finds something. Set after a save was
   * refused, so the user is asked straight away rather than left to spot the
   * notice.
   */
  openWhenFound?: boolean;
  /** Save the values the user filled in. Throws when DevOps refuses them. */
  onSave: (fields: Record<string, string>) => Promise<void>;
}

/** How long the member list may take before the picker gives up. */
const MEMBERS_TIMEOUT_MS = 10_000;
/** How long a save may take before the form gives up on it and lets the user leave. */
const SAVE_TIMEOUT_MS = 30_000;

/**
 * The required fields an existing work item is missing, and a form to fill
 * them in (#781).
 *
 * A process can require a field on the type itself -- a Bug's Severity, a
 * custom Found By -- and DevOps checks every save against the whole item. A
 * Bug created without one then refuses every change, including a resolution
 * typed into this dialog, with an error naming a field the user never saw.
 * This says which fields are missing and lets the user fill them in here.
 *
 * Shows nothing when the item is complete, or when the check could not be made.
 */
export default function MissingRequiredFields({
  workItemId,
  project,
  workItemType,
  checkKey,
  openWhenFound = false,
  onSave,
}: MissingRequiredFieldsProps) {
  const { get: devOpsGet } = useDevOpsApi();
  const [fields, setFields] = useState<RequiredField[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [members, setMembers] = useState<User[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [memberSearch, setMemberSearch] = useState('');

  useEffect(() => {
    if (!project) return;
    const controller = new AbortController();
    (async () => {
      try {
        const response = await devOpsGet(
          `/api/devops/tickets/${workItemId}/missing-fields?project=${encodeURIComponent(project)}`,
          { signal: controller.signal }
        );
        if (!response.ok) return;
        const data = (await response.json()) as { fields?: RequiredField[] };
        const found = Array.isArray(data.fields) ? data.fields : [];
        setFields(found);
        if (found.length === 0) setIsOpen(false);
        else if (openWhenFound) setIsOpen(true);
      } catch {
        // Aborted, or the check failed: the notice simply does not show.
      }
    })();
    return () => controller.abort();
    // devOpsGet is rebuilt with the organisation; the key covers everything else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workItemId, project, checkKey, openWhenFound]);

  const needsPeople = useMemo(() => fields.some(isPeoplePickerField), [fields]);

  // People for an identity field, loaded once the form opens.
  useEffect(() => {
    if (!isOpen || !needsPeople || !project) return;
    let cancelled = false;
    setMembersLoading(true);
    devOpsGet(`/api/devops/projects/${encodeURIComponent(project)}/members`, {
      signal: AbortSignal.timeout(MEMBERS_TIMEOUT_MS),
    })
      .then(async (response) => {
        if (!response.ok || cancelled) return;
        const data = (await response.json()) as { members?: User[] };
        if (!cancelled) setMembers(data.members || []);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setMembersLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, needsPeople, project]);

  const filteredMembers = useMemo(
    () => matchingMembers(members, memberSearch),
    [members, memberSearch]
  );

  const handleCancel = useCallback(() => {
    setIsOpen(false);
    setError(null);
  }, []);

  const handleConfirm = useCallback(async () => {
    setIsSaving(true);
    setError(null);
    try {
      // Only the fields shown now. A draft typed for a field that has since
      // been filled in elsewhere would otherwise overwrite it (#782 review).
      const shown = new Set(fields.map((field) => field.referenceName));
      const visible = Object.fromEntries(
        Object.entries(values).filter(([field]) => shown.has(field))
      );
      // A save that never answers would hold the form shut: Cancel, Close and
      // Escape all wait for it (#782 review).
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Saving took too long. Check your connection and try again.')),
          SAVE_TIMEOUT_MS
        );
      });
      try {
        await Promise.race([onSave(valuesToSend(fields, visible)), timeout]);
      } finally {
        clearTimeout(timer);
      }
      setIsOpen(false);
      setValues({});
      setFields([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the fields.');
    } finally {
      setIsSaving(false);
    }
  }, [fields, values, onSave]);

  if (fields.length === 0) return null;

  const names = fields.map((field) => field.name).join(', ');

  return (
    <>
      <div
        role="status"
        className="card mt-4 flex items-start gap-3 p-4"
        style={{ borderColor: 'var(--warning-border)', backgroundColor: 'var(--warning-bg)' }}
      >
        <AlertTriangle
          size={18}
          className="mt-0.5 shrink-0"
          style={{ color: 'var(--warning)' }}
          aria-hidden
        />
        <div className="min-w-0 flex-1 text-sm">
          <p style={{ color: 'var(--text-primary)' }}>
            {`This ${workItemType} is missing required fields: ${names}.`}
          </p>
          <p className="mt-1" style={{ color: 'var(--text-muted)' }}>
            Azure DevOps will not save other changes to it until they are filled in.
          </p>
          {error && !isOpen && (
            <p className="mt-1" role="alert" style={{ color: 'var(--priority-urgent)' }}>
              {error}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          className="btn-primary shrink-0 rounded-md px-3 py-1 text-sm"
        >
          Fill in
        </button>
      </div>

      {isOpen && (
        <RequiredFieldsDialog
          targetType={workItemType}
          changing="fields"
          requiredFields={fields}
          fieldValues={values}
          onFieldChange={(field, value) => setValues((prev) => ({ ...prev, [field]: value }))}
          onConfirm={handleConfirm}
          onCancel={handleCancel}
          isUpdating={isSaving}
          error={error}
          members={members}
          membersLoading={membersLoading}
          memberSearch={memberSearch}
          onMemberSearchChange={setMemberSearch}
          filteredMembers={filteredMembers}
        />
      )}
    </>
  );
}
