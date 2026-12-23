'use client';

import { useCallback, useRef, useState } from 'react';
import { format } from 'date-fns';
import { Pencil, Check, X, Loader2 } from 'lucide-react';
import type { WorkItem, WorkItemEdits, TicketComment, Attachment } from '@/types';
import {
  getTemplateConfig,
  hasMitigationField,
  hasResolutionField,
} from '@/config/process-templates';
import { hasTicketTag } from '@/lib/tags';
import { htmlToPlainText } from '@/lib/sanitize-html';
import UserHtml from '@/components/common/UserHtml';
import Avatar from '../common/Avatar';
import CommentSection from './CommentSection';
import AttachmentList from './AttachmentList';
import ZapDialog from './ZapDialog';
import MissingRequiredFields from './MissingRequiredFields';
import RichFieldEditor from './RichFieldEditor';
import { useEditSession } from '@/hooks/useEditSession';

interface WorkItemDetailContentProps {
  workItem: WorkItem;
  comments: TicketComment[];
  /** Files attached to the work item. Absent and empty render the same. */
  attachments?: Attachment[];
  isLoadingComments?: boolean;
  onAddComment?: (comment: string, isInternal?: boolean) => Promise<void>;
  onUploadAttachment?: (file: File) => Promise<Attachment>;
  onUpdate?: (updates: WorkItemEdits) => Promise<void>;
  onZapSent?: (amount: number, message: string) => void | Promise<void>;
  showRequester?: boolean;
  compact?: boolean;
  processTemplate?: string;
}

/** What to tell the user about a refused save. */
function saveErrorMessage(err: unknown): string {
  return err instanceof Error && err.message ? err.message : 'Could not save the change.';
}

/**
 * Why a save was refused, under the field that was being saved. It used to go
 * to the console only, so a refused save looked like a Save button that did
 * nothing (#781).
 */
function SaveError({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-2 text-sm" style={{ color: 'var(--priority-urgent)' }}>
      {message}
    </p>
  );
}

/** The Resolution field: read-only sanitised HTML, or an editor when editing. */
function ResolutionField({
  workItem,
  onUpdate,
  onSaveFailed,
}: {
  workItem: WorkItem;
  onUpdate?: (updates: { resolution?: string }) => Promise<void>;
  /** A save was refused: look again for missing required fields (#781). */
  onSaveFailed?: () => void;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // A pasted picture is still being read into the editor (#789 review).
  const [isReadingPaste, setIsReadingPaste] = useState(false);
  const editSession = useEditSession();
  const latestEditor = useRef<HTMLElement | null>(null);

  const handleStartEdit = () => {
    editSession.next();
    setIsReadingPaste(false);
    // The HTML itself: as plain text, its pictures were lost on save (#789).
    setEditValue(workItem.resolution ?? '');
    setIsEditing(true);
  };

  const handleSave = async () => {
    if (!onUpdate || isReadingPaste) return;
    setIsSaving(true);
    try {
      setSaveError(null);
      await onUpdate({ resolution: editValue });
      editSession.next();
      setIsEditing(false);
    } catch (err) {
      console.error('Failed to save resolution:', err);
      setSaveError(saveErrorMessage(err));
      onSaveFailed?.();
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    editSession.next();
    setIsReadingPaste(false);
    setIsEditing(false);
    setEditValue('');
    setSaveError(null);
  };

  return (
    <div className="card mt-4 p-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-medium uppercase" style={{ color: 'var(--text-muted)' }}>
          Resolution
        </h3>
        {onUpdate && !isEditing && (
          <button
            onClick={handleStartEdit}
            className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
            style={{ color: 'var(--color-brand)' }}
            title="Edit resolution"
          >
            Edit
          </button>
        )}
        {isEditing && (
          <div className="flex items-center gap-2">
            <button
              onClick={handleCancel}
              disabled={isSaving}
              className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
              style={{ color: 'var(--text-muted)' }}
              title="Cancel"
            >
              Cancel
            </button>
            <button
              onClick={handleSave}
              disabled={isSaving || isReadingPaste}
              className="btn-primary flex items-center gap-1 px-3 py-1 text-sm"
              title="Save"
            >
              {isSaving ? (
                <>
                  <Loader2 size={14} className="animate-spin" />
                  Saving...
                </>
              ) : (
                'Save'
              )}
            </button>
          </div>
        )}
      </div>
      {isEditing ? (
        <RichFieldEditor
          initialHtml={editValue}
          onChange={editSession.bind(setEditValue)}
          onPendingChange={editSession.bind(setIsReadingPaste)}
          readOnly={isSaving}
          latestEditor={latestEditor}
          isCurrent={editSession.owns}
          label="Resolution"
          placeholder="Enter resolution..."
          autoFocus
        />
      ) : workItem.resolution ? (
        <UserHtml
          className="prose prose-sm prose-invert user-content max-w-none"
          style={{ color: 'var(--text-secondary)' }}
          html={workItem.resolution}
        />
      ) : (
        <button
          type="button"
          className="text-sm italic"
          style={{ color: 'var(--text-muted)', cursor: onUpdate ? 'pointer' : 'default' }}
          onClick={onUpdate ? handleStartEdit : undefined}
        >
          No resolution
        </button>
      )}
      {saveError && <SaveError message={saveError} />}
    </div>
  );
}

/**
 * The Mitigation field (Risk work items): read-only sanitised HTML, or the
 * Resolution's editor when editing, so a pasted picture is kept (#791).
 */
function MitigationField({
  workItem,
  onUpdate,
  onSaveFailed,
}: {
  workItem: WorkItem;
  onUpdate?: (updates: { mitigation?: string }) => Promise<void>;
  /** A save was refused: look again for missing required fields (#781). */
  onSaveFailed?: () => void;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // A pasted picture is still being read into the editor (#789 review).
  const [isReadingPaste, setIsReadingPaste] = useState(false);
  const editSession = useEditSession();
  const latestEditor = useRef<HTMLElement | null>(null);

  const handleStartEdit = () => {
    editSession.next();
    setIsReadingPaste(false);
    // The HTML itself: as plain text, its pictures were lost on save (#791).
    setEditValue(workItem.mitigation ?? '');
    setIsEditing(true);
  };

  const handleSave = async () => {
    if (!onUpdate || isReadingPaste) return;
    setIsSaving(true);
    try {
      setSaveError(null);
      await onUpdate({ mitigation: editValue });
      editSession.next();
      setIsEditing(false);
    } catch (err) {
      console.error('Failed to save mitigation:', err);
      setSaveError(saveErrorMessage(err));
      onSaveFailed?.();
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    editSession.next();
    setIsReadingPaste(false);
    setIsEditing(false);
    setEditValue('');
    setSaveError(null);
  };

  return (
    <div className="card mt-4 p-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-medium uppercase" style={{ color: 'var(--text-muted)' }}>
          Mitigation
        </h3>
        {onUpdate && !isEditing && (
          <button
            onClick={handleStartEdit}
            className="rounded p-1 transition-colors hover:bg-[var(--surface-hover)]"
            title="Edit mitigation"
          >
            <Pencil size={12} style={{ color: 'var(--text-muted)' }} />
          </button>
        )}
        {isEditing && (
          <div className="flex items-center gap-1">
            <button
              onClick={handleSave}
              disabled={isSaving || isReadingPaste}
              className="rounded p-1 transition-colors hover:bg-[var(--surface-hover)]"
              title="Save"
            >
              {isSaving ? (
                <Loader2
                  size={12}
                  className="animate-spin"
                  style={{ color: 'var(--text-muted)' }}
                />
              ) : (
                <Check size={12} style={{ color: 'var(--color-brand)' }} />
              )}
            </button>
            <button
              onClick={handleCancel}
              disabled={isSaving}
              className="rounded p-1 transition-colors hover:bg-[var(--surface-hover)]"
              title="Cancel"
            >
              <X size={12} style={{ color: 'var(--text-muted)' }} />
            </button>
          </div>
        )}
      </div>
      {isEditing ? (
        <RichFieldEditor
          initialHtml={editValue}
          onChange={editSession.bind(setEditValue)}
          onPendingChange={editSession.bind(setIsReadingPaste)}
          readOnly={isSaving}
          latestEditor={latestEditor}
          isCurrent={editSession.owns}
          label="Mitigation"
          placeholder="Enter mitigation..."
          autoFocus
        />
      ) : workItem.mitigation ? (
        <UserHtml
          className="prose prose-sm prose-invert user-content max-w-none"
          style={{ color: 'var(--text-secondary)' }}
          html={workItem.mitigation}
        />
      ) : (
        <button
          type="button"
          className="text-sm italic"
          style={{ color: 'var(--text-muted)', cursor: onUpdate ? 'pointer' : 'default' }}
          onClick={onUpdate ? handleStartEdit : undefined}
        >
          No mitigation — click to add
        </button>
      )}
      {saveError && <SaveError message={saveError} />}
    </div>
  );
}

/**
 * The body of the work item detail dialog — description, repro steps,
 * resolution and the type-specific fields around them.
 *
 * The rich-text fields hold Azure DevOps HTML and render through `UserHtml`,
 * which sanitises before the markup reaches the DOM (issue #413).
 */
export default function WorkItemDetailContent({
  workItem,
  comments,
  attachments,
  isLoadingComments = false,
  onAddComment,
  onUploadAttachment,
  onUpdate,
  onZapSent,
  showRequester = false,
  compact = false,
  processTemplate,
}: WorkItemDetailContentProps) {
  const [isZapDialogOpen, setIsZapDialogOpen] = useState(false);
  const templateConfig = getTemplateConfig(processTemplate);
  const showResolution = hasResolutionField(workItem.workItemType, templateConfig);
  const showMitigation = hasMitigationField(workItem.workItemType, templateConfig);
  // Internal work items (no "ticket" tag) have no customer-facing surface, so
  // the comment helper should drop the "visible to customers" wording (#372).
  // Default to true when tags are missing so we don't accidentally hide ticket
  // copy from a real ticket whose details haven't fully loaded yet.
  // Everything written on a GitHub issue is public, so there is no internal
  // note to offer there and no customer-facing wording that would be true.
  const isTicket =
    workItem.source === 'github' ? false : workItem.tags ? hasTicketTag(workItem.tags) : true;

  // Edit mode state
  const [isEditing, setIsEditing] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // A refused save is checked again for missing required fields, and the form
  // for them opens if any are found (#781).
  const [recheck, setRecheck] = useState(0);
  const [openWhenFound, setOpenWhenFound] = useState(false);
  const handleSaveFailed = useCallback(() => {
    setOpenWhenFound(true);
    setRecheck((n) => n + 1);
  }, []);
  const handleSaveMissingFields = useCallback(
    async (additionalFields: Record<string, string>) => {
      if (!onUpdate) return;
      await onUpdate({ additionalFields });
      setOpenWhenFound(false);
      setRecheck((n) => n + 1);
    },
    [onUpdate]
  );
  const checksMissingFields =
    Boolean(onUpdate) && workItem.source !== 'github' && !!workItem.project;

  const handleStartEdit = () => {
    setEditTitle(workItem.title);
    setEditDescription(htmlToPlainText(workItem.description));
    setIsEditing(true);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
    setSaveError(null);
    setEditTitle('');
    setEditDescription('');
  };

  const handleSaveEdit = async () => {
    if (!onUpdate) return;
    setIsSaving(true);
    try {
      const updates: { title?: string; description?: string } = {};
      if (editTitle !== workItem.title) {
        updates.title = editTitle;
      }
      const originalText = htmlToPlainText(workItem.description);
      if (editDescription !== originalText) {
        updates.description = editDescription;
      }
      setSaveError(null);
      if (Object.keys(updates).length > 0) {
        await onUpdate(updates);
      }
      setIsEditing(false);
    } catch (err) {
      console.error('Failed to save changes:', err);
      setSaveError(saveErrorMessage(err));
      handleSaveFailed();
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="min-w-0 flex-1 overflow-auto p-4">
      {/* Title with edit controls */}
      <div className="mb-4 flex items-start gap-2">
        {isEditing ? (
          <input
            type="text"
            value={editTitle}
            onChange={(e) => setEditTitle(e.target.value)}
            className="input w-full text-xl font-semibold"
            placeholder="Title"
            autoFocus
          />
        ) : (
          <h2 className="flex-1 text-xl font-semibold" style={{ color: 'var(--text-primary)' }}>
            {workItem.title}
          </h2>
        )}
        {onUpdate && (
          <div className="flex shrink-0 items-center gap-1">
            {isEditing ? (
              <>
                <button
                  onClick={handleCancelEdit}
                  className="flex items-center gap-1 rounded-md px-3 py-1.5 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                  style={{ color: 'var(--text-muted)' }}
                  title="Cancel editing"
                >
                  <X size={14} />
                  Cancel
                </button>
                <button
                  onClick={handleSaveEdit}
                  disabled={isSaving || !editTitle.trim()}
                  className="btn-primary flex items-center gap-1 px-3 py-1.5 text-sm disabled:opacity-50"
                  title="Save changes"
                >
                  {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                  Save
                </button>
              </>
            ) : (
              <button
                onClick={handleStartEdit}
                className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                style={{ color: 'var(--color-brand)' }}
                title="Edit title and description"
              >
                Edit
              </button>
            )}
          </div>
        )}
      </div>

      {/* Original ticket card (requester info for page view) */}
      {showRequester && workItem.requester && (
        <div className="card mb-4 p-4">
          <div className="flex items-start gap-3">
            <Avatar
              name={workItem.requester.displayName}
              image={workItem.requester.avatarUrl}
              size="md"
            />
            <div className="min-w-0 flex-1">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                  {workItem.requester.displayName}
                </span>
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  {format(workItem.createdAt, 'dd MMM yyyy, HH:mm')}
                </span>
              </div>
              {workItem.description ? (
                <UserHtml
                  className="prose prose-sm prose-invert user-content max-w-none"
                  style={{ color: 'var(--text-secondary)' }}
                  html={workItem.description}
                />
              ) : (
                <p className="text-sm italic" style={{ color: 'var(--text-muted)' }}>
                  No description provided
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Description card (for dialog view without requester) */}
      {!showRequester && (
        <div className="card p-4">
          <h3 className="mb-2 text-sm font-medium" style={{ color: 'var(--text-muted)' }}>
            Description
          </h3>
          {isEditing ? (
            <textarea
              value={editDescription}
              onChange={(e) => setEditDescription(e.target.value)}
              className="input min-h-[150px] w-full resize-y text-sm"
              placeholder="Add a description..."
            />
          ) : workItem.description ? (
            <UserHtml
              className="prose prose-sm prose-invert user-content max-w-none"
              style={{ color: 'var(--text-secondary)' }}
              html={workItem.description}
            />
          ) : (
            <p className="text-sm italic" style={{ color: 'var(--text-muted)' }}>
              No description
            </p>
          )}
        </div>
      )}

      {/* A Bug's Repro Steps and System Info, which is where DevOps keeps a
          Bug's text and pictures. The full view showed them; this dialog did
          not, so a Bug opened from a board looked empty. */}
      {workItem.reproSteps && (
        <div className="card mt-4 p-4">
          <h3 className="mb-2 text-sm font-medium" style={{ color: 'var(--text-muted)' }}>
            Repro Steps
          </h3>
          <UserHtml
            className="prose prose-sm prose-invert user-content max-w-none"
            style={{ color: 'var(--text-secondary)' }}
            html={workItem.reproSteps}
          />
        </div>
      )}
      {workItem.systemInfo && (
        <div className="card mt-4 p-4">
          <h3 className="mb-2 text-sm font-medium" style={{ color: 'var(--text-muted)' }}>
            System Info
          </h3>
          <UserHtml
            className="prose prose-sm prose-invert user-content max-w-none"
            style={{ color: 'var(--text-secondary)' }}
            html={workItem.systemInfo}
          />
        </div>
      )}

      {/* Customer Response — Question work items only (issue #398) */}
      {workItem.workItemType === 'Question' && workItem.customerResponse && (
        <div className="card mt-4 p-4">
          <h3 className="mb-2 text-sm font-medium" style={{ color: 'var(--text-muted)' }}>
            Customer Response
          </h3>
          <UserHtml
            className="prose prose-sm prose-invert user-content max-w-none"
            style={{ color: 'var(--text-secondary)' }}
            html={workItem.customerResponse}
          />
        </div>
      )}

      {saveError && <SaveError message={saveError} />}

      {/* Required fields the item is missing, which DevOps refuses every save
          without (#781). */}
      {checksMissingFields && (
        <MissingRequiredFields
          workItemId={workItem.id}
          project={workItem.project}
          workItemType={workItem.workItemType}
          checkKey={`${recheck}-${String(workItem.updatedAt)}`}
          openWhenFound={openWhenFound}
          onSave={handleSaveMissingFields}
        />
      )}

      {/* Resolution (editable) - only for work item types that support it */}
      {showResolution && (
        <ResolutionField workItem={workItem} onUpdate={onUpdate} onSaveFailed={handleSaveFailed} />
      )}
      {showMitigation && (
        <MitigationField workItem={workItem} onUpdate={onUpdate} onSaveFailed={handleSaveFailed} />
      )}

      {/* Attachments. Hidden when there are none -- an empty panel on the many
          work items that have no files would be noise. When there are files it
          has to be visible here: this dialog is where most people read a
          ticket, and previously an attachment could only be found by opening
          the work item in DevOps and knowing to look (#7373). */}
      {attachments && attachments.length > 0 && (
        <div className="card mt-4 p-4">
          <h3 className="mb-3 text-sm font-medium" style={{ color: 'var(--text-muted)' }}>
            Attachments ({attachments.length})
          </h3>
          <AttachmentList attachments={attachments} />
        </div>
      )}
      {/* Comments */}
      {compact ? (
        <div className="card mt-4 p-4">
          <h3 className="mb-3 text-sm font-medium" style={{ color: 'var(--text-muted)' }}>
            Comments
          </h3>
          <CommentSection
            comments={comments}
            isLoading={isLoadingComments}
            onAddComment={onAddComment}
            onUploadAttachment={onUploadAttachment}
            assignee={workItem.assignee}
            onZapClick={() => setIsZapDialogOpen(true)}
            compact
            isTicket={isTicket}
          />
        </div>
      ) : (
        <CommentSection
          comments={comments}
          isLoading={isLoadingComments}
          onAddComment={onAddComment}
          onUploadAttachment={onUploadAttachment}
          assignee={workItem.assignee}
          onZapClick={() => setIsZapDialogOpen(true)}
          isTicket={isTicket}
        />
      )}

      {/* Zap Dialog */}
      {workItem.assignee && isZapDialogOpen && (
        <ZapDialog
          isOpen={isZapDialogOpen}
          onClose={() => setIsZapDialogOpen(false)}
          agent={workItem.assignee}
          ticketId={workItem.id}
          /* The callback itself, not a wrapper around it. A wrapper is a
             function and so always truthy, which defeated the dialog's own
             check that there is somewhere to post a message before it offers
             one -- and it only forwarded (#330). */
          onZapSent={onZapSent}
        />
      )}
    </div>
  );
}
