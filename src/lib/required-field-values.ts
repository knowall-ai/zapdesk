import { describeFields } from '@/lib/describe-fields';
import { FIELD_REFERENCE } from '@/lib/rule-validation';
import type { RequiredField } from '@/hooks/useWorkItemActions';

/**
 * Required-field values sent along with a change, and the fields a refused
 * change left empty.
 *
 * Shared by the state route (#651, #663) and the ticket update route (#781):
 * a process can require a field on a transition, and it can require one on
 * the type itself (a Bug's Severity), in which case DevOps refuses every
 * save to the item -- a resolution, a description -- until it is filled in.
 */

/** No transition or type in any process requires anything like this many. */
export const MAX_ADDITIONAL_FIELDS = 20;
/** Generous for an identity string or a date; short of a description. */
export const MAX_FIELD_VALUE_LENGTH = 1024;

/**
 * Fields the edit form may not set through `additionalFields` (#781). The
 * state belongs to the state route, which tells the customer when it moves.
 * The title, priority and assignee have their own keys on the ticket route,
 * which send the emails they call for; set this way they would change without
 * them. The rest are not the user's to write.
 */
export const EDIT_RESERVED_FIELDS: ReadonlySet<string> = new Set([
  'System.State',
  'System.Reason',
  'System.Id',
  'System.Rev',
  'System.WorkItemType',
  'System.TeamProject',
  'System.Tags',
  'System.CreatedBy',
  'System.ChangedBy',
  'System.Title',
  'System.AssignedTo',
  'Microsoft.VSTS.Common.Priority',
]);

/**
 * Is `field` in `reserved`? DevOps takes field reference names in any case,
 * so `system.tags` would set System.Tags; compared case-sensitively, it got
 * past the check and the Zendesk import tag with it (#712 review).
 */
export function isReservedField(field: string, reserved: ReadonlySet<string>): boolean {
  const name = field.toLowerCase();
  for (const r of reserved) if (r.toLowerCase() === name) return true;
  return false;
}

/**
 * Read `additionalFields` from a request body.
 *
 * Validated rather than trusted: the values are written straight into a work
 * item, so the keys must look like field reference names, and nothing may set
 * a field in `reserved` -- one the route decides for itself, or one another
 * route owns. Blank values are dropped: an optional field left empty must not
 * go to DevOps as an attempt to set it to nothing.
 */
export function parseAdditionalFields(
  raw: unknown,
  reserved: ReadonlySet<string>
): { fields: Record<string, string> } | { error: string } {
  const fields: Record<string, string> = {};
  if (raw === undefined) return { fields };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { error: 'additionalFields must be a JSON object' };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ADDITIONAL_FIELDS) return { error: 'Too many additional fields' };
  for (const [field, value] of entries) {
    if (!FIELD_REFERENCE.test(field)) return { error: `Not a work item field name: ${field}` };
    if (isReservedField(field, reserved))
      return { error: `${field} cannot be set through this route` };
    if (typeof value !== 'string') return { error: `${field} must be a string` };
    if (value.length > MAX_FIELD_VALUE_LENGTH) return { error: `${field} is too long` };
    if (value.trim() === '') continue;
    fields[field] = value;
  }
  return { fields };
}

/** Where a refused change was headed, so its empty fields can be described. */
export interface FieldContext {
  accessToken: string;
  organization: string;
  project: string;
  workItemType: string;
}

/**
 * The longest a refusal waits to have its fields described. The refusal is
 * already known; the descriptions only improve the controls, and several
 * metadata reads each with their own timeout could otherwise hold the answer
 * back for half a minute (#663 review).
 */
const DESCRIBE_DEADLINE_MS = 5_000;

/** A field asked for by name only: a text box, which DevOps still checks. */
const byName = (referenceName: string): RequiredField => ({
  referenceName,
  name: referenceName,
  type: 'string',
});

/**
 * The fields to ask for, described where possible, or nothing when there is
 * nothing a required-fields dialog could fix. Never throws: this only
 * improves an error response, and failing here must not replace the error
 * being reported.
 *
 * Without the context to describe them, or when describing them fails or runs
 * out of time, each is offered by name as text rather than dropped, so the
 * user can still be asked (#663 review).
 */
export async function describeMissingFields(
  missing: readonly string[],
  context: FieldContext | undefined,
  reserved: ReadonlySet<string>
): Promise<RequiredField[]> {
  const askable = missing.filter(
    (field) => FIELD_REFERENCE.test(field) && !isReservedField(field, reserved)
  );
  if (askable.length === 0 || askable.length > MAX_ADDITIONAL_FIELDS) return [];
  if (!context) return askable.map(byName);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DESCRIBE_DEADLINE_MS);
  });
  try {
    const described = await Promise.race([
      describeFields(askable, {
        organization: context.organization,
        project: context.project,
        workItemType: context.workItemType,
        authHeaders: {
          Authorization: `Bearer ${context.accessToken}`,
          'Content-Type': 'application/json',
        },
      }),
      deadline,
    ]);
    if (described) return described;
    console.error('Describing the fields a refused update needs ran out of time');
  } catch (describeError) {
    console.error('Could not describe the fields a refused update needs:', describeError);
  } finally {
    clearTimeout(timer);
  }
  return askable.map(byName);
}
