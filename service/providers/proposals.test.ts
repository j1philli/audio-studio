import {expect, test} from 'bun:test';
import {makeProject, openDocument, currentProject, commit, editGain, stepHistory} from '../../studio/model';
import {
  projectIdentity,
  proposalPlan,
  acceptProposal,
  approvalDecision,
  proposalAudition,
} from '../../studio/proposals';
import {packDocument, unpackDocument, prepareEditingSave} from '../../studio/document-codec';
const project = () => makeProject();
function proposal(p = project()) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    source: p.src,
    revision: p.revision,
    base: projectIdentity(p),
    label: 'Settle the welcome',
    explanation: 'Quieter and shorter.',
    operations: [{kind: 'gain', clip: '1', gain: 0.7}],
  };
}
test('proposals preserve a source-qualified before/after and create one undoable state', () => {
  const p = project(),
    value = proposal(p),
    doc = openDocument(p),
    plan = proposalPlan(p, value);
  expect(plan.before.segments[0].gain).toBe(1);
  expect(plan.after.segments[0].gain).toBe(0.7);
  const accepted = acceptProposal(doc, value).document;
  expect(accepted.states.length).toBe(2);
  expect(accepted.states[1].parent).toBe(0);
  expect(currentProject(stepHistory(accepted, 'undo')).segments[0].gain).toBe(1);
  const changed = commit(doc, editGain(p, '2', 0.5), 'Manual edit');
  expect(() => acceptProposal(changed, value)).toThrow('different episode state');
  expect(() => proposalPlan({...p, segments: p.segments.map(c => ({...c, gain: 0.4}))}, value)).toThrow(
    'different episode state',
  );
  expect(() => proposalPlan({...p, src: 'episode:other'}, value)).toThrow('different episode state');
});
test('an invalid later operation cannot partially apply the earlier operation', () => {
  const p = project(),
    value = proposal(p);
  expect(() =>
    proposalPlan(p, {...value, operations: [...value.operations, {kind: 'remove', clip: 'missing'}]}),
  ).toThrow();
  expect(p.segments[0].gain).toBe(1);
  expect(p.revision).toBe(0);
});
test('auto approval requires matching trusted evidence and all user limits', () => {
  const value = proposal(),
    plan = proposalPlan(project(), value),
    policy = {enabled: true, minimumConfidence: 0.95, maxChangedClips: 1, maxAffectedSeconds: 10, allowRemoval: false};
  const evidence = {
    proposalId: value.id,
    base: value.base,
    confidence: 0.98,
    passed: true,
    checks: ['source matches', 'audio comparison'],
  };
  expect(approvalDecision(plan, policy).automatic).toBe(false);
  expect(approvalDecision(plan, policy, evidence).automatic).toBe(true);
  expect(approvalDecision(plan, {...policy, enabled: false}, evidence).automatic).toBe(false);
  expect(approvalDecision(plan, policy, {...evidence, base: 'old'}).automatic).toBe(false);
  expect(approvalDecision(plan, policy, {...evidence, confidence: NaN}).automatic).toBe(false);
  expect(approvalDecision(plan, {...policy, maxAffectedSeconds: 0.1}, evidence).automatic).toBe(false);
  const removed = proposalPlan(project(), {...value, operations: [{kind: 'remove', clip: '1'}]});
  expect(approvalDecision(removed, policy, evidence).automatic).toBe(false);
});

test('acceptance replays after a lost reply without changing a newer edit or restored branch', () => {
  const p = project(),
    value = proposal(p),
    first = acceptProposal(openDocument(p), value);
  const later = commit(first.document, editGain(currentProject(first.document), '2', 0.3), 'Later manual edit');
  const replay = acceptProposal(later, value);
  expect(replay.replayed).toBe(true);
  expect(replay.acceptedRevision).toBe(1);
  expect(replay.document).toBe(later);
  const restored = stepHistory(later, 'undo'),
    again = acceptProposal(restored, value);
  expect(again.document).toBe(restored);
  expect(() => acceptProposal(later, {...value, operations: [{kind: 'gain', clip: '1', gain: 0.9}]})).toThrow(
    'different changes',
  );
});

test('proposal receipt survives compact archive publication and later saves', async () => {
  const value = proposal(),
    accepted = acceptProposal(openDocument(project()), value),
    cold = unpackDocument(packDocument(accepted.document));
  expect(acceptProposal(cold, value).replayed).toBe(true);
  const saved = await prepareEditingSave(cold),
    later = commit(saved.document, editGain(currentProject(saved.document), '2', 0.4), 'Manual after receipt');
  const resaved = await prepareEditingSave(later);
  expect(acceptProposal(resaved.document, value).replayed).toBe(true);
  expect(currentProject(resaved.document).segments[1].gain).toBe(0.4);
});

test('acceptance receipts stay compact and newly added snapshot metadata survives incremental reuse', async () => {
  const value = proposal(),
    accepted = acceptProposal(openDocument(project()), value);
  expect(JSON.stringify(accepted.document.states[1].agentProposal).length).toBeLessThan(200);
  const first = await prepareEditingSave(openDocument(project())),
    original = first.document.states[0],
    metadata = {id: value.id, digest: 'a'.repeat(64)};
  const second = await prepareEditingSave({...first.document, states: [{...original, agentProposal: metadata}]});
  expect(second.document.states[0].agentProposal).toEqual(metadata);
  const tampered = packDocument(accepted.document);
  tampered.states[1].agentProposal!.digest = 'not-a-digest';
  expect(() => unpackDocument(tampered)).toThrow('incomplete');
});

test('every distant proposal change can be compared in a matching local audio window', () => {
  const initial = project(),
    p = {
      ...initial,
      duration: 90,
      segments: initial.segments.map((c, i) => ({...c, start: c.start + (i ? 60 : 0), end: c.end + (i ? 60 : 0)})),
    },
    value = {
      ...proposal(p),
      operations: [
        {kind: 'gain', clip: '1', gain: 0.7},
        {kind: 'gain', clip: '2', gain: 0.5},
      ],
    },
    doc = openDocument(p);
  const a = proposalAudition(doc, value, true, '2'),
    b = proposalAudition(doc, value, false, '2');
  expect(a.windowStart).toBeGreaterThan(50);
  expect(a.windowStart).toBe(b.windowStart);
  expect(a.plan.duration).toBe(b.plan.duration);
  expect(b.focusIds).toEqual(['2']);
  expect(b.plan.clips.length).toBeGreaterThan(0);
  expect(() => proposalAudition(doc, value, true, 'missing')).toThrow('changed by');
});

test('whole-version proposal A/B reaches distant source, destination and every long-passage tail', () => {
  const original = project(),
    p = {
      ...original,
      assets: original.assets.map(a => ({...a, duration: 300})),
      duration: 240,
      segments: [{...original.segments[0], start: 120, end: 180, sourceStart: 0, sourceEnd: 60}],
    };
  for (const start of [0, 220]) {
    const value = {...proposal(p), operations: [{kind: 'timing', clip: '1', start, sourceStart: 0, sourceEnd: 60}]},
      doc = openDocument(p),
      a = proposalAudition(doc, value, true, '', true),
      b = proposalAudition(doc, value, false, '', true);
    expect(a.windowStart).toBe(0);
    expect(a.plan.duration).toBe(b.plan.duration);
    expect(b.plan.duration).toBeGreaterThanOrEqual(start + 60);
    expect(a.plan.clips[0].start).toBe(120);
    expect(b.plan.clips[0].start).toBe(start);
    expect(b.plan.clips[0].sourceEnd - b.plan.clips[0].sourceStart).toBe(60);
  }
});
