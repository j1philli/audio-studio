import {test, expect} from 'bun:test';
import {answer} from '../app';
import {workbenchHistory} from '../workbench-fixture';
import {packDocument} from '../document-codec';
import {currentProject} from '../model';
import type {Storage, Store} from '../app.contract.d.ts';
test('the native header stays below two KiB even when the editable document contains thousands of clips and hundreds of states', async () => {
  const doc = workbenchHistory(60, 450, 'split', 1500),
    body = new TextEncoder().encode(JSON.stringify(packDocument(doc))),
    storage = {
      fs: {
        readFile: async (path: string) => {
          if (path === 'app:/data/project.json') return body.slice().buffer;
          throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        },
      },
    } as unknown as Storage,
    store = {get: () => null, set: () => {}} as unknown as Store,
    view = await answer('project', [], store, storage),
    project = currentProject(doc);
  expect(view.src).toBe(project.src);
  expect(view.revision).toBe(project.revision);
  expect(view.duration).toBe(project.duration);
  expect(JSON.stringify(view).length).toBeLessThan(2048);
  expect('segments' in view).toBe(false);
  expect('assets' in view).toBe(false);
  expect('bins' in view).toBe(false);
});
