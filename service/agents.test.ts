import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {Agents, contextProject} from './agents';
import {makeProject, openDocument, currentProject, commit, editGain} from '../studio/model';
import {acceptProposal, projectIdentity} from '../studio/proposals';
const episode = '11111111-1111-4111-8111-111111111111';
function setup() {
  const db = new Database(':memory:'),
    agents = new Agents(
      db,
      id => {
        if (id !== episode) throw new Error('Unknown episode');
      },
      () => 100,
    );
  const p = {...makeProject(), src: 'episode:' + episode};
  return {db, agents, p};
}
test('immutable episode contexts and agent proposals replay without duplicate work or silent source changes', () => {
  const {db, agents, p} = setup();
  try {
    const value = {episode, client: 'iphone', requestKey: 'context-1', project: contextProject(p)},
      context = agents.saveContext(value);
    expect(agents.saveContext(value).id).toBe(context.id);
    expect(context.identity).toBe(projectIdentity(p));
    expect(() => agents.saveContext({...value, project: contextProject(editGain(p, '1', 0.5))})).toThrow(
      'different edits',
    );
    const request = {
      context: context.id,
      requestKey: 'fix-1',
      label: 'Quieter welcome',
      explanation: 'Lower the welcome without changing the next speaker.',
      operations: [{kind: 'gain', clip: '1', gain: 0.5}],
    };
    const proposal = agents.propose(request);
    expect(agents.propose(request).id).toBe(proposal.id);
    expect(proposal.status).toBe('pending');
    expect(p.segments[0].gain).toBe(1);
    expect(() => agents.propose({...request, operations: [{kind: 'remove', clip: 'unknown'}]})).toThrow(
      'different changes',
    );
    expect(() =>
      agents.propose({...request, requestKey: 'bad', operations: [{kind: 'remove', clip: 'unknown'}]}),
    ).toThrow();
    expect(agents.proposals(episode).items.length).toBe(1);
    const accepted = acceptProposal(openDocument(p), proposal.proposal),
      state = currentProject(accepted.document),
      decision = {
        proposal: proposal.id,
        requestKey: 'ack-1',
        choice: 'accepted',
        revision: state.revision,
        result: projectIdentity(state),
      };
    expect(agents.decide(decision).status).toBe('accepted');
    expect(agents.decide(decision).status).toBe('accepted');
    expect(agents.decide({...decision, requestKey: 'another-device-same-receipt'}).status).toBe('accepted');
    expect(() => agents.decide({...decision, choice: 'rejected', revision: null, result: null})).toThrow(
      'different decision',
    );
  } finally {
    db.close();
  }
});
test('stale native edits and forged acceptance cannot mark a proposal applied', () => {
  const {db, agents, p} = setup();
  try {
    const context = agents.saveContext({episode, client: 'mac', requestKey: 'context', project: contextProject(p)}),
      proposal = agents.propose({
        context: context.id,
        requestKey: 'fix',
        label: 'Quieter',
        explanation: '',
        operations: [{kind: 'gain', clip: '1', gain: 0.5}],
      });
    const changed = commit(openDocument(p), editGain(p, '2', 0.8), 'Local edit');
    expect(() => acceptProposal(changed, proposal.proposal)).toThrow('different episode state');
    expect(() =>
      agents.decide({
        proposal: proposal.id,
        requestKey: 'false-ack',
        choice: 'accepted',
        revision: 1,
        result: '0'.repeat(64),
      }),
    ).toThrow('does not match');
    expect(agents.proposal(proposal.id).status).toBe('pending');
    expect(
      agents.decide({proposal: proposal.id, requestKey: 'reject', choice: 'rejected', revision: null, result: null})
        .status,
    ).toBe('rejected');
  } finally {
    db.close();
  }
});
test('bad ranges, foreign episodes and no-op proposals leave the activity and timeline intact', () => {
  const {db, agents, p} = setup();
  try {
    expect(() =>
      agents.saveContext({episode, client: 'mac', requestKey: 'foreign', project: contextProject(makeProject())}),
    ).toThrow('another source');
    const broken = {...p, segments: p.segments.map(c => ({...c, sourceEnd: 1000}))};
    expect(() =>
      agents.saveContext({episode, client: 'mac', requestKey: 'bad', project: contextProject(broken)}),
    ).toThrow('invalid recording range');
    const context = agents.saveContext({episode, client: 'mac', requestKey: 'context', project: contextProject(p)});
    expect(() =>
      agents.propose({
        context: context.id,
        requestKey: 'no-change',
        label: 'No change',
        explanation: '',
        operations: [{kind: 'gain', clip: '1', gain: 1}],
      }),
    ).toThrow('no change');
    expect(agents.proposals(episode).items).toEqual([]);
    const page = agents.activity(episode, 0, 1);
    expect(page.events.length).toBe(1);
    expect(page.hasMore).toBe(false);
  } finally {
    db.close();
  }
});
