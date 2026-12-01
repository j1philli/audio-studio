import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {TaskJournal} from './journal';
import {TaskCoordinator} from './coordinator';
const request = {
  provider: 'openai',
  operation: 'synthesis',
  requestKey: 'coordinator',
  source: {episode: '11111111-1111-4111-8111-111111111111', revision: 1, clips: ['1']},
  input: {text: 'Hello'},
};
test('agent intent cannot choose a price and exact replay works after adapter removal or a disabled budget', () => {
  const db = new Database(':memory:');
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('openai', 100);
    let quotes = 0;
    const c = new TaskCoordinator(journal, [
      {
        provider: 'openai',
        quote: () => {
          quotes++;
          return 75;
        },
      },
    ]);
    expect(() => c.queue({...request, reservation: 1})).toThrow();
    const first = c.queue(request);
    expect(first.reserved).toBe(75);
    expect(journal.used('openai')).toBe(75);
    journal.setLimit('openai', 0);
    const disconnected = new TaskCoordinator(journal, []);
    expect(disconnected.queue(request).id).toBe(first.id);
    expect(quotes).toBe(1);
    expect(() => disconnected.queue({...request, input: {text: 'Changed'}})).toThrow('different immutable input');
    expect(() => disconnected.queue({...request, requestKey: 'new'})).toThrow('no configured adapter');
  } finally {
    db.close();
  }
});
test('invalid trusted quotes and failed validation leave no reservation or task', () => {
  const db = new Database(':memory:');
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('openai', 100);
    for (const quote of [0, -1, NaN, Infinity, 1.5]) {
      const c = new TaskCoordinator(journal, [{provider: 'openai', quote: () => quote}]);
      expect(() => c.queue(request)).toThrow();
      expect(journal.used('openai')).toBe(0);
    }
    const c = new TaskCoordinator(journal, [
      {
        provider: 'openai',
        quote: intent => {
          expect(Object.isFrozen(intent.input)).toBe(true);
          throw new Error('Unsupported provider controls');
        },
      },
    ]);
    expect(() => c.queue(request)).toThrow('Unsupported');
    expect(journal.find('openai', 'coordinator')).toBeNull();
  } finally {
    db.close();
  }
});
