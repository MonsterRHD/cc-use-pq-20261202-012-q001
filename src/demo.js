import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Center } from './center.js';
import { Outbox } from './ingest/outbox.js';
import { createServer, listen, send } from './ingest/transport.js';
import { envelope } from './ingest/wire.js';
import { digest } from './contract.js';
import { ZERO } from './persistence/journal.js';

export class Fixture {
  constructor(folder, start = 3000000) {
    this.folder = folder;
    this.at = start;
    this.key = randomBytes(32).toString('hex');
    this.path = join(folder,'center.sqlite');
    this.open(true);
    this.apply('add-plot',{plot:'north',label:'合成观测区'});
    this.keys = {};
    this.add('station');
  }

  open(create = false) {
    this.center = new Center(this.path,this.key,() => this.at,create);
  }

  restart() {
    this.center.close();
    this.open();
  }

  apply(action,body) { return this.center.operate(action,body); }

  add(source,plot='north') {
    this.keys[source] = randomBytes(32).toString('hex');
    return this.apply('add-source',{source,plot,label:source,material:this.keys[source]});
  }

  assignment(code='morning',source='station',expected=3,change={}) {
    return this.apply('open-assignment',{assignment:code,source,starts:this.at,ends:this.at+60,
      channels:['air-index','soil-index'],expected,...change});
  }

  frame(seq,previous=ZERO,change={}) {
    const source=change.source ?? 'station';
    const value={format:1,source,epoch:1,assignment:'morning',seq,previous,
      stamp:this.at,readings:[{channel:'air-index',value:200+seq,quality:'ok'},
        {channel:'soil-index',value:400+seq,quality:'ok'}],...change};
    return envelope(this.keys[source],value);
  }

  scope(starts=3000000,ends=3000060,plot='north') {
    return {plot,starts,ends};
  }

  outbox(folder='outbox',source='station',assignment='morning',epoch=1) {
    return new Outbox(join(this.folder,folder),{source,assignment,epoch,
      material:this.keys[source],receiptMaterial:this.apply('receipt-key').publicKey});
  }
}

function ensure(value,message) {
  if (!value) throw new Error(message);
}

// 双采集端共同观测项目演示：真实 HTTP 提交、乱序与迟补、争议裁定、修订报告
async function projectDemo(fixture, port) {
  fixture.add('backup');
  fixture.at += 120; // 避开第一部分演示占用的 station 时段
  const base = fixture.at + 20;
  const window = { starts: base, ends: base + 60 };
  fixture.assignment('joint-main', 'station', 3, window);
  fixture.assignment('joint-backup', 'backup', 3, window);
  fixture.apply('open-project', { project: 'joint', plot: 'north', ...window, singleLane: true });
  fixture.apply('attach-window', { project: 'joint', assignment: 'joint-main', role: 'primary' });
  fixture.apply('attach-window', { project: 'joint', assignment: 'joint-backup', role: 'backup' });
  fixture.at = base + 10;

  const lane = (source, assignment) => {
    const frames = [];
    for (let seq = 1; seq <= 3; seq++) {
      frames.push(fixture.frame(seq, frames.length ? digest(frames.at(-1)) : ZERO,
        { source, assignment, stamp: base + seq - 1 }));
    }
    return frames;
  };
  const primary = lane('station', 'joint-main');
  // 备采第 2 个事件读数与主采不一致，其余一致
  const backup = lane('backup', 'joint-backup');
  backup[1] = fixture.frame(2, digest(backup[0]), { source: 'backup', assignment: 'joint-backup',
    stamp: base + 1, readings: [{ channel: 'air-index', value: 777, quality: 'ok' },
      { channel: 'soil-index', value: 402, quality: 'ok' }] });
  backup[2] = fixture.frame(3, digest(backup[1]), { source: 'backup', assignment: 'joint-backup', stamp: base + 2 });

  // 乱序：备采第三帧先到（因前序缺失处于 waiting，不形成观测）；主采三帧到齐
  await send(port, backup[2]);
  for (const frame of primary) await send(port, frame);
  let view = fixture.apply('project-events', { project: 'joint' });
  ensure(view.total === 3, '共同事件未按观测时刻唯一归并');
  ensure(view.counts.provisional === 3, '单路暂用状态不符');

  // 备采补齐前两帧：事件 1、3 双路佐证，事件 2 争议待裁
  await send(port, backup[0]);
  await send(port, backup[1]);
  // 备采第三帧此前在乱序时只取得 waiting 回执，重传取得 accepted（不产生重复观测）
  const backupTail = await send(port, backup[2]);
  ensure(backupTail.value.duplicate && backupTail.value.state === 'accepted', '备采尾帧重传未确认');
  view = fixture.apply('project-events', { project: 'joint' });
  ensure(view.counts.corroborated === 2 && view.counts.disputed === 1, '双路佐证与争议识别不符');
  const disputed = view.events.find(event => event.state === 'disputed');
  fixture.apply('decide-event', { project: 'joint', stamp: disputed.stamp,
    kind: 'select-source', assignment: 'joint-main', note: '演示裁定：采用主采标定读数' });
  view = fixture.apply('project-events', { project: 'joint' });

  fixture.at = base + 200;
  fixture.apply('sweep', {});
  const preview = fixture.apply('project-preview', { project: 'joint' });
  ensure(preview.summary.state === 'complete', '裁定后项目证据应完整');
  const report = fixture.apply('publish-project-report',
    { project: 'joint', expectChecksum: preview.checksum });
  const proof = fixture.apply('project-report-proof', { report: report.number });
  ensure(fixture.apply('verify-project-report', proof).valid, '项目报告签章不能核对');
  ensure(fixture.apply('historical-project-report', { report: report.number }).valid, '项目报告不能按截点重放');
  const bundle = fixture.apply('project-report-bundle', { report: report.number });
  const pub = fixture.apply('receipt-key').publicKey;
  const { verifyBundle } = await import('./reports/projectBundle.js');
  const checked = verifyBundle(pub, bundle);
  ensure(checked.valid && checked.independentReceiptCount === 6, '证据包回执不能独立核验');
  return { events: view.total, corroborated: view.counts.corroborated, settled: view.counts.settled,
    report: report.number, receipts: checked.independentReceiptCount };
}

export async function demo() {
  const folder=mkdtempSync(join(tmpdir(),'fieldwatch-'));
  const fixture=new Fixture(folder);
  const server=createServer(fixture.center);
  try {
    const port=await listen(server);
    fixture.assignment();
    const first=fixture.frame(1);
    const second=fixture.frame(2,digest(first));
    const third=fixture.frame(3,digest(second));
    const lost=await send(port,third);
    ensure(lost.value.state==='waiting','乱序未等待');
    const before=fixture.apply('preview',fixture.scope());
    ensure(before.summary.state==='incomplete','缺包没有阻止报告');
    await send(port,first);
    await send(port,second);
    const repeated=await send(port,third);
    ensure(repeated.value.duplicate && repeated.value.high===3,'恢复后没有补齐');
    fixture.at+=181;
    fixture.apply('sweep',{});
    const ready=fixture.apply('preview',fixture.scope());
    ensure(ready.summary.state==='complete','完整证据未就绪');
    const published=fixture.apply('publish-report',{...fixture.scope(),expectChecksum:ready.checksum});
    const proof=fixture.apply('report-proof',{report:published.number});
    ensure(fixture.apply('verify-report',proof).valid,'报告签章不能核对');
    const audit=fixture.apply('inspect');
    ensure(audit.ok,'账本无法独立核查');
    const project=await projectDemo(fixture,port);
    ensure(fixture.apply('inspect').ok,'项目接入后账本无法独立核查');
    return { high:repeated.value.high, report:published.number, complete:true, audit:audit.counts, project };
  } finally {
    await new Promise(resolve=>server.close(resolve));
    fixture.center.close();
    rmSync(folder,{recursive:true,force:true});
  }
}
