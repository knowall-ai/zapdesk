'use client';

import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { format } from 'date-fns';
import {
  ArrowLeft,
  ExternalLink,
  Clock,
  Building2,
  Send,
  Paperclip,
  ChevronDown,
  Search,
  Loader2,
  User as UserIcon,
  Zap,
  Info,
  X,
  Plus,
  Tag,
  Trash2,
  Lock,
  Minimize2,
  Pencil,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useMentionableUsers } from '@/hooks/useMentionableUsers';
import type {
  Ticket,
  TicketComment,
  User,
  TicketPriority,
  WorkItemState,
  WorkItemType,
  WorkItemUpdate,
  Attachment,
  EffortHoursUpdate,
} from '@/types';
import { ALLOWED_ATTACHMENT_TYPES } from '@/types';
import { ensureActiveState } from '@/types';
import { sanitizeUserHtml } from '@/lib/sanitize-html';
import UserHtml from '@/components/common/UserHtml';
import { useImageViewer } from '@/components/common/ImageViewer';
import {
  formatFileSize,
  validateFile,
  rewriteAttachmentUrls,
  buildAttachmentProxyUrl,
  attachedFilesHtml,
} from '@/lib/attachment-utils';
import { emailFromTag, hasEmailTag, hasTicketTag, tagsAtCreation } from '@/lib/tags';
import { exitFullViewHref, reachedByInAppNavigation } from '@/lib/full-view';
import StatusBadge from '../common/StatusBadge';
import Avatar from '../common/Avatar';
import PriorityIndicator from '../common/PriorityIndicator';
import SLABadge from '../common/SLABadge';
import SlaPausedNote from '../common/SlaPausedNote';
import MentionInput from '../common/MentionInput';
import FileIcon from '../common/FileIcon';
import ZapDialog from './ZapDialog';
import AttachmentList from './AttachmentList';
import EffortHoursField from './EffortHoursField';
import MissingRequiredFields from './MissingRequiredFields';
import RichFieldEditor from './RichFieldEditor';
import { useEditSession } from '@/hooks/useEditSession';
import ApprovalField, { type ApprovalUpdate } from './ApprovalField';
import TicketHistory from './TicketHistory';
import RequiredFieldsDialog from './RequiredFieldsDialog';
import {
  fetchStateRequirements,
  valuesToSend,
  type RequiredField,
} from '@/hooks/useWorkItemActions';
import {
  getTemplateConfig,
  hasMitigationField,
  hasResolutionField,
} from '@/config/process-templates';
import { useClickOutside } from '@/hooks';
import { useDevOpsApi } from '@/hooks/useDevOpsApi';
import { assigneeIdentity } from '@/lib/assignee';
import { orderComments, useCommentOrder } from '@/lib/comment-order';
import { formatUkTime } from '@/lib/uk-time';
import CommentOrderToggle from './CommentOrderToggle';
import { MAX_TITLE_LENGTH, titleProblem } from '@/lib/ticket-title';

type DetailTab = 'details' | 'history';

interface TicketDetailProps {
  ticket: Ticket;
  comments: TicketComment[];
  history?: WorkItemUpdate[];
  historyLoading?: boolean;
  onAddComment?: (comment: string, isInternal?: boolean) => Promise<void>;
  onStateChange?: (state: string, additionalFields?: Record<string, string>) => Promise<void>;
  onAssigneeChange?: (assigneeId: string | null) => Promise<void>;
  onPriorityChange?: (priority: number) => Promise<void>;
  onTypeChange?: (type: string, additionalFields?: Record<string, string>) => Promise<void>;
  onTagsChange?: (tags: string[]) => Promise<void>;
  onDescriptionChange?: (description: string) => Promise<void>;
  /** Omitted where the reader may not rename the ticket; the control is then absent. */
  onTitleChange?: (title: string) => Promise<void>;
  onResolutionChange?: (resolution: string) => Promise<void>;
  onMitigationChange?: (mitigation: string) => Promise<void>;
  /**
   * Save required fields the item is missing (#781). Absent: the notice and
   * its form are not shown.
   */
  onRequiredFieldsSave?: (fields: Record<string, string>) => Promise<void>;
  onEffortChange?: (hours: EffortHoursUpdate) => Promise<void>;
  /** Absent: Approved By and Approved Date are read-only. */
  onApprovalChange?: (update: ApprovalUpdate) => Promise<void>;
  onUploadAttachment?: (file: File) => Promise<Attachment>;
  onRefreshTicket?: () => Promise<void>;
  // Move to DevOps Recycle Bin. Caller is responsible for navigation/refresh
  // after success (issue #374).
  onDelete?: () => Promise<void>;
  processTemplate?: string;
}

/** One empty list, so "no states yet" is the same value on every render. */
const NO_STATES: WorkItemState[] = [];

const priorityOptions: Array<{ value: number; label: TicketPriority }> = [
  { value: 1, label: 'Urgent' },
  { value: 2, label: 'High' },
  { value: 3, label: 'Normal' },
  { value: 4, label: 'Low' },
];

/**
 * The full-page ticket view: description, fields, attachments and comments.
 *
 * Every field that holds Azure DevOps HTML renders through `UserHtml`. The one
 * exception is the description editor, which is `contentEditable` and carries a
 * `ref`, so it cannot be a component — it sets sanitised markup directly, and
 * sanitises again on save (issue #413).
 */
export default function TicketDetail({
  ticket,
  comments,
  history = [],
  historyLoading = false,
  onAddComment,
  onStateChange,
  onAssigneeChange,
  onPriorityChange,
  onTypeChange,
  onTagsChange,
  onDescriptionChange,
  onTitleChange,
  onResolutionChange,
  onMitigationChange,
  onRequiredFieldsSave,
  onEffortChange,
  onApprovalChange,
  onUploadAttachment,
  onRefreshTicket,
  onDelete,
  processTemplate,
}: TicketDetailProps) {
  const router = useRouter();
  // A refused save is checked again for missing required fields, and the form
  // for them opens if any are found (#781).
  const [missingFieldsCheck, setMissingFieldsCheck] = useState(0);
  const [openMissingFields, setOpenMissingFields] = useState(false);
  const recheckMissingFields = () => {
    setOpenMissingFields(true);
    setMissingFieldsCheck((n) => n + 1);
  };
  const templateConfig = getTemplateConfig(processTemplate);
  const showResolution = hasResolutionField(ticket.workItemType, templateConfig);
  const showMitigation = hasMitigationField(ticket.workItemType, templateConfig);
  // Items without the "ticket" tag are internal work items (created from the
  // Kanban Board, etc.) — they have no customer-facing surface so the page
  // should read as a Work Item, not a Ticket (issue #372).
  const isTicket = hasTicketTag(ticket.tags);
  const [activeTab, setActiveTab] = useState<DetailTab>('details');
  const commentOrder = useCommentOrder();
  const [newComment, setNewComment] = useState('');

  // Public is the default because it is the common action and matches what
  // agents expect from Zendesk. The cost is real and worth naming rather than
  // dressing up: an agent who means to leave an internal note and forgets to
  // switch sends it to the customer. Defaulting to internal would trade that
  // for a reply the customer never receives, which is quieter and arguably
  // worse. The mitigation is making the internal state unmistakable, not
  // pretending the trade does not exist.
  const [isInternalNote, setIsInternalNote] = useState(false);

  // Where "Exit full view" returns to: the list or board this was opened from,
  // with the ticket's quick view open again (#7727). Read after mount, as the
  // address is not available while rendering on the server.
  const [exitHref, setExitHref] = useState<string | null>(null);
  const [cameFromApp, setCameFromApp] = useState(false);
  useEffect(() => {
    setExitHref(exitFullViewHref(ticket.id));
    setCameFromApp(reachedByInAppNavigation());
  }, [ticket.id]);
  const leaveFullView = () => {
    // A ticket opened from an email used to go "back" to an auth page: the
    // link signs the reader in, and the sign-in redirects leave history
    // entries behind (7771). So the browser's history is only trusted when
    // this page was reached by navigating inside ZapDesk -- the dashboard,
    // reports and boards link here without recording an origin, and back
    // must still return to them.
    if (exitHref) router.push(exitHref);
    else if (cameFromApp) router.back();
    else router.push(isTicket ? '/tickets' : '/kanban');
  };
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isZapDialogOpen, setIsZapDialogOpen] = useState(false);
  const [isDetailsSidebarOpen, setIsDetailsSidebarOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const { get: devOpsGet } = useDevOpsApi();

  const handleDeleteClick = async () => {
    if (!onDelete || isDeleting) return;
    const confirmed = window.confirm(
      `Move "${ticket.title}" (#${ticket.id}) to the DevOps Recycle Bin?\n\nIt will be removed from ZapDesk views. You can restore it from the DevOps Recycle Bin if needed.`
    );
    if (!confirmed) return;
    setIsDeleting(true);
    // Don't swallow — let the consumer's onDelete decide how to surface
    // failure (toast, redirect, etc.). finally guarantees the button is
    // re-enabled either way.
    try {
      await onDelete();
    } finally {
      setIsDeleting(false);
    }
  };

  // State editing
  const [isStateDropdownOpen, setIsStateDropdownOpen] = useState(false);
  /**
   * The states last read, with the type and project they were read for. The
   * menu shows them only while those still match the ticket, so a type change
   * empties it at once and an answer for the previous type that lands late is
   * never shown (#725).
   */
  const [loadedStates, setLoadedStates] = useState<{
    key: string;
    states: WorkItemState[];
    failed: boolean;
  } | null>(null);
  const statesKey = `${ticket.workItemType ?? ''}|${ticket.project ?? ''}`;
  const availableStates = loadedStates?.key === statesKey ? loadedStates.states : NO_STATES;
  const statesLoadFailed = loadedStates?.key === statesKey && loadedStates.failed;
  const statesKeyRef = useRef(statesKey);
  // Set in the commit, not a passive effect: an answer can land between the
  // two, and must already see the new key to be dropped.
  useLayoutEffect(() => {
    statesKeyRef.current = statesKey;
  }, [statesKey]);
  // The type and project a states request is out for. "Loading..." shows only
  // while that is the ticket's current one: switched away and back to a type
  // whose states are held, no request is made, and the other type's pending
  // request must not leave the menu loading (#725).
  const [pendingStatesKey, setPendingStatesKey] = useState<string | null>(null);
  const isLoadingStates = pendingStatesKey === statesKey;
  /** The newest states request; two can be out for the same type at once. */
  const statesRequestRef = useRef(0);
  const [isUpdatingState, setIsUpdatingState] = useState(false);

  // The dialog offers the wording and the sender may change it (#330), so what
  // arrives here is already what should be posted -- the app no longer writes
  // the note itself.
  const handleZapSent = async (amount: number, message: string) => {
    // The rejection is left to travel for the same reason as in the quick
    // view: the dialog holds the sender's message, and only it can keep that
    // on screen when the write fails.
    if (onAddComment) {
      await onAddComment(message);
    }
  };

  // Assignee editing state
  const [isAssigneeDropdownOpen, setIsAssigneeDropdownOpen] = useState(false);
  const [assigneeSearch, setAssigneeSearch] = useState('');
  const [teamMembers, setTeamMembers] = useState<User[]>([]);
  const [isLoadingMembers, setIsLoadingMembers] = useState(false);
  const [isUpdatingAssignee, setIsUpdatingAssignee] = useState(false);

  // Priority editing state
  const [isPriorityDropdownOpen, setIsPriorityDropdownOpen] = useState(false);
  const [isUpdatingPriority, setIsUpdatingPriority] = useState(false);

  // Type editing state
  const [isTypeDropdownOpen, setIsTypeDropdownOpen] = useState(false);
  const [availableTypes, setAvailableTypes] = useState<WorkItemType[]>([]);
  const [isLoadingTypes, setIsLoadingTypes] = useState(false);
  const [isUpdatingType, setIsUpdatingType] = useState(false);

  // Pending type change (required fields)
  const [pendingTypeChange, setPendingTypeChange] = useState<{
    type: string;
    requiredFields: RequiredField[];
  } | null>(null);
  const [pendingTypeFieldValues, setPendingTypeFieldValues] = useState<Record<string, string>>({});
  // Keyed by project, not cleared on change: a request already in flight could
  // otherwise land afterwards and put one project's people in another's picker
  // (raised in review on #652).
  const [loadedMembers, setLoadedMembers] = useState<{ project: string; members: User[] }>({
    project: '',
    members: [],
  });
  const [isLoadingRequiredFieldMembers, setIsLoadingRequiredFieldMembers] = useState(false);
  const requiredFieldMembers = useMemo(
    () => (loadedMembers.project === (ticket.project ?? '') ? loadedMembers.members : []),
    [loadedMembers, ticket.project]
  );
  const [pendingTypeMemberSearch, setPendingTypeMemberSearch] = useState('');

  // A state change waiting on fields the process requires (#651). The
  // ticket page keeps its own copy of these controls rather than using
  // useWorkItemActions, so the prompt lives here too; both ask the same
  // question through the same helper.
  const [pendingStateChange, setPendingStateChange] = useState<{
    state: string;
    requiredFields: RequiredField[];
  } | null>(null);
  const [pendingStateFieldValues, setPendingStateFieldValues] = useState<Record<string, string>>(
    {}
  );
  const [pendingStateMemberSearch, setPendingStateMemberSearch] = useState('');

  const filteredPendingStateMembers = useMemo(() => {
    const needle = pendingStateMemberSearch.trim().toLowerCase();
    return requiredFieldMembers
      .filter((member) => {
        const stakeholder =
          member.accessLevel?.toLowerCase().includes('stakeholder') ||
          member.licenseType?.toLowerCase().includes('stakeholder');
        return !stakeholder;
      })
      .filter(
        (member) =>
          !needle ||
          member.displayName.toLowerCase().includes(needle) ||
          member.email?.toLowerCase().includes(needle)
      )
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [requiredFieldMembers, pendingStateMemberSearch]);

  const filteredPendingTypeMembers = useMemo(() => {
    return requiredFieldMembers
      .filter((member) => {
        const isStakeholder =
          member.accessLevel?.toLowerCase().includes('stakeholder') ||
          member.licenseType?.toLowerCase().includes('stakeholder');
        return !isStakeholder;
      })
      .filter((member) => {
        if (!pendingTypeMemberSearch) return true;
        const search = pendingTypeMemberSearch.toLowerCase();
        return (
          member.displayName.toLowerCase().includes(search) ||
          member.email?.toLowerCase().includes(search)
        );
      })
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [requiredFieldMembers, pendingTypeMemberSearch]);

  // Description editing state
  const [isEditingDescription, setIsEditingDescription] = useState(false);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [isSavingTitle, setIsSavingTitle] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const editTitleButtonRef = useRef<HTMLButtonElement>(null);
  // Set only by an explicit exit -- Escape, or a save that went through -- so
  // the first render of a ticket cannot move focus to the pencil.
  const returnFocusToEditTitle = useRef(false);
  const [isSavingDescription, setIsSavingDescription] = useState(false);
  const mentionNames = useMentionableUsers();
  const descriptionRef = useRef<HTMLDivElement>(null);
  // The description is a raw editable element rather than a <UserHtml>, so it
  // opens pictures full screen itself (#796) -- only while it is not being edited.
  const descriptionImages = useImageViewer(!isEditingDescription, descriptionRef);
  // While editing, the DOM is the source of truth for the save
  // (handleSaveDescription reads innerHTML back), so it must hold the
  // original DevOps URLs — otherwise an unrelated edit would persist
  // our relative /api/devops/attachments/... proxy URLs to DevOps,
  // where they are meaningless. Rewrite only for read-only display.
  const descriptionMarkup = sanitizeUserHtml(
    isEditingDescription ? ticket.description || '' : rewriteAttachmentUrls(ticket.description)
  );
  // React rewrites the markup whenever this object is a new one, not only when
  // the HTML changes; a rewrite replaces the picture the image viewer hands
  // focus back to (#796). So the object only changes with the HTML.
  const descriptionHtml = useMemo(() => ({ __html: descriptionMarkup }), [descriptionMarkup]);

  // Tag editing state
  const [newTagInput, setNewTagInput] = useState('');
  const [isAddingTag, setIsAddingTag] = useState(false);
  const [isSavingTags, setIsSavingTags] = useState(false);
  // Read synchronously, so a blur that lands in the same tick as Enter cannot
  // save the tag a second time before the state above re-renders (#828).
  const savingTagsRef = useRef(false);
  // Set by Escape, so the blur that follows cancels rather than saves.
  const discardTagRef = useRef(false);

  const handleAddTag = async () => {
    if (!onTagsChange || savingTagsRef.current) return;
    const tag = newTagInput.trim();
    if (!tag) {
      setIsAddingTag(false);
      return;
    }
    if (ticket.tags.includes(tag)) {
      setNewTagInput('');
      setIsAddingTag(false);
      return;
    }
    savingTagsRef.current = true;
    setIsSavingTags(true);
    try {
      await onTagsChange([...ticket.tags, tag]);
      setNewTagInput('');
      setIsAddingTag(false);
    } catch {
      // The caller has already shown the error. The text stays in the field,
      // so the tag can be tried again rather than retyped.
    } finally {
      savingTagsRef.current = false;
      setIsSavingTags(false);
    }
  };

  const cancelAddTag = () => {
    discardTagRef.current = true;
    setIsAddingTag(false);
    setNewTagInput('');
  };

  const handleRemoveTag = async (tagToRemove: string) => {
    if (!onTagsChange || savingTagsRef.current) return;
    if (tagToRemove.toLowerCase() === 'ticket') return;
    savingTagsRef.current = true;
    setIsSavingTags(true);
    try {
      await onTagsChange(ticket.tags.filter((t) => t !== tagToRemove));
    } catch {
      // The caller has already shown the error; the chip stays.
    } finally {
      savingTagsRef.current = false;
      setIsSavingTags(false);
    }
  };

  // Resolution editing state
  const [isEditingResolution, setIsEditingResolution] = useState(false);
  const [isSavingResolution, setIsSavingResolution] = useState(false);
  const [editResolution, setEditResolution] = useState('');
  // A pasted picture is still being read into the editor (#789 review).
  const [isReadingResolutionPaste, setIsReadingResolutionPaste] = useState(false);
  const resolutionSession = useEditSession();
  const latestResolutionEditor = useRef<HTMLElement | null>(null);

  // Mitigation editing state
  const [isEditingMitigation, setIsEditingMitigation] = useState(false);
  const [isSavingMitigation, setIsSavingMitigation] = useState(false);
  const [editMitigation, setEditMitigation] = useState('');
  // Rich like the Resolution, so a pasted picture is kept (#791).
  const [isReadingMitigationPaste, setIsReadingMitigationPaste] = useState(false);
  const mitigationSession = useEditSession();
  const latestMitigationEditor = useRef<HTMLElement | null>(null);

  // Attachment state
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  // Uploaded, but the reply naming them not yet posted. Kept until it is, so
  // a failed send can be retried without dropping the files from the reply.
  const [uploadedFiles, setUploadedFiles] = useState<Attachment[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isUploadingFiles, setIsUploadingFiles] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Click-outside handlers for dropdowns
  const closeStateDropdown = useCallback(() => setIsStateDropdownOpen(false), []);
  const closeAssigneeDropdown = useCallback(() => {
    setIsAssigneeDropdownOpen(false);
    setAssigneeSearch('');
  }, []);
  const closePriorityDropdown = useCallback(() => setIsPriorityDropdownOpen(false), []);
  const closeTypeDropdown = useCallback(() => setIsTypeDropdownOpen(false), []);

  const stateDropdownRef = useClickOutside<HTMLDivElement>(closeStateDropdown, isStateDropdownOpen);
  const assigneeDropdownRef = useClickOutside<HTMLDivElement>(
    closeAssigneeDropdown,
    isAssigneeDropdownOpen
  );
  const priorityDropdownRef = useClickOutside<HTMLDivElement>(
    closePriorityDropdown,
    isPriorityDropdownOpen
  );
  const typeDropdownRef = useClickOutside<HTMLDivElement>(closeTypeDropdown, isTypeDropdownOpen);

  // Fetch available states when the menu opens, and again for a new type or
  // project. Nothing to show -- a failed or empty answer -- is asked for again
  // the next time the menu opens.
  useEffect(() => {
    if (isStateDropdownOpen && availableStates.length === 0) {
      fetchAvailableStates(statesKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStateDropdownOpen, statesKey]);

  const fetchAvailableStates = async (key: string) => {
    const request = ++statesRequestRef.current;
    setPendingStatesKey(key);
    let states: WorkItemState[] = [];
    try {
      // This ticket's own type in its own project, as the quick view asks:
      // without them the route answers every default type's states in the
      // first project, and a Task with no Resolved state was offered Resolved
      // (#725).
      const params = new URLSearchParams();
      if (ticket.workItemType) params.set('type', ticket.workItemType);
      if (ticket.project) params.set('project', ticket.project);
      const query = params.toString();
      const response = await devOpsGet(`/api/devops/workitem-states${query ? `?${query}` : ''}`);
      if (response.ok) {
        const data = await response.json();
        const answered: WorkItemState[] = data.allStates || [];
        // A named type gets exactly its states. The Active fallback is for the
        // mixed list only: added to a type without Active, it offered a state
        // the type cannot take (#725).
        states = ticket.workItemType ? answered : ensureActiveState(answered);
      }
    } catch (err) {
      console.error('Failed to fetch work item states:', err);
    }
    // Superseded: a newer request is out (the menu was reopened, or the type
    // changed), and only that one may end the loading or set the list (#725).
    if (request !== statesRequestRef.current) return;
    setPendingStatesKey((pending) => (pending === key ? null : pending));
    // An answer for a type or project the ticket no longer has is dropped.
    if (statesKeyRef.current !== key) return;
    setLoadedStates({ key, states, failed: states.length === 0 });
  };

  /** People for an identity field's picker, loaded once per ticket. */
  const loadRequiredFieldMembers = useCallback(async () => {
    if (!ticket.project) return;
    const forProject = ticket.project;
    setIsLoadingRequiredFieldMembers(true);
    try {
      const response = await devOpsGet(
        `/api/devops/projects/${encodeURIComponent(forProject)}/members`,
        // Nothing else bounds this, and the picker waits on it.
        { signal: AbortSignal.timeout(10_000) }
      );
      if (response.ok) {
        const data = await response.json();
        setLoadedMembers({ project: forProject, members: data.members || [] });
      }
    } catch (err) {
      console.error('Failed to fetch members:', err);
    } finally {
      setIsLoadingRequiredFieldMembers(false);
    }
  }, [ticket.project, devOpsGet]);

  const handleStateSelect = async (state: string) => {
    if (!onStateChange) return;

    // A process can require fields only on certain transitions, and they have
    // to go in the same revision as the state -- so ask before moving (#651).
    if (ticket.project) {
      setIsUpdatingState(true);
      let fields: RequiredField[] = [];
      try {
        fields = await fetchStateRequirements(devOpsGet, ticket.id, ticket.project, state);
      } finally {
        setIsUpdatingState(false);
      }
      if (fields.length > 0) {
        setIsStateDropdownOpen(false);
        setPendingStateChange({ state, requiredFields: fields });
        setPendingStateFieldValues({});
        setPendingStateMemberSearch('');
        if (fields.some((f) => f.isIdentity) && requiredFieldMembers.length === 0) {
          void loadRequiredFieldMembers();
        }
        return;
      }
    }

    setIsUpdatingState(true);
    try {
      await onStateChange(state);
    } catch {
      // The page has already said why (a toast). Closing the menu either way
      // keeps it from sitting open as if the choice had not been made (#725).
    } finally {
      setIsStateDropdownOpen(false);
      setIsUpdatingState(false);
    }
  };

  const handleConfirmPendingStateChange = async (options?: { skipOptional?: boolean }) => {
    if (!pendingStateChange || !onStateChange) return;
    setIsUpdatingState(true);
    try {
      await onStateChange(
        pendingStateChange.state,
        valuesToSend(
          pendingStateChange.requiredFields,
          pendingStateFieldValues,
          options?.skipOptional
        )
      );
      setPendingStateChange(null);
      setPendingStateFieldValues({});
      setPendingStateMemberSearch('');
    } finally {
      setIsUpdatingState(false);
    }
  };

  const handleCancelPendingStateChange = () => {
    setPendingStateChange(null);
    setPendingStateFieldValues({});
    setPendingStateMemberSearch('');
  };

  // Fetch available types when type dropdown opens
  useEffect(() => {
    if (isTypeDropdownOpen && availableTypes.length === 0 && ticket.project) {
      fetchAvailableTypes();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTypeDropdownOpen, ticket.project]);

  const fetchAvailableTypes = async () => {
    if (!ticket.project) return;
    setIsLoadingTypes(true);
    try {
      const response = await devOpsGet(
        `/api/devops/projects/${encodeURIComponent(ticket.project)}/workitemtypes`
      );
      if (response.ok) {
        const data = await response.json();
        setAvailableTypes(data.types || []);
      }
    } catch (err) {
      console.error('Failed to fetch work item types:', err);
    } finally {
      setIsLoadingTypes(false);
    }
  };

  const handleTypeSelect = async (typeName: string) => {
    if (!onTypeChange || typeName === ticket.workItemType) return;

    // Check for required fields first
    if (ticket.project) {
      setIsTypeDropdownOpen(false);
      try {
        const response = await devOpsGet(
          `/api/devops/projects/${encodeURIComponent(ticket.project)}/required-fields?workItemType=${encodeURIComponent(typeName)}`
        );
        if (response.ok) {
          const data = await response.json();
          const fields: RequiredField[] = data.fields || [];
          if (fields.length > 0) {
            setPendingTypeChange({ type: typeName, requiredFields: fields });
            setPendingTypeFieldValues({});
            setPendingTypeMemberSearch('');

            // Pre-fetch team members for people picker fields
            // Identity fields are now reported by the field itself; the name
            // check stays for the type endpoint's older answers (#651).
            const hasPeopleField = fields.some(
              (f) => f.isIdentity || f.referenceName === 'Custom.FoundBy'
            );
            if (hasPeopleField) await loadRequiredFieldMembers();
            return;
          }
        }
      } catch (err) {
        console.error('Failed to fetch required fields:', err);
      }
    }

    // No required fields — proceed directly
    setIsUpdatingType(true);
    try {
      await onTypeChange(typeName);
      setIsTypeDropdownOpen(false);
    } finally {
      setIsUpdatingType(false);
    }
  };

  const handleConfirmPendingTypeChange = async () => {
    if (!pendingTypeChange || !onTypeChange) return;
    setIsUpdatingType(true);
    try {
      await onTypeChange(pendingTypeChange.type, pendingTypeFieldValues);
      setPendingTypeChange(null);
      setPendingTypeFieldValues({});
      setPendingTypeMemberSearch('');
    } finally {
      setIsUpdatingType(false);
    }
  };

  const handleCancelPendingTypeChange = () => {
    setPendingTypeChange(null);
    setPendingTypeFieldValues({});
    setPendingTypeMemberSearch('');
  };

  // Fetch team members when assignee dropdown opens
  useEffect(() => {
    if (isAssigneeDropdownOpen && teamMembers.length === 0 && ticket.project) {
      fetchTeamMembers();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAssigneeDropdownOpen, ticket.project]);

  const fetchTeamMembers = async () => {
    if (!ticket.project) return;
    setIsLoadingMembers(true);
    try {
      const response = await fetch(
        `/api/devops/projects/${encodeURIComponent(ticket.project)}/members`
      );
      if (response.ok) {
        const data = await response.json();
        setTeamMembers(data.members || []);
      }
    } catch (err) {
      console.error('Failed to fetch team members:', err);
    } finally {
      setIsLoadingMembers(false);
    }
  };

  // Filter members based on search (exclude stakeholders)
  const filteredMembers = useMemo(() => {
    return teamMembers
      .filter((member) => {
        const isStakeholder =
          member.accessLevel?.toLowerCase().includes('stakeholder') ||
          member.licenseType?.toLowerCase().includes('stakeholder');
        return !isStakeholder;
      })
      .filter((member) => {
        if (!assigneeSearch) return true;
        const search = assigneeSearch.toLowerCase();
        return (
          member.displayName.toLowerCase().includes(search) ||
          member.email?.toLowerCase().includes(search)
        );
      })
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [teamMembers, assigneeSearch]);

  const handleAssigneeSelect = async (memberId: string | null) => {
    if (!onAssigneeChange) return;
    setIsUpdatingAssignee(true);
    try {
      await onAssigneeChange(memberId);
      setIsAssigneeDropdownOpen(false);
      setAssigneeSearch('');
    } finally {
      setIsUpdatingAssignee(false);
    }
  };

  const handlePrioritySelect = async (priority: number) => {
    if (!onPriorityChange) return;
    setIsUpdatingPriority(true);
    try {
      await onPriorityChange(priority);
      setIsPriorityDropdownOpen(false);
    } finally {
      setIsUpdatingPriority(false);
    }
  };

  // Title editing (7772). Customers often raise a ticket with a subject that
  // says nothing, and the title is what every list, board and email shows.
  const titleDraftTrimmed = titleDraft.trim();
  const titleIssue = titleProblem(titleDraft);
  // Both sides trimmed: a stored title with padding -- anything saved before
  // the route started trimming -- would otherwise look edited on opening, and
  // offer to save a change nobody made.
  const titleUnchanged = titleDraftTrimmed === ticket.title.trim();
  const canSaveTitle = titleIssue === null && !titleUnchanged;

  const handleEditTitle = () => {
    setTitleDraft(ticket.title);
    setIsEditingTitle(true);
  };

  const handleCancelEditTitle = () => {
    returnFocusToEditTitle.current = true;
    setIsEditingTitle(false);
    setTitleDraft('');
  };

  const handleSaveTitle = async () => {
    if (!onTitleChange || !canSaveTitle) return;
    setIsSavingTitle(true);
    try {
      await onTitleChange(titleDraftTrimmed);
      returnFocusToEditTitle.current = true;
      setIsEditingTitle(false);
      setTitleDraft('');
    } catch (error) {
      // The parent has already said so; staying in edit keeps the typing.
      console.error('Failed to save title:', error);
      recheckMissingFields();
    } finally {
      setIsSavingTitle(false);
    }
  };

  const handleTitleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // An input method uses Enter to accept the candidate it is offering and
    // Escape to drop it, so a title typed in Japanese, Chinese or Korean
    // reaches this handler mid-word. Acting then would save half a title, or
    // close the editor and lose the draft, under the person typing it.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleSaveTitle();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      handleCancelEditTitle();
    }
  };

  // Focus and select on opening, so the common case -- replacing a subject
  // that says nothing -- is one gesture rather than three. On closing, focus
  // goes back to the control that opened it: the input it was on has gone, and
  // leaving focus on the body drops a keyboard reader at the top of the page.
  useEffect(() => {
    if (isEditingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    } else if (returnFocusToEditTitle.current) {
      returnFocusToEditTitle.current = false;
      editTitleButtonRef.current?.focus();
    }
  }, [isEditingTitle]);

  // Description editing handlers
  const handleEditDescription = () => {
    setIsEditingDescription(true);
  };

  const handleCancelEditDescription = () => {
    setIsEditingDescription(false);
    // Reset content back to original. Use the rewritten form: we are returning to
    // the read-only view, and React skips the innerHTML update when the rewrite is
    // a no-op (a description with no DevOps attachments).
    if (descriptionRef.current) {
      descriptionRef.current.innerHTML = sanitizeUserHtml(
        rewriteAttachmentUrls(ticket.description)
      );
    }
  };

  const handleSaveDescription = async () => {
    if (!onDescriptionChange || !descriptionRef.current) return;
    setIsSavingDescription(true);
    try {
      // Sanitise on the way out as well as on the way in. A paste into a
      // contentEditable carries whatever markup was on the clipboard, and
      // writing that to DevOps would make ZapDesk the injection vector for
      // every other client reading the work item.
      await onDescriptionChange(sanitizeUserHtml(descriptionRef.current.innerHTML));
      setIsEditingDescription(false);
    } catch (error) {
      console.error('Failed to save description:', error);
      recheckMissingFields();
    } finally {
      setIsSavingDescription(false);
    }
  };

  // Paste image handler
  const [isPastingImage, setIsPastingImage] = useState(false);

  const handleCommentPaste = async (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (!onUploadAttachment) return;

    // Collect image files from clipboardData.files and clipboardData.items
    const imageFiles: File[] = [];

    // Try files first (Chrome/Edge)
    if (e.clipboardData?.files) {
      for (let i = 0; i < e.clipboardData.files.length; i++) {
        const file = e.clipboardData.files[i];
        if (file.type.startsWith('image/')) {
          imageFiles.push(file);
        }
      }
    }

    // Fallback to items (Firefox, some Windows scenarios)
    if (imageFiles.length === 0 && e.clipboardData?.items) {
      for (let i = 0; i < e.clipboardData.items.length; i++) {
        const item = e.clipboardData.items[i];
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
    }

    if (imageFiles.length === 0) return;

    // Rename files with descriptive names
    const namedFiles = imageFiles.map((file) => {
      const ext = file.type.split('/')[1] || 'png';
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      return new File([file], `pasted-image-${timestamp}.${ext}`, { type: file.type });
    });

    e.preventDefault();
    setIsPastingImage(true);
    setUploadError(null);

    try {
      for (const file of namedFiles) {
        const attachment = await onUploadAttachment(file);
        // Extract attachment ID and org from DevOps URL, use our proxy
        const idMatch = attachment.url?.match(/attachments\/([a-f0-9-]+)/i);
        const orgMatch = attachment.url?.match(/dev\.azure\.com\/([^/]+)/);
        const attachmentId = idMatch ? idMatch[1] : null;
        const org = orgMatch ? orgMatch[1] : '';
        const imgSrc = attachmentId
          ? buildAttachmentProxyUrl(attachmentId, file.name, org)
          : attachment.url;
        const imgHtml = `<img src="${imgSrc}" alt="${file.name}" />`;
        setNewComment((prev) => (prev ? `${prev}\n${imgHtml}` : imgHtml));
      }
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : 'Failed to upload pasted image');
    } finally {
      setIsPastingImage(false);
    }
  };

  const handleStartEditResolution = () => {
    // The HTML itself: as plain text, its pictures were lost on save (#789).
    resolutionSession.next();
    setIsReadingResolutionPaste(false);
    setEditResolution(ticket.resolution ?? '');
    setIsEditingResolution(true);
  };

  const handleSaveResolution = async () => {
    if (!onResolutionChange || isReadingResolutionPaste) return;
    setIsSavingResolution(true);
    try {
      await onResolutionChange(editResolution);
      resolutionSession.next();
      setIsEditingResolution(false);
    } catch (error) {
      console.error('Failed to save resolution:', error);
      recheckMissingFields();
    } finally {
      setIsSavingResolution(false);
    }
  };

  const handleCancelResolution = () => {
    resolutionSession.next();
    setIsReadingResolutionPaste(false);
    setIsEditingResolution(false);
    setEditResolution('');
  };

  const handleStartEditMitigation = () => {
    // The HTML itself, as for the Resolution: as plain text its pictures were
    // lost on save (#791).
    mitigationSession.next();
    setIsReadingMitigationPaste(false);
    setEditMitigation(ticket.mitigation ?? '');
    setIsEditingMitigation(true);
  };

  const handleSaveMitigation = async () => {
    if (!onMitigationChange || isReadingMitigationPaste) return;
    setIsSavingMitigation(true);
    try {
      await onMitigationChange(editMitigation);
      mitigationSession.next();
      setIsEditingMitigation(false);
    } catch (error) {
      console.error('Failed to save mitigation:', error);
      recheckMissingFields();
    } finally {
      setIsSavingMitigation(false);
    }
  };

  const handleCancelMitigation = () => {
    mitigationSession.next();
    setIsReadingMitigationPaste(false);
    setIsEditingMitigation(false);
    setEditMitigation('');
  };

  // File attachment handlers
  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;

    setUploadError(null);
    const newFiles: File[] = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const validationError = validateFile(file);
      if (validationError) {
        setUploadError(validationError);
        continue;
      }
      newFiles.push(file);
    }

    if (newFiles.length > 0) {
      setPendingFiles((prev) => [...prev, ...newFiles]);
    }

    // Reset file input
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const removePendingFile = (index: number) => {
    setPendingFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmitWithAttachments = async () => {
    if (!newComment.trim() && pendingFiles.length === 0 && uploadedFiles.length === 0) return;

    setIsSubmitting(true);
    setUploadError(null);

    try {
      // Upload all pending files first. Each moves from pending to uploaded as
      // it lands, so a retry neither re-uploads nor forgets it.
      const uploaded = [...uploadedFiles];
      if (onUploadAttachment && pendingFiles.length > 0) {
        setIsUploadingFiles(true);
        for (const file of pendingFiles) {
          uploaded.push(await onUploadAttachment(file));
          setUploadedFiles([...uploaded]);
          setPendingFiles((prev) => prev.filter((f) => f !== file));
        }
        setIsUploadingFiles(false);
      }

      // Then the comment, naming the files. Uploaded on their own they were
      // only linked to the work item, so the reply email never carried them
      // and the customer did not get them (#7376).
      const body = [newComment.trim(), attachedFilesHtml(uploaded)].filter(Boolean).join('\n');
      if (body && onAddComment) {
        await onAddComment(body, isInternalNote);
        setUploadedFiles([]);
        setNewComment('');
        setIsInternalNote(false);
      }

      // Refresh ticket once after all uploads and comment
      if (onRefreshTicket) {
        await onRefreshTicket();
      }
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : 'Failed to upload files');
    } finally {
      setIsSubmitting(false);
      setIsUploadingFiles(false);
    }
  };

  // Who the timeline credits with raising the ticket (7770). Read from the
  // tags the ticket was *created* with, so editing `email-from:` afterwards
  // cannot rewrite the author of an entry that has already happened. The live
  // tags are the fallback only while the history has not arrived -- which is
  // also while the timeline is not drawn.
  const creationTags = tagsAtCreation(history);
  const senderAtCreation = creationTags ? emailFromTag(creationTags) : undefined;
  const requesterEmail = ticket.requester.email?.toLowerCase() ?? '';
  // The resolved requester is read off the *current* tag, so their name only
  // belongs to this entry while the address still matches. When it does not,
  // the address recorded at creation is all that can honestly be shown.
  const timelineEmailRequester = !hasEmailTag(creationTags ?? ticket.tags)
    ? undefined
    : senderAtCreation && senderAtCreation.toLowerCase() !== requesterEmail
      ? { displayName: senderAtCreation }
      : { displayName: ticket.requester.displayName, avatarUrl: ticket.requester.avatarUrl };

  return (
    <div className="flex h-full">
      {/* Main content */}
      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Header */}
        <div className="border-b p-4" style={{ borderColor: 'var(--border)' }}>
          <div className="mb-3 flex items-center gap-4">
            <button
              type="button"
              onClick={leaveFullView}
              className="rounded p-1 transition-colors hover:bg-[var(--surface-hover)]"
              style={{ color: 'var(--text-muted)' }}
              aria-label={exitHref ? 'Exit full view' : 'Go back'}
              title={exitHref ? 'Exit full view' : 'Go back'}
            >
              <ArrowLeft size={20} />
            </button>
            {isEditingTitle ? (
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <input
                    ref={titleInputRef}
                    value={titleDraft}
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onKeyDown={handleTitleKeyDown}
                    disabled={isSavingTitle}
                    aria-label="Ticket title"
                    aria-invalid={titleIssue !== null}
                    aria-describedby={titleIssue ? 'ticket-title-problem' : undefined}
                    className="min-w-0 flex-1 rounded-md border px-2 py-1 text-lg font-semibold outline-none focus:ring-1"
                    style={{
                      color: 'var(--text-primary)',
                      backgroundColor: 'var(--surface)',
                      borderColor: titleIssue ? 'var(--priority-urgent)' : 'var(--border)',
                    }}
                  />
                  <button
                    type="button"
                    onClick={handleCancelEditTitle}
                    disabled={isSavingTitle}
                    className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveTitle}
                    disabled={!canSaveTitle || isSavingTitle}
                    className="btn-primary flex items-center gap-1 px-3 py-1 text-sm disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isSavingTitle ? (
                      <>
                        <Loader2 size={14} className="animate-spin" />
                        Saving...
                      </>
                    ) : (
                      'Save'
                    )}
                  </button>
                </div>
                {/* Say why Save is off rather than leaving a dead button. */}
                {(titleIssue || titleUnchanged) && (
                  <p
                    id="ticket-title-problem"
                    className="mt-1 text-xs"
                    style={{ color: titleIssue ? 'var(--priority-urgent)' : 'var(--text-muted)' }}
                  >
                    {titleIssue ??
                      `Unchanged — edit the title to save it. ${titleDraftTrimmed.length}/${MAX_TITLE_LENGTH} characters.`}
                  </p>
                )}
              </div>
            ) : (
              <h1
                className="flex min-w-0 flex-1 items-center gap-2 text-lg font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                <span className="min-w-0 break-words">{ticket.title}</span>
                {onTitleChange && (
                  <button
                    type="button"
                    ref={editTitleButtonRef}
                    onClick={handleEditTitle}
                    className="shrink-0 rounded p-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                    style={{ color: 'var(--text-muted)' }}
                    aria-label="Edit title"
                    title="Edit title"
                  >
                    <Pencil size={14} />
                  </button>
                )}
              </h1>
            )}
            {/* Mobile details button */}
            <button
              onClick={() => setIsDetailsSidebarOpen(true)}
              className="flex items-center gap-1 rounded-md px-3 py-1.5 text-sm transition-colors hover:bg-[var(--surface-hover)] lg:hidden"
              style={{ color: 'var(--text-secondary)' }}
              aria-label="Show ticket details"
            >
              <Info size={16} />
              Details
            </button>
            {/* Zap button moved to comment area */}
            {exitHref && (
              <button
                type="button"
                onClick={leaveFullView}
                className="flex items-center gap-1 rounded-md px-3 py-1.5 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                style={{ color: 'var(--text-secondary)', cursor: 'pointer' }}
                title="Back to where you opened this ticket"
              >
                <Minimize2 size={14} />
                <span className="hidden sm:inline">Exit full view</span>
              </button>
            )}
            <a
              href={ticket.devOpsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden items-center gap-1 rounded-md px-3 py-1.5 text-sm transition-colors hover:bg-[var(--surface-hover)] sm:flex"
              style={{ color: 'var(--color-brand)' }}
            >
              View in DevOps <ExternalLink size={14} />
            </a>
            {onDelete && (
              <button
                type="button"
                onClick={handleDeleteClick}
                disabled={isDeleting}
                className="hidden items-center gap-1 rounded-md px-3 py-1.5 text-sm transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50 sm:flex"
                style={{ color: '#ef4444', cursor: isDeleting ? 'not-allowed' : 'pointer' }}
                title="Delete (move to DevOps Recycle Bin)"
                aria-label="Delete ticket"
              >
                {isDeleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                Delete
              </button>
            )}
          </div>

          <div className="flex items-center gap-4">
            {/* State dropdown */}
            <div className="relative" ref={stateDropdownRef}>
              <button
                onClick={() => setIsStateDropdownOpen(!isStateDropdownOpen)}
                disabled={!onStateChange || isUpdatingState}
                className="flex items-center gap-1 rounded transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                style={{ cursor: onStateChange ? 'pointer' : 'default' }}
              >
                {isUpdatingState ? (
                  <span
                    className="flex items-center gap-1 text-sm"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Loader2 size={14} className="animate-spin" />
                    Updating...
                  </span>
                ) : (
                  <>
                    <StatusBadge status={ticket.devOpsState} />
                    {onStateChange && (
                      <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
                    )}
                  </>
                )}
              </button>

              {/* State dropdown menu */}
              {isStateDropdownOpen && (
                <div
                  className="absolute top-full left-0 z-50 mt-1 min-w-[160px] rounded-md shadow-lg"
                  style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--border)' }}
                >
                  {isLoadingStates ? (
                    <div
                      className="flex items-center justify-center gap-2 p-3"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Loader2 size={14} className="animate-spin" />
                      Loading...
                    </div>
                  ) : statesLoadFailed ? (
                    <div className="p-3 text-sm" style={{ color: 'var(--text-muted)' }}>
                      Could not load statuses
                    </div>
                  ) : (
                    <div className="max-h-64 overflow-auto py-1">
                      {availableStates.map((state) => (
                        <button
                          key={state.name}
                          onClick={() => handleStateSelect(state.name)}
                          className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)] ${
                            state.name === ticket.devOpsState ? 'bg-[var(--surface-hover)]' : ''
                          }`}
                          style={{ cursor: 'pointer' }}
                        >
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: `#${state.color}` }}
                          />
                          <span style={{ color: 'var(--text-primary)' }}>{state.name}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
              #{ticket.workItemId}
            </span>
            <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
              •
            </span>
            <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
              {ticket.project}
            </span>
          </div>
        </div>

        {/* Tab bar */}
        <div className="flex gap-0 border-b px-4" style={{ borderColor: 'var(--border)' }}>
          <button
            onClick={() => setActiveTab('details')}
            className="relative px-4 py-2.5 text-sm font-medium transition-colors"
            style={{
              color: activeTab === 'details' ? 'var(--color-brand)' : 'var(--text-muted)',
            }}
          >
            Details
            {activeTab === 'details' && (
              <span
                className="absolute right-0 bottom-0 left-0 h-0.5"
                style={{ backgroundColor: 'var(--color-brand)' }}
              />
            )}
          </button>
          <button
            onClick={() => setActiveTab('history')}
            className="relative px-4 py-2.5 text-sm font-medium transition-colors"
            style={{
              color: activeTab === 'history' ? 'var(--color-brand)' : 'var(--text-muted)',
            }}
          >
            Timeline
            {activeTab === 'history' && (
              <span
                className="absolute right-0 bottom-0 left-0 h-0.5"
                style={{ backgroundColor: 'var(--color-brand)' }}
              />
            )}
          </button>
        </div>

        {/* Tab content. Details stays mounted, only hidden, while Timeline is
            open: an edit in progress (a resolution, a pasted picture still
            being read) must survive a look at the timeline (#789 review). */}
        <div
          className={`min-w-0 flex-1 space-y-4 overflow-auto p-4 ${activeTab === 'details' ? '' : 'hidden'}`}
          hidden={activeTab !== 'details'}
        >
          {/* Description */}
          <div className="card p-4">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs font-medium uppercase" style={{ color: 'var(--text-muted)' }}>
                Description
              </h3>
              {onDescriptionChange && (
                <div className="flex items-center gap-2">
                  {isEditingDescription ? (
                    <>
                      <button
                        onClick={handleCancelEditDescription}
                        disabled={isSavingDescription}
                        className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleSaveDescription}
                        disabled={isSavingDescription}
                        className="btn-primary flex items-center gap-1 px-3 py-1 text-sm"
                      >
                        {isSavingDescription ? (
                          <>
                            <Loader2 size={14} className="animate-spin" />
                            Saving...
                          </>
                        ) : (
                          'Save'
                        )}
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={handleEditDescription}
                      className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                      style={{ color: 'var(--color-brand)' }}
                    >
                      Edit
                    </button>
                  )}
                </div>
              )}
            </div>
            {ticket.description || isEditingDescription ? (
              <div
                ref={descriptionRef}
                contentEditable={isEditingDescription}
                suppressContentEditableWarning
                onClick={descriptionImages.onClick}
                onKeyDown={descriptionImages.onKeyDown}
                className={`prose prose-sm prose-invert user-content max-w-none ${isEditingDescription ? 'rounded-md border p-3 outline-none focus:ring-1' : 'user-image-zoom'}`}
                style={{
                  color: 'var(--text-secondary)',
                  ...(isEditingDescription
                    ? {
                        borderColor: 'var(--border)',
                        minHeight: '150px',
                      }
                    : {}),
                }}
                // The one place a raw sink survives: this element is
                // contentEditable and carries a ref, so it cannot be a
                // <UserHtml>. The value is sanitised the same way.
                dangerouslySetInnerHTML={descriptionHtml}
              />
            ) : (
              <p className="text-sm italic" style={{ color: 'var(--text-muted)' }}>
                No description
              </p>
            )}
            {descriptionImages.viewer}
            {/* System Info */}
            {ticket.systemInfo && (
              <div className="mt-4 pt-4" style={{ borderTop: '1px solid var(--border)' }}>
                <h4
                  className="mb-2 text-xs font-medium uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  System Info
                </h4>
                <UserHtml
                  className="prose prose-sm prose-invert user-content max-w-none"
                  style={{ color: 'var(--text-secondary)' }}
                  html={ticket.systemInfo}
                />
              </div>
            )}
          </div>

          {/* Repro Steps */}
          {ticket.reproSteps && (
            <div className="card p-4">
              <h3
                className="mb-2 text-xs font-medium uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Reproduction Steps
              </h3>
              <UserHtml
                className="prose prose-sm prose-invert user-content max-w-none"
                style={{ color: 'var(--text-secondary)' }}
                html={ticket.reproSteps}
              />
            </div>
          )}

          {/* Required fields the item is missing, which DevOps refuses every
                save without (#781). */}
          {onRequiredFieldsSave && ticket.project && (
            <MissingRequiredFields
              workItemId={ticket.id}
              project={ticket.project}
              workItemType={ticket.workItemType}
              checkKey={`${missingFieldsCheck}-${String(ticket.updatedAt)}`}
              openWhenFound={openMissingFields}
              onSave={async (fields) => {
                await onRequiredFieldsSave(fields);
                setOpenMissingFields(false);
                setMissingFieldsCheck((n) => n + 1);
              }}
            />
          )}

          {/* Resolution (editable) - only for work item types that support it */}
          {showResolution && (
            <div className="card p-4">
              <div className="mb-2 flex items-center justify-between">
                <h3
                  className="text-xs font-medium uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Resolution
                </h3>
                {onResolutionChange && !isEditingResolution && (
                  <button
                    onClick={handleStartEditResolution}
                    className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                    style={{ color: 'var(--color-brand)' }}
                  >
                    Edit
                  </button>
                )}
                {isEditingResolution && (
                  <div className="flex items-center gap-2">
                    <button
                      onClick={handleCancelResolution}
                      disabled={isSavingResolution}
                      className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Cancel
                    </button>
                    <button
                      onClick={handleSaveResolution}
                      disabled={isSavingResolution || isReadingResolutionPaste}
                      className="btn-primary flex items-center gap-1 px-3 py-1 text-sm"
                    >
                      {isSavingResolution ? (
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
              {isEditingResolution ? (
                <RichFieldEditor
                  // The draft, not the stored value: switching tabs remounts
                  // the editor, and the draft must survive it (#789 review).
                  initialHtml={editResolution}
                  onChange={resolutionSession.bind(setEditResolution)}
                  onPendingChange={resolutionSession.bind(setIsReadingResolutionPaste)}
                  readOnly={isSavingResolution}
                  latestEditor={latestResolutionEditor}
                  isCurrent={resolutionSession.owns}
                  label="Resolution"
                  placeholder="Enter resolution..."
                  autoFocus
                />
              ) : ticket.resolution ? (
                <UserHtml
                  className="prose prose-sm prose-invert user-content max-w-none"
                  style={{ color: 'var(--text-secondary)' }}
                  html={ticket.resolution}
                />
              ) : (
                <button
                  type="button"
                  className="text-sm italic"
                  style={{
                    color: 'var(--text-muted)',
                    cursor: onResolutionChange ? 'pointer' : 'default',
                  }}
                  onClick={onResolutionChange ? handleStartEditResolution : undefined}
                >
                  No resolution
                </button>
              )}
            </div>
          )}

          {/* Mitigation (editable) - only for work item types that support it */}
          {showMitigation && (
            <div className="card p-4">
              <div className="mb-2 flex items-center justify-between">
                <h3
                  className="text-xs font-medium uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Mitigation
                </h3>
                {onMitigationChange && (
                  <div className="flex items-center gap-2">
                    {isEditingMitigation ? (
                      <>
                        <button
                          onClick={handleCancelMitigation}
                          disabled={isSavingMitigation}
                          className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          Cancel
                        </button>
                        <button
                          onClick={handleSaveMitigation}
                          disabled={isSavingMitigation || isReadingMitigationPaste}
                          className="btn-primary flex items-center gap-1 px-3 py-1 text-sm"
                        >
                          {isSavingMitigation ? (
                            <>
                              <Loader2 size={14} className="animate-spin" />
                              Saving...
                            </>
                          ) : (
                            'Save'
                          )}
                        </button>
                      </>
                    ) : (
                      <button
                        onClick={handleStartEditMitigation}
                        className="rounded-md px-3 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                        style={{ color: 'var(--color-brand)' }}
                      >
                        Edit
                      </button>
                    )}
                  </div>
                )}
              </div>
              {isEditingMitigation ? (
                <RichFieldEditor
                  // The draft, not the stored value: switching tabs remounts
                  // the editor, and the draft must survive it (#789 review).
                  initialHtml={editMitigation}
                  onChange={mitigationSession.bind(setEditMitigation)}
                  onPendingChange={mitigationSession.bind(setIsReadingMitigationPaste)}
                  readOnly={isSavingMitigation}
                  latestEditor={latestMitigationEditor}
                  isCurrent={mitigationSession.owns}
                  label="Mitigation"
                  placeholder="Enter mitigation..."
                  autoFocus
                />
              ) : ticket.mitigation ? (
                // Sanitised HTML, so a picture added in DevOps shows (#791).
                <UserHtml
                  className="prose prose-sm prose-invert user-content max-w-none"
                  style={{ color: 'var(--text-secondary)' }}
                  html={ticket.mitigation}
                />
              ) : (
                <button
                  type="button"
                  className="text-sm italic"
                  style={{
                    color: 'var(--text-muted)',
                    cursor: onMitigationChange ? 'pointer' : 'default',
                  }}
                  onClick={onMitigationChange ? handleStartEditMitigation : undefined}
                >
                  No mitigation — click to add
                </button>
              )}
            </div>
          )}

          {/* Resolved Reason (plain text, e.g. "Fixed", "Approved") */}
          {ticket.resolvedReason && (
            <div className="card p-4">
              <h3
                className="mb-2 text-xs font-medium uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Resolved Reason
              </h3>
              <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                {ticket.resolvedReason}
              </p>
            </div>
          )}

          {/* Attachments */}
          {ticket.attachments && ticket.attachments.length > 0 && (
            <div className="card p-4">
              <div
                className="mb-2 flex items-center gap-1 text-xs font-medium uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                <Paperclip size={12} />
                <span>Attachments ({ticket.attachments.length})</span>
              </div>
              <AttachmentList attachments={ticket.attachments} />
            </div>
          )}

          {/* Comments */}
          <div className="card p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium uppercase" style={{ color: 'var(--text-muted)' }}>
                Comments ({comments.length})
              </h3>
              {comments.length > 1 && <CommentOrderToggle order={commentOrder} />}
            </div>
            {comments.length > 0 ? (
              <div className="space-y-4">
                {orderComments(comments, commentOrder).map((comment) => (
                  <div
                    key={comment.id}
                    className={`rounded-md p-3 ${comment.isInternal ? 'border-l-4' : ''}`}
                    style={{
                      backgroundColor: 'var(--surface)',
                      ...(comment.isInternal ? { borderLeftColor: 'var(--status-pending)' } : {}),
                    }}
                  >
                    <div className="flex items-start gap-3">
                      <Avatar
                        name={comment.author.displayName}
                        image={comment.author.avatarUrl}
                        size="md"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="mb-2 flex flex-wrap items-center gap-2">
                          <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                            {comment.author.displayName}
                          </span>
                          {comment.isInternal && (
                            <span
                              className="rounded px-1.5 py-0.5 text-xs"
                              style={{
                                backgroundColor: 'var(--status-pending)',
                                color: 'white',
                              }}
                            >
                              Internal note
                            </span>
                          )}
                          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                            {formatUkTime(comment.createdAt)}
                          </span>
                        </div>
                        <UserHtml
                          className="user-content text-sm"
                          style={{ color: 'var(--text-secondary)' }}
                          html={comment.content}
                          mentions
                          mentionNames={mentionNames}
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm italic" style={{ color: 'var(--text-muted)' }}>
                No comments
              </p>
            )}
          </div>
        </div>
        {activeTab === 'history' && (
          <div className="min-w-0 flex-1 overflow-auto p-4">
            <TicketHistory
              updates={history}
              loading={historyLoading}
              emailRequester={timelineEmailRequester}
            />
          </div>
        )}

        {/* Reply box */}
        <div
          className="border-t p-4"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}
        >
          {/* Hidden file input */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={handleFileSelect}
            accept={ALLOWED_ATTACHMENT_TYPES.join(',')}
            className="hidden"
          />

          {/* Public reply vs internal note. Only a ticket can email anyone, so
              a plain work item has nothing to choose between. */}
          {isTicket ? (
            <div className="mb-3">
              <div
                role="radiogroup"
                aria-label="Comment visibility"
                className="inline-flex rounded-md border p-0.5"
                style={{ borderColor: 'var(--border)' }}
              >
                {[
                  { internal: false, label: 'Public reply', Icon: Send },
                  { internal: true, label: 'Internal note', Icon: Lock },
                ].map(({ internal, label, Icon }) => {
                  const active = isInternalNote === internal;
                  return (
                    <button
                      key={label}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setIsInternalNote(internal)}
                      className="flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors"
                      style={{
                        backgroundColor: active
                          ? internal
                            ? 'var(--warning-bg-hover)'
                            : 'var(--surface-hover)'
                          : 'transparent',
                        color: active
                          ? internal
                            ? 'var(--text-primary)'
                            : 'var(--color-brand)'
                          : 'var(--text-muted)',
                      }}
                    >
                      <Icon size={13} />
                      {label}
                    </button>
                  );
                })}
              </div>
              <p className="mt-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                {isInternalNote
                  ? 'Stays on the ticket. The requester is not emailed.'
                  : 'Visible to the requester in DevOps, and emailed if the ticket arrived by email.'}
              </p>
            </div>
          ) : (
            <div className="mb-3">
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Comments are visible in DevOps
              </span>
            </div>
          )}

          {/* Upload error */}
          {uploadError && (
            <div
              className="mb-3 flex items-center justify-between rounded-md p-2 text-sm"
              style={{ backgroundColor: 'rgba(239, 68, 68, 0.1)', color: '#ef4444' }}
            >
              <span>{uploadError}</span>
              <button onClick={() => setUploadError(null)} className="ml-2 hover:opacity-70">
                <X size={14} />
              </button>
            </div>
          )}

          {/* Pending files */}
          {(pendingFiles.length > 0 || uploadedFiles.length > 0) && (
            <div className="mb-3 flex flex-wrap gap-2">
              {uploadedFiles.map((file) => (
                <div
                  key={file.id}
                  className="flex items-center gap-2 rounded-md px-2 py-1 text-sm"
                  style={{
                    backgroundColor: 'var(--surface-hover)',
                    color: 'var(--text-secondary)',
                  }}
                  title="Uploaded; it is named in this reply when the reply is sent"
                >
                  <FileIcon contentType={file.contentType} />
                  <span className="max-w-[150px] truncate">{file.fileName}</span>
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    (uploaded)
                  </span>
                </div>
              ))}
              {pendingFiles.map((file, index) => (
                <div
                  key={`${file.name}-${index}`}
                  className="flex items-center gap-2 rounded-md px-2 py-1 text-sm"
                  style={{
                    backgroundColor: 'var(--surface-hover)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <FileIcon contentType={file.type} />
                  <span className="max-w-[150px] truncate">{file.name}</span>
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    ({formatFileSize(file.size)})
                  </span>
                  <button
                    onClick={() => removePendingFile(index)}
                    className="ml-1 hover:opacity-70"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="relative">
            <MentionInput
              value={newComment}
              onChange={setNewComment}
              onPaste={handleCommentPaste}
              placeholder="Type your reply... Use @ to mention team members. Paste images with Ctrl+V."
              className="input max-h-[300px] min-h-[100px] w-full resize-none overflow-auto pr-24"
              disabled={isPastingImage}
            />
            {isPastingImage && (
              <div
                className="mt-1 flex items-center gap-2 text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                <Loader2 size={12} className="animate-spin" />
                Uploading pasted image...
              </div>
            )}
            <div className="absolute right-3 bottom-3 flex items-center gap-2">
              <button
                onClick={() => fileInputRef.current?.click()}
                className="rounded p-2 transition-colors hover:bg-[var(--surface-hover)]"
                style={{
                  color: pendingFiles.length > 0 ? 'var(--color-brand)' : 'var(--text-muted)',
                }}
                title="Attach file"
                disabled={!onUploadAttachment}
              >
                <Paperclip size={18} />
              </button>
              {ticket.assignee && (
                <button
                  onClick={() => setIsZapDialogOpen(true)}
                  className="zap-btn flex items-center justify-center gap-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors"
                  title={`Send a tip to ${ticket.assignee.displayName}`}
                >
                  <Zap size={16} />
                  Zap
                </button>
              )}
              <button
                onClick={handleSubmitWithAttachments}
                disabled={
                  (!newComment.trim() && pendingFiles.length === 0 && uploadedFiles.length === 0) ||
                  isSubmitting
                }
                className="btn-primary flex items-center gap-1 py-1.5 text-sm"
              >
                {isUploadingFiles ? (
                  <>
                    <Loader2 size={16} className="animate-spin" />
                    Uploading...
                  </>
                ) : isSubmitting ? (
                  <>
                    <Loader2 size={16} className="animate-spin" />
                    Sending...
                  </>
                ) : (
                  <>
                    <Send size={16} />
                    Submit
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Mobile sidebar overlay */}
      {isDetailsSidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/50 lg:hidden"
          onClick={() => setIsDetailsSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Sidebar */}
      <div
        className={`fixed inset-y-0 right-0 z-50 w-80 transform overflow-auto border-l transition-transform duration-300 ease-in-out ${
          isDetailsSidebarOpen ? 'translate-x-0' : 'translate-x-full'
        } lg:relative lg:z-auto lg:translate-x-0`}
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}
      >
        <div className="p-4">
          <div className="mb-4 flex items-center justify-between">
            <h3 className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
              {isTicket ? 'Ticket Details' : 'Work Item Details'}
            </h3>
            <button
              onClick={() => setIsDetailsSidebarOpen(false)}
              className="rounded-md p-1 transition-colors hover:bg-[var(--surface-hover)] lg:hidden"
              style={{ color: 'var(--text-muted)' }}
              aria-label="Close details"
            >
              <X size={20} />
            </button>
          </div>

          <div className="space-y-4">
            {/* Assignee - Editable */}
            <div className="relative" ref={assigneeDropdownRef}>
              <label
                className="mb-1 block text-xs uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Assignee
              </label>
              <button
                onClick={() => setIsAssigneeDropdownOpen(!isAssigneeDropdownOpen)}
                disabled={!onAssigneeChange || isUpdatingAssignee}
                className="flex w-full items-center justify-between rounded p-2 text-left transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                style={{ cursor: onAssigneeChange ? 'pointer' : 'default' }}
              >
                {isUpdatingAssignee ? (
                  <div className="flex items-center gap-2">
                    <Loader2 size={14} className="animate-spin" />
                    <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Updating...
                    </span>
                  </div>
                ) : ticket.assignee ? (
                  <div className="flex items-center gap-2">
                    <Avatar
                      name={ticket.assignee.displayName}
                      image={ticket.assignee.avatarUrl}
                      size="sm"
                    />
                    <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                      {ticket.assignee.displayName}
                    </span>
                  </div>
                ) : (
                  <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                    Unassigned
                  </span>
                )}
                {onAssigneeChange && (
                  <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
                )}
              </button>

              {/* Assignee dropdown */}
              {isAssigneeDropdownOpen && (
                <div
                  className="absolute top-full left-0 z-50 mt-1 w-full rounded-md shadow-lg"
                  style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--border)' }}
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
                        value={assigneeSearch}
                        onChange={(e) => setAssigneeSearch(e.target.value)}
                        className="input w-full pl-7 text-sm"
                        autoFocus
                      />
                    </div>
                  </div>
                  {/* Options */}
                  <div className="max-h-48 overflow-auto">
                    {/* Unassign option */}
                    <button
                      onClick={() => handleAssigneeSelect(null)}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                      style={{ color: 'var(--text-muted)', cursor: 'pointer' }}
                    >
                      <UserIcon size={14} />
                      Unassigned
                    </button>
                    {isLoadingMembers ? (
                      <div
                        className="flex items-center justify-center gap-2 p-3"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <Loader2 size={14} className="animate-spin" />
                        Loading...
                      </div>
                    ) : (
                      filteredMembers.map((member) => (
                        <button
                          key={member.id}
                          onClick={() => handleAssigneeSelect(assigneeIdentity(member))}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                          style={{ color: 'var(--text-primary)', cursor: 'pointer' }}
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

            {/* Created By (Requester) */}
            <div>
              <label
                className="mb-1 block text-xs uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Created By
              </label>
              <div className="flex items-center gap-2">
                <Avatar
                  name={ticket.requester.displayName}
                  image={ticket.requester.avatarUrl}
                  size="sm"
                />
                <div>
                  <span className="block text-sm" style={{ color: 'var(--text-primary)' }}>
                    {ticket.requester.displayName}
                  </span>
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    {ticket.requester.email}
                  </span>
                </div>
              </div>
            </div>

            {/* Priority - Editable */}
            <div className="relative" ref={priorityDropdownRef}>
              <label
                className="mb-1 block text-xs uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Priority
              </label>
              <button
                onClick={() => setIsPriorityDropdownOpen(!isPriorityDropdownOpen)}
                disabled={!onPriorityChange || isUpdatingPriority}
                className="flex w-full items-center justify-between rounded p-2 text-left transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                style={{ cursor: onPriorityChange ? 'pointer' : 'default' }}
              >
                {isUpdatingPriority ? (
                  <div className="flex items-center gap-2">
                    <Loader2 size={14} className="animate-spin" />
                    <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Updating...
                    </span>
                  </div>
                ) : (
                  <PriorityIndicator priority={ticket.priority} showLabel />
                )}
                {onPriorityChange && (
                  <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
                )}
              </button>

              {/* Priority dropdown */}
              {isPriorityDropdownOpen && (
                <div
                  className="absolute top-full left-0 z-50 mt-1 w-full rounded-md shadow-lg"
                  style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--border)' }}
                >
                  {priorityOptions.map((option) => (
                    <button
                      key={option.value}
                      onClick={() => handlePrioritySelect(option.value)}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                      style={{ cursor: 'pointer' }}
                    >
                      <PriorityIndicator priority={option.label} showLabel />
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* SLA */}
            {ticket.slaInfo && (
              <div>
                <label
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  SLA Status
                </label>
                <SLABadge slaInfo={ticket.slaInfo} variant="full" showLevel />
                {/* The badge above counts wall-clock time from creation, which
                    includes any stretch where the ticket was nobody's to move.
                    The history is already loaded on this screen, so the time
                    that should not have counted can be stated exactly (7386). */}
                <SlaPausedNote updates={history} createdAt={ticket.createdAt} />
              </div>
            )}

            {/* Project */}
            {ticket.project && (
              <div>
                <label
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Project
                </label>
                <div className="flex items-center gap-2">
                  <Building2 size={16} style={{ color: 'var(--text-muted)' }} />
                  <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                    {ticket.project}
                  </span>
                </div>
              </div>
            )}

            {/* Type */}
            {ticket.workItemType && (
              <div className="relative" ref={typeDropdownRef}>
                <label
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Type
                </label>
                {onTypeChange ? (
                  <>
                    <button
                      onClick={() => setIsTypeDropdownOpen(!isTypeDropdownOpen)}
                      disabled={isUpdatingType}
                      className="flex w-full items-center justify-between rounded-md px-2 py-1 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <span className="flex items-center gap-1.5">
                        {isUpdatingType ? <Loader2 size={14} className="animate-spin" /> : null}
                        {ticket.workItemType}
                      </span>
                      <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
                    </button>
                    {isTypeDropdownOpen && (
                      <div
                        className="absolute top-full left-0 z-50 mt-1 max-h-48 w-full overflow-y-auto rounded-lg border shadow-lg"
                        style={{
                          backgroundColor: 'var(--surface)',
                          borderColor: 'var(--border)',
                        }}
                      >
                        {isLoadingTypes ? (
                          <div className="flex items-center justify-center py-3">
                            <Loader2
                              size={16}
                              className="animate-spin"
                              style={{ color: 'var(--text-muted)' }}
                            />
                          </div>
                        ) : (
                          availableTypes.map((type) => (
                            <button
                              key={type.name}
                              onClick={() => handleTypeSelect(type.name)}
                              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--surface-hover)]"
                              style={{
                                color:
                                  type.name === ticket.workItemType
                                    ? 'var(--color-brand)'
                                    : 'var(--text-primary)',
                              }}
                            >
                              {type.icon && <img src={type.icon} alt="" className="h-4 w-4" />}
                              {type.name}
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                    {ticket.workItemType}
                  </span>
                )}
              </div>
            )}

            {/* Approval, below Type: who approved it and when, editable when
                the type has the fields. */}
            <ApprovalField
              itemId={ticket.id}
              project={ticket.project}
              workItemType={ticket.workItemType}
              approvedBy={ticket.approvedBy}
              approvedDate={ticket.approvedDate}
              onSave={onApprovalChange}
            />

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
                {ticket.tags.map((tag) => (
                  <span
                    key={tag}
                    className="flex items-center gap-1 rounded px-2 py-0.5 text-xs"
                    style={{
                      backgroundColor: 'var(--surface-hover)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {tag}
                    {onTagsChange && tag.toLowerCase() !== 'ticket' && (
                      <button
                        type="button"
                        onClick={() => handleRemoveTag(tag)}
                        disabled={isSavingTags}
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
                {onTagsChange && (
                  <>
                    {isAddingTag ? (
                      <div className="flex items-center gap-1">
                        <input
                          type="text"
                          value={newTagInput}
                          onChange={(e) => setNewTagInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleAddTag();
                            if (e.key === 'Escape') {
                              // Escape cancels the tag and nothing else: it
                              // stops here, so no page-level Escape handler
                              // acts on it too.
                              e.stopPropagation();
                              cancelAddTag();
                            }
                          }}
                          // Only Enter used to save. A tag typed and then left --
                          // clicking elsewhere, or navigating away -- was dropped
                          // without a word, so it never reached DevOps (#828).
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

            {/* Attachments */}
            {ticket.attachments && ticket.attachments.length > 0 && (
              <div>
                <label
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Attachments ({ticket.attachments.length})
                </label>
                <AttachmentList attachments={ticket.attachments} />
              </div>
            )}

            {/* Time spent and remaining, editable here as in the dialog (#7728) */}
            <div>
              <label
                className="mb-1 block text-xs uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Effort Tracking (hours)
              </label>
              <EffortHoursField
                completedWork={ticket.completedWork}
                remainingWork={ticket.remainingWork}
                onSave={onEffortChange}
              />
            </div>

            {/* Dates */}
            <div>
              <label
                className="mb-1 block text-xs uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Created
              </label>
              <div className="flex items-center gap-2">
                <Clock size={14} style={{ color: 'var(--text-muted)' }} />
                <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                  {format(ticket.createdAt, 'dd MMM yyyy, HH:mm')}
                </span>
              </div>
            </div>

            <div>
              <label
                className="mb-1 block text-xs uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Last Updated
              </label>
              <div className="flex items-center gap-2">
                <Clock size={14} style={{ color: 'var(--text-muted)' }} />
                <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                  {format(ticket.updatedAt, 'dd MMM yyyy, HH:mm')}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Zap Dialog */}
      {ticket.assignee && (
        <ZapDialog
          isOpen={isZapDialogOpen}
          onClose={() => setIsZapDialogOpen(false)}
          agent={ticket.assignee}
          ticketId={ticket.workItemId}
          onZapSent={onAddComment ? handleZapSent : undefined}
        />
      )}

      {/* Required fields modal for a state change (#651) */}
      {pendingStateChange && (
        <RequiredFieldsDialog
          targetType={pendingStateChange.state}
          changing="state"
          requiredFields={pendingStateChange.requiredFields}
          fieldValues={pendingStateFieldValues}
          onFieldChange={(ref, val) =>
            setPendingStateFieldValues((prev) => ({ ...prev, [ref]: val }))
          }
          onConfirm={handleConfirmPendingStateChange}
          onCancel={handleCancelPendingStateChange}
          isUpdating={isUpdatingState}
          members={requiredFieldMembers}
          membersLoading={isLoadingRequiredFieldMembers}
          memberSearch={pendingStateMemberSearch}
          onMemberSearchChange={setPendingStateMemberSearch}
          filteredMembers={filteredPendingStateMembers}
        />
      )}

      {/* Required fields modal for type change */}
      {pendingTypeChange && (
        <RequiredFieldsDialog
          targetType={pendingTypeChange.type}
          requiredFields={pendingTypeChange.requiredFields}
          fieldValues={pendingTypeFieldValues}
          onFieldChange={(ref, val) =>
            setPendingTypeFieldValues((prev) => ({ ...prev, [ref]: val }))
          }
          onConfirm={handleConfirmPendingTypeChange}
          onCancel={handleCancelPendingTypeChange}
          isUpdating={isUpdatingType}
          members={requiredFieldMembers}
          membersLoading={isLoadingRequiredFieldMembers}
          memberSearch={pendingTypeMemberSearch}
          onMemberSearchChange={setPendingTypeMemberSearch}
          filteredMembers={filteredPendingTypeMembers}
        />
      )}
    </div>
  );
}
