import { describe, expect, it } from 'vitest';
import { MAX_INCIDENTS, MAX_INCIDENT_EVENTS, MAX_INCIDENT_FINDING, MAX_INCIDENT_NAME, MAX_INCIDENT_NOTE, MAX_INCIDENT_NOTES, MAX_INCIDENT_OWNERS, MAX_INCIDENT_TITLE } from '../src/api';
import type { ConsolePosition, Role, SecurityEvent, TargetId } from '../src/api';
import { Incidents } from '../src/incidents';
import { mayManageIncidents, mayNoteIncidents } from '../src/positions';

const event = (id: number, target: TargetId | null = 'sim'): SecurityEvent => ({ id, atMs: id, lastAtMs: id, count: 1, kind: 'link_refused', level: 'caution', target, source: '192.0.2.7', text: 'wrong token' });
const rig = (visible: SecurityEvent[] = [event(1), event(2), event(3, 'phone')]) => {
  const h = { t: 1000, visible };
  const book = new Incidents(() => h.t);
  const act = (m: object, position: ConsolePosition = 'CYBER', role: Role = 'operator', selected: TargetId | null = 'bench') => book.act(role, position, { type: 'incident', ...m }, h.visible, selected);
  const open = (eventIds?: unknown, title: unknown = 'Refused links') => act({ action: 'open', title, ...(eventIds === undefined ? {} : { eventIds }) });
  return { h, book, act, open, first: () => book.view().at(-1)! };
};

describe('security incidents', () => {
  it('lets CYBER and the instructor manage, and FLIGHT add notes too', () => {
    const positions: ConsolePosition[] = ['FLIGHT', 'EPS', 'COMMS', 'PAYLOAD', 'CYBER', 'ANALYSIS', 'WALL'];
    expect(positions.filter((p) => mayManageIncidents('operator', p))).toEqual(['CYBER']);
    expect(positions.filter((p) => mayNoteIncidents('operator', p))).toEqual(['FLIGHT', 'CYBER']);
    expect(positions.filter((p) => mayManageIncidents('instructor', p))).toEqual(positions.slice(0, -1));
    expect(positions.filter((p) => mayNoteIncidents('instructor', p))).toEqual(positions.slice(0, -1));
  });
  it('refuses everyone else with a reason and a security report, and changes nothing', () => {
    const r = rig(); r.open();
    const before = r.book.snapshot();
    expect(r.act({ action: 'open', title: 'x' }, 'FLIGHT')).toMatchObject({ refused: expect.stringMatching(/only CYBER/u), report: { kind: 'authority_refused', source: 'operator at FLIGHT', text: 'Tried the incident action open without the authority' } });
    expect(r.act({ action: 'close', id: 1, finding: 'x' }, 'EPS')).toHaveProperty('report');
    expect(r.act({ action: 'note', id: 1, text: 'x' }, 'COMMS')).toMatchObject({ refused: expect.stringMatching(/add a note/u) });
    expect(r.act({ action: 'note', id: 1, text: 'x' }, 'WALL', 'instructor')).toMatchObject({ refused: 'the wall display is read-only' });
    expect(r.act({ action: '<anything>' }, 'EPS')).toMatchObject({ report: { text: 'Tried an incident action without the authority' } });
    expect(r.act({ action: '<anything>' })).toEqual({ refused: 'bad arguments' });
    expect(r.book.snapshot()).toEqual(before);
  });
  it('trims texts and refuses empty, long and mistyped ones', () => {
    const r = rig(); r.open(undefined, '  Refused links  ');
    expect(r.first().title).toBe('Refused links');
    for (const bad of [undefined, 7, null, ['x'], '   ']) {
      expect(r.act({ action: 'open', title: bad })).toHaveProperty('refused');
      expect(r.act({ action: 'note', id: 1, text: bad })).toHaveProperty('refused');
      expect(r.act({ action: 'close', id: 1, finding: bad })).toHaveProperty('refused');
    }
    expect(r.act({ action: 'open', title: 'x'.repeat(MAX_INCIDENT_TITLE + 1) })).toHaveProperty('refused');
    expect(r.act({ action: 'note', id: 1, text: 'x'.repeat(MAX_INCIDENT_NOTE + 1) })).toHaveProperty('refused');
    expect(r.act({ action: 'close', id: 1, finding: 'x'.repeat(MAX_INCIDENT_FINDING + 1) })).toHaveProperty('refused');
    expect(r.book.view()).toHaveLength(1);
    expect(r.first()).toMatchObject({ notes: [], closed: null });
  });
  it('refuses the whole message for an unknown id, and links an event once', () => {
    const r = rig(); r.open([1]);
    for (const eventIds of [[2, 99], ['2'], 2, {}, null, [null]]) {
      expect(r.act({ action: 'link', id: 1, eventIds })).toHaveProperty('refused');
      expect(r.open(eventIds)).toHaveProperty('refused');
    }
    expect(r.act({ action: 'link', id: 1, eventIds: [] })).toHaveProperty('refused');
    for (const id of [2, '1', undefined]) expect(r.act({ action: 'note', id, text: 'x' })).toEqual({ refused: 'there is no such incident' });
    expect(r.first().events.map((e) => e.id)).toEqual([1]);
    r.act({ action: 'link', id: 1, eventIds: [2, 2, 1] });
    expect(r.first().events.map((e) => e.id)).toEqual([1, 2]);
    r.h.visible = []; // the log moved on: what is linked stays
    expect(r.act({ action: 'link', id: 1, eventIds: [1] })).toHaveProperty('entry');
    expect(r.first().events).toHaveLength(2);
  });
  it('takes the target of the events, or the selected one without events', () => {
    const r = rig();
    r.open(); r.open([1, 2]); r.open([1, 3]);
    expect(r.book.view().map((i) => i.target)).toEqual([null, 'sim', 'bench']);
    r.act({ action: 'link', id: 1, eventIds: [3] });
    expect(r.first().target).toBe('phone');
    r.act({ action: 'link', id: 2, eventIds: [3] });
    expect(r.book.view().find((i) => i.id === 2)!.target).toBeNull();
  });
  it('has an owner, and keeps who had it before', () => {
    const r = rig(); r.open();
    const assign = (owner: unknown, position: ConsolePosition = 'CYBER') => r.act({ action: 'assign', id: 1, owner }, position);
    expect(r.first()).not.toHaveProperty('owners');
    expect(assign({ position: 'CYBER' })).toMatchObject({ entry: { action: 'assign', id: 1, owner: { position: 'CYBER', name: null } } });
    r.h.t = 2000; expect(assign({ position: 'CYBER', name: ' Sam ' }, 'FLIGHT')).toHaveProperty('entry');
    expect(r.first().owners).toEqual([
      { atMs: 1000, role: 'operator', position: 'CYBER', owner: { position: 'CYBER', name: null } },
      { atMs: 2000, role: 'operator', position: 'FLIGHT', owner: { position: 'CYBER', name: 'Sam' } },
    ]);
    const before = r.book.snapshot();
    expect(assign({ position: 'CYBER', name: 'Sam' })).toEqual({ refused: 'incident 1 already has this owner' });
    for (const bad of [undefined, 'CYBER', {}, { position: 'EPS' }, { position: 'WALL' }, { position: 'CYBER', name: 7 }, { position: 'CYBER', name: 'x'.repeat(MAX_INCIDENT_NAME + 1) }]) expect(assign(bad)).toHaveProperty('refused');
    expect(assign({ position: 'CYBER' }, 'EPS')).toMatchObject({ refused: expect.stringMatching(/who handles/u), report: { kind: 'authority_refused' } });
    expect(r.book.snapshot()).toEqual(before);
    expect(assign(null)).toHaveProperty('entry'); expect(assign(null)).toEqual({ refused: 'incident 1 has no owner' });
    for (let i = r.first().owners!.length; i < MAX_INCIDENT_OWNERS; i++) expect(assign({ position: 'FLIGHT', name: String(i) })).toHaveProperty('entry');
    expect(assign(null)).toHaveProperty('refused');
    r.act({ action: 'close', id: 1, finding: 'done' }); expect(assign(null)).toHaveProperty('refused');
  });
  it('takes no change once closed', () => {
    const r = rig(); r.open(); r.h.t = 2000;
    r.act({ action: 'close', id: 1, finding: ' a test ' }, 'CYBER');
    expect(r.first().closed).toEqual({ atMs: 2000, role: 'operator', position: 'CYBER', finding: 'a test' });
    const before = r.book.snapshot();
    for (const m of [{ action: 'note', text: 'x' }, { action: 'link', eventIds: [1] }, { action: 'close', finding: 'y' }, { action: 'open again' }]) expect(r.act({ ...m, id: 1 })).toHaveProperty('refused');
    expect(r.book.snapshot()).toEqual(before);
  });
  it('refuses at each limit and drops nothing', () => {
    const many = Array.from({ length: MAX_INCIDENT_EVENTS + 1 }, (_, i) => event(i + 1));
    const r = rig(many); r.open(many.slice(0, MAX_INCIDENT_EVENTS).map((e) => e.id));
    expect(r.act({ action: 'link', id: 1, eventIds: [many.length] })).toHaveProperty('refused');
    expect(r.open(many.map((e) => e.id))).toHaveProperty('refused');
    for (let i = 0; i < MAX_INCIDENT_NOTES; i++) r.act({ action: 'note', id: 1, text: String(i) });
    expect(r.act({ action: 'note', id: 1, text: 'one more' })).toHaveProperty('refused');
    for (let i = 1; i < MAX_INCIDENTS; i++) r.open();
    expect(r.open()).toHaveProperty('refused');
    expect(r.book.view()).toHaveLength(MAX_INCIDENTS);
    expect(r.first().events).toHaveLength(MAX_INCIDENT_EVENTS);
    expect(r.first().notes).toHaveLength(MAX_INCIDENT_NOTES);
  });
  it('continues from a snapshot, and leaves an earlier view as it was', () => {
    const r = rig(); r.open([1]);
    const seen = r.book.view();
    r.act({ action: 'note', id: 1, text: 'seen' });
    expect(seen[0].notes).toEqual([]);
    const again = new Incidents(() => 5000, r.book.snapshot());
    expect(again.view()).toEqual(r.book.view());
    expect(again.act('instructor', 'FLIGHT', { action: 'open', title: 'next' }, [], null)).toMatchObject({ entry: { id: 2 } });
  });
});
