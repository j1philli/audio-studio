// The data module bound by app.contract: `answer` dispatches each source to its handler. Handlers live in
// sources-*.ts by feature; shared internals in app-*.ts.
import type {Answer, Sources} from './app.contract.d.ts';
import {liveSources} from './live';
import {voiceSources} from './sources-voice';
import {pronunciationSources} from './sources-pronunciation';
import {musicSources} from './sources-music';
import {mixSources} from './sources-mix';
import {qualitySources} from './sources-quality';
import {storageSources} from './sources-storage';
import {syncSources} from './sources-sync';
import {agentSources} from './sources-agent';
import {providerSources} from './sources-provider';
import {transcriptionSources} from './sources-transcription';
import {navigationSources} from './sources-navigation';
import {takeSources} from './sources-takes';
import {productionSources} from './sources-production';
import {reviewSources} from './sources-review';
import {reviewQueueSources} from './sources-review-queue';
import {auditionSources} from './sources-audition';
import {editingSources} from './sources-editing';
import {playbackSources} from './sources-playback';
import {pairingSources} from './sources-pairing';
import {mediaSources} from './sources-media';
import {pruneSources} from './sources-prune';
export {repairEpisodeMedia} from './app-activation';
export {unreachable} from './app-service';
export const grants =
  'fs.read app:/data\nfs.write app:/data\nfs.read app:/tmp/picked\nnet.fetch http://127.0.0.1:4318\nnet.fetch https:\nsecret.keep trial.service\nsqlite.open app:/data/studio.db';

const sources: Sources = {
  ...voiceSources,
  ...pronunciationSources,
  ...musicSources,
  ...mixSources,
  ...qualitySources,
  ...storageSources,
  ...syncSources,
  ...agentSources,
  ...providerSources,
  ...transcriptionSources,
  ...navigationSources,
  ...takeSources,
  ...productionSources,
  ...reviewSources,
  ...reviewQueueSources,
  ...auditionSources,
  ...editingSources,
  ...playbackSources,
  ...pairingSources,
  ...mediaSources,
  ...pruneSources,
  ...liveSources,
};
// A spread silently keeps the last of two handlers with one name. Each part's handlers must all reach
// `sources`: a name defined twice, or a part missing from either list, refuses to load.
const parts = [
  voiceSources,
  pronunciationSources,
  musicSources,
  mixSources,
  qualitySources,
  storageSources,
  syncSources,
  agentSources,
  providerSources,
  transcriptionSources,
  navigationSources,
  takeSources,
  productionSources,
  reviewSources,
  reviewQueueSources,
  auditionSources,
  editingSources,
  playbackSources,
  pairingSources,
  mediaSources,
  pruneSources,
  liveSources,
];
if (parts.reduce((n, part) => n + Object.keys(part).length, 0) !== Object.keys(sources).length)
  throw new Error('A data source is defined by two modules.');
export const answer: Answer = (source, args, store, storage, native) => sources[source](args, store, storage, native);
