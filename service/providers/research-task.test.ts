import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {Agents} from '../agents';
import {makeProject} from '../../studio/model';
import {contextProject} from '../../studio/proposals';
import {TaskJournal, type TaskIntent} from './journal';
import {TaskCoordinator} from './coordinator';
import {TaskWorker} from './worker';
import {WorkerLease} from './lease';
import {quoteResearchTask, runResearchTask} from './pronunciation-research';
test('cited research runs once behind a real reservation and completed evidence stays a reviewable text result', async () => {
  const db = new Database(':memory:'),
    episode = crypto.randomUUID(),
    agents = new Agents(db, () => {}),
    p = {...makeProject(), src: 'episode:' + episode},
    context = agents.saveContext({episode, client: 'test', requestKey: 'base', project: contextProject(p)}),
    intent: TaskIntent = {
      provider: 'openai',
      operation: 'research',
      requestKey: 'name-once',
      source: {episode, revision: 0, clips: ['1']},
      input: {context: context.id, term: 'Maya', locale: 'en-US', meaning: 'A speaker name'},
    },
    journal = new TaskJournal(db),
    coordinator = new TaskCoordinator(journal, [{provider: 'openai', quote: i => quoteResearchTask(agents, i)}]);
  let calls = 0;
  try {
    expect(() => coordinator.queue(intent)).toThrow('disabled');
    journal.setLimit('openai', 1000000);
    const task = coordinator.queue(intent),
      worker = new TaskWorker(journal, new WorkerLease(db, () => 100), [
        {
          provider: 'openai',
          run: (i, checkpoint) =>
            runResearchTask(agents, i, 'test-only', checkpoint, async (_url, options) => {
              calls++;
              const body = JSON.parse(String(options?.body));
              expect(body.store).toBe(false);
              expect(body.max_tool_calls).toBe(2);
              return Response.json({
                id: 'research-one',
                status: 'completed',
                output: [
                  {type: 'web_search_call', action: {sources: [{url: 'https://dictionary.example/maya'}]}},
                  {
                    type: 'message',
                    content: [
                      {
                        type: 'output_text',
                        text: JSON.stringify({
                          summary: 'Two syllables in this context.',
                          alternatives: [
                            {
                              rendering: 'MY-ah',
                              notation: 'respelling',
                              note: 'Name pronunciation',
                              sources: [
                                {
                                  url: 'https://dictionary.example/maya',
                                  title: 'Name reference',
                                  summary: 'A pronunciation guide.',
                                  kind: 'dictionary',
                                },
                              ],
                            },
                          ],
                        }),
                      },
                    ],
                  },
                ],
              });
            }),
        },
      ]);
    worker.start('research');
    await worker.tick();
    await worker.tick();
    expect(calls).toBe(1);
    const saved = journal.get(task.id)!;
    expect(saved.status).toBe('completed');
    expect(JSON.parse(saved.result!).alternatives[0].sources[0].url).toBe('https://dictionary.example/maya');
    expect(journal.list(episode, undefined, true).items[0].result.type).toBe('pronunciation');
    expect(coordinator.queue(intent).id).toBe(task.id);
    await worker.stop();
  } finally {
    db.close();
  }
});
