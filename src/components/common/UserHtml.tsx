'use client';

import { useMemo } from 'react';

import { rewriteAttachmentUrls } from '@/lib/attachment-utils';
import { sanitizeUserHtml } from '@/lib/sanitize-html';
import { useImageViewer } from './ImageViewer';

interface UserHtmlProps {
  /** Raw work item HTML straight from Azure DevOps. */
  html: string | null | undefined;
  className?: string;
  style?: React.CSSProperties;
  /** Render as something other than a div — e.g. `p` inside a card. */
  as?: 'div' | 'p' | 'span';
  /** Highlight `@mentions`. Comment bodies only, not descriptions. */
  mentions?: boolean;
  /** Display names that may be mentioned, so multi-word names match whole. */
  mentionNames?: readonly string[];
}

/**
 * The single place ZapDesk renders Azure DevOps HTML into the DOM.
 *
 * Descriptions, repro steps, resolutions and comments are stored as HTML
 * upstream, so they have to be rendered as markup — which makes each render
 * site an injection sink. There were eleven of them, each calling
 * `dangerouslySetInnerHTML` directly, and none sanitising (issue #413).
 *
 * Funnelling them through one component means the sanitiser cannot be
 * forgotten at a new call site: the next person to render comment HTML reaches
 * for this instead of the raw attribute.
 *
 * Attachment URLs are rewritten to the proxy first, then the result is
 * sanitised — sanitising last so nothing the rewrite produces escapes it.
 */
export default function UserHtml({
  html,
  className,
  style,
  as = 'div',
  mentions = false,
  mentionNames,
}: UserHtmlProps) {
  const Tag = as;
  const __html = sanitizeUserHtml(rewriteAttachmentUrls(html ?? ''), { mentions, mentionNames });
  // React rewrites the markup whenever this object is a new one, not only
  // when the HTML changes, and a rewrite replaces every picture -- including
  // the one the image viewer should hand focus back to. So the object only
  // changes with the HTML.
  const innerHtml = useMemo(() => ({ __html }), [__html]);
  // Clicking a picture opens it full screen (#796).
  const { ref, onClick, onKeyDown, viewer } = useImageViewer();
  return (
    <>
      <Tag
        className={className ? `${className} user-html` : 'user-html'}
        style={style}
        // The tag varies, so the ref is widened to the common element type.
        ref={ref as React.Ref<HTMLDivElement & HTMLParagraphElement & HTMLSpanElement>}
        onClick={onClick}
        onKeyDown={onKeyDown}
        dangerouslySetInnerHTML={innerHtml}
      />
      {viewer}
    </>
  );
}
