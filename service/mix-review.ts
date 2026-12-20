import type {Analysis} from './mix-analysis';
import type {Segment} from '../studio/model';

const advice: Record<string, string> = {
  channel_loss: 'Check the source channels and pan. Restore the missing side from a clean take before adjusting gain.',
  inverted_channel:
    'Compare stereo and mono playback. Check the polarity of each source channel before replacing the affected take.',
  dropout: 'Audition the gap and check the script. Restore missing speech from the original take or replace the line.',
  silence_gap: 'Check the intended beat and tighten only an accidental gap.',
  edge_silence: 'Trim excess silence at the episode boundary after checking fades.',
  click: 'Inspect the waveform at the marked sample. Repair the transient or move the cut to a zero crossing.',
  crackle: 'Audition the passage for repeated transients and replace the damaged audio if needed.',
  pop: 'Check for a bass thump. Apply local de-plosive processing to the source if confirmed.',
  hum: 'Check for mains hum on the source. Audition a narrow notch at the reported frequency.',
  level_dip: 'Compare speech on both sides. Isolate the quiet phrase and adjust only its gain.',
  internal_pause: 'Check the script and breathing before shortening this pause.',
  clipping: 'Check the original take for distortion. Replace clipped source audio before adjusting gain.',
  possible_clipping: 'Compare the source with the mix. Replace baked-in distortion or reduce excessive mix gain.',
  guard_active: 'Check overlapping tracks and lower the offending gain before the master guard.',
  music_hot: 'Lower the bed during speech or increase ducking. Verify the dialogue remains clear.',
  bed_swell: 'Lengthen the duck release across short pauses and audition the next line.',
  loud_line: 'Compare this line with the same speaker and reduce its gain if needed.',
  quiet_line: 'Check the source and headroom before raising the line gain.',
  silent_line: 'Check mute, source range and take availability before restoring dialogue.',
  slow_line: 'Check for deliberate emphasis or extra silence before tightening delivery.',
  fast_line: 'Check intelligibility and consider a slower take.',
  abrupt_music_start: 'Add a short fade-in at this exposed music edge.',
  abrupt_music_end: 'Add a short fade-out at this exposed music edge.',
  loop_seam_under_speech: 'Audition a longer crossfade across this music loop.',
  duplicate: 'Compare both occurrences against the script before removing a repeat.',
  noise: 'Solo the source to distinguish noise from intended music. Clean the source only if confirmed.',
  bandwidth: 'Check for a low-quality source or unintended filter. Restore the full-bandwidth take.',
  reverb: 'Compare room tone with adjacent takes. Prefer a drier source if the voice sounds distant.',
};

export function recommendation(kind: string, bed: Segment | undefined, margin: number | null) {
  const action = advice[kind] ?? 'Audition this passage before editing.';
  if (kind === 'bed_swell' && bed?.mix?.duck && (bed.mix.duck.hold ?? 0) < 1.3)
    return {
      action: 'Preview holding the bed through speech gaps shorter than 1.3 seconds.',
      operation: {kind: 'duck' as const, clip: bed.id, hold: 1.3},
    };
  // Only propose a whole-clip attenuation for a single, fully measured music bed.
  if (kind === 'music_hot' && bed && bed.gain > 0 && margin !== null && margin < 12) {
    const gain = Math.round(bed.gain * 10 ** (Math.max(-30, margin - 18) / 20) * 10000) / 10000;
    if (gain > 0 && gain < bed.gain)
      return {
        action: action + ' Preview this whole-clip reduction, including any music-only sections.',
        operation: {kind: 'gain' as const, clip: bed.id, gain},
      };
  }
  return {action};
}

type Cue = Analysis['findings'][number];
const gap: Record<string, number> = {music_hot: 1.2, guard_active: 0.8, bed_swell: 1, hum: 1};
const symptoms: Record<string, string[]> = {
  clipping: ['guard_active', 'crackle', 'click', 'pop'],
  possible_clipping: ['guard_active', 'crackle', 'click', 'pop'],
  dropout: ['internal_pause'],
  silence_gap: ['internal_pause'],
  inverted_channel: ['click'],
  channel_loss: ['click'],
};
function priority(f: Cue) {
  if (
    f.severity === 'high' ||
    ['possible_clipping', 'channel_loss', 'inverted_channel', 'silent_line', 'music_hot'].includes(f.kind)
  )
    return 1;
  if (f.severity === 'low' || ['internal_pause', 'guard_active', 'duplicate'].includes(f.kind)) return 3;
  return 2;
}

/** Filter before grouping so a check-specific request can recover supporting evidence.
 * Never mutate memoized results. Keep the original time of a primary defect. */
export function review(input: Cue[]) {
  const groups: (Cue & {priority: number; occurrences: number; related: Record<string, number>})[] = [];
  const latest = new Map<string, (typeof groups)[number]>();
  for (const f of input) {
    const key = JSON.stringify([f.kind, f.clips.map(c => c.clipId)]);
    const prev = latest.get(key);
    if (prev && gap[f.kind] !== undefined && f.start - prev.end <= gap[f.kind] && f.end - prev.start <= 60) {
      prev.end = Math.max(prev.end, f.end);
      prev.occurrences++;
      continue;
    }
    const g = {...f, priority: priority(f), occurrences: 1, related: {} as Record<string, number>};
    latest.set(key, g);
    groups.push(g);
  }
  const primary = groups.filter(g => symptoms[g.kind]);
  return groups
    .filter(g => {
      const parent = primary.find(
        p =>
          symptoms[p.kind].includes(g.kind) &&
          g.start >= p.start - 0.2 &&
          g.end <= p.end + 0.2 &&
          g.clips.some(c => p.clips.some(d => c.clipId === d.clipId)),
      );
      if (!parent) return true;
      parent.related[g.kind] = (parent.related[g.kind] ?? 0) + g.occurrences;
      return false;
    })
    .sort((a, b) => a.priority - b.priority || a.start - b.start);
}
