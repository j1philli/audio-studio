/**
 * Owner listen notes for agents (round 6 #6). A tap in Review makes a note with no comment; a burst of taps leaves
 * many (11 in 4 s on L80 in the Jace 3 v4 listen). Agents get each note's `empty`, whole-episode `counts`, the
 * `emptyClusters` that summarize the bursts, and may read the commented notes only.
 */
import {isEmptyNote} from '../studio/review';

/** Empty notes this close (seconds, start to start) on one line make one cluster. */
export const EMPTY_CLUSTER_SECONDS = 3;

type Located = {anchor?: {references?: {clipId?: string}[]} | null; lineId?: string};
/** The line (clip) a note was marked on: its first heard clip; '' for a note in silence or without an anchor. */
export const noteLine = (note: Located) => note.anchor?.references?.[0]?.clipId ?? note.lineId ?? '';

export type SummaryNote = {
  id: string;
  at: number;
  end: number;
  comment?: string | null;
  deleted?: boolean;
  lineId: string;
};
export type EmptyCluster = {lineId: string; at: number; end: number; count: number; ids: string[]};

/**
 * Counts of the live (not deleted) notes, and the runs of two or more live empty notes on one line, each within
 * EMPTY_CLUSTER_SECONDS of the one before. Clusters are in time order.
 */
export function noteSummary(notes: SummaryNote[]) {
  const live = notes.filter(n => !n.deleted),
    empty = live.filter(isEmptyNote),
    byLine = new Map<string, SummaryNote[]>();
  for (const n of empty) {
    if (!n.lineId) continue;
    const same = byLine.get(n.lineId);
    if (same) same.push(n);
    else byLine.set(n.lineId, [n]);
  }
  const emptyClusters: EmptyCluster[] = [];
  for (const [lineId, same] of byLine) {
    same.sort((a, b) => a.at - b.at);
    let run: SummaryNote[] = [];
    const close = () => {
      if (run.length > 1)
        emptyClusters.push({
          lineId,
          at: run[0].at,
          end: Math.max(...run.map(n => n.end)),
          count: run.length,
          ids: run.map(n => n.id),
        });
      run = [];
    };
    for (const n of same) {
      if (run.length && n.at - run.at(-1)!.at > EMPTY_CLUSTER_SECONDS) close();
      run.push(n);
    }
    close();
  }
  emptyClusters.sort((a, b) => a.at - b.at || a.lineId.localeCompare(b.lineId));
  return {
    counts: {total: live.length, commented: live.length - empty.length, empty: empty.length},
    emptyClusters,
  };
}
