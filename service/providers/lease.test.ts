import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {TaskJournal} from './journal';
import {WorkerLease} from './lease';
const request = {
  provider: 'openai',
  operation: 'synthesis',
  requestKey: 'once',
  source: {episode: '11111111-1111-4111-8111-111111111111', revision: 0, clips: ['1']},
  input: {text: 'Hello'},
  reservation: 20,
};
test('exclusive ownership fences stale worker claims and preserves an uncertain paid attempt', () => {
  const db = new Database(':memory:');
  let now = 100;
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('openai', 100);
    const task = journal.queue(request);
    const locks = new WorkerLease(db, () => now, 1000),
      first = locks.acquire('first')!;
    expect(locks.acquire('second')).toBeNull();
    expect(locks.guarded(first, () => journal.claim(task.id))?.status).toBe('submitting');
    now = 1100;
    expect(() => locks.renew(first)).toThrow('expired');
    const second = locks.acquire('second')!;
    expect(second.generation).toBe(first.generation + 1);
    expect(() => locks.guarded(first, () => journal.receipt(task.id, {late: true}))).toThrow('expired');
    expect(locks.guarded(second, () => journal.recoverInFlight())).toBe(1);
    expect(locks.guarded(second, () => journal.claim(task.id))).toBeNull();
    expect(journal.get(task.id)?.status).toBe('needs_review');
    expect(journal.used('openai')).toBe(20);
    locks.renew(second);
    locks.release(second);
    expect(locks.acquire('third')?.generation).toBe(second.generation + 1);
  } finally {
    db.close();
  }
});
test('an expired owner cannot release a newer generation even if the owner string repeats', () => {
  const db = new Database(':memory:');
  let now = 0;
  try {
    const locks = new WorkerLease(db, () => now, 100),
      first = locks.acquire('worker')!;
    now = 100;
    const next = locks.acquire('worker')!;
    expect(next.generation).toBe(2);
    expect(() => locks.release(first)).toThrow('expired');
    expect(locks.acquire('other')).toBeNull();
  } finally {
    db.close();
  }
});
test('a backwards wall-clock correction cannot retain an abandoned future lease indefinitely', () => {
  const db = new Database(':memory:');
  let now = 10000;
  try {
    const locks = new WorkerLease(db, () => now, 1000),
      old = locks.acquire('old')!;
    now = 1000;
    expect(() => locks.guarded(old, () => true)).toThrow('expired');
    const next = locks.acquire('next')!;
    expect(next.generation).toBe(old.generation + 1);
    expect(() => locks.release(old)).toThrow('expired');
    expect(locks.guarded(next, () => true)).toBe(true);
  } finally {
    db.close();
  }
});
