/** Portable description of the actual heard window; contains identities, never audio bytes. */
import {z} from 'zod';
import {
  duckConfig,
  clipMix,
  automationList,
  sliceRenderPlan,
  spliceConfig,
  EQUAL_POWER,
  GAIN_LIMIT,
  MASTER_GAIN_MAX,
  MASTER_GAIN_MIN,
  type RenderPlan,
} from './mix-controls';
import {renderSpec, type Project} from './model';
const time = z.number().finite().min(0).max(7200),
  src = z.string().regex(/^(?:assets\/[A-Za-z0-9_-]+\.wav|app:\/data\/(?:recordings\/)?[a-fA-F0-9-]{36}\.wav)$/);
export const deliveryRole = z.enum(['speech', 'music', 'sound']);
export const heardPlan = z
  .object({
    duration: time,
    origin: time.optional(),
    master: z.number().finite().min(MASTER_GAIN_MIN).max(MASTER_GAIN_MAX).optional(),
    speech: z
      .array(z.object({start: time, end: time}).strict())
      .max(2000)
      .optional(),
    clips: z
      .array(
        z
          .object({
            id: z.string().min(1).max(160),
            src,
            start: time,
            sourceStart: time,
            sourceEnd: time,
            gain: z.number().min(0).max(GAIN_LIMIT),
            mix: z
              .object({
                fadeIn: z.number().min(0).max(30),
                fadeOut: z.number().min(0).max(30),
                span: z.number().positive().max(7200),
                offset: time,
                duck: duckConfig.optional(),
                automation: automationList.optional(),
                curveIn: z.literal(EQUAL_POWER).optional(),
                curveOut: z.literal(EQUAL_POWER).optional(),
                splice: spliceConfig.optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(2000),
  })
  .strict()
  .superRefine((p, c) => {
    if (p.duration <= 0 || (p.origin ?? 0) + p.duration > 7200 + 2 / 44100)
      c.addIssue({code: 'custom', message: 'Invalid heard clock.'});
    for (const s of p.speech ?? [])
      if (s.end <= s.start) c.addIssue({code: 'custom', message: 'Invalid heard voice interval.'});
    for (const s of p.clips)
      if (
        s.sourceEnd <= s.sourceStart ||
        s.start + s.sourceEnd - s.sourceStart > p.duration + 2 / 44100 ||
        (s.mix && (s.mix.offset + s.sourceEnd - s.sourceStart > s.mix.span + 2 / 44100 || (s.mix.duck && !p.speech)))
      )
        c.addIssue({code: 'custom', message: 'Invalid heard clip context.'});
  });
export {clipMix as deliveryMix};
export function capturedMix(project: Project, at: number, end: number, solo: string): RenderPlan {
  const first = Math.max(0, at - 0.75),
    last = Math.min(project.duration, Math.max(at, end) + 1.25),
    plan = sliceRenderPlan(renderSpec(project, solo), first, last);
  // The record keeps voice timing only: a scene-break flag (`open`) is the renderer's, and the published note format
  // (and the live service) refuses it.
  if (plan.speech)
    plan.speech = plan.speech
      .filter(s => s.end >= first - 10 && s.start <= last + 5)
      .map(s => ({start: s.start, end: s.end}));
  return plan;
}
type HeardNote = {anchor?: {heard?: {speech?: Record<string, unknown>[]}}};
const dropBreaks = (notes: unknown) => {
  let changed = false;
  if (Array.isArray(notes))
    for (const n of notes as HeardNote[])
      for (const s of n?.anchor?.heard?.speech ?? [])
        if (s && typeof s === 'object' && 'open' in s) {
          delete s.open;
          changed = true;
        }
  return changed;
};
/**
 * Notes captured before the heard record stopped taking scene-break flags carry `open` on their voice regions, which
 * the sync format refuses (it blocked taking every newer version). Removes it in place; true when anything changed.
 */
export function withoutHeardBreaks(review: unknown) {
  const r = review as {
    markers?: unknown;
    receipts?: {snapshot?: unknown}[];
    pending?: {payload?: {notes?: unknown}};
  } | null;
  if (!r || typeof r !== 'object') return false;
  let changed = dropBreaks(r.markers);
  for (const receipt of Array.isArray(r.receipts) ? r.receipts : []) changed = dropBreaks(receipt?.snapshot) || changed;
  return dropBreaks(r.pending?.payload?.notes) || changed;
}
