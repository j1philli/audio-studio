import {Database} from 'bun:sqlite';
import {test, expect} from 'bun:test';
import {TaskJournal} from './journal';
const source = {episode: '11111111-1111-4111-8111-111111111111', revision: 3, clips: ['2']};
const request = {
  provider: 'openai',
  operation: 'synthesis',
  requestKey: 'example',
  source,
  input: {text: 'Hello'},
  reservation: 20,
};
test('new providers default disabled; exact replay is free and changed input is refused', () => {
  const db = new Database(':memory:');
  try {
    const j = new TaskJournal(db);
    expect(() => j.queue(request)).toThrow();
    j.setLimit('openai', 20);
    const first = j.queue(request);
    expect(j.queue({...request, input: {text: 'Hello'}}).id).toBe(first.id);
    expect(j.used('openai')).toBe(20);
    expect(() => j.queue({...request, input: {text: 'Changed'}})).toThrow();
    expect(() => j.queue({...request, input: {text: undefined}})).toThrow();
    expect(() => j.queue({...request, input: {number: Infinity}})).toThrow();
    expect(() => j.queue({...request, requestKey: 'another'})).toThrow();
  } finally {
    db.close();
  }
});
test('submission claim is single-use; restart preserves reservation and requires review', () => {
  const db = new Database(':memory:');
  try {
    const j = new TaskJournal(db);
    j.setLimit('openai', 100);
    const t = j.queue(request);
    expect(j.claim(t.id)?.status).toBe('submitting');
    expect(j.claim(t.id)).toBeNull();
    j.receipt(t.id, {responseId: 'response-1', bytes: 4});
    const resumed = new TaskJournal(db);
    expect(resumed.get(t.id)?.status).toBe('submitting');
    expect(resumed.recoverInFlight()).toBe(1);
    expect(resumed.recoverInFlight()).toBe(0);
    expect(resumed.get(t.id)?.status).toBe('needs_review');
    expect(resumed.used('openai')).toBe(20);
    expect(resumed.claim(t.id)).toBeNull();
    expect(() => resumed.cancel(t.id)).toThrow();
    expect(JSON.parse(resumed.get(t.id)!.receipt!).responseId).toBe('response-1');
    resumed.settle(t.id, 15);
    expect(resumed.used('openai')).toBe(15);
  } finally {
    db.close();
  }
});
test('only unsubmitted tasks release reservation on cancel; provider bill can exceed quote', () => {
  const db = new Database(':memory:');
  try {
    const j = new TaskJournal(db);
    j.setLimit('openai', 25);
    const a = j.queue(request);
    j.cancel(a.id);
    expect(j.used('openai')).toBe(0);
    const b = j.queue({...request, requestKey: 'new'});
    j.claim(b.id);
    expect(() => j.settle(b.id, 0)).toThrow();
    j.receipt(b.id, {verifiedCharge: 30});
    j.settle(b.id, 30);
    expect(j.used('openai')).toBe(30);
    expect(() => j.queue({...request, requestKey: 'blocked'})).toThrow();
  } finally {
    db.close();
  }
});

test('quote changes cannot replace or hide an already reserved immutable task', () => {
  const db = new Database(':memory:');
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('openai', 100);
    const first = journal.queue(request);
    const replay = journal.queue({...request, reservation: 50});
    expect(replay.id).toBe(first.id);
    expect(replay.reserved).toBe(20);
    expect(journal.used('openai')).toBe(20);
    expect(() => journal.queue({...request, source: {...source, revision: 4}, reservation: 20})).toThrow(
      'different immutable input',
    );
  } finally {
    db.close();
  }
});

test('completed artifact keeps its reservation until trusted billing reconciliation', () => {
  const db = new Database(':memory:');
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('openai', 25);
    const task = journal.queue(request);
    journal.claim(task.id);
    journal.receipt(task.id, {requestId: 'once', artifact: 'owned.wav'});
    journal.complete(task.id, {path: 'owned.wav'});
    expect(journal.get(task.id)?.status).toBe('completed');
    expect(journal.get(task.id)?.charged).toBeNull();
    expect(journal.used('openai')).toBe(20);
    journal.settle(task.id, 15);
    journal.settle(task.id, 15);
    expect(journal.used('openai')).toBe(15);
    expect(() => journal.settle(task.id, 2)).toThrow('rewritten');
  } finally {
    db.close();
  }
});
test('only definite rejection releases a submitted reservation', () => {
  const db = new Database(':memory:');
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('openai', 100);
    const a = journal.queue(request);
    journal.claim(a.id);
    journal.rejected(a.id, {status: 400});
    expect(journal.used('openai')).toBe(0);
    const b = journal.queue({...request, requestKey: 'uncertain'});
    journal.claim(b.id);
    journal.uncertain(b.id, 'Lost reply');
    expect(journal.used('openai')).toBe(20);
    expect(journal.claim(b.id)).toBeNull();
  } finally {
    db.close();
  }
});

test('known billing never turns an uncertain audio outcome into a completed artifact', () => {
  const db = new Database(':memory:');
  try {
    let now = 100;
    const journal = new TaskJournal(db, () => now);
    journal.setLimit('openai', 100);
    const task = journal.queue(request);
    journal.claim(task.id);
    journal.receipt(task.id, {requestId: 'partial', bytes: 4});
    now = 200;
    journal.uncertain(task.id, 'Partial audio');
    journal.settle(task.id, 10);
    expect(journal.get(task.id)?.status).toBe('needs_review');
    expect(journal.get(task.id)?.result).toBeNull();
    expect(journal.get(task.id)?.updated).toBe(200);
    expect(journal.used('openai')).toBe(10);
    const first = journal.activity(source.episode, 0, 2),
      second = journal.activity(source.episode, first.next, 200);
    expect(first.hasMore).toBe(true);
    expect(second.hasMore).toBe(false);
    expect(new Set([...first.events, ...second.events].map(e => e.sequence)).size).toBe(
      first.events.length + second.events.length,
    );
    expect(journal.activity('22222222-2222-4222-8222-222222222222').events).toEqual([]);
    expect(journal.list(source.episode).items[0].status).toBe('needs_review');
  } finally {
    db.close();
  }
});
