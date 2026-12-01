import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {CloudVersions} from './sync';
import {makeProject, openDocument, commit, editGain} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
const episode = crypto.randomUUID(),
  device = crypto.randomUUID(),
  other = crypto.randomUUID(),
  hash = '1'.repeat(64),
  project = {...makeProject(), src: 'episode:' + episode};
const snapshot = (doc = openDocument(project)) => ({
  format: 1 as const,
  document: packDocument(doc),
  review: emptyReview(),
  media: [{src: 'assets/trial.wav', hash, bytes: 100, duration: project.assets[0].duration}],
});
function fixture() {
  const db = new Database(':memory:');
  return {
    db,
    store: new CloudVersions(
      db,
      id => {
        if (id !== episode) throw new Error('Episode not found');
      },
      (h, b, d) => {
        if (h !== hash || b !== 100 || d !== project.assets[0].duration)
          throw new Error('Upload verified audio first.');
      },
    ),
  };
}
test('offline publication retains both branches; lost publish and choice replies never overwrite a third arrival', () => {
  const {db, store} = fixture();
  try {
    const seed = {episode, device, requestKey: 'seed', base: null, snapshot: snapshot()},
      base = store.publish(seed, true);
    expect(base.published).toBe(true);
    const localDoc = commit(openDocument(project), editGain(project, '1', 0.4), 'Local volume'),
      local = store.publish(
        {episode, device, requestKey: 'local', base: base.version, snapshot: snapshot(localDoc)},
        true,
      ),
      remote = store.publish(
        {
          episode,
          device: other,
          requestKey: 'remote',
          base: base.version,
          snapshot: snapshot(commit(openDocument(project), editGain(project, '2', 0.6), 'Cloud volume')),
        },
        true,
      );
    expect(remote.conflict).toBe(true);
    expect(store.get(remote.version).snapshot).toEqual(
      snapshot(commit(openDocument(project), editGain(project, '2', 0.6), 'Cloud volume')),
    );
    expect(store.publish(seed, true).head).toBe(local.version);
    expect(store.commonAncestor(local.version, remote.version)).toBe(base.version);
    const choose = {episode, device, requestKey: 'choice', wanted: remote.version, expectedHead: local.version};
    expect(store.choose(choose).published).toBe(true);
    const third = store.publish(
      {
        episode,
        device,
        requestKey: 'third',
        base: remote.version,
        snapshot: snapshot(commit(openDocument(project), editGain(project, '3', 0.5), 'Third edit')),
      },
      true,
    );
    expect(store.choose(choose).head).toBe(third.version);
    expect(store.head(episode)).toBe(third.version);
    expect(() => store.choose({...choose, requestKey: 'stale'})).toThrow('changed again');
    expect(store.list(episode).items).toHaveLength(4);
  } finally {
    db.close();
  }
});
test('propose scope cannot publish its own first branch, while owner choice and exact identities remain explicit', () => {
  const {db, store} = fixture();
  try {
    const request = {episode, device, requestKey: 'proposal', base: null, snapshot: snapshot()},
      branch = store.publish(request, false);
    expect(branch.published).toBe(false);
    expect(store.head(episode)).toBeNull();
    expect(() => store.publish(request, true)).toThrow('different work');
    expect(
      store.choose({episode, device, requestKey: 'owner', wanted: branch.version, expectedHead: null}).published,
    ).toBe(true);
    expect(() =>
      store.publish(
        {
          ...request,
          requestKey: 'bad-audio',
          snapshot: {...snapshot(), media: [{...snapshot().media[0], hash: '2'.repeat(64)}]},
        },
        true,
      ),
    ).toThrow('verified audio');
    expect(() =>
      store.publish(
        {
          ...request,
          requestKey: 'foreign',
          snapshot: snapshot(openDocument({...project, src: 'episode:' + crypto.randomUUID()})),
        },
        true,
      ),
    ).toThrow();
    expect(store.list(episode).items).toHaveLength(1);
  } finally {
    db.close();
  }
});
test('criss-cross histories have no invented merge base and reordered JSON retries preserve the original request', () => {
  const {db, store} = fixture();
  try {
    const request = {episode, device, requestKey: 'seed', base: null, snapshot: snapshot()},
      seed = store.publish(request, true),
      reordered = {
        ...snapshot(),
        media: snapshot().media.map(m => ({duration: m.duration, bytes: m.bytes, hash: m.hash, src: m.src})),
      };
    expect(store.publish({...request, snapshot: reordered}, true).version).toBe(seed.version);
    const a = store.publish(
        {
          episode,
          device,
          requestKey: 'a',
          base: seed.version,
          snapshot: snapshot(commit(openDocument(project), editGain(project, '1', 0.3), 'A')),
        },
        false,
      ),
      b = store.publish(
        {
          episode,
          device: other,
          requestKey: 'b',
          base: seed.version,
          snapshot: snapshot(commit(openDocument(project), editGain(project, '1', 0.7), 'B')),
        },
        false,
      ),
      ab = store.publish(
        {episode, device, requestKey: 'ab', base: a.version, parents: [b.version], snapshot: snapshot()},
        false,
      ),
      ba = store.publish(
        {episode, device: other, requestKey: 'ba', base: b.version, parents: [a.version], snapshot: snapshot()},
        false,
      );
    expect(store.commonAncestor(a.version, b.version)).toBe(seed.version);
    expect(store.commonAncestor(ab.version, ba.version)).toBeNull();
  } finally {
    db.close();
  }
});
test('resolving a lost response either returns the committed branch or fences every delayed attempt', () => {
  const {db, store} = fixture();
  try {
    const publication = {episode, device, requestKey: 'delayed', base: null, snapshot: snapshot()};
    expect(store.resolve({episode, device, requestKey: publication.requestKey, kind: 'publish'}).retired).toBe(true);
    expect(() => store.publish(publication, true)).toThrow('retired');
    const branch = store.publish({...publication, requestKey: 'arrived'}, true);
    expect(store.resolve({episode, device, requestKey: 'arrived', kind: 'publish'})).toMatchObject({
      arrived: true,
      version: branch.version,
    });
    const choice = {episode, device, requestKey: 'late-choice', wanted: branch.version, expectedHead: branch.version};
    store.resolve({episode, device, requestKey: choice.requestKey, kind: 'choose'});
    expect(() => store.choose(choice)).toThrow('retired');
    expect(store.head(episode)).toBe(branch.version);
  } finally {
    db.close();
  }
});
test('all integrated parents contribute to the merge base and incomparable common bases remain explicit', () => {
  const {db, store} = fixture();
  try {
    const seed = store.publish({episode, device, requestKey: 'union-seed', base: null, snapshot: snapshot()}, true),
      a = store.publish({episode, device, requestKey: 'union-a', base: seed.version, snapshot: snapshot()}, false),
      b = store.publish(
        {episode, device: other, requestKey: 'union-b', base: seed.version, snapshot: snapshot()},
        false,
      ),
      both = store.publish(
        {episode, device, requestKey: 'union-both', base: a.version, parents: [b.version], snapshot: snapshot()},
        false,
      );
    expect(store.commonAncestor([seed.version, b.version], b.version)).toBe(b.version);
    expect(store.commonAncestor([a.version, b.version], both.version)).toBeNull();
    expect(store.commonAncestor([seed.version, both.version], both.version)).toBe(both.version);
  } finally {
    db.close();
  }
});
