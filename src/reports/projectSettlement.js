import { record, integer, digest, fail } from '../contract.js';
import * as projects from '../registry/projects.js';
import * as schedule from '../registry/schedule.js';
import * as eventModel from './events.js';

function cut(db, raw) {
  record(raw, ['project']);
  const project = projects.lookup(db, raw.project);
  return { project: project.code, plot: project.plot, starts: project.starts, ends: project.ends,
    singleLane: project.single_lane === 1, expected: projectWindowExpected(db, project.code) };
}

function projectWindowExpected(db, code) {
  const row = db.prepare('SELECT max(expected) AS value FROM project_windows w JOIN assignments a ON a.code=w.assignment WHERE w.project=?')
    .get(code);
  return row.value ?? 0;
}

export function membersOf(db, code) {
  return projects.members(db, code);
}

function liveFrames(db, assignment) {
  const packets = db.prepare("SELECT seq,checksum,state,received FROM packets WHERE assignment=? AND state='accepted' ORDER BY seq")
    .all(assignment);
  return packets.map(packet => {
    const envelope = JSON.parse(db.prepare('SELECT envelope FROM packets WHERE assignment=? AND seq=?')
      .get(assignment, packet.seq).envelope).value;
    return { seq: packet.seq, stamp: envelope.stamp, checksum: packet.checksum, state: packet.state,
      received: packet.received, readings: envelope.readings };
  });
}

function liveDecisions(db, code) {
  const result = new Map();
  for (const row of db.prepare('SELECT * FROM event_decisions WHERE project=? ORDER BY stamp').all(code)) {
    result.set(row.stamp, { kind: row.kind, assignment: row.assignment, note: row.note, decided: row.decided });
  }
  return result;
}

export function collect(db, scope) {
  const members = membersOf(db, scope.project);
  if (!members.length) fail('scope', '项目尚未纳入任何试段');
  const frames = new Map();
  for (const member of members) frames.set(member.assignment, liveFrames(db, member.assignment));
  return eventModel.project(members, frames, liveDecisions(db, scope.project), scope);
}

export function preview(db, raw) {
  const scope = cut(db, raw);
  const summary = collect(db, scope);
  return { summary, checksum: digest(summary) };
}

// ---- 按账本截点重放：只允许引用发布之前已发生的事实 ----
function historyThrough(db, through) {
  return db.prepare('SELECT * FROM journal WHERE number<=? ORDER BY number').all(through)
    .map(row => ({ ...row, details: JSON.parse(row.details) }));
}

function decisionsAt(history, code) {
  const result = new Map();
  for (const entry of history) {
    if (entry.kind === 'event-decided' && entry.subject === code) {
      result.set(entry.details.stamp, { kind: entry.details.kind, assignment: entry.details.assignment,
        note: entry.details.note, decided: entry.at });
    }
  }
  return result;
}

export function reconstruct(db, code, through) {
  const history = historyThrough(db, through);
  const opened = history.find(entry => entry.kind === 'project-opened' && entry.subject === code);
  if (!opened) fail('history', '该截点之前项目尚未建立');
  // 项目元数据以发布截点前的登记事件为准，避免被之后的变化污染
  const project = opened.details;
  const attached = history.filter(entry => entry.kind === 'project-window-attached' && entry.subject === code);
  const members = attached.map(entry => {
    const assignment = schedule.lookup(db, entry.details.assignment);
    return { assignment: assignment.code, role: entry.details.role, source: assignment.source,
      epoch: assignment.epoch, expected: assignment.expected };
  }).sort((a, b) => a.assignment < b.assignment ? -1 : 1);
  if (!members.length) fail('history', '该截点之前项目没有试段');
  const acceptedEvents = new Set(history
    .filter(entry => entry.kind === 'packet-accepted' && members.some(one => one.assignment === entry.subject))
    .map(entry => entry.subject + '/' + entry.details.seq));
  const frames = new Map();
  for (const member of members) {
    const rows = db.prepare('SELECT seq,checksum,state,received,envelope FROM packets WHERE assignment=? ORDER BY seq')
      .all(member.assignment);
    frames.set(member.assignment, rows
      .filter(row => acceptedEvents.has(member.assignment + '/' + row.seq))
      .map(row => {
        const value = JSON.parse(row.envelope).value;
        return { seq: row.seq, stamp: value.stamp, checksum: row.checksum, state: 'accepted',
          received: row.received, readings: value.readings };
      }));
  }
  const scope = { project: code, plot: project.plot, starts: project.starts, ends: project.ends,
    singleLane: project.singleLane === true, expected: Math.max(...members.map(one => one.expected)) };
  return eventModel.project(members, frames, decisionsAt(history, code), scope);
}

export function status(db, raw) {
  record(raw, ['project'], ['after', 'limit']);
  const scope = cut(db, raw);
  const summary = collect(db, scope);
  return select(summary, raw);
}

function select(summary, raw) {
  const after = integer(raw.after ?? 0, '起点', 0);
  const limit = integer(raw.limit ?? 25, '页长', 1, 180);
  const rows = summary.events.filter(event => event.stamp > after);
  return { ...summary, events: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].stamp : null };
}
