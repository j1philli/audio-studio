// Auditions and their waveforms.
// Part of the data module composed in app.ts.
import {holdServiceCredential} from './app-service';
import {read, readDocument, validateAudioFiles} from './app-document';
import {currentProject, renderSpec, type Project} from './model';
import {assertSource} from './navigation';
import {qualityRecord, qualityView} from './quality';
import {performancePlan, validatePlan, windowPlan} from './audition';
import {pronunciationAudioAsset, readPronunciationAudio} from './pronunciation-audio';
import {voiceReferenceAsset} from './voice-workshop';
import {editClipMix} from './mix-controls';
import {readTranscription} from './transcription';
import {musicAsset, readMusicImport} from './music';
import {selectedSync} from './app-sync';
import {syncAudition} from './sync-workbench';
import {readMailbox} from './proposal-mailbox';
import {proposalAudition} from './proposals';
import {
  auditionAssets,
  candidateFor,
  preparedAudition,
  preparedAuditionProjects,
  savedAudition,
  wavesFor,
} from './app-audition';
import {readReview} from './app-review';
import {contextFor, entryFor, readCache} from './takes';
import type {Sources} from './app.contract.d.ts';
import {serviceBase} from './service-url';
import {errorMessage} from './reply';
import {stateFs} from './state-files';
declare const scheduler: {yield(): Promise<void>};
export const auditionSources = {
  buildAudition: async (
    [source, revision, clipId, takeId, kind, context, ripple, solo, endpoint, token, ticket],
    liveStore,
    storage,
    native,
  ) => {
    const store = holdServiceCredential(liveStore, token);
    const blank = {
      ok: false,
      error: '',
      source,
      revision,
      ticket,
      id: takeId,
      label: '',
      duration: 0,
      spec: '',
      windowStart: 0,
      focusStart: 0,
      focusEnd: 0,
      focusIds: [],
      lanes: [],
    };
    try {
      const doc = await readDocument(storage),
        project = currentProject(doc);
      assertSource(project, source);
      if (project.revision !== revision) throw new Error('The episode changed. Audition its latest revision.');
      let audition, label;
      if (kind === 'quality') {
        const record = qualityRecord.parse(
            JSON.parse(
              new TextDecoder().decode(
                await stateFs(storage).readFile('app:/data/quality-' + encodeURIComponent(source) + '.json'),
              ),
            ),
          ),
          view = await qualityView(project, record),
          finding = view.findings.find(f => f.id === takeId);
        if (!view.current || !finding) throw new Error('Run a current audio check before listening to this finding.');
        const start = Math.max(0, finding.start - 0.25),
          end = Math.min(project.duration, Math.max(finding.end, finding.start + 0.25) + 0.25, start + 20);
        audition = {
          plan: windowPlan(project, start, end, ''),
          project,
          windowStart: start,
          focusStart: finding.start - start,
          focusEnd: Math.min(end, finding.end) - start,
          focusIds: project.segments.filter(c => c.start < end && c.end > start).map(c => c.id),
        };
        label = 'Full measured mix · ' + finding.label + ' · up to 20 seconds';
      } else if (kind === 'pronunciation-current') {
        audition = performancePlan(project, clipId, undefined, false, false, solo);
        label = 'A · Selected passage';
      } else if (kind === 'pronunciation-reference') {
        const value = (await readPronunciationAudio(storage)).find(v => v.id === takeId);
        if (!value) throw new Error('Download this sourced reference first.');
        const asset = pronunciationAudioAsset(value),
          snapshot = {
            ...project,
            assets: [asset],
            segments: [
              {
                id: 'pronunciation-reference',
                speaker: value.term,
                text: value.rendering,
                start: 0,
                end: asset.duration,
                gain: 1,
                assetId: asset.id,
                sourceStart: 0,
                sourceEnd: asset.duration,
              },
            ],
            duration: asset.duration,
            muted: [],
          };
        audition = {
          plan: renderSpec(snapshot),
          project: snapshot,
          windowStart: 0,
          focusStart: 0,
          focusEnd: asset.duration,
          focusIds: ['pronunciation-reference'],
        };
        label = 'B · ' + value.term + ' · ' + value.source.title;
      } else if (kind === 'voice-reference') {
        const asset = await voiceReferenceAsset(storage, serviceBase(endpoint), takeId),
          snapshot = {
            ...project,
            assets: [asset],
            segments: [
              {
                id: 'voice-reference',
                speaker: 'Reference speaker',
                text: 'Retained voice reference',
                start: 0,
                end: asset.duration,
                gain: 1,
                assetId: asset.id,
                sourceStart: 0,
                sourceEnd: asset.duration,
              },
            ],
            duration: asset.duration,
            muted: [],
          };
        audition = {
          plan: renderSpec(snapshot),
          project: snapshot,
          windowStart: 0,
          focusStart: 0,
          focusEnd: asset.duration,
          focusIds: ['voice-reference'],
        };
        label = 'Voice reference recording';
      } else if (kind === 'mix-current' || kind === 'mix-preview') {
        const value = JSON.parse(takeId),
          clip = project.segments.find(c => c.id === clipId);
        if (
          !clip ||
          !value ||
          value.solo !== solo ||
          !['speech', 'music', 'sound'].includes(value.role) ||
          !Number.isFinite(value.start) ||
          !Number.isFinite(value.end) ||
          value.start < clip.start ||
          value.end > clip.end + 0.0001 ||
          value.end <= value.start ||
          value.end - value.start > 20.001
        )
          throw new Error('Choose a valid passage listening window.');
        const snapshot = kind === 'mix-preview' ? editClipMix(project, clipId, value.role, value.mix) : project;
        audition = {
          plan: windowPlan(snapshot, value.start, value.end, solo),
          project: snapshot,
          windowStart: value.start,
          focusStart: 0,
          focusEnd: value.end - value.start,
          focusIds: [clipId],
        };
        label = kind === 'mix-preview' ? 'B · Draft fades and ducking' : 'A · Current passage mix';
      } else if (kind === 'transcription') {
        const result = await readTranscription(storage, source);
        if (!result || result.id !== takeId) throw new Error('Reopen the retained transcript before listening.');
        const index = Number(clipId),
          chunk = result.chunks.find(c => c.index === index);
        if (!chunk) throw new Error('Choose a retained source window.');
        const snapshot = doc.states.map(s => s.project).find(p => p.assets.some(a => a.src === result.src));
        if (!snapshot) throw new Error('The source is absent from this episode history.');
        const asset = snapshot.assets.find(a => a.src === result.src)!;
        if (!native?.available) throw new Error('Use the native app to verify this recording.');
        const checked = await native.later({op: 'syncHash', src: asset.src, expectedHash: result.hash});
        if (checked.ok !== true)
          throw new Error('The source recording no longer matches its transcription. Repair it first.');
        const audioProject = {
          ...project,
          assets: [asset],
          segments: [
            {
              id: 'transcription-source',
              speaker: 'Source recording',
              text: 'Verified transcription source window',
              start: 0,
              end: chunk.seconds,
              gain: 1,
              assetId: asset.id,
              sourceStart: chunk.offset,
              sourceEnd: chunk.offset + chunk.seconds,
            },
          ],
          duration: chunk.seconds,
          muted: [],
        };
        audition = {
          plan: renderSpec(audioProject),
          project: audioProject,
          windowStart: chunk.offset,
          focusStart: 0,
          focusEnd: chunk.seconds,
          focusIds: ['transcription-source'],
        };
        label =
          'Transcription source · ' + chunk.offset.toFixed(1) + '–' + (chunk.offset + chunk.seconds).toFixed(1) + 's';
      } else if (kind === 'music') {
        const retained = await readMusicImport(storage, takeId),
          asset = musicAsset(retained),
          snapshot = {
            ...project,
            assets: [asset],
            segments: [
              {
                id: 'music-preview',
                speaker: retained.credit.title,
                text: retained.credit.attribution,
                start: 0,
                end: retained.duration,
                gain: 1,
                assetId: asset.id,
                sourceStart: 0,
                sourceEnd: retained.duration,
                role: 'music' as const,
              },
            ],
            duration: retained.duration,
            muted: [],
          };
        audition = {
          plan: renderSpec(snapshot),
          project: snapshot,
          windowStart: 0,
          focusStart: 0,
          focusEnd: retained.duration,
          focusIds: ['music-preview'],
        };
        label = 'Source preview · ' + retained.credit.title;
      } else if (kind.startsWith('sync-')) {
        const selected = await selectedSync(storage, source, serviceBase(endpoint));
        if (selected.comparison.branch.version !== takeId) throw new Error('This cloud comparison changed.');
        audition = syncAudition(
          project,
          selected.comparison.remote.project,
          selected.comparison.ready ? selected.comparison.timeline!.project : null,
          kind.slice(5),
          clipId,
        );
        label = `${kind === 'sync-local' ? 'A · This device' : kind === 'sync-remote' ? 'B · Cloud' : 'C · Merged'} · ${clipId ? 'passage context' : 'whole version'}`;
      } else if (['proposal', 'proposal-before', 'proposal-whole', 'proposal-before-whole'].includes(kind)) {
        const item = (await readMailbox(storage, source)).entries.find(e => e.proposal.id === takeId);
        if (!item) throw new Error('Download this proposal before listening.');
        audition = proposalAudition(
          doc,
          item.proposal,
          kind.startsWith('proposal-before'),
          clipId,
          kind.endsWith('-whole'),
        );
        label = `${kind.startsWith('proposal-before') ? 'A · Before' : 'B · Proposed'} · ${item.proposal.label} · ${kind.endsWith('-whole') ? 'whole version' : 'up to 20s'}`;
      } else if (kind === 'note' || kind === 'receipt' || kind === 'history' || kind === 'history-before') {
        ({audition, label} = savedAudition(doc, await readReview(storage, source), kind, takeId, context));
      } else {
        const clip = project.segments.find(c => c.id === clipId);
        if (!clip) throw new Error('This passage is unavailable.');
        if (kind === 'current') {
          audition = performancePlan(project, clipId, undefined, context, ripple, solo);
          label = `${clip.speaker} · current edit`;
        } else if (kind === 'original') {
          const asset = project.assets.find(a => a.id === clip.assetId)!;
          if (project.src.startsWith('episode:') && /^\d+(?:@[a-f0-9-]{36})?$/.test(asset.id)) {
            const takeContext = contextFor(project, clipId),
              entry = entryFor(takeContext, await readCache(storage, project.src));
            const original =
              entry.takes.find(t => t.original) || (asset.id === takeContext.lineId ? takeContext.original : undefined);
            if (!original) throw new Error('The original recording is unavailable. Refresh this passage’s take list.');
            const repaired = await candidateFor(storage, project, clipId, original.id, endpoint, token, store, native);
            audition = performancePlan(
              project,
              clipId,
              {
                asset: repaired.asset!,
                sourceStart: repaired.sourceStart,
                sourceEnd: repaired.sourceEnd,
                text: repaired.text,
              },
              context,
              ripple,
              solo,
            );
          } else {
            let original: {project: Project; clip: Project['segments'][number]} | undefined;
            for (let i = 0; i < doc.states.length; i++) {
              const s = doc.states[i],
                clip = s.project.segments.find(c => c.id === clipId);
              if (clip) {
                original = {project: s.project, clip};
                break;
              }
              if (i % 16 === 15 && typeof scheduler !== 'undefined') await scheduler.yield();
            }
            if (!original?.clip) throw new Error('The original performance is unavailable.');
            const originalAsset = original.project.assets.find(a => a.id === original.clip!.assetId)!;
            audition = performancePlan(
              project,
              clipId,
              {
                asset: originalAsset,
                sourceStart: original.clip.sourceStart,
                sourceEnd: original.clip.sourceEnd,
                text: original.clip.text,
              },
              context,
              ripple,
              solo,
            );
          }
          label = `${clip.speaker} · original performance`;
        } else if (kind === 'candidate') {
          const take = await candidateFor(storage, project, clipId, takeId, endpoint, token, store, native);
          audition = performancePlan(
            project,
            clipId,
            {asset: take.asset!, sourceStart: take.sourceStart, sourceEnd: take.sourceEnd, text: take.text},
            context,
            ripple,
            solo,
          );
          label = `${clip.speaker} · ${takeId === contextFor(project, clipId).currentId ? 'recorded take' : `candidate ${take.id.slice(0, 8)} · ${take.duration.toFixed(2)}s`}`;
        } else throw new Error('Choose an available listening target.');
        label += context ? ' · in episode' : ' · isolated voice';
      }
      const spec = JSON.stringify(audition.plan),
        snapshot = audition.project || project;
      // A performance has only the episode's assets and the selected recording
      // resolved above. No need to enumerate unrelated libraries or sync versions.
      const allowed = ['candidate', 'current', 'original'].includes(kind)
        ? new Map(snapshot.assets.map(a => [a.src, a.duration]))
        : await auditionAssets(storage, doc);
      const plan = validatePlan(spec, allowed);
      await validateAudioFiles(storage, audition.plan, native);
      const current = await read(storage);
      assertSource(current, source);
      if (current.revision !== revision)
        throw new Error('The episode changed during preparation. Choose the target again.');
      preparedAuditionProjects.set(doc, {owner: `audition:${source}:${ticket}`, spec, project: snapshot, plan});
      return {
        ...blank,
        ok: true,
        error: '',
        label,
        lanes: [],
        duration: audition.plan.duration,
        spec,
        windowStart: audition.windowStart,
        focusStart: audition.focusStart,
        focusEnd: audition.focusEnd,
        focusIds: audition.focusIds || [],
      };
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  auditionWave: async ([source, revision, spec, kind, id, owner, focusStart, focusEnd, focusIds], _store, storage) => {
    const blank = {ok: false, error: '', owner, lanes: []};
    try {
      const doc = await readDocument(storage),
        project = currentProject(doc);
      assertSource(project, source);
      if (project.revision !== revision || !owner.startsWith(`audition:${source}:`))
        throw new Error('This audition changed.');
      const prepared = preparedAudition(doc, owner, spec),
        plan = prepared?.plan ?? validatePlan(spec, await auditionAssets(storage, doc));
      let snapshot = project;
      if (prepared) snapshot = prepared.project;
      else if (
        kind === 'quality' ||
        kind.startsWith('pronunciation-') ||
        kind === 'voice-reference' ||
        kind.startsWith('mix-') ||
        kind === 'transcription' ||
        kind === 'music' ||
        kind.startsWith('sync-')
      ) {
        throw new Error('This listening target changed. Choose it again.');
      } else if (['proposal', 'proposal-before', 'proposal-whole', 'proposal-before-whole'].includes(kind)) {
        const item = (await readMailbox(storage, source)).entries.find(e => e.proposal.id === id);
        if (!item) throw new Error('This proposal is unavailable.');
        snapshot = proposalAudition(doc, item.proposal, kind.startsWith('proposal-before')).project!;
      } else if (['note', 'receipt', 'history', 'history-before'].includes(kind))
        snapshot = savedAudition(doc, await readReview(storage, source), kind, id, true).audition.project || project;
      return {...blank, ok: true, lanes: await wavesFor(storage, doc, plan, snapshot, focusStart, focusEnd, focusIds)};
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  momentWave: async ([source, revision, kind, id, context], _store, storage) => {
    const blank = {
      ok: false,
      error: '',
      source,
      revision,
      ticket: 0,
      id,
      label: '',
      duration: 0,
      spec: '',
      windowStart: 0,
      focusStart: 0,
      focusEnd: 0,
      focusIds: [],
      lanes: [],
    };
    if (!['note', 'receipt', 'history', 'history-before'].includes(kind) || !id) return blank;
    try {
      const doc = await readDocument(storage);
      assertSource(currentProject(doc), source);
      if (currentProject(doc).revision !== revision)
        throw new Error('The episode changed. Reopen this listening moment.');
      const {audition, label} = savedAudition(doc, await readReview(storage, source), kind, id, context);
      return {
        ...blank,
        ok: true,
        label,
        duration: audition.plan.duration,
        windowStart: audition.windowStart,
        focusStart: audition.focusStart,
        focusEnd: audition.focusEnd,
        focusIds: audition.focusIds || [],
        lanes: await wavesFor(
          storage,
          doc,
          audition.plan,
          audition.project,
          audition.focusStart,
          audition.focusEnd,
          audition.focusIds || [],
        ),
      };
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
} satisfies Partial<Sources>;
