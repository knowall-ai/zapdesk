'use client';

import { format } from 'date-fns';
import {
  Clock,
  Building2,
  ChevronDown,
  Search,
  Loader2,
  User as UserIcon,
  X,
  Plus,
  Tag,
} from 'lucide-react';
import type { WorkItem, TicketPriority, WorkItemType, EffortHoursUpdate } from '@/types';
import type { WorkItemActions } from '@/hooks/useWorkItemActions';
import Avatar from '../common/Avatar';
import PriorityIndicator from '../common/PriorityIndicator';
import { useClickOutside } from '@/hooks';
import { useTagSaves } from '@/hooks/useTagSaves';
import { assigneeIdentity } from '@/lib/assignee';
import { useCallback, useRef, useState } from 'react';
import EffortHoursField from './EffortHoursField';
import ApprovalField, { type ApprovalUpdate } from './ApprovalField';

interface WorkItemDetailSidebarProps {
  workItem: WorkItem;
  actions: WorkItemActions;
  showRequester?: boolean;
  showAreaPath?: boolean;
  showEffortHours?: boolean;
  canEditAssignee?: boolean;
  canEditPriority?: boolean;
  canEditType?: boolean;
  canEditTags?: boolean;
  onTagsChange?: (tags: string[]) => Promise<void>;
  /** Absent: effort hours are read-only. */
  onEffortChange?: (hours: EffortHoursUpdate) => Promise<void>;
  /** Absent: Approved By and Approved Date are read-only. */
  onApprovalChange?: (update: ApprovalUpdate) => Promise<void>;
}

const priorityOptions: Array<{ value: number; label: TicketPriority }> = [
  { value: 1, label: 'Urgent' },
  { value: 2, label: 'High' },
  { value: 3, label: 'Normal' },
  { value: 4, label: 'Low' },
];

/**
 * The details column of the quick-view dialog: assignee, creator, priority,
 * type, project, area, tags, effort hours and dates. Assignee, priority, type,
 * tags and hours (`onEffortChange`, #7728) are editable when the caller allows
 * it, and read-only otherwise.
 */
export default function WorkItemDetailSidebar({
  workItem,
  actions,
  showRequester = false,
  showAreaPath = false,
  showEffortHours = false,
  canEditAssignee = true,
  canEditPriority = true,
  canEditType = false,
  canEditTags = false,
  onTagsChange,
  onEffortChange,
  onApprovalChange,
}: WorkItemDetailSidebarProps) {
  const [newTag, setNewTag] = useState('');
  const [isAddingTag, setIsAddingTag] = useState(false);
  // One tag change at a time, so a chip removed while a typed tag is still
  // saving is kept too (#833).
  const { isSavingTags, isBusy, saveTags } = useTagSaves(workItem.tags || [], onTagsChange);
  // Set by Escape, so the blur that follows cancels rather than saves.
  const discardTagRef = useRef(false);

  const tagsEditable = canEditTags && !!onTagsChange;

  const handleAddTag = async () => {
    // A second add while one is saving is the blur after Enter (#747).
    if (!onTagsChange || isBusy()) return;
    const tag = newTag.trim();
    if (!tag) {
      setIsAddingTag(false);
      return;
    }
    const currentTags = workItem.tags || [];
    if (currentTags.includes(tag)) {
      setNewTag('');
      setIsAddingTag(false);
      return;
    }
    // On failure the caller has already shown the error. The text stays in
    // the field, so the tag can be tried again rather than retyped.
    if (await saveTags((current) => [...current, tag])) {
      setNewTag('');
      setIsAddingTag(false);
    }
  };

  const cancelAddTag = () => {
    discardTagRef.current = true;
    setIsAddingTag(false);
    setNewTag('');
  };

  const handleRemoveTag = (tagToRemove: string) => {
    // Prevent removing the "ticket" tag
    if (tagToRemove.toLowerCase() === 'ticket') return;
    // Waits for a save already running -- the typed tag the click's blur
    // saves -- and removes the chip from the tags that save left (#833). On
    // failure the caller has already shown the error; the chip stays. A
    // second click while the first removal saves finds the tag already gone
    // and saves nothing, rather than the same tags again with a second toast.
    void saveTags((current) =>
      current.includes(tagToRemove) ? current.filter((t) => t !== tagToRemove) : null
    );
  };
  const closeAssigneeDropdown = useCallback(() => {
    actions.setIsAssigneeDropdownOpen(false);
    actions.setAssigneeSearch('');
  }, [actions]);
  const closePriorityDropdown = useCallback(
    () => actions.setIsPriorityDropdownOpen(false),
    [actions]
  );

  const assigneeDropdownRef = useClickOutside<HTMLDivElement>(
    closeAssigneeDropdown,
    actions.isAssigneeDropdownOpen
  );
  const priorityDropdownRef = useClickOutside<HTMLDivElement>(
    closePriorityDropdown,
    actions.isPriorityDropdownOpen
  );

  const closeTypeDropdown = useCallback(() => actions.setIsTypeDropdownOpen(false), [actions]);
  const typeDropdownRef = useClickOutside<HTMLDivElement>(
    closeTypeDropdown,
    actions.isTypeDropdownOpen
  );

  const assigneeEditable = canEditAssignee && !!actions.handleAssigneeSelect;
  const priorityEditable = canEditPriority && !!actions.handlePrioritySelect;
  const typeEditable = canEditType && !!actions.handleTypeSelect;

  return (
    <div className="space-y-4">
      {/* Assignee - Editable */}
      <div className="relative" ref={assigneeDropdownRef}>
        <label className="mb-1 block text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
          Assignee
        </label>
        <button
          onClick={() => actions.setIsAssigneeDropdownOpen(!actions.isAssigneeDropdownOpen)}
          disabled={!assigneeEditable || actions.isUpdatingAssignee}
          className="flex w-full items-center justify-between rounded p-2 text-left transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          style={{ cursor: assigneeEditable ? 'pointer' : 'default' }}
        >
          {actions.isUpdatingAssignee ? (
            <div className="flex items-center gap-2">
              <Loader2 size={14} className="animate-spin" />
              <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                Updating...
              </span>
            </div>
          ) : workItem.assignee ? (
            <div className="flex items-center gap-2">
              <Avatar
                name={workItem.assignee.displayName}
                image={workItem.assignee.avatarUrl}
                size="sm"
              />
              <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                {workItem.assignee.displayName}
              </span>
            </div>
          ) : (
            <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
              Unassigned
            </span>
          )}
          {assigneeEditable && <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />}
        </button>

        {/* Assignee dropdown */}
        {actions.isAssigneeDropdownOpen && (
          <div
            className="absolute top-full left-0 z-50 mt-1 w-full rounded-md shadow-lg"
            style={{
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border)',
            }}
          >
            {/* Search input */}
            <div className="border-b p-2" style={{ borderColor: 'var(--border)' }}>
              <div className="relative">
                <Search
                  size={14}
                  className="absolute top-1/2 left-2 -translate-y-1/2"
                  style={{ color: 'var(--text-muted)' }}
                />
                <input
                  type="text"
                  placeholder="Search users..."
                  value={actions.assigneeSearch}
                  onChange={(e) => actions.setAssigneeSearch(e.target.value)}
                  className="input w-full pl-7 text-sm"
                  autoFocus
                />
              </div>
            </div>
            {/* Options */}
            <div className="max-h-48 overflow-auto">
              {/* Unassign option */}
              <button
                onClick={() => actions.handleAssigneeSelect(null)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                style={{ color: 'var(--text-muted)', cursor: 'pointer' }}
              >
                <UserIcon size={14} />
                Unassigned
              </button>
              {actions.isLoadingMembers ? (
                <div
                  className="flex items-center justify-center gap-2 p-3"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <Loader2 size={14} className="animate-spin" />
                  Loading...
                </div>
              ) : (
                actions.filteredMembers.map((member) => (
                  <button
                    key={member.id}
                    onClick={() => actions.handleAssigneeSelect(assigneeIdentity(member))}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                    style={{
                      color: 'var(--text-primary)',
                      cursor: 'pointer',
                    }}
                  >
                    <Avatar name={member.displayName} image={member.avatarUrl} size="sm" />
                    {member.displayName}
                  </button>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {/* Created By (Requester) - for tickets */}
      {showRequester && workItem.requester && (
        <div>
          <label className="mb-1 block text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
            Created By
          </label>
          <div className="flex items-center gap-2">
            <Avatar
              name={workItem.requester.displayName}
              image={workItem.requester.avatarUrl}
              size="sm"
            />
            <div>
              <span className="block text-sm" style={{ color: 'var(--text-primary)' }}>
                {workItem.requester.displayName}
              </span>
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                {workItem.requester.email}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Priority - Editable */}
      <div className="relative" ref={priorityDropdownRef}>
        <label className="mb-1 block text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
          Priority
        </label>
        <button
          onClick={() => actions.setIsPriorityDropdownOpen(!actions.isPriorityDropdownOpen)}
          disabled={!priorityEditable || actions.isUpdatingPriority}
          className="flex w-full items-center justify-between rounded p-2 text-left transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          style={{ cursor: priorityEditable ? 'pointer' : 'default' }}
        >
          {actions.isUpdatingPriority ? (
            <div className="flex items-center gap-2">
              <Loader2 size={14} className="animate-spin" />
              <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                Updating...
              </span>
            </div>
          ) : (
            <PriorityIndicator priority={workItem.priority || 'Normal'} showLabel />
          )}
          {priorityEditable && <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />}
        </button>

        {/* Priority dropdown */}
        {actions.isPriorityDropdownOpen && (
          <div
            className="absolute top-full left-0 z-50 mt-1 w-full rounded-md shadow-lg"
            style={{
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border)',
            }}
          >
            {priorityOptions.map((option) => (
              <button
                key={option.value}
                onClick={() => actions.handlePrioritySelect(option.value)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                style={{ cursor: 'pointer' }}
              >
                <PriorityIndicator priority={option.label} showLabel />
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Type - Editable */}
      {workItem.workItemType && (
        <div className="relative" ref={typeDropdownRef}>
          <label className="mb-1 block text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
            Type
          </label>
          {typeEditable ? (
            <>
              <button
                onClick={() => actions.setIsTypeDropdownOpen(!actions.isTypeDropdownOpen)}
                disabled={actions.isUpdatingType}
                className="flex w-full cursor-pointer items-center justify-between rounded p-2 text-left transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {actions.isUpdatingType ? (
                  <div className="flex items-center gap-2">
                    <Loader2 size={14} className="animate-spin" />
                    <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Updating...
                    </span>
                  </div>
                ) : (
                  <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                    {workItem.workItemType}
                  </span>
                )}
                <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
              </button>
              {actions.isTypeDropdownOpen && (
                <div
                  className="absolute top-full left-0 z-50 mt-1 max-h-48 w-full overflow-y-auto rounded-md shadow-lg"
                  style={{
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border)',
                  }}
                >
                  {actions.isLoadingTypes ? (
                    <div
                      className="flex items-center justify-center gap-2 p-3"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Loader2 size={14} className="animate-spin" />
                      Loading...
                    </div>
                  ) : (
                    actions.availableTypes.map((type: WorkItemType) => (
                      <button
                        key={type.name}
                        onClick={() => actions.handleTypeSelect(type.name)}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                        style={{
                          color:
                            type.name === workItem.workItemType
                              ? 'var(--color-brand)'
                              : 'var(--text-primary)',
                          cursor: 'pointer',
                        }}
                      >
                        {type.name}
                      </button>
                    ))
                  )}
                </div>
              )}
            </>
          ) : (
            <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
              {workItem.workItemType}
            </span>
          )}
        </div>
      )}

      {/* Approval, below Type: who approved it and when, editable when the
          type has the fields. */}
      <ApprovalField
        itemId={workItem.id}
        project={workItem.project}
        workItemType={workItem.workItemType}
        approvedBy={workItem.approvedBy}
        approvedDate={workItem.approvedDate}
        onSave={onApprovalChange}
      />

      {/* Project */}
      {workItem.project && (
        <div>
          <label className="mb-1 block text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
            Project
          </label>
          <div className="flex items-center gap-2">
            <Building2 size={16} style={{ color: 'var(--text-muted)' }} />
            <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
              {workItem.project}
            </span>
          </div>
        </div>
      )}

      {/* Area Path - for work items */}
      {showAreaPath && workItem.areaPath && (
        <div>
          <label className="mb-1 block text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
            Area
          </label>
          <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            {workItem.areaPath}
          </span>
        </div>
      )}

      {/* Tags */}
      <div>
        <label
          className="mb-1 flex items-center gap-1 text-xs uppercase"
          style={{ color: 'var(--text-muted)' }}
        >
          <Tag size={12} />
          Tags
        </label>
        <div className="flex flex-wrap gap-1">
          {(workItem.tags || []).map((tag) => (
            <span
              key={tag}
              className="flex items-center gap-1 rounded px-2 py-0.5 text-xs"
              style={{
                backgroundColor: 'var(--surface-hover)',
                color: 'var(--text-secondary)',
              }}
            >
              {tag}
              {tagsEditable && tag.toLowerCase() !== 'ticket' && (
                <button
                  type="button"
                  // Not disabled while saving: the blur that saves a typed tag
                  // lands before this click, and a disabled button drops it (#833).
                  onClick={() => handleRemoveTag(tag)}
                  className="ml-0.5 rounded-full transition-colors hover:bg-[var(--surface)]"
                  style={{ color: 'var(--text-muted)', cursor: 'pointer' }}
                  title={`Remove tag "${tag}"`}
                  aria-label={`Remove tag ${tag}`}
                >
                  <X size={10} />
                </button>
              )}
            </span>
          ))}
          {tagsEditable && (
            <>
              {isAddingTag ? (
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={newTag}
                    onChange={(e) => setNewTag(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleAddTag();
                      if (e.key === 'Escape') {
                        // Escape cancels the tag, not the whole dialog: the
                        // dialog also closes on Escape from the document.
                        e.stopPropagation();
                        cancelAddTag();
                      }
                    }}
                    // Only Enter used to save. A tag typed and then left --
                    // clicking elsewhere, or closing the dialog -- was dropped
                    // without a word, so it never reached DevOps (#747).
                    onBlur={() => {
                      if (discardTagRef.current) {
                        discardTagRef.current = false;
                        return;
                      }
                      void handleAddTag();
                    }}
                    placeholder="New tag..."
                    autoFocus
                    disabled={isSavingTags}
                    className="rounded border px-2 py-0.5 text-xs"
                    style={{
                      backgroundColor: 'var(--surface)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-primary)',
                      width: '100px',
                    }}
                  />
                  {isSavingTags && (
                    <Loader2
                      size={12}
                      className="animate-spin"
                      style={{ color: 'var(--text-muted)' }}
                    />
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    discardTagRef.current = false;
                    setIsAddingTag(true);
                  }}
                  className="flex items-center gap-0.5 rounded px-2 py-0.5 text-xs transition-colors hover:bg-[var(--surface-hover)]"
                  style={{
                    color: 'var(--color-brand)',
                    cursor: 'pointer',
                    border: '1px dashed var(--border)',
                  }}
                >
                  <Plus size={10} />
                  Add
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Hours Summary - for work items. Rendered even when the hours are unset,
          so "0h remaining" is stated rather than the row vanishing. */}
      {showEffortHours && (
        <div>
          {/* The unit is named here, not left to the `h` suffix alone. The label
              this replaced said "Hours", which stated it; renaming to Effort
              Tracking took that away without putting it anywhere else. */}
          <label className="mb-1 block text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
            Effort Tracking (hours)
          </label>
          <EffortHoursField
            completedWork={workItem.completedWork}
            remainingWork={workItem.remainingWork}
            onSave={onEffortChange}
          />
        </div>
      )}

      {/* Dates */}
      <div>
        <label className="mb-1 block text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
          Created
        </label>
        <div className="flex items-center gap-2">
          <Clock size={14} style={{ color: 'var(--text-muted)' }} />
          <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            {format(workItem.createdAt, 'dd MMM yyyy, HH:mm')}
          </span>
        </div>
      </div>

      <div>
        <label className="mb-1 block text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
          Last Updated
        </label>
        <div className="flex items-center gap-2">
          <Clock size={14} style={{ color: 'var(--text-muted)' }} />
          <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            {format(workItem.updatedAt, 'dd MMM yyyy, HH:mm')}
          </span>
        </div>
      </div>
    </div>
  );
}
