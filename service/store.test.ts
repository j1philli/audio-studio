import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from './store';
import {Worker} from './worker';
import {createService} from './server';
import {editGain, makeProject} from '../studio/model';
test('cap includes UTF-8 bytes, reservations survive reopening, request keys prevent duplicate charges', () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-`);
  const a = new Store(dir);
  try {
    // 6 UTF-8 bytes × 1 + the 16-credit margin (no dry-run quote yet).
    const job = a.enqueue({text: '你好'}, 'same', 30);
    expect(job.reserved).toBe(22);
    expect(a.enqueue({text: '你好'}, 'same', 30).id).toBe(job.id);
    expect(() => a.enqueue({text: 'different'}, 'same', 30)).toThrow('different');
    a.db.close();
    const b = new Store(dir);
    expect(() => b.enqueue({text: '12345'}, 'next', 30)).toThrow('Fish credit limit');
    expect(() => b.enqueue({text: 'a'}, 'other', 1000000001)).toThrow('budget');
    // An explicit budget can only lower the owner's limit, never raise it.
    b.setFishLimit(13);
    expect(() => b.enqueue({text: 'a'}, 'other', 20)).toThrow('Fish credit limit of 13');
    b.setFishLimit('unlimited');
    b.db.close();
    const c = new Store(dir);
    expect(c.fishLimit()).toBeNull();
    expect(c.used()).toBe(22);
    expect(c.enqueue({text: 'a'}, 'other').reserved).toBe(17);
    c.db.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
test('interrupted submissions are held for review, never silently resubmitted', async () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-`);
  const s = new Store(dir);
  try {
    const job = s.enqueue({text: 'test'}, 'one', 100);
    s.update(job.id, 'submitting');
    let calls = 0;
    const worker = new Worker(s, {
      call: async () => {
        calls++;
      },
    } as any);
    await worker.tick();
    expect(s.job(job.id).status).toBe('needs_review');
    expect(calls).toBe(0);
  } finally {
    s.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('private endpoints and cross-origin requests are refused; no token in status', async () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-`);
  const app = createService({dir, token: 'test-token'});
  try {
    expect((await app.fetch(new Request('http://127.0.0.1:4318/v1/status'))).status).toBe(401);
    expect(
      (
        await app.fetch(
          new Request('http://127.0.0.1:4318/v1/status', {
            headers: {
              Authorization: 'Bearer test-token',
              Origin: 'https://other.example',
            },
          }),
        )
      ).status,
    ).toBe(403);
    const r = await app.fetch(
      new Request('http://127.0.0.1:4318/v1/status', {
        headers: {Authorization: 'Bearer test-token'},
      }),
    );
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain('test-token');
  } finally {
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('volume edits preserve source and other lines; invalid gains are rejected', () => {
  const original = makeProject(),
    edited = editGain(original, '2', 0.5);
  expect(edited.segments[1].gain).toBe(0.5);
  expect(original.segments[1].gain).toBe(1);
  expect(edited.src).toBe(original.src);
  expect(edited.segments[0]).toEqual(original.segments[0]);
  expect(edited.revision).toBe(1);
  expect(() => editGain(original, '2', NaN)).toThrow();
});

test('Fish consent does not grant owner authority; rejected callbacks also remain unauthenticated', async () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-consent-`);
  let reject = false;
  const fish = {
    finish: async (code: string, state: string) => {
      if (reject || code !== 'code' || state !== 'state') throw new Error('Invalid consent');
    },
  } as any;
  const app = createService({
    dir,
    token: 'consent-test',
    origin: 'https://studio.example',
    fish,
  });
  try {
    const response = await app.fetch(new Request('https://studio.example/oauth/callback?code=code&state=state'));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('https://studio.example/');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect((await app.fetch(new Request('https://studio.example/v1/status'))).status).toBe(401);
    const page = await app.fetch(
      new Request('https://studio.example/oauth/callback?code=code&state=state', {headers: {accept: 'text/html'}}),
    );
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Fish Audio is connected');
    reject = true;
    const invalid = await app.fetch(new Request('https://studio.example/oauth/callback?code=code&state=state'));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('set-cookie')).toBeNull();
    const failedPage = await app.fetch(
      new Request('https://studio.example/oauth/callback?code=code&state=state', {headers: {accept: 'text/html'}}),
    );
    expect(failedPage.status).toBe(400);
    expect(await failedPage.text()).toContain('Fish Audio wasn’t connected');
  } finally {
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('job list pages newest first with a stable cursor and defaults to every job', () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-list-`);
  const s = new Store(dir);
  try {
    for (let n = 0; n < 7; n++) s.enqueue({text: `line ${n}`}, `key-${n}`, 10000);
    // Equal timestamps keep insertion order, as the unpaged query always did.
    s.db.query("UPDATE jobs SET created=1000 WHERE request_key IN ('key-2','key-3','key-4')").run();
    const legacy = s.db.query('SELECT id,status,reserved,created,error FROM jobs ORDER BY created DESC').all();
    expect(s.list()).toEqual(legacy as any);
    expect(s.list({})).toEqual(legacy as any);
    const pages: unknown[] = [];
    let before: string | undefined;
    for (;;) {
      const page = s.list({limit: 2, before});
      if (!page.length) break;
      expect(page.length).toBeLessThanOrEqual(2);
      pages.push(...page);
      before = page.at(-1)!.id;
    }
    expect(pages).toEqual(legacy);
    expect(s.list({limit: 3})).toEqual(legacy.slice(0, 3) as any);
    expect(() => s.list({limit: 0})).toThrow('page size');
    expect(() => s.list({limit: 1.5})).toThrow('page size');
    expect(() => s.list({before: 'missing'})).toThrow('Invalid job page');
  } finally {
    s.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
