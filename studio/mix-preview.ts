/** A local, sampled view of the actual deterministic mixer envelope. No destructive edit. */
import {editClipMix, mixGain, type ClipMix} from './mix-controls';
import {renderSpec, type Project} from './model';
export function mixDraft(
  project: Project,
  id: string,
  role: string,
  fadeIn: string,
  fadeOut: string,
  duck: boolean,
  floor: string,
  attack: string,
  release: string,
  at: number,
  solo = '',
  hold = '0',
) {
  const values = [fadeIn, fadeOut, floor, attack, release, hold];
  if (values.some(v => !v.trim() || !Number.isFinite(Number(v))))
    throw new Error('Enter finite fade and ducking values.');
  if (!['speech', 'music', 'sound'].includes(role)) throw new Error('Choose an audio role.');
  const config: ClipMix = {
      fadeIn: Number(fadeIn),
      fadeOut: Number(fadeOut),
      ...(duck
        ? {
            duck: {
              floor: Number(floor) / 100,
              attack: Number(attack),
              release: Number(release),
              ...(Number(hold) > 0 ? {hold: Number(hold)} : {}),
            },
          }
        : {}),
    },
    after = editClipMix(project, id, role as 'speech' | 'music' | 'sound', config),
    clip = after.segments.find(c => c.id === id)!,
    span = clip.end - clip.start,
    start = Math.max(clip.start, Math.min(clip.end - Math.min(20, span), at - 5)),
    end = Math.min(clip.end, start + 20),
    plan = renderSpec(after, solo),
    rendered = plan.clips.find(c => c.id === id)!,
    spec = rendered.mix!,
    // Hold bridges a gap to the region on either side, so those neighbours stay in the window.
    reach = Math.max(config.duck?.hold ?? 0, config.duck?.release ?? 0, config.duck?.attack ?? 0),
    speech = (plan.speech ?? []).filter(v => v.end + reach >= start && v.start - reach <= end),
    gains = Array.from({length: 401}, (_, index) =>
      mixGain(spec, start + ((end - start) * index) / 400 - clip.start, speech, plan.origin ?? 0, rendered.start),
    ),
    // Swells above unity scale the drawing so the curve stays inside the frame.
    scale = Math.max(1, ...gains),
    points = gains
      .map((gain, index) => (index ? 'L' : 'M') + (index / 4).toFixed(2) + ',' + (76 - (gain / scale) * 72).toFixed(2))
      .join(' ');
  return {
    project: after,
    config: JSON.stringify({role, mix: config, start, end, solo}),
    path: points,
    start,
    end,
    duration: span,
    level: rendered.gain,
  };
}
