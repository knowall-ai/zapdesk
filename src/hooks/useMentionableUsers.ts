'use client';

import { useEffect, useState } from 'react';
import type { User } from '@/types';
import { useOrganization } from '@/components/providers/OrganizationProvider';

/**
 * Display names of everyone who can be `@mentioned`.
 *
 * The comment renderer needs this as much as the editor does: without it,
 * where a mention ends has to be guessed from the prose, which is what made
 * "@Jane Doe Please review" highlight the word "Please" and truncated
 * "@Ludwig van Beethoven" at its first word. See the note in `lib/mentions`.
 *
 * Cached at module scope rather than per component. A ticket page renders a
 * comment list and an editor, and every dialog mounts more of both — each of
 * which would otherwise fetch the same rarely-changing roster. Each Azure
 * DevOps organization has its own roster, so the cache is per organization.
 */
/** Someone in the organisation: their display name, and their email when known. */
export interface OrganizationPerson {
  name: string;
  emails: string[];
}

/** One organisation's roster, read once and shared by both hooks below. */
interface Roster {
  people: OrganizationPerson[];
  /** The display names alone, built once so `useMentionableUsers` keeps one array. */
  names: string[];
}

const EMPTY: Roster = { people: [], names: [] };
const cache = new Map<string, Roster>();
const inFlight = new Map<string, Promise<Roster>>();

async function loadRoster(org: string): Promise<Roster> {
  const cached = cache.get(org);
  if (cached) return cached;
  const pending = inFlight.get(org);
  if (pending) return pending;

  const request = (async () => {
    try {
      const response = await fetch('/api/devops/users', { headers: { 'x-devops-org': org } });
      if (!response.ok) throw new Error(`Failed to fetch users: ${response.status}`);
      const data = await response.json();
      const people = ((data.users ?? []) as User[])
        .filter((u) => Boolean(u.displayName && u.displayName.trim()))
        .map((u) => ({
          name: u.displayName,
          emails: u.email?.trim() ? [u.email.trim()] : [],
        }));
      const roster = { people, names: people.map((p) => p.name) };
      cache.set(org, roster);
      return roster;
    } catch (error) {
      // Never break rendering over this. Without the list, mentions fall back
      // to a single token — less highlighting, nothing incorrect.
      console.error('Failed to fetch mentionable users:', error);
      return EMPTY;
    } finally {
      inFlight.delete(org);
    }
  })();
  inFlight.set(org, request);
  return request;
}

/**
 * The selected organisation's roster. Kept together with the organisation it
 * belongs to, so after a switch the previous organisation's people are never
 * returned while the new list loads (#751). `enabled: false` skips the request.
 */
function useRoster(enabled: boolean): Roster {
  const { selectedOrganization } = useOrganization();
  const org = selectedOrganization?.accountName;
  const [state, setState] = useState<{ org: string; roster: Roster } | null>(() => {
    const cached = org ? cache.get(org) : undefined;
    return org && cached ? { org, roster: cached } : null;
  });

  useEffect(() => {
    if (!org || !enabled) return;
    let active = true;
    loadRoster(org).then((roster) => {
      if (active) setState({ org, roster });
    });
    return () => {
      active = false;
    };
  }, [org, enabled]);

  if (!enabled || !org) return EMPTY;
  if (state?.org === org) return state.roster;
  return cache.get(org) ?? EMPTY;
}

export function useMentionableUsers(): string[] {
  return useRoster(true).names;
}

/**
 * Everyone in the selected organisation, with their email: lets the Kanban
 * board tell someone real with no cards from a name nobody has (#751). Pass
 * `false` to skip the request when it is not needed.
 */
export function useOrganizationPeople(enabled = true): OrganizationPerson[] {
  return useRoster(enabled).people;
}
