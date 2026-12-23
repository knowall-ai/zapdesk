/**
 * The built-in priority number that matches a priority label (#242).
 *
 * Some processes put their own priority field on a work item type, such as
 * `Custom.PriorityLevel` with the values Critical, High, Medium and Low. The
 * new-ticket dialog prefers that field, so the label the user picked is the
 * one written. But every ZapDesk screen reads `Microsoft.VSTS.Common.Priority`,
 * which DevOps fills with its default of 2 when nothing sets it -- so a ticket
 * created as Medium was shown as High, while DevOps showed Medium.
 *
 * Writing the matching number alongside the label keeps the two in step.
 * A label this does not recognise gives `undefined`, and the built-in field
 * is then left to its default rather than guessed.
 */
const LABEL_TO_BUILT_IN_PRIORITY: Record<string, number> = {
  critical: 1,
  urgent: 1,
  highest: 1,
  high: 2,
  medium: 3,
  normal: 3,
  moderate: 3,
  low: 4,
  lowest: 4,
};

export function builtInPriorityForLabel(label: unknown): number | undefined {
  if (typeof label === 'number') {
    return Number.isInteger(label) && label >= 1 && label <= 4 ? label : undefined;
  }
  if (typeof label !== 'string') return undefined;
  const text = label.trim().toLowerCase();
  // "2" or "2 - High": the number is the answer.
  const numbered = /^([1-4])(?:\s*[-:.]|\s|$)/.exec(text);
  if (numbered) return Number(numbered[1]);
  // "Medium", or "Medium priority": the first word decides.
  const firstWord = text.split(/[\s\-:]+/)[0];
  return LABEL_TO_BUILT_IN_PRIORITY[firstWord];
}
