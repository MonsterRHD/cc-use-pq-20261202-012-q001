import { record, integer, canonical, digest, id, hashValue, fail } from '../contract.js';
import { missing } from '../persistence/database.js';
import { receipt, verifyReceipt } from '../ingest/wire.js';
import * as projectPublication from './projectPublication.js';

export function prepare(db, raw, journal) {
  record(raw, ['report']);
  const number = integer(raw.report, '项目报告号', 1);
  const row = missing(db.prepare('SELECT * FROM project_reports WHERE number=?').get(number));
  const checked = projectPublication.review(db, { report: number }, journal);
  if (!checked.valid) fail('integrity', '已发布项目报告不能按原始事实复核');
  const summary = JSON.parse(row.summary);
  const events = summary.events.map(event => ({
    stamp: event.stamp, state: event.state, basis: event.basis, usable: event.usable,
    selected: event.selected,
    evidence: event.evidence.map(frame => {
      const signed = db.prepare(`
        SELECT payload,proof FROM receipts WHERE assignment=? AND seq=? AND checksum=?
          AND json_extract(payload,'$.state')='accepted'
        ORDER BY number LIMIT 1
      `).get(frame.assignment, frame.seq, frame.checksum);
      return { assignment: frame.assignment, source: frame.source, role: frame.role, seq: frame.seq,
        checksum: frame.checksum,
        receipt: signed ? { value: JSON.parse(signed.payload), proof: signed.proof } : null };
    }),
  }));
  const value = { format: 1, kind: 'project-report-bundle', number, project: row.project,
    revision: row.revision, issued: row.created, summary, checksum: row.checksum, events };
  return receipt(journal.secret, value);
}

function validateFrame(publicKey, frame) {
  record(frame, ['assignment', 'source', 'role', 'seq', 'checksum', 'receipt']);
  id(frame.assignment);
  integer(frame.seq, '序号', 1, 180);
  hashValue(frame.checksum);
  if (frame.receipt === null) return false;
  if (!verifyReceipt(publicKey, frame.receipt)) fail('bundle', '单帧回执签章不符');
  const actual = frame.receipt.value;
  if (actual.assignment !== frame.assignment || actual.seq !== frame.seq ||
      actual.checksum !== frame.checksum || actual.state !== 'accepted' || actual.high < frame.seq) {
    fail('bundle', '单帧回执与事件引用不相符');
  }
  return true;
}

export function verifyBundle(publicKey, raw) {
  if (!verifyReceipt(publicKey, raw)) return { valid: false, reason: 'signature' };
  const value = record(raw.value,
    ['format', 'kind', 'number', 'project', 'revision', 'issued', 'summary', 'checksum', 'events']);
  integer(value.format, '格式', 1, 1);
  integer(value.number, '报告号', 1);
  integer(value.revision, '修订', 1);
  integer(value.issued, '时间');
  if (value.kind !== 'project-report-bundle' || digest(value.summary) !== value.checksum) {
    return { valid: false, reason: 'report' };
  }
  if (!Array.isArray(value.events) || value.events.length !== value.summary.events.length) {
    return { valid: false, reason: 'scope' };
  }
  try {
    let receipts = 0;
    const events = value.events.map((entry, index) => {
      const expected = value.summary.events[index];
      if (entry.stamp !== expected.stamp || entry.state !== expected.state ||
          entry.evidence.length !== expected.evidence.length) fail('bundle', '事件引用发生改变');
      let confirmed = 0;
      const sources = new Set();
      for (const [offset, frame] of entry.evidence.entries()) {
        const wanted = expected.evidence[offset];
        if (frame.assignment !== wanted.assignment || frame.seq !== wanted.seq ||
            frame.checksum !== wanted.checksum) fail('bundle', '来源帧引用发生改变');
        sources.add(frame.source);
        if (validateFrame(publicKey, frame)) { confirmed++; receipts++; }
      }
      return { stamp: entry.stamp, state: entry.state, independentSources: sources.size,
        independentReceipts: confirmed };
    });
    return { valid: true, number: value.number, project: value.project, checksum: value.checksum,
      events, independentReceiptCount: receipts, currentStatus: 'unknown-offline' };
  } catch {
    return { valid: false, reason: 'binding' };
  }
}
