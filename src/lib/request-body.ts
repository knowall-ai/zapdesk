import { NextResponse } from 'next/server';

/**
 * Shared request-body checks for the DevOps mutation routes (#412).
 *
 * Each route used to parse and check its own body, and they had drifted: one
 * turned malformed JSON into a 500, one accepted keys it then ignored, one put
 * no bound on what it forwarded upstream. Azure DevOps rejects a bad value
 * eventually, but only after a round trip and with a message the UI cannot
 * act on, so the client's input is refused here first, with a 400 that says
 * what was wrong.
 *
 * The checks return an error string rather than a response, so they can be
 * tested without a request and a route keeps control of its own reply.
 */

/** A checked value, or the reason it was refused. */
export type Checked<T> = { value: T } | { error: string };

/** The 400 every refused body gets: `{ error }`, as the routes already sent. */
export function badRequest(error: string): NextResponse {
  return NextResponse.json({ error }, { status: 400 });
}

/**
 * Read a request body that must be a plain JSON object holding only the
 * given keys. A key the route does not honour is refused rather than dropped:
 * a caller sending it should learn it had no effect, not assume it did.
 */
export async function readJsonObjectBody(
  request: Request,
  allowedKeys: readonly string[]
): Promise<{ body: Record<string, unknown> } | { error: string }> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { error: 'Request body must be JSON' };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { error: 'Request body must be a JSON object' };
  }
  const body = raw as Record<string, unknown>;
  const unknown = Object.keys(body).filter((key) => !allowedKeys.includes(key));
  if (unknown.length > 0) {
    return { error: `Unexpected field(s) in request body: ${unknown.join(', ')}` };
  }
  return { body };
}

/**
 * A required string: present, not blank, and no longer than `maxLength`. The
 * value is returned as sent -- not trimmed -- so a route forwards exactly what
 * it forwarded before; only whether it is blank is judged on the trimmed text.
 */
export function requiredString(value: unknown, label: string, maxLength: number): Checked<string> {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { error: `${label} is required` };
  }
  if (value.length > maxLength) return { error: `${label} is too long` };
  return { value };
}

/**
 * An optional string hint such as `project`. Trimmed, because it goes into a
 * DevOps URL where " Team A " and "Team A" are different projects; blank is
 * treated as absent, because callers read it off a work item whose project can
 * legitimately be empty and the routes fall back to a lookup for that case.
 */
export function optionalTrimmedString(
  value: unknown,
  label: string,
  maxLength: number
): Checked<string | undefined> {
  if (value === undefined) return { value: undefined };
  if (typeof value !== 'string') return { error: `${label} must be a string` };
  const trimmed = value.trim();
  if (trimmed.length > maxLength) return { error: `${label} is too long` };
  return { value: trimmed || undefined };
}

/** An optional boolean flag; absent means false. */
export function optionalBoolean(value: unknown, label: string): Checked<boolean> {
  if (value === undefined) return { value: false };
  if (typeof value !== 'boolean') return { error: `${label} must be true or false` };
  return { value };
}
