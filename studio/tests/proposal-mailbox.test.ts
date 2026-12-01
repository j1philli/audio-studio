import {test, expect} from 'bun:test';
import {makeProject, openDocument, currentProject, commit, editGain, stepHistory} from '../model';
import {projectIdentity, proposalAudition} from '../proposals';
import {
  mergeProposal,
  localDecision,
  decisionEntry,
  mailboxView,
  readMailbox,
  changeMailbox,
  type Mailbox,
} from '../proposal-mailbox';
const proposal = (p = makeProject()) => ({
  id: crypto.randomUUID(),
  source: p.src,
  revision: p.revision,
  base: projectIdentity(p),
  label: 'Quieter welcome',
  explanation: 'Keep the words, reduce the level.',
  operations: [{kind: 'gain' as const, clip: '1', gain: 0.4}],
});
const box = (source: string): Mailbox => ({version: 1, source, entries: []});
test('offline proposal decision replays the original receipt without changing newer edits or restored history', () => {
  let doc = openDocument(),
    p = proposal(currentProject(doc)),
    mail = mergeProposal(box(p.source), {proposal: p, status: 'pending'}, 'https://original.test');
  const accepted = localDecision(doc, mail.entries[0], 'accepted', 'client-a');
  doc = accepted.document;
  expect(currentProject(doc).segments[0].gain).toBe(0.4);
  expect(doc.states).toHaveLength(2);
  // Simulate loss between atomic document publication and mailbox publication.
  expect(mailboxView(doc, mail).items[0].ackPending).toBe(true);
  doc = commit(doc, editGain(currentProject(doc), '2', 0.6), 'Manual edit after acceptance');
  doc = stepHistory(doc, 'undo');
  const again = localDecision(doc, mail.entries[0], 'accepted', 'client-a');
  expect(again.document).toBe(doc);
  expect(again.decision).toEqual(accepted.decision);
  mail = decisionEntry(mail, p.id, again.decision);
  expect(mailboxView(doc, mail).items[0].status).toBe('accepted');
  expect(() => localDecision(doc, mail.entries[0], 'rejected', 'client-a')).toThrow('different local decision');
  expect(() =>
    mergeProposal(
      mail,
      {proposal: {...p, label: 'Rewritten server intent'}, status: 'pending'},
      'https://original.test',
    ),
  ).toThrow('changed a retained proposal');
  expect(() => mergeProposal(mail, {proposal: p, status: 'pending'}, 'https://other.test')).toThrow();
});
test('stale proposals can be compared against retained base but cannot be accepted after manual changes', () => {
  let doc = openDocument(),
    p = proposal(currentProject(doc)),
    mail = mergeProposal(box(p.source), {proposal: p, status: 'pending'}, 'https://service.test');
  doc = commit(doc, editGain(currentProject(doc), '2', 0.6), 'Different edit');
  expect(mailboxView(doc, mail).items[0].stale).toBe(true);
  expect(() => localDecision(doc, mail.entries[0], 'accepted', 'client')).toThrow('different episode state');
  const a = proposalAudition(doc, p, true),
    b = proposalAudition(doc, p, false);
  expect(a.windowStart).toBe(b.windowStart);
  expect(a.plan.duration).toBe(b.plan.duration);
  expect(a.plan.clips.find(c => c.id === '1')?.gain).toBe(1);
  expect(b.plan.clips.find(c => c.id === '1')?.gain).toBe(0.4);
  expect(currentProject(doc).segments[0].gain).toBe(1);
  const rejected = localDecision(doc, mail.entries[0], 'rejected', 'client');
  expect(rejected.document).toBe(doc);
  expect(rejected.decision.revision).toBeNull();
});
test('mailbox validates its source and survives disk reopen with an unsent rejection', async () => {
  const files = new Map<string, Uint8Array>();
  const storage = {
    fs: {
      readFile: async (path: string) => {
        const b = files.get(path);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
      },
      atomicWriteFile: async (path: string, b: Uint8Array) => {
        files.set(path, b.slice());
      },
      flock: async () => ({unlock: async () => {}}),
    },
  };
  const doc = openDocument(),
    p = proposal(currentProject(doc));
  expect((await readMailbox(storage, p.source)).entries).toHaveLength(0);
  let mail = await changeMailbox(storage, p.source, m =>
    mergeProposal(m, {proposal: p, status: 'pending'}, 'https://service.test'),
  );
  const rejected = localDecision(doc, mail.entries[0], 'rejected', 'client');
  await changeMailbox(storage, p.source, m => decisionEntry(m, p.id, rejected.decision));
  mail = await readMailbox(storage, p.source);
  expect(mailboxView(doc, mail).items[0].ackPending).toBe(true);
  expect(() =>
    mergeProposal(mail, {proposal: {...p, source: 'another-episode'}, status: 'pending'}, 'https://service.test'),
  ).toThrow('another episode');
});

test('a revoked or replaced grant cannot apply from an already captured automatic request', () => {
  const doc = openDocument(),
    p = proposal(currentProject(doc)),
    grant = {
      grantId: crypto.randomUUID(),
      policyRevision: 1,
      kind: 'structural-level-v1' as const,
      proposalId: p.id,
      base: p.base,
    },
    automatic = {grantId: grant.grantId, policyRevision: grant.policyRevision, kind: grant.kind};
  const mail = mergeProposal(
    box(p.source),
    {proposal: p, status: 'authorized', authorization: grant},
    'https://service.test',
  );
  expect(() =>
    localDecision(
      doc,
      {...mail.entries[0], authorization: undefined, remote: 'pending'},
      'accepted',
      'client',
      automatic,
    ),
  ).toThrow('authorization changed');
  expect(() =>
    localDecision(
      doc,
      {...mail.entries[0], authorization: {...grant, grantId: crypto.randomUUID()}},
      'accepted',
      'client',
      automatic,
    ),
  ).toThrow('authorization changed');
  expect(() => localDecision(doc, {...mail.entries[0], remote: 'rejected'}, 'accepted', 'client')).toThrow(
    'service decision',
  );
  const accepted = localDecision(doc, mail.entries[0], 'accepted', 'client', automatic);
  expect(
    localDecision(
      accepted.document,
      {...mail.entries[0], remote: 'accepted', authorization: undefined},
      'accepted',
      'client',
      automatic,
    ).document,
  ).toBe(accepted.document);
});
