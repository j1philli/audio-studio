/** A five-second lookup keeps 10 Hz transport updates away from the whole score. */
export type PlaybackBucket = {points: {at: number; id: string}[]};
export function playbackIndex(clips: {id: string; start: number; end: number}[], duration: number): PlaybackBucket[] {
  const events = clips
      .flatMap((c, index) =>
        c.end > c.start
          ? [
              {at: c.start, index, start: true},
              {at: c.end, index, start: false},
            ]
          : [],
      )
      .sort((a, b) => a.at - b.at || Number(a.start) - Number(b.start) || a.index - b.index),
    active = new Set<number>(),
    heap: number[] = [],
    points: {at: number; id: string}[] = [{at: 0, id: ''}];
  let fallback = '';
  const push = (index: number) => {
    heap.push(index);
    let at = heap.length - 1;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (heap[parent] <= index) break;
      heap[at] = heap[parent];
      at = parent;
    }
    heap[at] = index;
  };
  const pop = () => {
    const last = heap.pop()!;
    if (!heap.length) return;
    let at = 0;
    while (at * 2 + 1 < heap.length) {
      let child = at * 2 + 1;
      if (child + 1 < heap.length && heap[child + 1] < heap[child]) child++;
      if (heap[child] >= last) break;
      heap[at] = heap[child];
      at = child;
    }
    heap[at] = last;
  };
  for (let i = 0; i < events.length; ) {
    const time = events[i].at;
    while (i < events.length && events[i].at === time) {
      const e = events[i++];
      if (e.start) {
        active.add(e.index);
        push(e.index);
        fallback = clips[e.index].id;
      } else active.delete(e.index);
    }
    while (heap.length && !active.has(heap[0])) pop();
    const id = heap.length ? clips[heap[0]].id : fallback;
    if (points.at(-1)!.id !== id) {
      if (points.at(-1)!.at === time) points.pop();
      points.push({at: time, id});
    }
  }
  const result: PlaybackBucket[] = [];
  let cursor = 0;
  for (let second = 0; second <= Math.ceil(duration); second += 5) {
    while (cursor + 1 < points.length && points[cursor + 1].at <= second) cursor++;
    const bucket = [points[cursor]];
    for (let next = cursor + 1; next < points.length && points[next].at < second + 5; next++) bucket.push(points[next]);
    result.push({points: bucket});
  }
  return result;
}
export function indexedPassage(index: PlaybackBucket[], at: number) {
  return (
    index[Math.max(0, Math.min(index.length - 1, Math.floor(at / 5)))]?.points.filter(p => p.at <= at).at(-1)?.id ?? ''
  );
}
