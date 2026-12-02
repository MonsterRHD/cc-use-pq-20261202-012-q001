import { record, id, integer, text, choose, fail, selectPage, page } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as plots from './plots.js';
import * as schedule from './schedule.js';

export const ROLES = ['primary', 'backup'];
export const DECISIONS = ['confirm-lane', 'select-source', 'hold'];

export function lookup(db, code) {
  return missing(db.prepare('SELECT * FROM projects WHERE code=?').get(id(code)), '没有对应项目');
}

export function row(db, code) {
  const project = lookup(db, code);
  const windows = db.prepare('SELECT * FROM project_windows WHERE project=? ORDER BY assignment').all(project.code);
  return { project, windows };
}

function publicView(db, project) {
  const windows = db.prepare('SELECT assignment,role,attached FROM project_windows WHERE project=? ORDER BY assignment')
    .all(project.code);
  return { code: project.code, plot: project.plot, starts: project.starts, ends: project.ends,
    singleLane: project.single_lane === 1, created: project.created, canceled: project.canceled, windows };
}

export function create(db, at, raw, journal) {
  record(raw, ['project', 'plot', 'starts', 'ends', 'singleLane']);
  const code = id(raw.project);
  const plot = plots.lookup(db, raw.plot).code;
  const starts = integer(raw.starts, '开始', at, at + 86400 * 30);
  const ends = integer(raw.ends, '结束', starts + 1, starts + 86400);
  const singleLane = choose(raw.singleLane, [true, false], '单路暂用政策') ? 1 : 0;
  if (db.prepare('SELECT 1 FROM projects WHERE code=?').get(code)) fail('exists', '项目编号已存在');
  db.prepare('INSERT INTO projects VALUES (?,?,?,?,?,?,NULL)')
    .run(code, plot, starts, ends, singleLane, at);
  const info = { plot, starts, ends, singleLane: singleLane === 1 };
  journal.append(db, at, 'project-opened', code, info);
  return { project: code, ...info, windows: [] };
}

export function cancel(db, at, raw, journal) {
  const project = lookup(db, raw.project);
  record(raw, ['project', 'reason']);
  const reason = text(raw.reason);
  if (project.canceled !== null) return { project: project.code, changed: false };
  db.prepare('UPDATE projects SET canceled=? WHERE code=?').run(at, project.code);
  journal.append(db, at, 'project-canceled', project.code, { reason });
  return { project: project.code, changed: true };
}

export function attach(db, at, raw, journal) {
  record(raw, ['project', 'assignment', 'role']);
  const project = lookup(db, raw.project);
  if (project.canceled !== null) fail('closed', '项目已取消');
  const role = choose(raw.role, ROLES, '采集端职责');
  const assignment = schedule.lookup(db, raw.assignment);
  if (assignment.canceled !== null) fail('closed', '试段已取消，不能纳入项目');
  if (assignment.plot !== project.plot) fail('scope', '试段不属于项目观测区');
  if (assignment.starts < project.starts || assignment.ends > project.ends) {
    fail('scope', '试段超出项目时间范围');
  }
  const claimed = db.prepare('SELECT 1 FROM project_windows WHERE assignment=?').get(assignment.code);
  if (claimed) fail('exists', '该试段已归入项目');
  const sameRole = db.prepare('SELECT 1 FROM project_windows WHERE project=? AND role=?').get(project.code, role);
  if (sameRole) fail('exists', '该职责已由其他试段承担');
  const count = db.prepare('SELECT count(*) AS value FROM project_windows WHERE project=?').get(project.code).value;
  if (count >= 2) fail('scope', '一个共同观测项目最多纳入两个采集端试段');
  db.prepare('INSERT INTO project_windows VALUES (?,?,?,?)')
    .run(project.code, assignment.code, role, at);
  journal.append(db, at, 'project-window-attached', project.code, { assignment: assignment.code, role });
  return { project: project.code, assignment: assignment.code, role };
}

export function decide(db, at, raw, journal) {
  record(raw, ['project', 'stamp', 'kind', 'note'], ['assignment']);
  const project = lookup(db, raw.project);
  const stamp = integer(raw.stamp, '观测时刻');
  const kind = choose(raw.kind, DECISIONS, '裁定种类');
  const note = text(raw.note, '复核说明', 500);
  const chosen = raw.assignment === undefined ? null : schedule.lookup(db, raw.assignment).code;
  if (kind === 'select-source') {
    if (!chosen) fail('shape', '选定来源时必须给出试段');
    const member = db.prepare('SELECT 1 FROM project_windows WHERE project=? AND assignment=?')
      .get(project.code, chosen);
    if (!member) fail('scope', '被选试段不属于该项目');
  } else if (chosen !== null) {
    fail('shape', '该裁定种类不接受指定试段');
  }
  // 裁定必须针对项目窗内实际收到的事件，且被选来源确有该时刻的已确认帧
  const eventFrame = db.prepare(`
    SELECT 1 FROM project_windows w JOIN packets p ON p.assignment=w.assignment
     WHERE w.project=? AND p.state='accepted'
       AND json_extract(p.envelope,'$.value.stamp')=? LIMIT 1
  `).get(project.code, stamp);
  if (!eventFrame) fail('unknown', '该时刻没有项目内已确认的共同事件');
  if (chosen !== null) {
    const sourceFrame = db.prepare(`
      SELECT 1 FROM packets WHERE assignment=? AND state='accepted'
        AND json_extract(envelope,'$.value.stamp')=? LIMIT 1
    `).get(chosen, stamp);
    if (!sourceFrame) fail('scope', '被选试段在该时刻没有可用读数');
  }
  const prior = db.prepare('SELECT * FROM event_decisions WHERE project=? AND stamp=?').get(project.code, stamp);
  // 事实可能因迟补而改变：允许重新裁定，表中保留最新有效结论，账本保留每次复核历史
  if (prior && prior.kind === kind && prior.assignment === chosen && prior.note === note) {
    return { project: project.code, stamp, changed: false, kind: prior.kind };
  }
  db.prepare(`
    INSERT INTO event_decisions(project,stamp,kind,assignment,note,decided)
      VALUES (?,?,?,?,?,?)
    ON CONFLICT(project,stamp) DO UPDATE SET kind=excluded.kind,assignment=excluded.assignment,
      note=excluded.note,decided=excluded.decided
  `).run(project.code, stamp, kind, chosen, note, at);
  journal.append(db, at, 'event-decided', project.code, { stamp, kind, assignment: chosen, note });
  return { project: project.code, stamp, changed: true, kind, assignment: chosen, note };
}

export function list(db, raw) {
  record(raw, [], ['after', 'limit', 'plot']);
  const { after, limit } = page(raw);
  const filter = raw.plot === undefined ? null : id(raw.plot);
  const rows = db.prepare('SELECT * FROM projects WHERE code>? AND (? IS NULL OR plot=?) ORDER BY code LIMIT ?')
    .all(after, filter, filter, limit + 1);
  return selectPage(rows.map(row => publicView(db, row)), limit, 'code');
}

export function view(db, raw) {
  record(raw, ['project']);
  return publicView(db, lookup(db, raw.project));
}

export function members(db, project) {
  const code = typeof project === 'string' ? project : project.code;
  return db.prepare(`
    SELECT w.assignment,w.role,a.source,a.epoch,a.starts,a.ends,a.expected,a.channels,l.status AS lane_status
      FROM project_windows w JOIN assignments a ON a.code=w.assignment
      JOIN lanes l ON l.assignment=a.code
     WHERE w.project=? ORDER BY w.assignment
  `).all(code);
}
