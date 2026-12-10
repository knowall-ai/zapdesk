import { Github } from 'lucide-react';
import AzureDevOpsIcon from './AzureDevOpsIcon';

/** A small GitHub or Azure DevOps logo, so rows from each are told apart at a glance. */
export default function SourceMark({
  source,
  size = 16,
}: {
  source: 'github' | 'devops';
  size?: number;
}) {
  return source === 'github' ? (
    <span title="GitHub" aria-label="GitHub" role="img" className="inline-flex shrink-0">
      <Github size={size} style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
    </span>
  ) : (
    <span
      title="Azure DevOps"
      aria-label="Azure DevOps"
      role="img"
      className="inline-flex shrink-0"
    >
      <AzureDevOpsIcon size={size} />
    </span>
  );
}
