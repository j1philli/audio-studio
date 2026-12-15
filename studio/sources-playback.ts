import {holdServiceCredential} from './app-service';
// Native playback, preview, render, export, delivery and download.
// Part of the data module composed in app.ts.
import {liveBlank, unavailable} from './app-native';
import {read, readDocument, validateAudioFiles} from './app-document';
import {currentProject, makeProject, openDocument, renderSpec} from './model';
import {GAIN_LIMIT} from './mix-controls';
import {assertSource} from './navigation';
import {validatePlan} from './audition';
import {auditionAssets, preparedAudition} from './app-audition';
import {attributionText} from './creative-resources';
import {downloadRecording, recordingId} from './recording-download';
import {activateDocument, openOrRepairDocument} from './app-activation';
import type {Sources} from './app.contract.d.ts';
import {errorMessage, refuse} from './reply';
export const playbackSources = {
  preparePlayback: async ([source, revision, solo, target, spec, ticket], _store, storage, native) => {
    const blank = liveBlank(target || source, ticket);
    if (!native?.available) return blank;
    try {
      const doc = await readDocument(storage),
        project = currentProject(doc);
      assertSource(project, source);
      if (project.revision !== revision) throw new Error('Preparing the latest episode…');
      const active = target || source;
      const prefix = `audition:${source}:`;
      if (spec && (!active.startsWith(prefix) || !/^\d+$/.test(active.slice(prefix.length))))
        throw new Error('This audition target is stale. Choose it again.');
      if (!spec && active !== source) throw new Error('This audition has no audio plan.');
      const plan = spec
        ? (preparedAudition(doc, active, spec)?.plan ?? validatePlan(spec, await auditionAssets(storage, doc)))
        : renderSpec(project, solo);
      await validateAudioFiles(storage, plan, native);
      const current = await read(storage);
      if (current.src !== source || current.revision !== revision)
        throw new Error('The episode changed during playback preparation. Preparing its latest revision…');
      const reply = (await native.later({
        op: 'live',
        command: 'configure',
        source: active,
        revision,
        spec: plan,
        ticket,
      })) as typeof blank;
      return {...blank, ...reply, ticket};
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  parkPlayback: async ([source, ticket], _store, _storage, native) => {
    const blank = liveBlank(source, ticket);
    if (!native?.available) return {...blank, ok: true, error: ''};
    try {
      return {...((await native.later({op: 'live', command: 'pause', source, ticket})) as typeof blank), ticket};
    } catch (e) {
      return {...blank, error: String(e)};
    }
  },
  controlPlayback: async ([source, paused, seek, at, end, ticket, acknowledgeMedia], _store, _storage, native) => {
    const blank = liveBlank(source, ticket);
    if (!native?.available) return blank;
    try {
      return {
        ...((await native.later({
          op: 'live',
          command: 'transport',
          acknowledgeMedia,
          source,
          paused,
          seek,
          at,
          end,
          ticket,
        })) as typeof blank),
        source,
        ticket,
      };
    } catch (e) {
      return {...blank, error: String(e)};
    }
  },
  pollPlayback: async ([source, ticket], _store, _storage, native) => {
    const blank = liveBlank(source, ticket);
    if (!native?.available) return blank;
    try {
      return {
        ...((await native.later({op: 'live', command: 'status', source, ticket})) as typeof blank),
        source,
        ticket,
      };
    } catch (e) {
      return {...blank, error: String(e)};
    }
  },
  previewGain: async ([source, id, gain, solo], _store, storage, native) => {
    if (!native?.available) return unavailable;
    try {
      const project = await read(storage),
        clip = project.segments.find(c => c.id === id);
      if (project.src !== source || !clip) throw new Error('The active passage changed.');
      if (!Number.isFinite(gain) || gain < 0 || gain > GAIN_LIMIT)
        throw new Error('Choose a volume between 0% and +12 dB (398%).');
      const effective = project.muted.includes(clip.speaker) || (solo && solo !== clip.speaker) ? 0 : gain;
      const reply = (await native.later({
        op: 'live',
        command: 'gain',
        source,
        id,
        gain: effective,
        revision: project.revision,
      })) as {ok: boolean; error: string};
      return {ok: reply.ok, error: reply.error};
    } catch (e) {
      return refuse(e);
    }
  },
  renderMix: async ([source, revision, solo, enabled], _store, storage, native) => {
    const blank = {...unavailable, src: '', duration: 0, frames: 0, peak: 0, clipped: 0, limited: 0};
    if (!enabled) return {...blank, error: ''};
    if (!native?.available) return blank;
    try {
      const project = await read(storage);
      if (project.src !== source || project.revision !== revision)
        return {...blank, error: 'Preparing the latest session…'};
      return (await native.later({
        op: 'render',
        spec: renderSpec(project, solo),
        request: 'render|' + source + '|' + revision + '|' + solo,
      })) as typeof blank;
    } catch (e) {
      return {...blank, error: String(e)};
    }
  },
  exportMix: async ([source, revision, solo, src, format], _store, storage, native) => {
    const blank = {...unavailable, src: '', name: '', bytes: 0, creditSrc: '', creditCount: 0};
    if (!native?.available) return blank;
    try {
      const project = await read(storage);
      assertSource(project, source);
      if (project.revision !== revision)
        throw new Error('The episode changed. Render its latest mix before exporting.');
      const audible = new Set(
          project.segments
            .filter(c => c.gain > 0 && !project.muted.includes(c.speaker) && (!solo || solo === c.speaker))
            .map(c => c.assetId),
        ),
        credits = [
          ...new Map(
            project.assets.filter(a => audible.has(a.id) && a.credit).map(a => [a.credit!.id, a.credit!]),
          ).values(),
        ];
      return {
        ...((await native.later({
          op: 'export',
          src,
          format,
          spec: renderSpec(project, solo),
          credits: attributionText(credits),
          request: 'export|' + source + '|' + revision + '|' + solo,
        })) as typeof blank),
        creditCount: credits.length,
      };
    } catch (e) {
      return {...blank, error: String(e)};
    }
  },
  deliverExport: async ([src, creditSrc], _store, _storage, native) =>
    native?.available
      ? ((await native.later({op: 'deliver', src, creditSrc})) as {ok: boolean; error: string})
      : unavailable,
  download: async ([endpoint, token], liveStore, storage, native) => {
    const store = holdServiceCredential(liveStore, token);
    try {
      if (token.trim()) await store.set('trial.service', token.trim());
      const credential = token.trim() || (await store.get('trial.service'));
      if (!credential) return {ok: false, error: 'Pair this device in Settings first.'};
      const headers = {Authorization: `Bearer ${credential}`};
      const response = await fetch(`${endpoint}/v1/latest`, {headers});
      if (!response.ok)
        return {
          ok: false,
          error: response.status === 404 ? 'No finished Fish generation yet.' : `Service returned ${response.status}.`,
        };
      const data = await response.json();
      // Job IDs identify immutable provider outputs.
      recordingId(data.id);
      const src = `app:/data/${data.id}.wav`;
      const existing = await openOrRepairDocument(storage, src, endpoint, token, store, native);
      if (existing) return existing;
      await downloadRecording(storage, endpoint, credential, data.id, data.project?.duration, native);
      return (await activateDocument(storage, src, openDocument(makeProject(data.project, src))))!;
    } catch (e) {
      return {ok: false, error: `Download failed. Your local project is unchanged. ${String(e)}`};
    }
  },
} satisfies Partial<Sources>;
