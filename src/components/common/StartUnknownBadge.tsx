const EXPLANATION =
  'Assigned, but ZapDesk could not check every open pull request, so it may not have been started';

/** On a GitHub issue left in Active because its pull requests could not all be read. */
export default function StartUnknownBadge({
  descriptionId,
}: {
  /** Id for the explanation, for a card whose own label hides its contents. */
  descriptionId?: string;
}) {
  return (
    <div className="mb-1.5">
      <span
        className="rounded bg-[var(--surface-hover)] px-1 py-0.5 text-[10px] font-medium text-[var(--text-muted)]"
        title={EXPLANATION}
      >
        Start unknown
      </span>
      <span id={descriptionId} className="sr-only">
        {EXPLANATION}
      </span>
    </div>
  );
}
