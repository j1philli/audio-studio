import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync, copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {makeProject, openDocument, currentProject} from '../studio/model';
import {contextProject, acceptProposal, projectIdentity, proposalPlan, approvalDecision} from '../studio/proposals';
import {processMedia} from './media';
test('automatic rules are owner-controlled, off by default, and confidence comes from narrow verified structural checks', async () => {
  const dir = mkdtempSync(tmpdir() + '/approval-'),
    app = createService({dir, token: 'owner-test'});
  try {
    const show = app.production.saveShow({
        name: 'Signal & Sound',
        cast: [{name: 'Maya', voiceId: 'test', personality: 'Warm'}],
      }),
      ep = app.production.prepare({requestKey: 'script', showId: show.id, title: 'Episode', script: 'Maya: Welcome.'}),
      job = app.store.enqueue({text: 'Provided script.'}, 'fixture-recording', 10000);
    const metadata = await processMedia(
      'studio/assets/trial.wav',
      dir + '/' + job.id + '.wav',
      'tools/audio_metadata.py',
    );
    app.store.update(job.id, 'succeeded', {result: {project: metadata}});
    const p = makeProject(),
      project = {
        ...p,
        src: 'episode:' + ep.id,
        assets: p.assets.map(a => ({...a, src: 'app:/data/' + job.id + '.wav', duration: metadata.duration})),
      };
    const context = app.agents.saveContext({
        episode: ep.id,
        client: 'native',
        requestKey: 'base',
        project: contextProject(project),
      }),
      entry = app.agents.propose({
        context: context.id,
        requestKey: 'quieter',
        label: 'Slightly quieter',
        explanation: 'Keep every word.',
        operations: [{kind: 'gain', clip: '1', gain: 0.75}],
      }),
      evidence = app.approval.assess(entry.id);
    expect(evidence.passed).toBe(true);
    expect(evidence.kind).toBe('structural-level-v1');
    expect(app.approval.policy(ep.id).policy.enabled).toBe(false);
    expect(
      approvalDecision(proposalPlan(project, entry.proposal), app.approval.policy(ep.id).policy, evidence).automatic,
    ).toBe(false);
    const policy = {...app.approval.policy(ep.id).policy, enabled: true};
    app.approval.update(ep.id, {expectedRevision: 0, policy});
    expect(() => app.approval.update(ep.id, {expectedRevision: 0, policy})).toThrow('another device');
    expect(() => app.approval.grant(entry.id, {policyRevision: 0})).toThrow('Current owner');
    const grant = app.approval.grant(entry.id, {policyRevision: 1});
    expect(app.approval.grant(entry.id, {policyRevision: 1}).grantId).toBe(grant.grantId);
    expect(app.agents.proposal(entry.id).status).toBe('authorized');
    const auto = {grantId: grant.grantId, policyRevision: 1, kind: 'structural-level-v1' as const};
    const state = currentProject(acceptProposal(openDocument(project), entry.proposal, auto).document),
      decision = {
        proposal: entry.id,
        requestKey: 'auto-ack',
        choice: 'accepted',
        revision: state.revision,
        result: projectIdentity(state),
        autoApproval: auto,
      };
    expect(app.agents.decide(decision).status).toBe('accepted');
    expect(
      app.agents.activity(ep.id).events.find(e => e.kind === 'proposal_accepted')?.data.autoApproval.policyRevision,
    ).toBe(1);
    expect(app.agents.decide(decision).status).toBe('accepted'); // Lost reply still reconciles its prior authorized result.
    const veto = app.agents.propose({
        context: context.id,
        requestKey: 'owner-veto',
        label: 'Unused approval',
        explanation: '',
        operations: [{kind: 'gain', clip: '1', gain: 0.7}],
      }),
      vetoGrant = app.approval.grant(veto.id, {policyRevision: 1});
    expect(
      app.agents.decide({proposal: veto.id, requestKey: 'decline', choice: 'rejected', revision: null, result: null})
        .status,
    ).toBe('rejected');
    expect(app.approval.authorization(veto.id)).toBeNull();
    expect(() => app.approval.authorize(veto.id, vetoGrant)).toThrow('retained');
    const unused = app.agents.propose({
        context: context.id,
        requestKey: 'disabled-grant',
        label: 'Another unused edit',
        explanation: '',
        operations: [{kind: 'gain', clip: '1', gain: 0.8}],
      }),
      unusedGrant = app.approval.grant(unused.id, {policyRevision: 1});
    app.approval.update(ep.id, {expectedRevision: 1, policy: {...policy, enabled: false}});
    expect(app.agents.proposal(unused.id).status).toBe('pending');
    expect(app.approval.authorization(unused.id)).toBeNull();
    expect(() => app.approval.authorize(unused.id, unusedGrant)).toThrow('retained');
    expect(app.agents.decide(decision).status).toBe('accepted');
    expect(app.agents.activity(ep.id).events.filter(e => e.kind === 'authorization_revoked')).toHaveLength(2);
    const unsafe = app.agents.propose({
      context: context.id,
      requestKey: 'silent',
      label: 'Mute all words',
      explanation: '',
      operations: [{kind: 'gain', clip: '1', gain: 0}],
    });
    expect(app.approval.assess(unsafe.id).passed).toBe(false);
    const quieter = {...project, segments: project.segments.map(c => (c.id === '1' ? {...c, gain: 0.5} : c))},
      increaseBase = app.agents.saveContext({
        episode: ep.id,
        client: 'native',
        requestKey: 'half-volume',
        project: contextProject(quieter),
      }),
      increase = app.agents.propose({
        context: increaseBase.id,
        requestKey: 'increase',
        label: 'Increase level',
        explanation: '',
        operations: [{kind: 'gain', clip: '1', gain: 0.75}],
      });
    expect(app.approval.assess(increase.id).passed).toBe(false);
    const overlap = {
        ...project,
        segments: project.segments.map(c =>
          c.id === '2' ? {...c, start: 4, end: 4 + c.sourceEnd - c.sourceStart} : c,
        ),
      },
      overlapBase = app.agents.saveContext({
        episode: ep.id,
        client: 'native',
        requestKey: 'overlap',
        project: contextProject(overlap),
      }),
      overlapEdit = app.agents.propose({
        context: overlapBase.id,
        requestKey: 'overlap-edit',
        label: 'Quieter overlap',
        explanation: '',
        operations: [{kind: 'gain', clip: '1', gain: 0.75}],
      });
    expect(app.approval.assess(overlapEdit.id).passed).toBe(false);
    const timing = app.agents.propose({
      context: context.id,
      requestKey: 'timing',
      label: 'Move welcome',
      explanation: '',
      operations: [{kind: 'timing', clip: '1', start: 0.1, sourceStart: 0, sourceEnd: project.segments[0].sourceEnd}],
    });
    expect(app.approval.assess(timing.id).passed).toBe(false);
  } finally {
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
