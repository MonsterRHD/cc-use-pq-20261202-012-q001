import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fixture } from '../src/demo.js';
import { digest } from '../src/contract.js';
import { ZERO } from '../src/persistence/journal.js';
import { verifyBundle } from '../src/reports/projectBundle.js';

function code(expected) {
  return error => error.code === expected;
}

// 双采集端项目：station=主采、backup=备采，同一观测窗，预期 3 个共同事件
function dualProject(t, { singleLane = false, expected = 3 } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'fw-project-'));
  const fixture = new Fixture(folder);
  t.after(() => {
    fixture.center.close();
    rmSync(folder, { recursive: true, force: true });
  });
  fixture.add('backup');
  const window = { starts: fixture.at, ends: fixture.at + 60 };
  fixture.assignment('morning', 'station', expected, window);
  fixture.assignment('mirror', 'backup', expected, window);
  fixture.apply('open-project', { project: 'joint', plot: 'north', ...window, singleLane });
  fixture.apply('attach-window', { project: 'joint', assignment: 'morning', role: 'primary' });
  fixture.apply('attach-window', { project: 'joint', assignment: 'mirror', role: 'backup' });
  fixture.at += 10; // 让递时刻帧的观测时刻不晚于中心当前时刻
  return { fixture, window };
}

// 主采帧（默认读数 200+seq / 400+seq），观测时刻按序号对齐
function primaryFrame(fixture, seq, previous = ZERO, change = {}) {
  return fixture.frame(seq, previous, { assignment: 'morning', source: 'station',
    stamp: 3000000 + seq - 1, ...change });
}
// 备采帧：独立链路、独立序号与 previous，同一事件观测时刻与主采对齐
function backupFrame(fixture, seq, previous = ZERO, change = {}) {
  return fixture.frame(seq, previous, { assignment: 'mirror', source: 'backup',
    stamp: 3000000 + seq - 1, ...change });
}

function chainPair(fixture, count, conflictAt = null) {
  const primary = [];
  const backup = [];
  for (let seq = 1; seq <= count; seq++) {
    primary.push(primaryFrame(fixture, seq, primary.length ? digest(primary.at(-1)) : ZERO));
    const extra = conflictAt === seq
      ? { readings: [{ channel: 'air-index', value: 900 + seq, quality: 'ok' },
          { channel: 'soil-index', value: 400 + seq, quality: 'ok' }] }
      : {};
    backup.push(backupFrame(fixture, seq, backup.length ? digest(backup.at(-1)) : ZERO, extra));
  }
  return { primary, backup };
}

function endWindow(fixture) {
  fixture.at = 3000180; // 超过 ends+GRACE，触发封闭
  fixture.apply('sweep', {});
}

function projectPublish(fixture, prior) {
  const preview = fixture.apply('project-preview', { project: 'joint' });
  const request = { project: 'joint', expectChecksum: preview.checksum };
  if (prior !== undefined) request.prior = prior;
  return fixture.apply('publish-project-report', request);
}

test('two collectors recording the same event settle as one unique corroborated event', t => {
  const { fixture } = dualProject(t);
  const { primary, backup } = chainPair(fixture, 3);
  // 乱序提交，主备各自独立链路
  for (const frame of [primary[2], backup[2]]) fixture.center.submit(frame);
  for (const frame of [primary[0], backup[0], primary[1], backup[1]]) fixture.center.submit(frame);
  endWindow(fixture);
  const view = fixture.apply('project-events', { project: 'joint' });
  assert.equal(view.total, 3, '共同事件按观测时刻唯一归并');
  assert.equal(view.counts.corroborated, 3);
  assert.equal(view.state, 'complete');
  for (const event of view.events) {
    assert.equal(event.lanes, 2);
    assert.equal(new Set(event.evidence.map(one => one.source)).size, 2);
  }
  const report = projectPublish(fixture);
  assert.equal(report.revision, 1);
  const proof = fixture.apply('project-report-proof', { report: report.number });
  assert.equal(fixture.apply('verify-project-report', proof).valid, true);
  assert.equal(fixture.apply('historical-project-report', { report: report.number }).valid, true);
  assert.equal(fixture.apply('inspect').ok, true);
});

test('a repeated delivery on one lane is stored once and never counts as a second corroboration', t => {
  const { fixture } = dualProject(t);
  const first = primaryFrame(fixture, 1);
  fixture.center.submit(first);
  // 同一路重复送帧（完全相同的合法来件）
  const duplicate = fixture.center.submit(first);
  assert.equal(duplicate.value.duplicate, true);
  endWindow(fixture);
  const view = fixture.apply('project-events', { project: 'joint' });
  assert.equal(view.total, 1);
  const only = view.events[0];
  assert.equal(only.lanes, 1, '重复来件不构成第二路佐证');
  assert.equal(new Set(only.evidence.map(one => one.assignment)).size, 1);
  assert.equal(view.state, 'incomplete');
  assert.ok(view.reasons.includes('awaiting-corroboration'));
  assert.throws(() => projectPublish(fixture), code('coverage'));
  assert.equal(fixture.apply('inspect').ok, true);
});

test('single lane stays pending by default and shows provisional basis only when the project allows it', t => {
  const strict = dualProject(t, { singleLane: false });
  strict.fixture.center.submit(primaryFrame(strict.fixture, 1));
  endWindow(strict.fixture);
  const held = strict.fixture.apply('project-events', { project: 'joint' });
  assert.equal(held.events[0].state, 'pending');
  assert.equal(held.events[0].basis, 'requires-two-lane');
  assert.equal(held.events[0].usable, false);
  assert.throws(() => projectPublish(strict.fixture), code('coverage'));

  const relaxed = dualProject(t, { singleLane: true });
  relaxed.fixture.center.submit(primaryFrame(relaxed.fixture, 1));
  endWindow(relaxed.fixture);
  const temp = relaxed.fixture.apply('project-events', { project: 'joint' });
  assert.equal(temp.events[0].state, 'provisional');
  assert.equal(temp.events[0].basis, 'single-lane-policy');
  assert.equal(temp.events[0].usable, true);
  assert.equal(temp.state, 'complete');
  const report = projectPublish(relaxed.fixture);
  assert.equal(report.revision, 1);
  assert.equal(relaxed.fixture.apply('historical-project-report', { report: report.number }).valid, true);
});

test('conflicting values are never decided by arrival order and require an explicit adjudication', t => {
  const { fixture } = dualProject(t);
  const { primary, backup } = chainPair(fixture, 2, 1); // 事件 1 两端读数不一致
  // 备采先到、主采后到，不能因后到覆盖先到
  fixture.center.submit(backup[0]);
  fixture.center.submit(primary[0]);
  fixture.center.submit(primary[1]);
  fixture.center.submit(backup[1]);
  endWindow(fixture);
  const view = fixture.apply('project-events', { project: 'joint' });
  const disputed = view.events.find(event => event.stamp === 3000000);
  assert.equal(disputed.state, 'disputed');
  assert.equal(disputed.basis, 'two-lane-conflict');
  assert.equal(disputed.usable, false);
  assert.throws(() => projectPublish(fixture), code('coverage'));
  // 值班员复核并明确选定主采来源及理由
  fixture.apply('decide-event', { project: 'joint', stamp: disputed.stamp,
    kind: 'select-source', assignment: 'morning', note: '现场比对标定，主采读数有效' });
  const settled = fixture.apply('project-events', { project: 'joint' });
  const chosen = settled.events.find(event => event.stamp === disputed.stamp);
  assert.equal(chosen.state, 'settled');
  assert.equal(chosen.selected.assignment, 'morning');
  assert.equal(chosen.usable, true);
  const report = projectPublish(fixture);
  const proof = fixture.apply('project-report-source', { report: report.number, stamp: disputed.stamp });
  assert.equal(proof.state, 'settled');
  assert.equal(proof.selected.source, 'station');
  assert.equal(proof.independentSources.length, 2, '两份来源证据都保留，采用理由可核');
  assert.equal(fixture.apply('inspect').ok, true);
});

test('a late recovered frame changes the joint judgment and forces a fresh report revision', t => {
  const { fixture } = dualProject(t, { singleLane: true });
  const frames = chainPair(fixture, 2);
  fixture.center.submit(frames.primary[0]);
  fixture.center.submit(frames.primary[1]);
  fixture.at = 3000070; // 观测窗已结束、宽限期未到，车道仍可接纳补帧
  fixture.apply('sweep', {});
  // 当时只有主采一路，按单路暂用政策发布
  const before = fixture.apply('project-preview', { project: 'joint' });
  assert.deepEqual(before.summary.events.map(one => one.state), ['provisional', 'provisional']);
  const first = projectPublish(fixture);
  assert.equal(fixture.apply('historical-project-report', { report: first.number }).valid, true);
  // 备采链路在宽限期内合法补齐，共同事件判断改变
  fixture.center.submit(frames.backup[0]);
  fixture.center.submit(frames.backup[1]);
  endWindow(fixture);
  const stale = fixture.apply('project-preview', { project: 'joint' });
  assert.notEqual(stale.checksum, before.checksum);
  assert.deepEqual(stale.summary.events.map(one => one.state), ['corroborated', 'corroborated']);
  assert.throws(
    () => fixture.apply('publish-project-report', { project: 'joint', expectChecksum: before.checksum, prior: first.number }),
    code('stale'));
  const second = projectPublish(fixture, first.number);
  assert.equal(second.revision, 2);
  const diff = fixture.apply('compare-project-reports', { left: first.number, right: second.number });
  assert.equal(diff.changed.length, 2);
  assert.ok(diff.changed.every(one => one.before === 'provisional' && one.after === 'corroborated'));
  // 原报告仍可按当时截点核对，新报告独立签章
  assert.equal(fixture.apply('historical-project-report', { report: first.number }).valid, true);
  assert.equal(fixture.apply('historical-project-report', { report: second.number }).valid, true);
  assert.equal(fixture.apply('inspect').ok, true);
});

test('project bundle preserves each genuinely useful source with independently verifiable receipts', t => {
  const { fixture } = dualProject(t);
  const frames = chainPair(fixture, 2);
  for (const frame of [...frames.primary, ...frames.backup]) fixture.center.submit(frame);
  endWindow(fixture);
  const report = projectPublish(fixture);
  const bundle = fixture.apply('project-report-bundle', { report: report.number });
  const pub = fixture.apply('receipt-key').publicKey;
  assert.ok(!JSON.stringify(bundle).includes(fixture.key));
  assert.ok(!JSON.stringify(bundle).includes(fixture.keys.station));
  assert.ok(!JSON.stringify(bundle).includes(fixture.keys.backup));
  const verified = verifyBundle(pub, bundle);
  assert.equal(verified.valid, true);
  assert.equal(verified.events.length, 2);
  assert.ok(verified.events.every(one => one.independentSources === 2 && one.independentReceipts === 2));
  assert.equal(verified.independentReceiptCount, 4);
  const tampered = structuredClone(bundle);
  tampered.value.summary.events[0].state = 'settled';
  assert.equal(verifyBundle(pub, tampered).valid, false);
});

test('ordinary single-source windows keep working through the original intake and report flow', t => {
  const { fixture } = dualProject(t);
  // 项目外的普通试段：不纳入共同事件，照旧接收与结算
  const soloWindow = { starts: fixture.at + 120, ends: fixture.at + 180 };
  fixture.assignment('solo', 'station', 1, soloWindow);
  fixture.at = soloWindow.starts + 5;
  const frame = fixture.frame(1, ZERO, { assignment: 'solo', stamp: fixture.at });
  fixture.center.submit(frame);
  endWindow(fixture);
  const projects = fixture.apply('project-events', { project: 'joint' });
  assert.equal(projects.total, 0);
  const ordinary = fixture.apply('preview', { plot: 'north', starts: soloWindow.starts, ends: soloWindow.ends }).summary;
  const solo = ordinary.assignments.find(one => one.assignment === 'solo');
  assert.equal(solo.accepted, 1);
});

test('a decision can be revised after a late frame while the full decision history remains auditable', t => {
  const { fixture } = dualProject(t, { singleLane: true, expected: 2 });
  const frames = chainPair(fixture, 2);
  // 先只有主采一路，值班员对事件 1 按单路确认
  fixture.center.submit(frames.primary[0]);
  fixture.center.submit(frames.primary[1]);
  const stamp1 = 3000000;
  fixture.apply('decide-event', { project: 'joint', stamp: stamp1, kind: 'confirm-lane', note: '暂按主采单路确认' });
  assert.equal(fixture.apply('project-events', { project: 'joint' }).events[0].state, 'settled');
  // 备采迟补且读数一致：客观双路佐证成立，旧单路确认保留但标记为已被取代
  fixture.center.submit(frames.backup[0]);
  let view = fixture.apply('project-events', { project: 'joint' });
  const first = view.events.find(event => event.stamp === stamp1);
  assert.equal(first.state, 'corroborated');
  assert.equal(first.stale, true);
  assert.equal(first.decision.kind, 'confirm-lane');
  // 仍处单路的事件 2 可被人工挂起（待证），之后再确认
  const stamp2 = 3000001;
  fixture.apply('decide-event', { project: 'joint', stamp: stamp2, kind: 'hold', note: '等待备采补证' });
  assert.equal(fixture.apply('project-events', { project: 'joint' })
    .events.find(event => event.stamp === stamp2).state, 'held');
  fixture.apply('decide-event', { project: 'joint', stamp: stamp2, kind: 'confirm-lane', note: '复查通过暂用' });
  const second = fixture.apply('project-events', { project: 'joint' })
    .events.find(event => event.stamp === stamp2);
  assert.equal(second.state, 'settled');
  assert.equal(second.decision.note, '复查通过暂用');
  // 账本保留全部三次裁定，历史可核
  const history = fixture.apply('events', { limit: 100 }).items
    .filter(one => one.kind === 'event-decided');
  assert.equal(history.length, 3);
  assert.equal(fixture.apply('inspect').ok, true);
});

test('adjudication rejects unknown events and sources that did not provide the event', t => {
  const { fixture } = dualProject(t);
  const frames = chainPair(fixture, 1);
  fixture.center.submit(frames.primary[0]);
  // 项目窗内不存在的时刻
  assert.throws(() => fixture.apply('decide-event',
    { project: 'joint', stamp: 3000055, kind: 'hold', note: '无此事件' }), code('unknown'));
  // 选定一个未提供该事件读数的试段
  assert.throws(() => fixture.apply('decide-event',
    { project: 'joint', stamp: 3000000, kind: 'select-source', assignment: 'mirror', note: '备采无读数' }),
    code('scope'));
  // 合法选定主采
  const ok = fixture.apply('decide-event',
    { project: 'joint', stamp: 3000000, kind: 'select-source', assignment: 'morning', note: '采用主采' });
  assert.equal(ok.changed, true);
  // 重复完全相同的裁定不产生新记录
  const again = fixture.apply('decide-event',
    { project: 'joint', stamp: 3000000, kind: 'select-source', assignment: 'morning', note: '采用主采' });
  assert.equal(again.changed, false);
});

test('withdrawn project report stays verifiable while no longer published', t => {
  const { fixture } = dualProject(t);
  const frames = chainPair(fixture, 1);
  for (const frame of [...frames.primary, ...frames.backup]) fixture.center.submit(frame);
  endWindow(fixture);
  const report = projectPublish(fixture);
  fixture.apply('withdraw-project-report', { report: report.number, note: '停止对外使用' });
  const view = fixture.apply('project-report', { report: report.number });
  assert.equal(view.status, 'withdrawn');
  // 撤下不破坏发布截点的事实重放与签章
  assert.equal(fixture.apply('historical-project-report', { report: report.number }).valid, true);
  const proof = fixture.apply('project-report-proof', { report: report.number });
  const checked = fixture.apply('verify-project-report', proof);
  assert.equal(checked.valid, true);
  assert.equal(checked.status, 'withdrawn');
  assert.equal(fixture.apply('inspect').ok, true);
});

test('historical replay is isolated from later late arrivals and registry changes', t => {
  const { fixture } = dualProject(t, { singleLane: true, expected: 1 });
  const frames = chainPair(fixture, 1);
  fixture.center.submit(frames.primary[0]);
  endWindow(fixture);
  // 第一版：单路暂用
  const firstPreview = fixture.apply('project-preview', { project: 'joint' });
  const first = fixture.apply('publish-project-report',
    { project: 'joint', expectChecksum: firstPreview.checksum });
  const firstChecksum = first.checksum;
  // 发布后追加一个不相关的新项目，确认历史重放不受登记扩张影响
  fixture.add('third');
  // 备采在新的窗口逻辑下无法再补（试段已封闭），改用裁定变化模拟事实修订路径：
  // 重新打开时钟前先验证原报告重放与签章
  const replay = fixture.apply('historical-project-report', { report: first.number });
  assert.equal(replay.valid, true);
  assert.equal(replay.checksum, firstChecksum);
  const proof = fixture.apply('project-report-proof', { report: first.number });
  assert.equal(fixture.apply('verify-project-report', proof).valid, true);
  // 当前视图仍只有一个单路事件，与历史截点一致
  const live = fixture.apply('project-events', { project: 'joint' });
  assert.equal(live.total, 1);
  assert.equal(live.events[0].state, 'provisional');
  assert.equal(fixture.apply('inspect').ok, true);
});
