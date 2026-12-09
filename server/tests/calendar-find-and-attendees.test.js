const { describe, it, expect, beforeEach } = require('@jest/globals');
const { calendarTools } = require('../calendar');
const { ensureAuthenticated } = require('../auth');
const { callGraphAPI } = require('../utils/graph-api');

jest.mock('../auth', () => ({ ensureAuthenticated: jest.fn() }));
jest.mock('../utils/graph-api');

const tool = () => calendarTools.find(t => t.name === 'calendar');
const text = r => r.content.map(c => c.text).join('\n');
const call = method => callGraphAPI.mock.calls.find(c => c[1] === method);

const slot = {
  start: { dateTime: '2026-12-09T09:00:00', timeZone: 'India Standard Time' },
  end: { dateTime: '2026-12-09T20:00:00', timeZone: 'India Standard Time' }
};

beforeEach(() => {
  jest.clearAllMocks();
  ensureAuthenticated.mockResolvedValue('tok');
  callGraphAPI.mockImplementation((token, method, path, body, query) => {
    if (method === 'GET') {
      if (query && query.$select === 'type,seriesMasterId') return Promise.resolve({ type: 'singleInstance' });
      return Promise.resolve({ attendees: [] });
    }
    return Promise.resolve({ id: 'evt', meetingTimeSuggestions: [], attendees: [] });
  });
});

describe('findMeetingTimes timeConstraint', () => {
  it('passes Graph-cased timeSlots through as timeslots and keeps activityDomain', async () => {
    await tool().handler({
      operation: 'find',
      attendees: ['a@x.com'],
      timeConstraint: { activityDomain: 'unrestricted', timeSlots: [slot] }
    });
    const sent = call('POST')[3].timeConstraint;
    expect(sent.timeslots).toEqual([slot]);
    expect(sent.timeSlots).toBeUndefined();
    expect(sent.activityDomain).toBe('unrestricted');
  });

  it('still accepts lowercase timeslots', async () => {
    await tool().handler({
      operation: 'find',
      attendees: ['a@x.com'],
      timeConstraint: { activityDomain: 'unrestricted', timeslots: [slot] }
    });
    expect(call('POST')[3].timeConstraint.timeslots).toEqual([slot]);
  });

  it('returns a clear error, and does not call Graph, for an unrecognised shape', async () => {
    const r = await tool().handler({
      operation: 'find',
      attendees: ['a@x.com'],
      timeConstraint: { slots: [slot] }
    });
    expect(text(r)).toMatch(/timeConstraint/);
    expect(text(r)).toMatch(/timeSlots/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('errors when timeSlots is present but empty', async () => {
    const r = await tool().handler({
      operation: 'find',
      attendees: ['a@x.com'],
      timeConstraint: { timeSlots: [] }
    });
    expect(text(r)).toMatch(/timeConstraint/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

describe('attendee objects', () => {
  const create = attendees => tool().handler({
    operation: 'create', subject: 's', start: '2026-12-09T18:00:00', end: '2026-12-09T19:00:00', attendees
  });

  it('create: plain strings stay required', async () => {
    await create(['a@x.com']);
    expect(call('POST')[3].attendees).toEqual([{ emailAddress: { address: 'a@x.com' }, type: 'required' }]);
  });

  it('create: objects carry optional type and name', async () => {
    await create(['a@x.com', { email: 'b@x.com', type: 'optional', name: 'Bee' }, { email: 'c@x.com' }]);
    const sent = call('POST')[3].attendees;
    expect(sent[0].type).toBe('required');
    expect(sent[1]).toEqual({ emailAddress: { address: 'b@x.com', name: 'Bee' }, type: 'optional' });
    expect(sent[2].type).toBe('required');
  });

  it('create: an invalid type is rejected without calling Graph', async () => {
    const r = await create([{ email: 'b@x.com', type: 'maybe' }]);
    expect(text(r)).toMatch(/type/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('update add: new optional attendee is appended as optional', async () => {
    await tool().handler({ operation: 'update', eventId: 'e', attendees: [{ email: 'b@x.com', type: 'optional' }] });
    const added = call('PATCH')[3].attendees.find(a => a.emailAddress.address === 'b@x.com');
    expect(added.type).toBe('optional');
  });

  it('schema allows string or object attendees', () => {
    const items = tool().inputSchema.properties.attendees.items;
    const ajv = new (require('ajv'))();
    const ok = ajv.compile(tool().inputSchema.properties.attendees);
    expect(items).toBeDefined();
    expect(ok(['a@x.com', { email: 'b@x.com', type: 'optional' }])).toBe(true);
    expect(ok([{ email: 'b@x.com', type: 'maybe' }])).toBe(false);
  });
});

describe('review follow-ups', () => {
  it('create: resource type is allowed', async () => {
    await tool().handler({ operation: 'create', subject: 's', start: '2026-12-09T18:00:00', end: '2026-12-09T19:00:00', attendees: [{ email: 'room@x.com', type: 'resource' }] });
    expect(call('POST')[3].attendees[0].type).toBe('resource');
  });

  it('update add: an explicit type changes an existing attendee and keeps RSVP status', async () => {
    callGraphAPI.mockImplementation((token, method, path, body, query) => {
      if (method === 'GET') {
        if (query && query.$select === 'type,seriesMasterId') return Promise.resolve({ type: 'singleInstance' });
        return Promise.resolve({ attendees: [{ type: 'required', status: { response: 'accepted' }, emailAddress: { address: 'ankit@x.com' } }] });
      }
      return Promise.resolve({ id: 'e' });
    });
    await tool().handler({ operation: 'update', eventId: 'e', attendees: [{ email: 'Ankit@x.com', type: 'Optional' }] });
    const a = call('PATCH')[3].attendees;
    expect(a).toHaveLength(1);
    expect(a[0].type).toBe('optional');
    expect(a[0].status.response).toBe('accepted');
  });

  it('update add: a plain string does not change an existing attendee type', async () => {
    callGraphAPI.mockImplementation((token, method, path, body, query) => {
      if (method === 'GET') {
        if (query && query.$select === 'type,seriesMasterId') return Promise.resolve({ type: 'singleInstance' });
        return Promise.resolve({ attendees: [{ type: 'optional', emailAddress: { address: 'ankit@x.com' } }] });
      }
      return Promise.resolve({ id: 'e' });
    });
    await tool().handler({ operation: 'update', eventId: 'e', attendees: ['ankit@x.com'] });
    expect(call('PATCH')[3].attendees[0].type).toBe('optional');
  });

  it('update: an invalid type is rejected before any Graph call', async () => {
    const r = await tool().handler({ operation: 'update', eventId: 'e', attendees: [{ email: 'b@x.com', type: 'maybe' }] });
    expect(text(r)).toMatch(/Invalid attendee type/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('timeConstraint: empty timeSlots with a valid timeslots is rejected as ambiguous, not picked silently', async () => {
    const r = await tool().handler({ operation: 'find', attendees: ['a@x.com'], timeConstraint: { timeSlots: [], timeslots: [slot] } });
    expect(text(r)).toMatch(/not both/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('rejects the same address with conflicting types on create and update', async () => {
    const dup = [{ email: 'x@x.com', type: 'optional' }, { email: 'X@x.com', type: 'required' }];
    const c = await tool().handler({ operation: 'create', subject: 's', start: '2026-12-09T18:00:00', end: '2026-12-09T19:00:00', attendees: dup });
    const u = await tool().handler({ operation: 'update', eventId: 'e', attendees: dup });
    expect(text(c)).toMatch(/Conflicting attendee types/);
    expect(text(u)).toMatch(/Conflicting attendee types/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});
