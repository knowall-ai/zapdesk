import { describe, it, expect } from 'vitest';
import {
  emptyStandup,
  filterStandupByPerson,
  findPersonOnBoard,
  matchPerson,
  mergePeople,
  personNameOf,
  type BoardPerson,
} from './kanban-person';
import type { StandupData, StandupWorkItem } from '@/types';

const people: BoardPerson[] = [
  { name: 'Alex Morgan', emails: ['alex.morgan@example.com'] },
  { name: 'Sam Taylor', emails: ['Sam.Taylor@example.com'] },
  { name: 'Samira Khan', emails: ['samira@example.com'] },
  { name: 'Unassigned', emails: [] },
];

describe('matchPerson (#751)', () => {
  it('matches a whole display name, whatever its case', () => {
    expect(matchPerson('sam taylor', people)).toEqual({ kind: 'match', name: 'Sam Taylor' });
  });

  it('matches an email, whatever its case', () => {
    expect(matchPerson('SAM.TAYLOR@EXAMPLE.COM', people)).toEqual({
      kind: 'match',
      name: 'Sam Taylor',
    });
  });

  it('matches a part of a name that only one person has', () => {
    expect(matchPerson('  morgan ', people)).toEqual({ kind: 'match', name: 'Alex Morgan' });
  });

  it('prefers a whole name to a part another name shares', () => {
    const twins: BoardPerson[] = [
      { name: 'Sam', emails: [] },
      { name: 'Sam Taylor', emails: [] },
    ];
    expect(matchPerson('sam', twins)).toEqual({ kind: 'match', name: 'Sam' });
  });

  it('says who matched when a part fits more than one person', () => {
    expect(matchPerson('sam', people)).toEqual({
      kind: 'ambiguous',
      requested: 'sam',
      names: ['Sam Taylor', 'Samira Khan'],
    });
  });

  it('reports no one when nobody fits, keeping the text as typed', () => {
    expect(matchPerson(' Jordan ', people)).toEqual({ kind: 'none', requested: 'Jordan' });
  });

  it('does not match a part of an email', () => {
    expect(matchPerson('example.com', people)).toEqual({
      kind: 'none',
      requested: 'example.com',
    });
  });

  it('ignores accents and extra spaces', () => {
    const accented: BoardPerson[] = [{ name: 'Zoë  Álvarez', emails: [] }];
    expect(matchPerson('zoe alvarez', accented)).toEqual({ kind: 'match', name: 'Zoë  Álvarez' });
    expect(matchPerson('ALVAREZ', accented)).toEqual({ kind: 'match', name: 'Zoë  Álvarez' });
  });

  it('calls an email two groups share ambiguous rather than taking the first', () => {
    const shared: BoardPerson[] = [
      { name: 'Jordan Lee', emails: ['jordan@example.com'] },
      { name: 'J. Lee', emails: ['jordan@example.com'] },
    ];
    expect(matchPerson('jordan@example.com', shared)).toEqual({
      kind: 'ambiguous',
      requested: 'jordan@example.com',
      names: ['J. Lee', 'Jordan Lee'],
    });
  });

  it('tells apart names that differ only by accents or case when asked exactly', () => {
    const lookalikes: BoardPerson[] = [
      { name: 'Zoë Alvarez', emails: [] },
      { name: 'Zoe Alvarez', emails: [] },
    ];
    expect(matchPerson('Zoë Alvarez', lookalikes)).toEqual({ kind: 'match', name: 'Zoë Alvarez' });
    expect(matchPerson('Zoe Alvarez', lookalikes)).toEqual({ kind: 'match', name: 'Zoe Alvarez' });
    // A loose request still does not guess.
    expect(matchPerson('zoe alvarez', lookalikes)).toEqual({
      kind: 'ambiguous',
      requested: 'zoe alvarez',
      names: ['Zoe Alvarez', 'Zoë Alvarez'],
    });
  });

  it('asks for no one when the parameter is missing or blank', () => {
    expect(matchPerson(null, people)).toBeNull();
    expect(matchPerson('   ', people)).toBeNull();
  });
});

const card = (id: number, displayName?: string): StandupWorkItem =>
  ({
    id,
    assignee: displayName ? { id: `u${id}`, displayName, email: `${id}@example.com` } : undefined,
  }) as StandupWorkItem;

const board = {
  date: '2026-12-08',
  columns: [
    { name: 'New', category: 'Proposed' },
    { name: 'Active', category: 'InProgress' },
  ],
  projects: [
    {
      projectName: 'Contoso Ltd',
      columns: [
        { name: 'New', category: 'Proposed', items: [card(1, 'Alex Morgan'), card(2)] },
        { name: 'Active', category: 'InProgress', items: [card(3, 'Sam Taylor')] },
      ],
    },
    {
      projectName: 'ABC Inc',
      columns: [{ name: 'Active', category: 'InProgress', items: [card(4, 'Alex Morgan')] }],
    },
  ],
  summary: { columnCounts: { New: 2, Active: 2 }, projectCount: 2 },
} as unknown as StandupData;

describe('filterStandupByPerson (#751)', () => {
  it("keeps only that person's cards and recounts the tiles", () => {
    const narrowed = filterStandupByPerson(board, 'Alex Morgan')!;
    const ids = narrowed.projects.flatMap((p) =>
      p.columns.flatMap((c) => c.items.map((i) => i.id))
    );
    expect(ids).toEqual([1, 4]);
    expect(narrowed.summary).toEqual({ columnCounts: { New: 1, Active: 1 }, projectCount: 2 });
  });

  it('drops projects the person has nothing in', () => {
    const narrowed = filterStandupByPerson(board, 'Sam Taylor')!;
    expect(narrowed.projects.map((p) => p.projectName)).toEqual(['Contoso Ltd']);
    expect(narrowed.summary.projectCount).toBe(1);
  });

  it('can narrow to the Unassigned group', () => {
    const narrowed = filterStandupByPerson(board, personNameOf(card(9)))!;
    expect(narrowed.summary.columnCounts).toEqual({ New: 1, Active: 0 });
  });

  it('leaves the board alone when no person is chosen', () => {
    expect(filterStandupByPerson(board, null)).toBe(board);
    expect(filterStandupByPerson(null, 'Alex Morgan')).toBeNull();
  });
});

describe('findPersonOnBoard (#751)', () => {
  const onBoard: BoardPerson[] = [{ name: 'Alex Morgan', emails: [] }];
  const known: BoardPerson[] = [
    { name: 'Alex Morgan', emails: [] },
    { name: 'Sam Taylor', emails: ['sam.taylor@example.com'] },
  ];

  it('finds someone with cards on the board', () => {
    expect(findPersonOnBoard('alex', onBoard, known)).toEqual({
      kind: 'match',
      name: 'Alex Morgan',
    });
  });

  it('tells a known person with no cards here from someone unknown', () => {
    expect(findPersonOnBoard('sam', onBoard, known)).toEqual({
      kind: 'no-cards',
      name: 'Sam Taylor',
    });
    expect(findPersonOnBoard('sam.taylor@example.com', onBoard, known)).toEqual({
      kind: 'no-cards',
      name: 'Sam Taylor',
    });
  });

  it('counts one person once when they are listed twice (cards and organisation)', () => {
    const twice: BoardPerson[] = [
      { name: 'Alex Morgan', emails: ['alex.morgan@example.com'] },
      { name: 'Alex Morgan', emails: [] },
    ];
    for (const requested of ['Alex Morgan', 'alex', 'alex.morgan@example.com']) {
      expect(findPersonOnBoard(requested, [], twice)).toEqual({
        kind: 'no-cards',
        name: 'Alex Morgan',
      });
    }
  });

  it('finds an organisation-only person by email', () => {
    expect(
      findPersonOnBoard(
        'sam.taylor@example.com',
        [],
        [{ name: 'Sam Taylor', emails: ['sam.taylor@example.com'] }]
      )
    ).toEqual({ kind: 'no-cards', name: 'Sam Taylor' });
  });

  it('still reports no one for a name nobody has', () => {
    expect(findPersonOnBoard('Jordan', onBoard, known)).toEqual({
      kind: 'none',
      requested: 'Jordan',
    });
  });

  it('asks for no one when the parameter is blank', () => {
    expect(findPersonOnBoard(' ', onBoard, known)).toBeNull();
  });
});

describe('emptyStandup (#751)', () => {
  it('keeps the columns but counts nothing', () => {
    const empty = emptyStandup(board)!;
    expect(empty.columns).toEqual(board.columns);
    expect(empty.projects).toEqual([]);
    expect(empty.summary).toEqual({ columnCounts: { New: 0, Active: 0 }, projectCount: 0 });
  });
});

describe('mergePeople (#751)', () => {
  it('keeps one entry per name, with every email, in first-seen order', () => {
    expect(
      mergePeople([
        { name: 'Alex Morgan', emails: ['alex.morgan@example.com'] },
        { name: 'Sam Taylor', emails: [] },
        { name: 'Alex Morgan', emails: ['alex@example.com', 'alex.morgan@example.com'] },
      ])
    ).toEqual([
      { name: 'Alex Morgan', emails: ['alex.morgan@example.com', 'alex@example.com'] },
      { name: 'Sam Taylor', emails: [] },
    ]);
  });
});
