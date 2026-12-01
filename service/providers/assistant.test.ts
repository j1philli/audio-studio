import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {Agents} from '../agents';
import {makeProject} from '../../studio/model';
import {contextProject} from '../../studio/proposals';
import {runAssistant, quoteAssistant} from './assistant';
import type {HTTPTransport} from './http-result';
import {TaskJournal, type TaskIntent} from './journal';
import {TaskCoordinator} from './coordinator';
import {TaskWorker} from './worker';
import {WorkerLease} from './lease';
const episode = '11111111-1111-4111-8111-111111111111';
function setup() {
  const db = new Database(':memory:'),
    agents = new Agents(db, id => {
      if (id !== episode) throw new Error('Unknown episode');
    }),
    p = {...makeProject(), src: 'episode:' + episode},
    context = agents.saveContext({episode, client: 'native', requestKey: 'base', project: contextProject(p)});
  const intent: TaskIntent = {
    provider: 'openai',
    operation: 'assistant',
    requestKey: 'quieter',
    source: {episode, revision: p.revision, clips: ['1']},
    input: {context: context.id, prompt: 'Reduce the welcome volume.'},
  };
  return {db, agents, p, intent};
}
const response = (operations: unknown[]) => ({
  id: 'resp_one',
  status: 'completed',
  usage: {output_tokens: 25},
  output: [
    {
      type: 'message',
      content: [
        {
          type: 'output_text',
          text: JSON.stringify({label: 'Quieter welcome', message: 'Keep the delivery and reduce volume.', operations}),
        },
      ],
    },
  ],
});
test('a background Responses task creates one pending proposal with retained provider identity and no applied audio', async () => {
  const {db, agents, p, intent} = setup();
  try {
    const journal = new TaskJournal(db),
      coordinator = new TaskCoordinator(journal, [{provider: 'openai', quote: i => quoteAssistant(agents, i)}]);
    expect(() => coordinator.queue(intent)).toThrow('disabled');
    journal.setLimit('openai', 1000000);
    const task = coordinator.queue(intent);
    let calls = 0;
    const transport: HTTPTransport = async (_url, options) => {
      calls++;
      const body = JSON.parse(String(options?.body));
      expect(body.model).toBe('gpt-6.2-sol');
      expect(body.store).toBe(false);
      return Response.json(response([{kind: 'gain', clip: '1', gain: 0.4}]), {headers: {'x-request-id': 'http-one'}});
    };
    const worker = new TaskWorker(journal, new WorkerLease(db, () => 100), [
      {
        provider: 'openai',
        run: (i, checkpoint, task) => runAssistant(agents, i, 'dummy-test-key', task.id, checkpoint, transport),
      },
    ]);
    worker.start('headless');
    await worker.tick();
    await worker.tick();
    const saved = journal.get(task.id)!;
    expect(saved.status).toBe('completed');
    expect(calls).toBe(1);
    const result = JSON.parse(saved.result!);
    expect(result.proposalId).toBeTruthy();
    expect(agents.proposal(result.proposalId).status).toBe('pending');
    expect(p.segments[0].gain).toBe(1);
    expect(journal.used('openai')).toBe(task.reserved);
    expect(saved.receipt).toContain('resp_one');
    await worker.stop();
  } finally {
    db.close();
  }
});
test('assistant refusal, incomplete output and lost replies never fabricate an accepted edit or resubmit', async () => {
  const {db, agents, intent} = setup();
  try {
    const checkpoint: unknown[] = [];
    let calls = 0;
    const transport: HTTPTransport = async () => {
      calls++;
      return Response.json({id: 'incomplete', status: 'incomplete', output: []});
    };
    const outcome = await runAssistant(
      agents,
      intent,
      'dummy-test-key',
      crypto.randomUUID(),
      v => {
        checkpoint.push(v);
      },
      transport,
    );
    expect(outcome.kind).toBe('uncertain');
    expect(calls).toBe(1);
    expect(agents.proposals(episode).items).toHaveLength(0);
    expect(checkpoint).toHaveLength(1);
    const rejected = await runAssistant(
      agents,
      intent,
      'dummy-test-key',
      crypto.randomUUID(),
      () => {},
      async () => Response.json({error: {message: 'Not permitted'}}, {status: 401}),
    );
    expect(rejected.kind).toBe('rejected');
    const gateway = await runAssistant(
      agents,
      intent,
      'dummy-test-key',
      crypto.randomUUID(),
      () => {},
      async () => Response.json({error: 'Timeout'}, {status: 504}),
    );
    expect(gateway.kind).toBe('uncertain');
    expect(() => quoteAssistant(agents, {...intent, source: {...intent.source, revision: 4}})).toThrow(
      'shared episode state',
    );
  } finally {
    db.close();
  }
});
test('completed refusal, no-op and invalid plans are visible completed replies, not uncertain submissions', async () => {
  const {db, agents, intent} = setup();
  try {
    const cases = [
      {body: response([{kind: 'gain', clip: '1', gain: 1}]), classification: 'no-change'},
      {body: response([{kind: 'gain', clip: 'missing', gain: 0.4}]), classification: 'invalid-plan'},
      {
        body: {
          id: 'refusal',
          status: 'completed',
          output: [{type: 'message', content: [{type: 'refusal', refusal: 'Please clarify.'}]}],
        },
        classification: 'refused',
      },
    ];
    for (const c of cases) {
      const outcome = await runAssistant(
        agents,
        intent,
        'dummy-only',
        crypto.randomUUID(),
        () => {},
        async () => Response.json(c.body),
      );
      expect(outcome.kind).toBe('completed');
      if (outcome.kind !== 'completed' || !('type' in outcome.artifact) || outcome.artifact.type !== 'assistant')
        throw new Error('Missing reply');
      expect(outcome.artifact.classification).toBe(c.classification);
      expect(outcome.artifact.message).toContain('No edit was applied');
      expect(outcome.artifact.proposalId).toBeNull();
    }
    expect(agents.proposals(episode).items).toHaveLength(0);
    expect(() =>
      agents.propose({
        context: intent.input.context,
        requestKey: 'assistant-task:' + crypto.randomUUID(),
        label: 'Claim a private key',
        explanation: '',
        operations: [{kind: 'gain', clip: '1', gain: 0.4}],
      }),
    ).toThrow('reserved');
  } finally {
    db.close();
  }
});
