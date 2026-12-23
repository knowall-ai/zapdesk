'use client';

import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { usePathname, useRouter } from 'next/navigation';
import { X, Send, Loader2, Search, Paperclip } from 'lucide-react';
import { useDevOpsApi } from '@/hooks/useDevOpsApi';
import MentionInput from '@/components/common/MentionInput';
import type { DevOpsProject, User, WorkItemType, ClassificationNode } from '@/types';
import { ALLOWED_ATTACHMENT_TYPES } from '@/types';
import { formatFileSize, validateFile } from '@/lib/attachment-utils';
import { buildIdentityString, getDisplayNameFromIdentity } from '@/lib/identity';
import { keptTicketType } from '@/lib/ticket-type';
import { FileIcon } from '@/components/common';

interface PriorityOption {
  value: number | string;
  label: string;
}

interface RequiredField {
  referenceName: string;
  name: string;
  type: string;
  allowedValues?: string[];
}

interface ParentCandidate {
  id: number;
  title: string;
  workItemType: string;
  state: string;
  areaPath: string;
  parentId?: number;
}

// Story-equivalents across templates (Agile / Scrum / CMMI). The picker
// surfaces them all under the "Story" tier so users don't need to know
// which template their project uses.
const STORY_TYPES = ['User Story', 'Product Backlog Item', 'Requirement'];

// Module-scope so the reference is stable across renders (keeps useMemo deps clean).
const sortByTitle = (a: ParentCandidate, b: ParentCandidate) => a.title.localeCompare(b.title);

interface NewTicketForm {
  project: string;
  title: string;
  description: string;
  priority: number | string;
  foundBy: string;
  assignee: string;
  tags: string;
  workItemType: string;
  iterationPath: string;
  areaPath: string;
}

interface NewTicketDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onTicketCreated?: (ticketId: number, title: string) => void;
}

export default function NewTicketDialog({ isOpen, onClose }: NewTicketDialogProps) {
  const { data: session } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  // When opened from the Kanban Board, treat the new item as an internal
  // work item, not a customer ticket: no auto "ticket" tag, no SLA, hidden
  // from the Tickets screen (issue #372).
  const isKanbanContext = pathname?.startsWith('/kanban') ?? false;
  const { get, post, fetchDevOps, hasOrganization } = useDevOpsApi();
  const [projects, setProjects] = useState<DevOpsProject[]>([]);
  const [teamMembers, setTeamMembers] = useState<User[]>([]);
  const [workItemTypes, setWorkItemTypes] = useState<WorkItemType[]>([]);
  const [isLoadingProjects, setIsLoadingProjects] = useState(true);
  const [isLoadingMembers, setIsLoadingMembers] = useState(false);
  const [isLoadingTypes, setIsLoadingTypes] = useState(false);
  const [priorityOptions, setPriorityOptions] = useState<PriorityOption[]>([]);
  const [isLoadingPriorities, setIsLoadingPriorities] = useState(false);
  const [hasPriority, setHasPriority] = useState(true);
  const [priorityFieldRef, setPriorityFieldRef] = useState<string | null>(null);
  // The type also has Microsoft.VSTS.Common.Priority, which ZapDesk reads back (#242)
  const [builtInPriority, setBuiltInPriority] = useState(false);
  const [requiredFields, setRequiredFields] = useState<RequiredField[]>([]);
  const [additionalFieldValues, setAdditionalFieldValues] = useState<Record<string, string>>({});
  const [isLoadingRequiredFields, setIsLoadingRequiredFields] = useState(false);
  const [iterations, setIterations] = useState<ClassificationNode[]>([]);
  const [areas, setAreas] = useState<ClassificationNode[]>([]);
  const [isLoadingIterations, setIsLoadingIterations] = useState(false);
  const [isLoadingAreas, setIsLoadingAreas] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [assigneeSearch, setAssigneeSearch] = useState('');

  // Attachment state
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [isUploadingFiles, setIsUploadingFiles] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [foundBySearch, setFoundBySearch] = useState('');

  // Parent picker state — three cascading levels (Epic → Feature → Story).
  // The actual parent linked is the most specific selection (story > feature > epic).
  const [parentCandidates, setParentCandidates] = useState<ParentCandidate[]>([]);
  const [isLoadingParents, setIsLoadingParents] = useState(false);
  const [selectedEpicId, setSelectedEpicId] = useState<number | null>(null);
  const [selectedFeatureId, setSelectedFeatureId] = useState<number | null>(null);
  const [selectedStoryId, setSelectedStoryId] = useState<number | null>(null);

  const [form, setForm] = useState<NewTicketForm>({
    project: '',
    title: '',
    description: '',
    priority: '',
    foundBy: '',
    assignee: '',
    tags: '',
    workItemType: '',
    iterationPath: '',
    areaPath: '',
  });

  // Fetch functions defined first (before useEffects that use them)
  const fetchProjects = useCallback(async () => {
    setIsLoadingProjects(true);
    setError(null);
    try {
      const response = await get('/api/devops/projects');
      if (!response.ok) throw new Error('Failed to fetch projects');
      const data = await response.json();
      const sortedProjects = (data.projects || []).sort((a: DevOpsProject, b: DevOpsProject) =>
        a.name.localeCompare(b.name)
      );
      setProjects(sortedProjects);
    } catch (err) {
      setError('Failed to load projects. Please try again.');
      console.error('Failed to fetch projects:', err);
    } finally {
      setIsLoadingProjects(false);
    }
  }, [get]);

  const fetchTeamMembers = useCallback(
    async (projectName: string) => {
      setIsLoadingMembers(true);
      setAssigneeSearch('');
      try {
        const response = await get(
          `/api/devops/projects/${encodeURIComponent(projectName)}/members`
        );
        if (!response.ok) throw new Error('Failed to fetch team members');
        const data = await response.json();
        setTeamMembers(data.members || []);
      } catch (err) {
        console.error('Failed to fetch team members:', err);
        setTeamMembers([]);
      } finally {
        setIsLoadingMembers(false);
      }
    },
    [get]
  );

  const fetchWorkItemTypes = useCallback(
    async (projectName: string) => {
      setIsLoadingTypes(true);
      try {
        const response = await get(
          `/api/devops/projects/${encodeURIComponent(projectName)}/workitemtypes`
        );
        if (!response.ok) throw new Error('Failed to fetch work item types');
        const data = await response.json();
        const types = data.types || [];
        setWorkItemTypes(types);
        // No default type: the person raising it chooses (#7379).
        setForm((prev) => ({ ...prev, workItemType: keptTicketType(prev.workItemType, types) }));
      } catch (err) {
        console.error('Failed to fetch work item types:', err);
        setWorkItemTypes([]);
      } finally {
        setIsLoadingTypes(false);
      }
    },
    [get]
  );

  const fetchPriorities = useCallback(
    async (projectName: string, workItemType: string) => {
      setIsLoadingPriorities(true);
      try {
        const response = await get(
          `/api/devops/projects/${encodeURIComponent(projectName)}/priorities?workItemType=${encodeURIComponent(workItemType)}`
        );
        if (!response.ok) throw new Error('Failed to fetch priorities');
        const data = await response.json();
        setHasPriority(data.hasPriority);
        setPriorityOptions(data.priorities || []);
        setPriorityFieldRef(data.fieldReferenceName || null);
        setBuiltInPriority(data.builtInPriority === true);
        // Reset priority to blank when options change
        setForm((prev) => ({ ...prev, priority: '' }));
      } catch (err) {
        console.error('Failed to fetch priorities:', err);
        setPriorityOptions([]);
        setHasPriority(true);
        setPriorityFieldRef(null);
        setBuiltInPriority(false);
      } finally {
        setIsLoadingPriorities(false);
      }
    },
    [get]
  );

  const fetchRequiredFields = useCallback(
    async (projectName: string, workItemType: string) => {
      setIsLoadingRequiredFields(true);
      try {
        const response = await get(
          `/api/devops/projects/${encodeURIComponent(projectName)}/required-fields?workItemType=${encodeURIComponent(workItemType)}`
        );
        if (!response.ok) throw new Error('Failed to fetch required fields');
        const data = await response.json();
        // Exclude fields already handled by dedicated UI controls
        const handledFields = new Set([
          'System.IterationPath',
          'System.IterationId',
          'System.AreaPath',
          'System.AreaId',
          'Custom.FoundBy',
        ]);
        const filtered = (data.fields || []).filter(
          (f: RequiredField) => !handledFields.has(f.referenceName)
        );
        setRequiredFields(filtered);
        setAdditionalFieldValues({});
      } catch (err) {
        console.error('Failed to fetch required fields:', err);
        setRequiredFields([]);
        setAdditionalFieldValues({});
      } finally {
        setIsLoadingRequiredFields(false);
      }
    },
    [get]
  );

  const fetchIterations = useCallback(
    async (projectName: string) => {
      setIsLoadingIterations(true);
      try {
        const response = await get(
          `/api/devops/projects/${encodeURIComponent(projectName)}/iterations`
        );
        if (!response.ok) throw new Error('Failed to fetch iterations');
        const data = await response.json();
        setIterations(data.iterations || []);
      } catch (err) {
        console.error('Failed to fetch iterations:', err);
        setIterations([]);
      } finally {
        setIsLoadingIterations(false);
      }
    },
    [get]
  );

  const fetchAreas = useCallback(
    async (projectName: string) => {
      setIsLoadingAreas(true);
      try {
        const response = await get(`/api/devops/projects/${encodeURIComponent(projectName)}/areas`);
        if (!response.ok) throw new Error('Failed to fetch areas');
        const data = await response.json();
        setAreas(data.areas || []);
      } catch (err) {
        console.error('Failed to fetch areas:', err);
        setAreas([]);
      } finally {
        setIsLoadingAreas(false);
      }
    },
    [get]
  );

  const fetchParentCandidates = useCallback(
    async (projectName: string) => {
      setIsLoadingParents(true);
      try {
        const response = await get(
          `/api/devops/projects/${encodeURIComponent(projectName)}/parent-candidates`
        );
        if (!response.ok) throw new Error('Failed to fetch parent candidates');
        const data = await response.json();
        setParentCandidates(data.candidates || []);
      } catch (err) {
        // Picker is optional — degrade silently to no candidates
        console.error('Failed to fetch parent candidates:', err);
        setParentCandidates([]);
      } finally {
        setIsLoadingParents(false);
      }
    },
    [get]
  );

  // Reset form when dialog opens
  useEffect(() => {
    if (isOpen) {
      setForm({
        project: '',
        title: '',
        description: '',
        priority: '',
        foundBy: '',
        assignee: '',
        tags: '',
        workItemType: '',
        iterationPath: '',
        areaPath: '',
      });
      setError(null);
      setAssigneeSearch('');
      setFoundBySearch('');
      setWorkItemTypes([]);
      setPriorityOptions([]);
      setHasPriority(true);
      setPriorityFieldRef(null);
      setBuiltInPriority(false);
      setIterations([]);
      setAreas([]);
      setPendingFiles([]);
      setRequiredFields([]);
      setAdditionalFieldValues({});
      setParentCandidates([]);
      setSelectedEpicId(null);
      setSelectedFeatureId(null);
      setSelectedStoryId(null);
    }
  }, [isOpen]);

  // Fetch projects on load
  useEffect(() => {
    if (isOpen && session?.hasDevOpsToken && hasOrganization) {
      fetchProjects();
    }
  }, [isOpen, session, hasOrganization, fetchProjects]);

  // Fetch team members, work item types, iterations, and areas when project changes
  useEffect(() => {
    if (form.project && session?.hasDevOpsToken && hasOrganization) {
      fetchTeamMembers(form.project);
      fetchWorkItemTypes(form.project);
      fetchIterations(form.project);
      fetchAreas(form.project);
      fetchParentCandidates(form.project);
    } else {
      setTeamMembers([]);
      setWorkItemTypes([]);
      setIterations([]);
      setAreas([]);
      setParentCandidates([]);
    }
    // Clear selected parent when project changes
    setSelectedEpicId(null);
    setSelectedFeatureId(null);
    setSelectedStoryId(null);
  }, [
    form.project,
    session,
    hasOrganization,
    fetchTeamMembers,
    fetchWorkItemTypes,
    fetchIterations,
    fetchAreas,
    fetchParentCandidates,
  ]);

  // Fetch priorities when project or work item type changes
  useEffect(() => {
    if (form.project && form.workItemType && session?.hasDevOpsToken && hasOrganization) {
      fetchPriorities(form.project, form.workItemType);
    } else {
      setPriorityOptions([]);
      setHasPriority(true);
    }
  }, [form.project, form.workItemType, session, hasOrganization, fetchPriorities]);

  // Fetch required fields when project or work item type changes
  useEffect(() => {
    if (form.project && form.workItemType && session?.hasDevOpsToken && hasOrganization) {
      fetchRequiredFields(form.project, form.workItemType);
    } else {
      setRequiredFields([]);
      setAdditionalFieldValues({});
    }
  }, [form.project, form.workItemType, session, hasOrganization, fetchRequiredFields]);

  // Show Found By field only for Enhancement work item type
  const showFoundBy = form.workItemType === 'Enhancement';

  // Reset foundBy when type changes away from Enhancement
  useEffect(() => {
    if (!showFoundBy) {
      setForm((prev) => ({ ...prev, foundBy: '' }));
      setFoundBySearch('');
    }
  }, [showFoundBy]);

  // Filter team members for Found By picker
  const filteredFoundByMembers = useMemo(() => {
    return teamMembers
      .filter((member) => {
        const isStakeholder =
          member.accessLevel?.toLowerCase().includes('stakeholder') ||
          member.licenseType?.toLowerCase().includes('stakeholder');
        return !isStakeholder;
      })
      .filter((member) => {
        if (!foundBySearch) return true;
        const search = foundBySearch.toLowerCase();
        return (
          member.displayName.toLowerCase().includes(search) ||
          member.email?.toLowerCase().includes(search)
        );
      })
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }, [teamMembers, foundBySearch]);

  // Group candidates by tier and apply cascading filter rules.
  const epics = useMemo(
    () => parentCandidates.filter((p) => p.workItemType === 'Epic').sort(sortByTitle),
    [parentCandidates]
  );

  const features = useMemo(() => {
    const all = parentCandidates.filter((p) => p.workItemType === 'Feature');
    const filtered = selectedEpicId ? all.filter((f) => f.parentId === selectedEpicId) : all;
    return filtered.sort(sortByTitle);
  }, [parentCandidates, selectedEpicId]);

  const stories = useMemo(() => {
    const all = parentCandidates.filter((p) => STORY_TYPES.includes(p.workItemType));
    let filtered = all;
    if (selectedFeatureId) {
      filtered = all.filter((s) => s.parentId === selectedFeatureId);
    } else if (selectedEpicId) {
      // No Feature picked yet — surface stories rolling up to the chosen Epic.
      // This includes both stories under an intermediate Feature and stories linked
      // directly to the Epic (e.g. teams that skip the Feature tier).
      const featureIdsUnderEpic = new Set(
        parentCandidates
          .filter((p) => p.workItemType === 'Feature' && p.parentId === selectedEpicId)
          .map((f) => f.id)
      );
      filtered = all.filter(
        (s) =>
          s.parentId === selectedEpicId ||
          (s.parentId !== undefined && featureIdsUnderEpic.has(s.parentId))
      );
    }
    return filtered.sort(sortByTitle);
  }, [parentCandidates, selectedFeatureId, selectedEpicId]);

  // Most-specific selection wins. This is the parent that gets linked on submit.
  const effectiveParentId = selectedStoryId ?? selectedFeatureId ?? selectedEpicId ?? null;

  // Filter out Stakeholders and apply search
  const filteredMembers = useMemo(() => {
    return teamMembers
      .filter((member) => {
        // Filter out Stakeholders (they typically have limited access)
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

  // File attachment handlers
  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;

    setError(null);
    const newFiles: File[] = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const validationError = validateFile(file);
      if (validationError) {
        setError(validationError);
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const extraFields = [showFoundBy && !form.foundBy ? 'Found By' : ''].filter(Boolean);
    if (
      !form.project ||
      !form.title.trim() ||
      !form.workItemType ||
      !form.iterationPath ||
      !form.areaPath ||
      extraFields.length > 0
    ) {
      setError(
        'Please fill in all required fields: Project, Title, Type, Iteration, Area' +
          (extraFields.length > 0 ? `, ${extraFields.join(', ')}` : '')
      );
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      // Build additionalFields from dynamic required field values
      const additionalFields: Record<string, string> = {};
      for (const field of requiredFields) {
        const value = additionalFieldValues[field.referenceName];
        if (value) {
          additionalFields[field.referenceName] = value;
        }
      }
      // Add Found By as an additional field for Enhancement type
      if (form.foundBy) {
        additionalFields['Custom.FoundBy'] = form.foundBy;
      }

      const response = await post('/api/devops/tickets', {
        project: form.project,
        title: form.title.trim(),
        description: form.description.trim(),
        priority: hasPriority ? form.priority : undefined,
        priorityFieldRef: priorityFieldRef || undefined,
        builtInPriority,
        assignee: form.assignee || undefined,
        workItemType: form.workItemType,
        iterationPath: form.iterationPath || undefined,
        areaPath: form.areaPath || undefined,
        tags: form.tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        additionalFields: Object.keys(additionalFields).length > 0 ? additionalFields : undefined,
        parentId: effectiveParentId ?? undefined,
        // Kanban Board context: create as a plain internal work item (no
        // "ticket" tag → invisible to the Tickets screen and SLA tracking)
        asTicket: !isKanbanContext,
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Failed to create ticket');
      }

      const data = await response.json();
      const ticketId = data.ticket.id;

      // Upload attachments if any
      if (pendingFiles.length > 0) {
        setIsUploadingFiles(true);
        const failedUploads: string[] = [];
        for (const file of pendingFiles) {
          const formData = new FormData();
          formData.append('file', file);

          const uploadResponse = await fetchDevOps(`/api/devops/tickets/${ticketId}/attachments`, {
            method: 'POST',
            body: formData,
          });

          if (!uploadResponse.ok) {
            failedUploads.push(file.name);
          }
        }
        setIsUploadingFiles(false);

        if (failedUploads.length > 0) {
          setError(
            `Ticket created, but ${failedUploads.length} attachment(s) failed to upload: ${failedUploads.join(', ')}`
          );
          return;
        }
      }

      onClose();
      // Kanban Board: stay on the board so the user sees the new item there.
      // Other contexts: jump to the new ticket's detail page.
      if (!isKanbanContext) {
        router.push(`/tickets/${ticketId}`);
      }
    } catch (err) {
      const fallback = isKanbanContext ? 'Failed to create work item' : 'Failed to create ticket';
      setError(err instanceof Error ? err.message : fallback);
    } finally {
      setIsSubmitting(false);
      setIsUploadingFiles(false);
    }
  };

  const handleTakeIt = () => {
    const userEmail = session?.user?.email?.toLowerCase();
    const userName = session?.user?.name?.toLowerCase();

    // Try matching by email first, then fall back to display name
    let currentUser: User | undefined;
    if (userEmail) {
      currentUser = teamMembers.find((m) => m.email?.toLowerCase() === userEmail);
    }
    if (!currentUser && userName) {
      currentUser = teamMembers.find((m) => m.displayName?.toLowerCase() === userName);
    }

    if (currentUser) {
      setForm((prev) => ({ ...prev, assignee: buildIdentityString(currentUser) }));
    }
  };

  const handleSelectAssignee = (member: User) => {
    setForm((prev) => ({ ...prev, assignee: buildIdentityString(member) }));
    setAssigneeSearch('');
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />

      {/* Dialog */}
      <div
        className="relative z-10 flex w-full max-w-4xl flex-col overflow-hidden rounded-lg"
        style={{
          height: '85vh',
          backgroundColor: 'var(--background)',
          border: '1px solid var(--border)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between border-b p-4"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2">
            <span
              className="rounded px-2 py-0.5 text-xs font-medium"
              style={{ backgroundColor: 'var(--status-new)', color: 'white' }}
            >
              New
            </span>
            <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
              {isKanbanContext ? 'Create Work Item' : 'Create Ticket'}
            </h2>
          </div>
          <button
            onClick={onClose}
            className="rounded p-1 transition-colors hover:bg-[var(--surface-hover)]"
            style={{ color: 'var(--text-muted)', cursor: 'pointer' }}
          >
            <X size={20} />
          </button>
        </div>

        {/* Content */}
        <form onSubmit={handleSubmit} className="flex flex-1 overflow-hidden">
          {/* Main form area */}
          <div className="flex flex-1 flex-col overflow-hidden">
            <div className="flex-1 overflow-auto p-4">
              {error && (
                <div
                  className="mb-4 rounded-md p-3 text-sm"
                  style={{ backgroundColor: 'rgba(239, 68, 68, 0.1)', color: '#ef4444' }}
                >
                  {error}
                </div>
              )}

              {/* Title */}
              <div className="mb-4">
                <input
                  type="text"
                  placeholder="Title"
                  value={form.title}
                  onChange={(e) => setForm((prev) => ({ ...prev, title: e.target.value }))}
                  className="input w-full text-lg"
                  required
                  autoFocus
                />
              </div>

              {/* Description */}
              <div>
                <MentionInput
                  placeholder="Description... Paste images with Ctrl+V"
                  value={form.description}
                  onChange={(val) => setForm((prev) => ({ ...prev, description: val }))}
                  onPaste={(e) => {
                    // Convert pasted images to inline base64 data URLs
                    const files = e.clipboardData?.files;
                    const items = e.clipboardData?.items;
                    const imageFiles: File[] = [];

                    if (files) {
                      for (let i = 0; i < files.length; i++) {
                        if (files[i].type.startsWith('image/')) imageFiles.push(files[i]);
                      }
                    }
                    if (imageFiles.length === 0 && items) {
                      for (let i = 0; i < items.length; i++) {
                        if (items[i].kind === 'file' && items[i].type.startsWith('image/')) {
                          const f = items[i].getAsFile();
                          if (f) imageFiles.push(f);
                        }
                      }
                    }

                    if (imageFiles.length === 0) return;
                    e.preventDefault();

                    for (const file of imageFiles) {
                      const reader = new FileReader();
                      reader.onload = () => {
                        const dataUrl = reader.result as string;
                        const imgHtml = `<img src="${dataUrl}" alt="${file.name}" />`;
                        setForm((prev) => ({
                          ...prev,
                          description: prev.description
                            ? `${prev.description}\n${imgHtml}`
                            : imgHtml,
                        }));
                      };
                      reader.readAsDataURL(file);
                    }
                  }}
                  className="input min-h-[200px] w-full resize-none"
                />
              </div>

              {/* Hidden file input */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                onChange={handleFileSelect}
                accept={ALLOWED_ATTACHMENT_TYPES.join(',')}
                className="hidden"
              />

              {/* Pending files */}
              {pendingFiles.length > 0 && (
                <div className="mt-3">
                  <label
                    className="mb-2 block text-xs uppercase"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Attachments ({pendingFiles.length})
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {pendingFiles.map((file, index) => (
                      <div
                        key={`${file.name}-${index}`}
                        className="flex items-center gap-2 rounded-md px-2 py-1 text-sm"
                        style={{
                          backgroundColor: 'var(--surface)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <FileIcon contentType={file.type} size={14} />
                        <span className="max-w-[150px] truncate">{file.name}</span>
                        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                          ({formatFileSize(file.size)})
                        </span>
                        <button
                          type="button"
                          onClick={() => removePendingFile(index)}
                          className="ml-1 hover:opacity-70"
                          style={{ color: 'var(--text-muted)', cursor: 'pointer' }}
                        >
                          <X size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Submit bar */}
            <div
              className="flex items-center justify-between border-t p-4"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}
            >
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex items-center gap-1 rounded p-2 text-sm transition-colors hover:bg-[var(--surface-hover)]"
                  style={{
                    color: pendingFiles.length > 0 ? 'var(--color-brand)' : 'var(--text-muted)',
                    cursor: 'pointer',
                  }}
                  title="Attach files"
                >
                  <Paperclip size={18} />
                  {pendingFiles.length > 0 && <span>{pendingFiles.length}</span>}
                </button>
                <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                  Public reply
                </span>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="btn-secondary"
                  style={{ cursor: 'pointer' }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    isSubmitting ||
                    isLoadingTypes ||
                    !form.project ||
                    !form.title.trim() ||
                    !form.workItemType ||
                    !form.iterationPath ||
                    !form.areaPath ||
                    requiredFields.some(
                      (f) => !additionalFieldValues[f.referenceName]?.toString().trim()
                    ) ||
                    (showFoundBy && !form.foundBy)
                  }
                  className="btn-primary flex items-center gap-2"
                  style={{ cursor: 'pointer' }}
                >
                  {isUploadingFiles ? (
                    <>
                      <Loader2 className="animate-spin" size={16} />
                      Uploading...
                    </>
                  ) : isSubmitting ? (
                    <>
                      <Loader2 className="animate-spin" size={16} />
                      Creating...
                    </>
                  ) : (
                    <>
                      <Send size={16} />
                      Submit as New
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* Sidebar */}
          <div
            className="w-72 overflow-auto border-l"
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}
          >
            <div className="space-y-4 p-4">
              {/* Project */}
              <div>
                <label
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Project *
                </label>
                {isLoadingProjects ? (
                  <div
                    className="flex items-center gap-2 text-sm"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Loader2 className="animate-spin" size={14} />
                    Loading projects...
                  </div>
                ) : (
                  <select
                    value={form.project}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        project: e.target.value,
                        assignee: '',
                        iterationPath: '',
                        areaPath: '',
                      }))
                    }
                    className="input w-full"
                    required
                  >
                    <option value="">Select a project...</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.name}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* Work Item Type */}
              <div>
                <label
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Type *
                </label>
                {isLoadingTypes ? (
                  <div
                    className="flex items-center gap-2 text-sm"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Loader2 className="animate-spin" size={14} />
                    Loading...
                  </div>
                ) : (
                  <select
                    value={form.workItemType}
                    onChange={(e) => setForm((prev) => ({ ...prev, workItemType: e.target.value }))}
                    className="input w-full"
                    disabled={!form.project || workItemTypes.length === 0}
                  >
                    <option value="">Select type...</option>
                    {workItemTypes.map((type) => (
                      <option key={type.name} value={type.name}>
                        {type.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* Assignee with search */}
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-xs uppercase" style={{ color: 'var(--text-muted)' }}>
                    Assignee
                  </label>
                  <button
                    type="button"
                    onClick={handleTakeIt}
                    className="text-xs hover:underline"
                    style={{ color: 'var(--color-brand)', cursor: 'pointer' }}
                    disabled={!form.project || filteredMembers.length === 0}
                  >
                    take it
                  </button>
                </div>
                {isLoadingMembers ? (
                  <div
                    className="flex items-center gap-2 text-sm"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Loader2 className="animate-spin" size={14} />
                    Loading...
                  </div>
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
                        type="text"
                        placeholder="Search users..."
                        value={assigneeSearch}
                        onChange={(e) => setAssigneeSearch(e.target.value)}
                        className="input w-full pl-7 text-sm"
                        disabled={!form.project}
                      />
                    </div>
                    {/* Selected assignee or dropdown */}
                    {form.assignee && form.assignee.trim() ? (
                      <div
                        className="flex items-center justify-between rounded p-2"
                        style={{ backgroundColor: 'var(--surface-hover)' }}
                      >
                        <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                          {getDisplayNameFromIdentity(form.assignee)}
                        </span>
                        <button
                          type="button"
                          onClick={() => setForm((prev) => ({ ...prev, assignee: '' }))}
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
                            {form.project ? 'No users found' : 'Select a project first'}
                          </p>
                        ) : (
                          filteredMembers.map((member) => (
                            <button
                              key={member.id}
                              type="button"
                              onClick={() => handleSelectAssignee(member)}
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

              {/* Tags */}
              <div>
                <label
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Tags
                </label>
                <input
                  type="text"
                  placeholder="tag1, tag2, tag3"
                  value={form.tags}
                  onChange={(e) => setForm((prev) => ({ ...prev, tags: e.target.value }))}
                  className="input w-full"
                />
                <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
                  {isKanbanContext
                    ? 'Comma-separated. Internal work item — no "ticket" tag, hidden from the Tickets screen.'
                    : 'Comma-separated. "ticket" tag added automatically.'}
                </p>
              </div>

              {/* Priority */}
              {hasPriority && (
                <div>
                  <label
                    className="mb-1 block text-xs uppercase"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Priority
                  </label>
                  {isLoadingPriorities ? (
                    <div
                      className="flex items-center gap-2 text-sm"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Loader2 className="animate-spin" size={14} />
                      Loading...
                    </div>
                  ) : priorityOptions.length > 0 ? (
                    <select
                      value={String(form.priority)}
                      onChange={(e) =>
                        setForm((prev) => {
                          const selected = priorityOptions.find(
                            (opt) => String(opt.value) === e.target.value
                          );
                          return { ...prev, priority: selected ? selected.value : e.target.value };
                        })
                      }
                      className="input w-full"
                    >
                      <option value="">Select priority...</option>
                      {priorityOptions.map((opt) => (
                        <option key={String(opt.value)} value={String(opt.value)}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <select
                      value={String(form.priority)}
                      onChange={(e) => setForm((prev) => ({ ...prev, priority: e.target.value }))}
                      className="input w-full"
                      disabled={!form.project}
                    >
                      <option value="">Select priority...</option>
                    </select>
                  )}
                </div>
              )}

              {/* Area */}
              <div>
                <label
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Area *
                </label>
                {isLoadingAreas ? (
                  <div
                    className="flex items-center gap-2 text-sm"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Loader2 className="animate-spin" size={14} />
                    Loading...
                  </div>
                ) : (
                  <select
                    value={form.areaPath}
                    onChange={(e) => setForm((prev) => ({ ...prev, areaPath: e.target.value }))}
                    className="input w-full"
                    disabled={!form.project || areas.length === 0}
                    required
                  >
                    <option value="">Select area...</option>
                    {areas.map((node) => (
                      <option key={node.id} value={node.path}>
                        {node.path}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* Iteration */}
              <div>
                <label
                  className="mb-1 block text-xs uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Iteration *
                </label>
                {isLoadingIterations ? (
                  <div
                    className="flex items-center gap-2 text-sm"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Loader2 className="animate-spin" size={14} />
                    Loading...
                  </div>
                ) : (
                  <select
                    value={form.iterationPath}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, iterationPath: e.target.value }))
                    }
                    className="input w-full"
                    disabled={!form.project || iterations.length === 0}
                    required
                  >
                    <option value="">Select iteration...</option>
                    {iterations.map((node) => (
                      <option key={node.id} value={node.path}>
                        {node.path}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* Parent (optional) — cascading Epic → Feature → Story.
                  The most specific selection becomes the linked parent. */}
              {isLoadingParents ? (
                <div>
                  <label
                    className="mb-1 block text-xs uppercase"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Parent
                  </label>
                  <div
                    className="flex items-center gap-2 text-sm"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Loader2 className="animate-spin" size={14} />
                    Loading...
                  </div>
                </div>
              ) : (
                <>
                  <div>
                    <label
                      className="mb-1 block text-xs uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Epic
                    </label>
                    <select
                      value={selectedEpicId ?? ''}
                      onChange={(e) => {
                        const id = e.target.value ? parseInt(e.target.value, 10) : null;
                        setSelectedEpicId(id);
                        // Cascading reset — narrower selections may no longer fit
                        setSelectedFeatureId(null);
                        setSelectedStoryId(null);
                      }}
                      className="input w-full"
                      disabled={!form.project || epics.length === 0}
                    >
                      <option value="">{epics.length === 0 ? 'No Epics available' : 'None'}</option>
                      {epics.map((epic) => (
                        <option key={epic.id} value={epic.id}>
                          #{epic.id} {epic.title}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      className="mb-1 block text-xs uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Feature
                    </label>
                    <select
                      value={selectedFeatureId ?? ''}
                      onChange={(e) => {
                        const id = e.target.value ? parseInt(e.target.value, 10) : null;
                        setSelectedFeatureId(id);
                        setSelectedStoryId(null);
                      }}
                      className="input w-full"
                      disabled={!form.project || features.length === 0}
                    >
                      <option value="">
                        {features.length === 0
                          ? selectedEpicId
                            ? 'No Features under this Epic'
                            : 'No Features available'
                          : 'None'}
                      </option>
                      {features.map((feature) => (
                        <option key={feature.id} value={feature.id}>
                          #{feature.id} {feature.title}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      className="mb-1 block text-xs uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Story
                    </label>
                    <select
                      value={selectedStoryId ?? ''}
                      onChange={(e) => {
                        const id = e.target.value ? parseInt(e.target.value, 10) : null;
                        setSelectedStoryId(id);
                      }}
                      className="input w-full"
                      disabled={!form.project || stories.length === 0}
                    >
                      <option value="">
                        {stories.length === 0
                          ? selectedFeatureId
                            ? 'No Stories under this Feature'
                            : selectedEpicId
                              ? 'No Stories under this Epic'
                              : 'No Stories available'
                          : 'None'}
                      </option>
                      {stories.map((story) => (
                        <option key={story.id} value={story.id}>
                          #{story.id} {story.title}
                        </option>
                      ))}
                    </select>
                  </div>
                </>
              )}

              {/* Found By - people picker, shown only for Enhancement type */}
              {showFoundBy && (
                <div>
                  <label
                    className="mb-1 block text-xs uppercase"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Found By *
                  </label>
                  {isLoadingMembers ? (
                    <div
                      className="flex items-center gap-2 text-sm"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Loader2 className="animate-spin" size={14} />
                      Loading...
                    </div>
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
                          type="text"
                          placeholder="Search users..."
                          value={foundBySearch}
                          onChange={(e) => setFoundBySearch(e.target.value)}
                          className="input w-full pl-7 text-sm"
                          disabled={!form.project}
                        />
                      </div>
                      {/* Selected user or dropdown */}
                      {form.foundBy && form.foundBy.trim() ? (
                        <div
                          className="flex items-center justify-between rounded p-2"
                          style={{ backgroundColor: 'var(--surface-hover)' }}
                        >
                          <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                            {getDisplayNameFromIdentity(form.foundBy)}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setForm((prev) => ({ ...prev, foundBy: '' }));
                              setFoundBySearch('');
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
                          {filteredFoundByMembers.length === 0 ? (
                            <p
                              className="p-2 text-center text-xs"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {form.project ? 'No users found' : 'Select a project first'}
                            </p>
                          ) : (
                            filteredFoundByMembers.map((member) => (
                              <button
                                key={member.id}
                                type="button"
                                onClick={() => {
                                  setForm((prev) => ({
                                    ...prev,
                                    foundBy: buildIdentityString(member),
                                  }));
                                  setFoundBySearch('');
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
              )}

              {/* Dynamic required fields */}
              {isLoadingRequiredFields ? (
                <div
                  className="flex items-center gap-2 text-sm"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <Loader2 className="animate-spin" size={14} />
                  Loading fields...
                </div>
              ) : (
                requiredFields.map((field) => (
                  <div key={field.referenceName}>
                    <label
                      className="mb-1 block text-xs uppercase"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {field.name} *
                    </label>
                    {field.allowedValues ? (
                      <select
                        required
                        value={additionalFieldValues[field.referenceName] || ''}
                        onChange={(e) =>
                          setAdditionalFieldValues((prev) => ({
                            ...prev,
                            [field.referenceName]: e.target.value,
                          }))
                        }
                        className="input w-full"
                      >
                        <option value="">Select {field.name.toLowerCase()}...</option>
                        {field.allowedValues.map((val) => (
                          <option key={val} value={val}>
                            {val}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        required
                        type="text"
                        placeholder={field.name}
                        value={additionalFieldValues[field.referenceName] || ''}
                        onChange={(e) =>
                          setAdditionalFieldValues((prev) => ({
                            ...prev,
                            [field.referenceName]: e.target.value,
                          }))
                        }
                        className="input w-full"
                      />
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
