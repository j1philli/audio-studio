/** Note identities survive device-local renumbering; exact Send payloads never change. */
import {type Review, type Marker, type Receipt, emptyReview} from './review';
import {stableJSON} from './stable-json';
import {sha256HexJSON} from './hash';
export function canonicalReview(review: Review, client: string): Review {
  const original = (id: string) => sha256HexJSON([client, id]);
  const markers = review.markers.map(m => ({...m, entityId: m.entityId ?? original(m.id)})),
    byId = new Map(markers.map(m => [m.id, m.entityId!]));
  const entities = (notes: {id: string}[], old: Record<string, string> = {}, snapshot: Marker[] = []) =>
    Object.fromEntries(
      notes.map(n => [
        n.id,
        old[n.id] ?? snapshot.find(m => m.id === n.id)?.entityId ?? byId.get(n.id) ?? original(n.id),
      ]),
    );
  return {
    ...review,
    markers,
    // `created` is whole milliseconds in the cloud format; a receipt from before notes pulled from the cloud
    // were stamped so can hold a fraction.
    receipts: review.receipts?.map(r => ({
      ...r,
      created: Math.floor(r.created),
      entities: entities(r.notes, r.entities, r.snapshot),
    })),
    pending: review.pending
      ? {
          ...review.pending,
          entities: entities(review.pending.versions, review.pending.entities, review.pending.payload.notes),
        }
      : undefined,
  };
}
export type ReviewConflict = {
  id: string;
  entity: string;
  kind: string;
  local: string;
  remote: string;
  allowBoth: boolean;
};
export function mergeReview(
  base: Review,
  local: Review,
  remote: Review,
  choices: Record<string, 'local' | 'remote' | 'both'> = {},
) {
  const conflicts: ReviewConflict[] = [],
    used = new Set<string>(),
    same = (a: unknown, b: unknown) => stableJSON(a) === stableJSON(b);
  function pick(
    key: string,
    entity: string,
    kind: string,
    b: unknown,
    l: unknown,
    r: unknown,
    allowBoth = false,
  ): unknown {
    if (same(l, r)) return l;
    if (same(l, b)) return r;
    if (same(r, b)) return l;
    conflicts.push({
      id: key,
      entity,
      kind,
      local: l === undefined ? 'Removed' : typeof l === 'string' ? l : stableJSON(l),
      remote: r === undefined ? 'Removed' : typeof r === 'string' ? r : stableJSON(r),
      allowBoth,
    });
    if (!Object.hasOwn(choices, key)) return b;
    used.add(key);
    if (choices[key] === 'both' && !allowBoth)
      throw new Error('Keep both is not available for this decision. Both original branches remain saved.');
    return choices[key] === 'local' ? l : choices[key] === 'remote' ? r : 'both';
  }
  const identity = (m: Marker) => {
      if (!m.entityId) throw new Error('Sync note identities before comparing these branches.');
      return m.entityId;
    },
    b = new Map(base.markers.map(m => [identity(m), m])),
    l = new Map(local.markers.map(m => [identity(m), m])),
    r = new Map(remote.markers.map(m => [identity(m), m]));
  const markers: Marker[] = [],
    ids = new Set<string>(),
    entities = new Set<string>();
  let next = 1;
  function add(note: Marker) {
    let id = note.id;
    while (ids.has(id)) id = String(next++);
    ids.add(id);
    entities.add(note.entityId!);
    markers.push({...note, id});
  }
  const content = (m: Marker | undefined) =>
    m ? Object.fromEntries(Object.entries(m).filter(([key]) => key !== 'id')) : undefined;
  for (const entity of new Set([...b.keys(), ...l.keys(), ...r.keys()])) {
    const before = b.get(entity),
      mine = l.get(entity),
      theirs = r.get(entity),
      key = 'note:' + entity,
      selected = pick(
        key,
        entity,
        'Review comment',
        content(before),
        content(mine),
        content(theirs),
        !!mine && !!theirs,
      );
    if (selected === 'both') {
      add(mine!);
      let copy = entity + ':copy';
      while (entities.has(copy) || b.has(copy) || l.has(copy) || r.has(copy)) copy += ':copy';
      add({...theirs!, entityId: copy, version: 1});
    } else if (selected) {
      const original = mine ?? theirs ?? before!;
      add({...original, ...(selected as object)});
    }
  }
  const receipts: Receipt[] = [],
    oldReceipts = new Map((base.receipts ?? []).map(v => [v.id, v])),
    myReceipts = new Map((local.receipts ?? []).map(v => [v.id, v])),
    theirReceipts = new Map((remote.receipts ?? []).map(v => [v.id, v]));
  for (const id of new Set([...oldReceipts.keys(), ...myReceipts.keys(), ...theirReceipts.keys()])) {
    const value = pick(
      'receipt:' + id,
      '',
      'Delivery receipt',
      oldReceipts.get(id),
      myReceipts.get(id),
      theirReceipts.get(id),
    );
    if (value) receipts.push(value as Receipt);
  }
  const directions: Record<string, string> = {};
  for (const id of new Set([
    ...Object.keys(base.directions),
    ...Object.keys(local.directions),
    ...Object.keys(remote.directions),
  ])) {
    const direction = pick(
      'direction:' + id,
      '',
      'Performance direction',
      base.directions[id],
      local.directions[id],
      remote.directions[id],
    );
    if (typeof direction === 'string') directions[id] = direction;
  }
  const pending = pick(
    'delivery:pending',
    '',
    'Pending Send package',
    base.pending,
    local.pending,
    remote.pending,
  ) as Review['pending'];
  const muted = [...new Set([...base.muted, ...local.muted, ...remote.muted])].filter(
    name =>
      pick(
        'review-mute:' + name,
        '',
        'Review mute',
        base.muted.includes(name),
        local.muted.includes(name),
        remote.muted.includes(name),
      ) === true,
  );
  const stale = Object.keys(choices).filter(key => !used.has(key));
  if (stale.length) throw new Error('These review choices are stale. Compare the current branches again.');
  return {
    review: {
      ...emptyReview(),
      contexts: local.contexts,
      markers,
      receipts,
      directions,
      muted,
      pending,
      nextDelivery: Math.max(base.nextDelivery ?? 1, local.nextDelivery ?? 1, remote.nextDelivery ?? 1),
      deletedOrder: markers.filter(m => m.deleted).map(m => m.id),
    },
    conflicts,
    unresolved: conflicts.filter(c => !Object.hasOwn(choices, c.id)),
    ready: conflicts.every(c => Object.hasOwn(choices, c.id)),
  };
}
