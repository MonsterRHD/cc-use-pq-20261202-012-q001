import { record, digest, canonical, integer, text, fail, sign, matches, page, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as projects from '../registry/projects.js';
import * as settlement from './projectSettlement.js';

function latest(db, code) {
  return db.prepare('SELECT * FROM project_reports WHERE project=? ORDER BY revision DESC LIMIT 1').get(code);
}

function descriptor(row) {
  return { number: row.number, project: row.project, revision: row.revision, checksum: row.checksum,
    created: row.created, status: row.status, prior: row.prior };
}

function saved(db, number) {
  return missing(db.prepare('SELECT * FROM project_reports WHERE number=?')
    .get(integer(number, '项目报告号', 1)));
}

export function create(db, at, raw, journal) {
  record(raw, ['project', 'expectChecksum'], ['prior']);
  const project = projects.lookup(db, raw.project);
  if (project.ends > at) fail('time', '项目观测窗尚未结束');
  const scope = { project: project.code, plot: project.plot, starts: project.starts, ends: project.ends,
    singleLane: project.single_lane === 1,
    expected: db.prepare('SELECT max(expected) AS value FROM project_windows w JOIN assignments a ON a.code=w.assignment WHERE w.project=?')
      .get(project.code).value ?? 0 };
  const summary = settlement.collect(db, scope);
  const checksum = digest(summary);
  if (checksum !== raw.expectChecksum) fail('stale', '共同事件判断已改变（可能有迟补链路），请重新预览');
  const before = latest(db, project.code);
  const intended = raw.prior === undefined ? null : integer(raw.prior, '上一份项目报告号', 1);
  if ((before?.number ?? null) !== intended) fail('revision', '必须从最新项目报告承接');
  if (before && before.checksum === checksum) return descriptor(before);
  if (summary.state !== 'complete') fail('coverage', '共同事件证据不完整，不能发布项目报告');
  const revision = (before?.revision ?? 0) + 1;
  if (before?.status === 'published') {
    db.prepare("UPDATE project_reports SET status='superseded' WHERE number=?").run(before.number);
  }
  const inserted = db.prepare(`
    INSERT INTO project_reports(project,revision,summary,checksum,created,status,prior)
      VALUES(?,?,?,?,?,'published',?)
  `).run(project.code, revision, canonical(summary), checksum, at, intended);
  const number = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'project-report-published', String(number),
    { project: project.code, revision, checksum, prior: intended, eventCount: summary.total });
  return descriptor(saved(db, number));
}

export function withdraw(db, at, raw, journal) {
  record(raw, ['report', 'note']);
  const row = saved(db, raw.report);
  const note = text(raw.note, '撤下说明');
  if (row.status !== 'published') return { number: row.number, changed: false, status: row.status };
  db.prepare("UPDATE project_reports SET status='withdrawn' WHERE number=?").run(row.number);
  journal.append(db, at, 'project-report-withdrawn', String(row.number), { note });
  return { number: row.number, changed: true, status: 'withdrawn' };
}

export function view(db, raw) {
  record(raw, ['report']);
  const row = saved(db, raw.report);
  return { ...descriptor(row), summary: JSON.parse(row.summary) };
}

export function list(db, raw) {
  record(raw, [], ['project', 'after', 'limit']);
  const { after, limit } = page(raw);
  const project = raw.project === undefined ? null : id(raw.project);
  const rows = db.prepare('SELECT * FROM project_reports WHERE number>? AND (? IS NULL OR project=?) ORDER BY number LIMIT ?')
    .all(after, project, project, limit + 1);
  return selectPage(rows.map(descriptor), limit, 'number');
}

export function issue(db, raw, journal) {
  record(raw, ['report']);
  const row = saved(db, raw.report);
  const value = { format: 1, kind: 'project-report', number: row.number, project: row.project,
    revision: row.revision, created: row.created, checksum: row.checksum };
  return { value, proof: sign(journal.secret, 'project-report', value) };
}

export function verify(db, raw, journal) {
  record(raw, ['value', 'proof']);
  if (!matches(sign(journal.secret, 'project-report', raw.value), raw.proof)) return { valid: false, reason: 'signature' };
  const expected = issue(db, { report: raw.value.number }, journal).value;
  const row = saved(db, raw.value.number);
  return { valid: canonical(expected) === canonical(raw.value) &&
    digest(JSON.parse(row.summary)) === row.checksum, status: row.status };
}

// 按发布截点重放，证明已发布报告在当时批准依据下成立、之后事实变化不破坏原签章
export function review(db, raw, journal) {
  record(raw, ['report']);
  const row = saved(db, raw.report);
  const event = missing(db.prepare("SELECT number FROM journal WHERE kind='project-report-published' AND subject=?")
    .get(String(row.number)));
  const prefix = journal.verify(db, event.number);
  if (!prefix.ok) return { valid: false, reason: 'journal' };
  const summary = settlement.reconstruct(db, row.project, event.number - 1);
  return { valid: digest(summary) === row.checksum && canonical(summary) === row.summary,
    report: row.number, through: event.number - 1, checksum: digest(summary), state: summary.state };
}

// 两份同项目报告的差异：解释哪次迟补改变了事实
export function compare(db, raw) {
  record(raw, ['left', 'right']);
  const a = saved(db, raw.left);
  const b = saved(db, raw.right);
  if (a.project !== b.project) fail('scope', '两份报告不属于同一项目');
  if (a.revision >= b.revision) fail('revision', '报告次序不符');
  const left = JSON.parse(a.summary);
  const right = JSON.parse(b.summary);
  const before = new Map(left.events.map(event => [event.stamp, event]));
  const after = new Map(right.events.map(event => [event.stamp, event]));
  const stamps = [...new Set([...before.keys(), ...after.keys()])].sort((x, y) => x - y);
  const changed = [];
  for (const stamp of stamps) {
    const oldEvent = before.get(stamp);
    const newEvent = after.get(stamp);
    if (!oldEvent || !newEvent) {
      changed.push({ stamp, kind: oldEvent ? 'removed' : 'added', before: oldEvent?.state ?? null,
        after: newEvent?.state ?? null });
    } else if (canonical(oldEvent) !== canonical(newEvent)) {
      changed.push({ stamp, kind: 'event-changed', before: oldEvent.state, after: newEvent.state,
        beforeBasis: oldEvent.basis, afterBasis: newEvent.basis,
        beforeLanes: oldEvent.lanes, afterLanes: newEvent.lanes });
    }
  }
  return { project: a.project,
    left: { number: a.number, status: a.status, checksum: a.checksum, state: left.state, counts: left.counts },
    right: { number: b.number, status: b.status, checksum: b.checksum, state: right.state, counts: right.counts },
    changed };
}

// 一个事件采用了哪项来源、为何，以及每一份真正有用的来源证据
export function sourceProof(db, raw) {
  record(raw, ['report', 'stamp']);
  const row = saved(db, raw.report);
  const summary = JSON.parse(row.summary);
  const stamp = integer(raw.stamp, '观测时刻');
  const event = missing(summary.events.find(one => one.stamp === stamp), '报告未包含该事件');
  const independentSources = new Set(event.evidence.map(one => one.source));
  return { number: row.number, project: row.project, status: row.status, stamp, state: event.state,
    basis: event.basis, usable: event.usable, decision: event.decision, selected: event.selected,
    independentSources: [...independentSources].sort(),
    evidence: event.evidence.map(one => ({ assignment: one.assignment, source: one.source, role: one.role,
      seq: one.seq, checksum: one.checksum })) };
}
