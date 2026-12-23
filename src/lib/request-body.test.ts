import { describe, it, expect } from 'vitest';
import {
  badRequest,
  optionalBoolean,
  optionalTrimmedString,
  readJsonObjectBody,
  requiredString,
} from './request-body';

const request = (body: string) =>
  new Request('https://zapdesk.test/api/devops/tickets/1/state', {
    method: 'PATCH',
    body,
    headers: { 'Content-Type': 'application/json' },
  });

describe('readJsonObjectBody (#412)', () => {
  it('returns a JSON object holding only allowed keys', async () => {
    const result = await readJsonObjectBody(request('{"state":"Active","project":"Contoso"}'), [
      'state',
      'project',
    ]);
    expect(result).toEqual({ body: { state: 'Active', project: 'Contoso' } });
  });

  it('allows an allowed key to be left out', async () => {
    const result = await readJsonObjectBody(request('{"state":"Active"}'), ['state', 'project']);
    expect(result).toEqual({ body: { state: 'Active' } });
  });

  it('refuses malformed JSON', async () => {
    expect(await readJsonObjectBody(request('{not json'), ['state'])).toEqual({
      error: 'Request body must be JSON',
    });
  });

  it.each([
    ['an array', '["Active"]'],
    ['null', 'null'],
    ['a string', '"Active"'],
    ['a number', '3'],
  ])('refuses %s', async (_label, body) => {
    expect(await readJsonObjectBody(request(body), ['state'])).toEqual({
      error: 'Request body must be a JSON object',
    });
  });

  it('names every unknown key', async () => {
    expect(
      await readJsonObjectBody(request('{"state":"Active","priority":1,"tags":"x"}'), ['state'])
    ).toEqual({ error: 'Unexpected field(s) in request body: priority, tags' });
  });
});

describe('requiredString', () => {
  it('returns the value as sent, untrimmed', () => {
    expect(requiredString(' Active ', 'State', 10)).toEqual({ value: ' Active ' });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['a number', 3],
    ['an object', { name: 'Active' }],
  ])('refuses a value that is %s', (_label, value) => {
    expect(requiredString(value, 'State', 10)).toEqual({ error: 'State is required' });
  });

  it('accepts exactly the maximum length and refuses one more', () => {
    expect(requiredString('x'.repeat(10), 'State', 10)).toEqual({ value: 'x'.repeat(10) });
    expect(requiredString('x'.repeat(11), 'State', 10)).toEqual({ error: 'State is too long' });
  });
});

describe('optionalTrimmedString', () => {
  it('treats absent and blank as absent', () => {
    expect(optionalTrimmedString(undefined, 'project', 64)).toEqual({ value: undefined });
    expect(optionalTrimmedString('   ', 'project', 64)).toEqual({ value: undefined });
  });

  it('trims what it returns', () => {
    expect(optionalTrimmedString('  Contoso  ', 'project', 64)).toEqual({ value: 'Contoso' });
  });

  it('refuses a non-string', () => {
    expect(optionalTrimmedString(1, 'project', 64)).toEqual({
      error: 'project must be a string',
    });
    expect(optionalTrimmedString(null, 'project', 64)).toEqual({
      error: 'project must be a string',
    });
  });

  it('judges the length after trimming', () => {
    expect(optionalTrimmedString(` ${'x'.repeat(64)} `, 'project', 64)).toEqual({
      value: 'x'.repeat(64),
    });
    expect(optionalTrimmedString('x'.repeat(65), 'project', 64)).toEqual({
      error: 'project is too long',
    });
  });
});

describe('optionalBoolean', () => {
  it('reads absent as false', () => {
    expect(optionalBoolean(undefined, 'isInternal')).toEqual({ value: false });
  });

  it('passes a boolean through', () => {
    expect(optionalBoolean(true, 'isInternal')).toEqual({ value: true });
    expect(optionalBoolean(false, 'isInternal')).toEqual({ value: false });
  });

  it.each([['true'], [1], [null]])('refuses %j', (value) => {
    expect(optionalBoolean(value, 'isInternal')).toEqual({
      error: 'isInternal must be true or false',
    });
  });
});

describe('badRequest', () => {
  it('answers 400 with the error in the body', async () => {
    const response = badRequest('State is required');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'State is required' });
  });
});
