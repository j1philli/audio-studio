import {test, expect} from 'bun:test';
import {readAssistantDraft, saveAssistantDraft} from '../assistant-inbox';
test('assistant requests survive reopening per episode and older saves cannot overwrite newer text', async () => {
  const files = new Map<string, Uint8Array>(),
    storage = {
      fs: {
        readFile: async (path: string) => {
          const value = files.get(path);
          if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return value.buffer as ArrayBuffer;
        },
        atomicWriteFile: async (path: string, body: Uint8Array) => {
          files.set(path, body);
        },
        flock: async () => ({unlock: async () => {}}),
      },
    };
  expect((await readAssistantDraft(storage, 'a')).text).toBe('');
  await saveAssistantDraft(storage, 'a', 'Give Maya more room.', 1);
  await saveAssistantDraft(storage, 'b', 'Keep Eli louder.', 1);
  await saveAssistantDraft(storage, 'a', 'Give Maya more headroom.', 2);
  await expect(saveAssistantDraft(storage, 'a', 'An old keystroke', 1)).rejects.toThrow('newer text');
  expect((await readAssistantDraft(storage, 'a')).text).toBe('Give Maya more headroom.');
  expect((await readAssistantDraft(storage, 'b')).text).toBe('Keep Eli louder.');
  await saveAssistantDraft(storage, 'a', 'Give Maya more headroom.', 2);
});
