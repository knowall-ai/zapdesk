import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// Route-level coverage for PATCH /api/devops/tickets/[id]/state (#180). DevOps
// is mocked at the service boundary; the real DevOpsApiError and
// workItemToTicket are kept so error mapping and the response shape are real.
// Only the outbound send is mocked in the email module, so the email tags are
// read by the real helpers.

const getServerSession = vi.fn();
vi.mock('@/lib/server-session', () => ({
  getServerSessionWithToken: () => getServerSession(),
}));
vi.mock('@/lib/auth', () => ({ authOptions: {} }));

const sendStatusChangeNotification = vi.fn();
vi.mock('@/lib/email', async () => {
  const actual = await vi.importActual<typeof import('./email')>('./email');
  return {
    ...actual,
    sendStatusChangeNotification: (...args: unknown[]) => sendStatusChangeNotification(...args),
  };
});

const getWorkItem = vi.fn();
const getProjects = vi.fn();
const updateTicketState = vi.fn();
const getWorkItemTypeStates = vi.fn();
vi.mock('@/lib/devops', async () => {
  const actual = await vi.importActual<typeof import('./devops')>('./devops');
  return {
    ...actual,
    AzureDevOpsService: class {
      getWorkItem = getWorkItem;
      getProjects = getProjects;
      updateTicketState = updateTicketState;
      getWorkItemTypeStates = getWorkItemTypeStates;
    },
  };
});

const describeFields = vi.fn();
vi.mock('@/lib/describe-fields', () => ({
  describeFields: (...args: unknown[]) => describeFields(...args),
}));

const { DevOpsApiError, StateValueRefusedError } = await import('./devops');

const workItem = (id: number, state: string, tags = '') => ({
  id,
  fields: {
    'System.Title': 'Printer offline',
    'System.State': state,
    'System.WorkItemType': 'Bug',
    'System.TeamProject': 'Internal',
    'System.Tags': tags,
    'System.CreatedBy': { id: 'u1', displayName: 'Dana Smith', uniqueName: 'dana@example.test' },
    'System.CreatedDate': '2026-10-01T00:00:00Z',
    'System.ChangedDate': '2026-10-02T00:00:00Z',
  },
});

const EMAIL_TAGS = 'ticket; email; email-from:requester@example.test';

const patch = async (id: string, body: unknown) => {
  const { PATCH } = await import('@/app/api/devops/tickets/[id]/state/route');
  const request = new NextRequest(`https://zapdesk.test/api/devops/tickets/${id}/state`, {
    method: 'PATCH',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'x-devops-org': 'KnowAll' },
  });
  const response = await PATCH(request, { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() };
};

describe('PATCH /api/devops/tickets/[id]/state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getServerSession.mockResolvedValue({ accessToken: 'token' });
    sendStatusChangeNotification.mockResolvedValue(undefined);
    getProjects.mockResolvedValue([{ id: 'p1', name: 'Internal' }]);
    getWorkItem.mockResolvedValue(workItem(42, 'Active'));
    updateTicketState.mockImplementation(async (_p: string, id: number, state: string) =>
      workItem(id, state)
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('authorization and validation', () => {
    it('returns 401 without a session token', async () => {
      getServerSession.mockResolvedValue(null);
      const { status } = await patch('42', { state: 'Resolved' });
      expect(status).toBe(401);
      expect(updateTicketState).not.toHaveBeenCalled();
    });

    it.each(['abc', '42abc', '0', '-1', '2147483648'])('rejects ticket id %j', async (id) => {
      const { status } = await patch(id, { state: 'Resolved' });
      expect(status).toBe(400);
      expect(updateTicketState).not.toHaveBeenCalled();
    });

    // The limits themselves are valid; the lists around this test hold the
    // first values past them (2147483648, 129 characters).
    it('accepts the largest work item id and the longest state name', async () => {
      const { status } = await patch('2147483647', {
        state: 'x'.repeat(128),
        project: 'Internal',
      });
      expect(status).toBe(200);
      expect(updateTicketState).toHaveBeenCalledWith('Internal', 2147483647, 'x'.repeat(128), {});
    });

    it.each([
      ['malformed JSON', '{not json'],
      ['a non-object body', ['Resolved']],
      ['a missing state', {}],
      ['a blank state', { state: '   ' }],
      ['a non-string state', { state: 3 }],
      ['an over-long state', { state: 'x'.repeat(129) }],
      ['a non-string project', { state: 'Resolved', project: 1 }],
      ['an unexpected field', { state: 'Resolved', priority: 1 }],
    ])('returns 400 for %s', async (_label, body) => {
      const { status } = await patch('42', body);
      expect(status).toBe(400);
      expect(updateTicketState).not.toHaveBeenCalled();
    });
  });

  // A process can make a field required only on certain transitions, and the
  // rule is evaluated per revision -- so the values have to travel with the
  // state, not in a second update (#651).
  describe('fields the transition requires', () => {
    it('sends them with the state, in one update', async () => {
      const { status } = await patch('42', {
        state: 'Todo',
        project: 'Internal',
        additionalFields: {
          'Custom.ApprovedBy': 'Alex Morgan <alex@example.com>',
          'Custom.ApprovedDate': '2026-11-12',
        },
      });

      expect(status).toBe(200);
      expect(updateTicketState).toHaveBeenCalledWith('Internal', 42, 'Todo', {
        'Custom.ApprovedBy': 'Alex Morgan <alex@example.com>',
        'Custom.ApprovedDate': '2026-11-12',
      });
    });

    it.each([
      ['not an object', 'nope'],
      ['an array', ['Custom.ApprovedBy']],
    ])('rejects additionalFields that is %s', async (_label, additionalFields) => {
      const { status } = await patch('42', {
        state: 'Todo',
        project: 'Internal',
        additionalFields,
      });
      expect(status).toBe(400);
      expect(updateTicketState).not.toHaveBeenCalled();
    });

    it('rejects a key that is not a field reference name', async () => {
      const { status, body } = await patch('42', {
        state: 'Todo',
        project: 'Internal',
        additionalFields: { 'not a field': 'x' },
      });
      expect(status).toBe(400);
      expect(body.error).toMatch(/not a work item field name/i);
      expect(updateTicketState).not.toHaveBeenCalled();
    });

    // Letting a caller set System.State here would move the ticket somewhere
    // other than the state it asked for, and past the notification below,
    // which reports the state it believes it set.
    it.each(['System.State', 'System.Tags', 'System.WorkItemType'])(
      'refuses to set %s through this route',
      async (field) => {
        const { status } = await patch('42', {
          state: 'Todo',
          project: 'Internal',
          additionalFields: { [field]: 'Closed' },
        });
        expect(status).toBe(400);
        expect(updateTicketState).not.toHaveBeenCalled();
      }
    );

    it('rejects a non-string value', async () => {
      const { status } = await patch('42', {
        state: 'Todo',
        project: 'Internal',
        additionalFields: { 'Custom.ApprovedBy': 42 },
      });
      expect(status).toBe(400);
    });

    it('rejects a value past the length cap', async () => {
      const { status } = await patch('42', {
        state: 'Todo',
        project: 'Internal',
        additionalFields: { 'Custom.ApprovedBy': 'x'.repeat(1025) },
      });
      expect(status).toBe(400);
    });
  });

  describe('updating', () => {
    it('updates the state in the given project and returns the ticket', async () => {
      const { status, body } = await patch('42', { state: 'Resolved', project: ' Internal ' });

      expect(status).toBe(200);
      expect(updateTicketState).toHaveBeenCalledWith('Internal', 42, 'Resolved', {});
      expect(getProjects).not.toHaveBeenCalled();
      expect(body.ticket.id).toBe(42);
      expect(body.ticket.title).toBe('Printer offline');
    });

    it('finds the project by scanning when none is given', async () => {
      getProjects.mockResolvedValue([
        { id: 'p1', name: 'Other' },
        { id: 'p2', name: 'Internal' },
      ]);
      getWorkItem.mockImplementation(async (project: string, id: number) => {
        if (project === 'Other') throw new DevOpsApiError(404, 'Not found');
        return workItem(id, 'Active');
      });

      const { status } = await patch('42', { state: 'Resolved' });

      expect(status).toBe(200);
      expect(updateTicketState).toHaveBeenCalledWith('Internal', 42, 'Resolved', {});
    });

    it('returns 404 for a ticket that exists in no project', async () => {
      getWorkItem.mockRejectedValue(new DevOpsApiError(404, 'Not found'));
      const { status, body } = await patch('99999', { state: 'Resolved' });
      expect(status).toBe(404);
      expect(body.error).toBe('Ticket not found');
      expect(updateTicketState).not.toHaveBeenCalled();
    });

    // Only a 404 means "not in this project"; anything else is a real failure
    // that must not be reported as a missing ticket (#391).
    it('surfaces a lookup failure instead of reporting the ticket missing', async () => {
      getWorkItem.mockRejectedValue(new DevOpsApiError(401, 'Token expired'));
      const { status, body } = await patch('42', { state: 'Resolved' });
      expect(status).toBe(401);
      expect(body.error).toBe('Token expired');
    });

    it('emails the requester about a state change on an email ticket', async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Active', EMAIL_TAGS));
      updateTicketState.mockResolvedValue({
        ...workItem(42, 'Resolved', EMAIL_TAGS),
      });

      await patch('42', { state: 'Resolved', project: 'Internal' });

      expect(sendStatusChangeNotification).toHaveBeenCalledWith(
        42,
        'Printer offline',
        'requester@example.test',
        'Active',
        'Resolved',
        undefined,
        undefined,
        'Internal'
      );
    });

    // The customer's thread, so the engineer who owns the ticket belongs on
    // it too (#7384). The route is what reads the assignee off the work
    // item, so a test on the sender alone would not have caught it being
    // left out here.
    it('copies the assigned engineer on the state change', async () => {
      const assigned = {
        ...workItem(42, 'Active', EMAIL_TAGS),
        fields: {
          ...workItem(42, 'Active', EMAIL_TAGS).fields,
          'System.AssignedTo': {
            id: 'u2',
            displayName: 'Sam',
            uniqueName: 'engineer@example.test',
          },
        },
      };
      getWorkItem.mockResolvedValue(assigned);
      updateTicketState.mockResolvedValue({
        ...assigned,
        fields: { ...assigned.fields, 'System.State': 'Resolved' },
      });

      await patch('42', { state: 'Resolved', project: 'Internal' });

      expect(sendStatusChangeNotification).toHaveBeenCalledWith(
        42,
        'Printer offline',
        'requester@example.test',
        'Active',
        expect.any(String),
        undefined,
        'engineer@example.test',
        'Internal'
      );
    });

    // #654 mailed the creator of every ticket, usually a colleague. Only a
    // ticket that arrived by email has a customer to tell.
    it('does not email about a ticket that did not arrive by email', async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Active'));
      updateTicketState.mockResolvedValue(workItem(42, 'Resolved'));

      const { status } = await patch('42', { state: 'Resolved', project: 'Internal' });

      expect(status).toBe(200);
      expect(updateTicketState).toHaveBeenCalled();
      expect(sendStatusChangeNotification).not.toHaveBeenCalled();
    });

    it('does not email when the state did not move', async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Resolved', EMAIL_TAGS));
      updateTicketState.mockResolvedValue(workItem(42, 'Resolved', EMAIL_TAGS));

      const { status } = await patch('42', { state: 'Resolved', project: 'Internal' });

      expect(status).toBe(200);
      expect(sendStatusChangeNotification).not.toHaveBeenCalled();
    });

    // Compared with what DevOps saved, so a request spelled differently from
    // the stored state is not taken for a move.
    it('does not email when the saved state matches the old one in another spelling', async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Active', EMAIL_TAGS));
      updateTicketState.mockResolvedValue(workItem(42, 'Active', EMAIL_TAGS));

      await patch('42', { state: ' active ', project: 'Internal' });

      expect(sendStatusChangeNotification).not.toHaveBeenCalled();
    });

    // The update still goes through; only the guess of a mail is held back.
    it('saves the state but does not email when the old state cannot be read', async () => {
      getWorkItem.mockRejectedValue(new Error('network'));
      updateTicketState.mockResolvedValue(workItem(42, 'Resolved', EMAIL_TAGS));

      const { status } = await patch('42', { state: 'Resolved', project: 'Internal' });

      expect(status).toBe(200);
      expect(updateTicketState).toHaveBeenCalledWith('Internal', 42, 'Resolved', {});
      expect(sendStatusChangeNotification).not.toHaveBeenCalled();
    });

    it('emails once about a real move found by scanning the projects', async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Active', EMAIL_TAGS));
      updateTicketState.mockResolvedValue(workItem(42, 'Resolved', EMAIL_TAGS));

      await patch('42', { state: 'Resolved' });

      expect(sendStatusChangeNotification).toHaveBeenCalledTimes(1);
      expect(sendStatusChangeNotification).toHaveBeenCalledWith(
        42,
        'Printer offline',
        'requester@example.test',
        'Active',
        'Resolved',
        undefined,
        undefined,
        'Internal'
      );
    });

    it('does not email when a scanned ticket is already in that state', async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Resolved', EMAIL_TAGS));
      updateTicketState.mockResolvedValue(workItem(42, 'Resolved', EMAIL_TAGS));

      await patch('42', { state: 'Resolved' });

      expect(sendStatusChangeNotification).not.toHaveBeenCalled();
    });

    it.each(['New', 'Blocked', 'Pending', 'Removed'])(
      'says nothing to the customer about %s',
      async (state) => {
        getWorkItem.mockResolvedValue(workItem(42, 'Active', EMAIL_TAGS));
        updateTicketState.mockResolvedValue(workItem(42, state, EMAIL_TAGS));

        await patch('42', { state, project: 'Internal' });

        expect(sendStatusChangeNotification).not.toHaveBeenCalled();
      }
    );

    it.each(['Todo', 'Active', 'Resolved', 'Closed'])(
      'tells the customer about %s',
      async (state) => {
        getWorkItem.mockResolvedValue(workItem(42, 'New', EMAIL_TAGS));
        updateTicketState.mockResolvedValue(workItem(42, state, EMAIL_TAGS));

        await patch('42', { state, project: 'Internal' });

        expect(sendStatusChangeNotification).toHaveBeenCalledWith(
          42,
          'Printer offline',
          'requester@example.test',
          'New',
          state,
          undefined,
          undefined,
          'Internal'
        );
      }
    );

    // The customer's organisation is the DevOps project, so the manager is
    // looked up by it and passed through for the Cc.
    it("passes the ticket's project so the manager can be copied", async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Active', EMAIL_TAGS));
      updateTicketState.mockResolvedValue(workItem(42, 'Resolved', EMAIL_TAGS));

      await patch('42', { state: 'Resolved', project: 'Internal' });

      expect(sendStatusChangeNotification).toHaveBeenCalledWith(
        42,
        'Printer offline',
        'requester@example.test',
        'Active',
        'Resolved',
        undefined,
        undefined,
        'Internal'
      );
    });

    // Nothing to send to is not the same as nothing to say: it leaves a line
    // in the log rather than passing for "told them".
    it('sends nothing when there is no address at all', async () => {
      const noAddress = workItem(42, 'Resolved');
      noAddress.fields['System.CreatedBy'] = {
        id: 'u2',
        displayName: 'Build Service',
        uniqueName: 'Build Service',
      };
      getWorkItem.mockResolvedValue(noAddress);
      updateTicketState.mockResolvedValue(noAddress);

      await patch('42', { state: 'Resolved', project: 'Internal' });

      expect(sendStatusChangeNotification).not.toHaveBeenCalled();
    });
  });

  describe('invalid transitions and upstream errors', () => {
    // The upstream workflow message is what tells the user why a drag failed.
    it.each([400, 409])('passes a %i workflow rejection through with its message', async (code) => {
      updateTicketState.mockRejectedValue(
        new DevOpsApiError(code, "The field 'State' contains the value 'Done' that is not allowed")
      );
      const { status, body } = await patch('42', { state: 'Done', project: 'Internal' });
      expect(status).toBe(code);
      expect(body.error).toContain('not allowed');
    });

    // DevOps flags System.State InvalidListValue both for a state the type
    // does not have and for one it has but a rule forbids from here, so the
    // route reads the type's states before it says which (#725).
    const REASON = 'TF401320: Rule Error for field State. Error code: InvalidListValue.';
    const refused = () => new StateValueRefusedError(400, 'Resolved', REASON);
    const BUG_STATES = [
      { name: 'New', color: '', category: 'Proposed' },
      { name: 'Active', color: '', category: 'InProgress' },
      { name: 'Closed', color: '', category: 'Completed' },
    ];

    it('says the state is not available when the type does not have it', async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Active'));
      updateTicketState.mockRejectedValue(refused());
      getWorkItemTypeStates.mockResolvedValue(BUG_STATES);
      const { status, body } = await patch('42', { state: 'Resolved', project: 'Internal' });
      expect(status).toBe(400);
      expect(body.error).toBe('The "Resolved" state is not available for the Bug work item type.');
      expect(getWorkItemTypeStates).toHaveBeenCalledWith(
        'Internal',
        'Bug',
        expect.any(AbortSignal)
      );
    });

    it('says so on the project search too', async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Active'));
      updateTicketState.mockRejectedValue(refused());
      getWorkItemTypeStates.mockResolvedValue(BUG_STATES);
      const { status, body } = await patch('42', { state: 'Resolved' });
      expect(status).toBe(400);
      expect(body.error).toBe('The "Resolved" state is not available for the Bug work item type.');
    });

    it('a state the type has, refused by a rule, is not reported as unavailable', async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'New'));
      updateTicketState.mockRejectedValue(refused());
      getWorkItemTypeStates.mockResolvedValue([
        ...BUG_STATES,
        { name: 'Resolved', color: '', category: 'Resolved' },
      ]);
      const { status, body } = await patch('42', { state: 'Resolved', project: 'Internal' });
      expect(status).toBe(400);
      expect(body.error).not.toMatch(/not available/);
      expect(body.error).toBe(`Cannot move this Bug from "New" to "Resolved". ${REASON}`);
    });

    it("gives DevOps's own reason when the type's states cannot be read", async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Active'));
      updateTicketState.mockRejectedValue(refused());
      getWorkItemTypeStates.mockResolvedValue([]);
      const { status, body } = await patch('42', { state: 'Resolved', project: 'Internal' });
      expect(status).toBe(400);
      expect(body.error).toBe(`Failed to update work item state: ${REASON}`);
    });

    it("gives DevOps's own reason when the work item could not be read first", async () => {
      getWorkItem.mockRejectedValue(new Error('timeout'));
      updateTicketState.mockRejectedValue(refused());
      const { status, body } = await patch('42', { state: 'Resolved', project: 'Internal' });
      expect(status).toBe(400);
      expect(body.error).toBe(`Failed to update work item state: ${REASON}`);
      expect(getWorkItemTypeStates).not.toHaveBeenCalled();
    });

    // The read only improves the wording; it must not hold the answer back
    // or turn a 400 into a 500.
    it("gives DevOps's own reason when the type's states never arrive", async () => {
      vi.useFakeTimers();
      try {
        getWorkItem.mockResolvedValue(workItem(42, 'Active'));
        updateTicketState.mockRejectedValue(refused());
        getWorkItemTypeStates.mockReturnValue(new Promise(() => {}));
        const pending = patch('42', { state: 'Resolved', project: 'Internal' });
        await vi.advanceTimersByTimeAsync(10_000);
        const { status, body } = await pending;
        expect(status).toBe(400);
        expect(body.error).toBe(`Failed to update work item state: ${REASON}`);
      } finally {
        vi.useRealTimers();
      }
    });

    it("gives DevOps's own reason when reading the type's states fails", async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'Active'));
      updateTicketState.mockRejectedValue(refused());
      getWorkItemTypeStates.mockRejectedValue(new Error('socket hang up'));
      const { status, body } = await patch('42', { state: 'Resolved', project: 'Internal' });
      expect(status).toBe(400);
      expect(body.error).toBe(`Failed to update work item state: ${REASON}`);
    });

    it('aborts the states read when the deadline passes', async () => {
      vi.useFakeTimers();
      try {
        getWorkItem.mockResolvedValue(workItem(42, 'Active'));
        updateTicketState.mockRejectedValue(refused());
        let signal: AbortSignal | undefined;
        getWorkItemTypeStates.mockImplementation(
          (_project: string, _type: string, given?: AbortSignal) => {
            signal = given;
            return new Promise(() => {});
          }
        );
        const pending = patch('42', { state: 'Resolved', project: 'Internal' });
        await vi.advanceTimersByTimeAsync(10_000);
        await pending;
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never reads the type's states when the change succeeds", async () => {
      getWorkItem.mockResolvedValue(workItem(42, 'New'));
      updateTicketState.mockResolvedValue(workItem(42, 'Active'));
      await patch('42', { state: 'Active', project: 'Internal' });
      expect(getWorkItemTypeStates).not.toHaveBeenCalled();
    });

    it.each([401, 403, 404])('passes through a %i from DevOps', async (code) => {
      updateTicketState.mockRejectedValue(new DevOpsApiError(code, `Upstream ${code}`));
      const { status } = await patch('42', { state: 'Resolved', project: 'Internal' });
      expect(status).toBe(code);
    });

    it('turns other DevOps errors into a 500', async () => {
      updateTicketState.mockRejectedValue(new DevOpsApiError(503, 'Service unavailable'));
      const { status } = await patch('42', { state: 'Resolved', project: 'Internal' });
      expect(status).toBe(500);
    });

    it('turns unexpected errors into a generic 500', async () => {
      updateTicketState.mockRejectedValue(new Error('socket hang up'));
      const { status, body } = await patch('42', { state: 'Resolved', project: 'Internal' });
      expect(status).toBe(500);
      expect(body.error).toBe('Failed to update ticket state');
    });
  });
});

// DevOps refuses a move for fields it requires and names them. The route
// hands them back described, so the board can ask for them instead of
// showing the TF401320 rule error (#663).
describe('PATCH /api/devops/tickets/[id]/state, refused for empty fields', () => {
  const APPROVED_BY = {
    referenceName: 'Custom.ApprovedBy',
    name: 'Approved By',
    type: 'identity',
    isIdentity: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getServerSession.mockResolvedValue({ accessToken: 'token' });
    getProjects.mockResolvedValue([{ id: 'p1', name: 'Internal' }]);
    getWorkItem.mockResolvedValue(workItem(42, 'New'));
    describeFields.mockImplementation(async (names: string[]) =>
      names.map((name) =>
        name === 'Custom.ApprovedBy' ? APPROVED_BY : { referenceName: name, name, type: 'string' }
      )
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const refusal = (fields: string[]) =>
    new DevOpsApiError(
      400,
      'Failed to update work item state: TF401320: Rule Error for field Approved By.',
      fields
    );

  // A refused state that also names an empty required field still hands the
  // fields back, as before #725, so the dialog can ask for them; the message
  // is the worded refusal.
  it('returns the fields with a refused state that also names them', async () => {
    updateTicketState.mockRejectedValue(
      new StateValueRefusedError(400, 'Resolved', 'TF401320: Rule Error for field State.', [
        'Custom.ApprovedBy',
      ])
    );
    getWorkItemTypeStates.mockResolvedValue([
      { name: 'New', color: '', category: 'Proposed' },
      { name: 'Resolved', color: '', category: 'Resolved' },
    ]);
    const { status, body } = await patch('42', { state: 'Resolved', project: 'Internal' });

    expect(status).toBe(400);
    expect(body.missingFields).toEqual([APPROVED_BY]);
    expect(body.project).toBe('Internal');
    expect(body.error).toBe(
      'Cannot move this Bug from "New" to "Resolved". TF401320: Rule Error for field State.'
    );
  });

  it('returns no fields for a refused state alone', async () => {
    updateTicketState.mockRejectedValue(
      new StateValueRefusedError(400, 'Resolved', 'TF401320: Rule Error for field State.')
    );
    getWorkItemTypeStates.mockResolvedValue([{ name: 'New', color: '', category: 'Proposed' }]);
    const { status, body } = await patch('42', { state: 'Resolved', project: 'Internal' });

    expect(status).toBe(400);
    expect(body.missingFields).toBeUndefined();
    expect(body.error).toBe('The "Resolved" state is not available for the Bug work item type.');
  });

  it('returns the fields, described, with the error', async () => {
    updateTicketState.mockRejectedValue(refusal(['Custom.ApprovedBy']));
    const { status, body } = await patch('42', { state: 'Active', project: 'Internal' });

    expect(status).toBe(400);
    expect(body.error).toContain('TF401320');
    expect(body.missingFields).toEqual([APPROVED_BY]);
    expect(body.project).toBe('Internal');
    expect(describeFields).toHaveBeenCalledWith(['Custom.ApprovedBy'], {
      organization: 'KnowAll',
      project: 'Internal',
      workItemType: 'Bug',
      authHeaders: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
    });
  });

  it('does the same when it had to find the project itself', async () => {
    updateTicketState.mockRejectedValue(refusal(['Custom.ApprovedBy']));
    const { status, body } = await patch('42', { state: 'Active' });

    expect(status).toBe(400);
    expect(body.missingFields).toEqual([APPROVED_BY]);
  });

  // A field the route will not accept back could never be filled in, so
  // asking for it would only fail again.
  it('leaves out fields the route would refuse to write', async () => {
    updateTicketState.mockRejectedValue(refusal(['System.Tags']));
    const { status, body } = await patch('42', { state: 'Active', project: 'Internal' });

    expect(status).toBe(400);
    expect(body.missingFields).toBeUndefined();
    expect(describeFields).not.toHaveBeenCalled();
  });

  // Metadata unavailable: the field is still offered, by name, as text --
  // with the real describer running against a failing network, not a stub.
  it('still offers the field by name when its definition cannot be read', async () => {
    const actual = await vi.importActual<typeof import('./describe-fields')>('./describe-fields');
    describeFields.mockImplementation(actual.describeFields as never);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    updateTicketState.mockRejectedValue(refusal(['Custom.ApprovedBy']));

    const { status, body } = await patch('42', { state: 'Active', project: 'Internal' });

    expect(fetchSpy).toHaveBeenCalled();
    expect(status).toBe(400);
    expect(body.error).toContain('TF401320');
    expect(body.missingFields).toEqual([
      {
        referenceName: 'Custom.ApprovedBy',
        name: 'Custom.ApprovedBy',
        type: 'string',
        isIdentity: false,
      },
    ]);
  });

  it('offers the fields by name when the work item could not be read first', async () => {
    getWorkItem.mockRejectedValue(new Error('read failed'));
    updateTicketState.mockRejectedValue(refusal(['Custom.ApprovedBy']));

    const { status, body } = await patch('42', { state: 'Active', project: 'Internal' });

    expect(status).toBe(400);
    expect(body.missingFields).toEqual([
      { referenceName: 'Custom.ApprovedBy', name: 'Custom.ApprovedBy', type: 'string' },
    ]);
    expect(describeFields).not.toHaveBeenCalled();
  });

  it('does not hold the refusal back for slow metadata', async () => {
    vi.useFakeTimers();
    try {
      describeFields.mockImplementation(() => new Promise(() => {}));
      updateTicketState.mockRejectedValue(refusal(['Custom.ApprovedBy']));

      const pending = patch('42', { state: 'Active', project: 'Internal' });
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(5_000);
      const { status, body } = await pending;

      expect(status).toBe(400);
      expect(body.missingFields).toEqual([
        { referenceName: 'Custom.ApprovedBy', name: 'Custom.ApprovedBy', type: 'string' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // DevOps has reported fields with versioned namespaces as empty.
  it('accepts a versioned field reference name', async () => {
    updateTicketState.mockRejectedValue(refusal(['AzureCSI-V1.0.Requestor']));
    const { body } = await patch('42', { state: 'Active', project: 'Internal' });

    expect(describeFields).toHaveBeenCalledWith(['AzureCSI-V1.0.Requestor'], expect.anything());
    expect(body.missingFields).toHaveLength(1);
  });

  it('adds nothing to a refusal that names no empty field', async () => {
    updateTicketState.mockRejectedValue(new DevOpsApiError(400, 'TF401320: not allowed'));
    const { body } = await patch('42', { state: 'Active', project: 'Internal' });

    expect(body.missingFields).toBeUndefined();
    expect(describeFields).not.toHaveBeenCalled();
  });
});
