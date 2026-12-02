import { canonical, digest } from '../contract.js';

// 每个采集端对一个事件的一份读数：规范化签名用于跨端比对，重传在 packets 层已去重
export function readingSignature(readings) {
  return canonical([...readings]
    .map(one => ({ channel: one.channel, quality: one.quality, value: one.value }))
    .sort((a, b) => a.channel.localeCompare(b.channel)));
}

function roleRank(role) {
  return role === 'primary' ? 0 : role === 'backup' ? 1 : 2;
}

// members: [{assignment, role, source, epoch, expected}]
// frames:  Map(assignment -> [{seq,stamp,checksum,state,readings:[{channel,value,quality}]}])
// decisions: Map(stamp -> {kind, assignment, note, decided})
export function project(members, frames, decisions, cut) {
  const byStamp = new Map();
  const lanes = [];
  for (const member of members) {
    const accepted = (frames.get(member.assignment) ?? []).filter(frame =>
      frame.state === 'accepted' && frame.stamp >= cut.starts && frame.stamp < cut.ends);
    const seen = new Set();
    const laneSeqs = [];
    for (const frame of accepted) {
      if (seen.has(frame.seq)) continue; // 同一路重复送帧不能当作另一份佐证
      seen.add(frame.seq);
      laneSeqs.push(frame.seq);
      if (!byStamp.has(frame.stamp)) byStamp.set(frame.stamp, []);
      byStamp.get(frame.stamp).push({ member, frame });
    }
    lanes.push({ assignment: member.assignment, role: member.role, source: member.source, epoch: member.epoch,
      expected: member.expected, accepted: laneSeqs.length,
      missing: member.expected - laneSeqs.length });
  }
  lanes.sort((a, b) => a.assignment < b.assignment ? -1 : a.assignment > b.assignment ? 1 : 0);

  const events = [];
  for (const stamp of [...byStamp.keys()].sort((a, b) => a - b)) {
    const contributions = byStamp.get(stamp);
    const distinctLanes = new Set(contributions.map(one => one.member.assignment));
    const evidence = contributions.map(({ member, frame }) => ({
      assignment: member.assignment, source: member.source, role: member.role, epoch: member.epoch,
      seq: frame.seq, stamp: frame.stamp, checksum: frame.checksum,
      readings: frame.readings.map(one => ({ ...one })),
    })).sort((a, b) => roleRank(a.role) - roleRank(b.role) ||
      (a.assignment < b.assignment ? -1 : a.assignment > b.assignment ? 1 : 0));
    const signatures = new Set(contributions.map(one => readingSignature(one.frame.readings)));
    const decision = decisions.get(stamp) ?? null;
    const twoLane = distinctLanes.size >= 2;
    const consistent = signatures.size === 1;
    let state;
    let basis = null;
    let selected = null;
    let stale = false;
    if (twoLane && consistent) {
      // 双路一致即客观佐证，优先于任何基于单路的旧人工判断
      state = 'corroborated';
      basis = 'two-lane-consistent';
      if (decision) stale = true; // 旧裁定（尤其单路确认）已被迟补事实取代
    } else if (decision) {
      if (decision.kind === 'hold') {
        state = 'held';
        basis = 'manual-hold';
      } else {
        state = 'settled';
        basis = decision.kind === 'select-source' ? 'manual-select-source' : 'manual-confirm-lane';
        if (decision.kind === 'select-source') {
          selected = evidence.find(one => one.assignment === decision.assignment) ?? null;
          stale = selected === null; // 被选来源已不存在
        } else {
          selected = evidence[0] ?? null;
        }
      }
    } else if (twoLane) {
      state = 'disputed';
      basis = 'two-lane-conflict';
    } else {
      state = cut.singleLane ? 'provisional' : 'pending';
      basis = cut.singleLane ? 'single-lane-policy' : 'requires-two-lane';
    }
    const usable = state === 'corroborated' || state === 'settled' || state === 'provisional';
    events.push({ stamp, state, basis, usable, stale, decision: decision ? {
      kind: decision.kind, assignment: decision.assignment, note: decision.note, decided: decision.decided,
    } : null, lanes: distinctLanes.size, evidence, selected: selected ? {
      assignment: selected.assignment, source: selected.source, seq: selected.seq, checksum: selected.checksum,
    } : null });
  }

  const counts = { corroborated: 0, disputed: 0, provisional: 0, pending: 0, settled: 0, held: 0 };
  for (const event of events) counts[event.state]++;
  const reasons = [];
  const notices = [];
  // 结算以唯一共同事件为准：车道缺帧在 lanes 中可核，不单独阻塞事件结算
  if (events.some(event => event.state === 'disputed')) reasons.push('value-dispute');
  if (events.some(event => event.state === 'pending' || event.state === 'held')) reasons.push('awaiting-corroboration');
  // 迟补取代旧裁定是正常事实更新：不阻塞结算，仅提示值班员存在被取代的历史判断
  if (events.some(event => event.stale)) notices.push('decision-superseded');
  const usableEvents = events.filter(event => event.usable);
  return {
    format: 1, scope: { project: cut.project, plot: cut.plot, starts: cut.starts, ends: cut.ends,
      singleLane: cut.singleLane === true },
    state: reasons.length ? 'incomplete' : 'complete',
    expected: cut.expected, total: events.length, usableCount: usableEvents.length, counts, reasons, notices,
    lanes, events,
  };
}

export function digestProjection(summary) {
  return digest(summary);
}
