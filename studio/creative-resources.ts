/** Show pronunciation memory and immutable music provenance travel with their source. */
import {z} from 'zod';
export const publicLink = z
  .string()
  .url()
  .max(2000)
  .refine(value => {
    try {
      const u = new URL(value);
      return u.protocol === 'https:' && !u.username && !u.password;
    } catch {
      return false;
    }
  }, 'Use a public HTTPS source link.');
/** Evidence kinds that cite a public page; each needs an HTTPS `url`. */
export const linkedEvidenceKinds = ['dictionary', 'recording', 'article'] as const;
/** Evidence that may have no public page: the owner's by-ear call, the speaker's own statement, an internal document. */
export const unlinkedEvidenceKinds = ['owner', 'speaker', 'internal'] as const;
export const evidenceKinds = [...linkedEvidenceKinds, ...unlinkedEvidenceKinds] as const;
export type EvidenceKind = (typeof evidenceKinds)[number];
const evidenceLink = z
  .string()
  .url()
  .max(2000)
  .refine(value => {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password;
  }, 'Use a public HTTPS source link. For owner, speaker or internal evidence, omit url and put the internal location in reference.');
export const evidence = z
  .object({
    url: evidenceLink.optional(),
    title: z.string().trim().min(1).max(300),
    excerpt: z.string().max(1000),
    retrieved: z.number().int().nonnegative(),
    kind: z.enum(evidenceKinds),
    /** Free-text pointer for evidence without a public page (a file path, document name, or "by ear, 2026-11-19"). */
    reference: z.string().trim().max(500).optional(),
    audio: publicLink.optional(),
  })
  .strict()
  .refine(v => v.url !== undefined || !(linkedEvidenceKinds as readonly string[]).includes(v.kind), {
    message:
      'Dictionary, recording and article evidence needs a public HTTPS source link. Use kind owner, speaker or internal for evidence without one.',
    path: ['url'],
  });
export type Evidence = z.infer<typeof evidence>;
/** Plain label for an evidence kind, for app screens and agent summaries. */
export function evidenceKindLabel(kind: string) {
  return (
    (
      {
        dictionary: 'Dictionary',
        recording: 'Recording',
        article: 'Article',
        owner: 'Owner’s call (by ear)',
        speaker: 'Speaker’s own statement',
        internal: 'Internal document',
      } as Record<string, string>
    )[kind] ?? kind
  );
}
export const pronunciationAlternative = z
  .object({
    id: z.string().uuid(),
    rendering: z.string().trim().min(1).max(300),
    notation: z.enum(['respelling', 'ipa', 'provider']),
    note: z.string().max(1000),
    sources: z.array(evidence).min(1).max(12),
  })
  .strict();
/** The owner, or the agent connection (its id and label) that chose a show pronunciation. */
export const pronunciationChooser = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('owner')}).strict(),
  z.object({kind: z.literal('agent'), connection: z.string().min(1).max(64), label: z.string().max(160)}).strict(),
]);
export type PronunciationChooser = z.infer<typeof pronunciationChooser>;
/** "Chosen by Pod Bot", "Chosen by you"; '' when nothing is chosen. Choices from before R3 were the owner's. */
export function chooserLabel(entry: {chosen: string | null; chosenBy?: PronunciationChooser}) {
  if (entry.chosen === null) return '';
  return entry.chosenBy?.kind === 'agent' ? `Chosen by ${entry.chosenBy.label || 'an agent'}` : 'Chosen by you';
}
export const pronunciationEntry = z
  .object({
    id: z.string().uuid(),
    term: z.string().trim().min(1).max(160),
    locale: z.string().min(2).max(50),
    meaning: z.string().max(1000),
    alternatives: z.array(pronunciationAlternative).max(20),
    chosen: z.string().uuid().nullable(),
    /** pending = needs research, researched = alternatives but none chosen, chosen = the owner chose one.
     * Stored normalized by pronunciationStatus; only `pending` on an unchosen entry with alternatives is a free choice. */
    status: z.enum(['pending', 'researched', 'chosen']).optional(),
    /** Who made the current choice (R3). Set by the service on save; whatever a client sends is ignored. */
    chosenBy: pronunciationChooser.optional(),
    /** When the current choice was made (epoch ms), set with chosenBy. */
    chosenAt: z.number().int().nonnegative().optional(),
    revision: z.number().int().nonnegative(),
  })
  .strict()
  .refine(
    v => v.chosen === null || v.alternatives.some(a => a.id === v.chosen),
    'Choose a retained pronunciation alternative.',
  )
  .refine(
    v => new Set(v.alternatives.map(a => a.id)).size === v.alternatives.length,
    'Pronunciation alternatives must have unique identities.',
  );
export type PronunciationEntry = z.infer<typeof pronunciationEntry>;
export const pronunciationStatuses = ['pending', 'researched', 'chosen'] as const;
export type PronunciationStatus = (typeof pronunciationStatuses)[number];
/** Chosen wins; no alternatives is always pending; otherwise an explicit `pending` mark is kept, else researched. */
export function pronunciationStatus(entry: {
  chosen: string | null;
  alternatives: unknown[];
  status?: PronunciationStatus;
}): PronunciationStatus {
  if (entry.chosen !== null) return 'chosen';
  if (!entry.alternatives.length) return 'pending';
  return entry.status === 'pending' ? 'pending' : 'researched';
}
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a YYYY-MM-DD date.');
/** The owner's own license for a track they supplied: who granted it, on what terms, and where. */
export const ownerLicense = z
  .object({
    licensor: z.string().trim().min(1).max(300),
    name: z.string().trim().min(1).max(160),
    type: z.enum(['library', 'sync', 'commissioned', 'owned', 'creative-commons', 'other']),
    url: publicLink.optional(),
    excerpt: z.string().max(4000).optional(),
    territory: z.string().max(160).optional(),
    expires: day.optional(),
    document: z
      .object({
        hash: z.string().regex(/^[a-f0-9]{64}$/),
        bytes: z
          .number()
          .int()
          .positive()
          .max(4 * 1024 * 1024),
        name: z.string().min(1).max(200),
        contentType: z.enum(['application/pdf', 'text/plain', 'image/png', 'image/jpeg']),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(v => !!v.url || !!v.excerpt?.trim(), 'Give the license URL or a text excerpt of its terms.');
export type OwnerLicense = z.infer<typeof ownerLicense>;
export const musicCredit = z
  .object({
    id: z.string().uuid(),
    catalog: z.enum(['openverse', 'submitted', 'owner']),
    title: z.string().min(1).max(300),
    creator: z.string().max(300),
    /** Empty only for an owner track without a public page. */
    source: z.literal('').or(publicLink),
    license: z.string().min(1).max(160),
    licenseVersion: z.string().max(30),
    licenseURL: z.literal('').or(publicLink),
    attribution: z.string().max(4000),
    retrieved: z.number().int().nonnegative(),
    ownerLicense: ownerLicense.optional(),
  })
  .strict()
  .refine(
    v => (v.catalog === 'owner' ? !!v.ownerLicense : !!v.source && !!v.licenseURL && !v.ownerLicense),
    'Music credits need their source and license link; owner tracks need their license record.',
  );
export type MusicCredit = z.infer<typeof musicCredit>;
export function attributionText(credits: MusicCredit[]) {
  return [...new Map(credits.map(c => [c.id, musicCredit.parse(c)])).values()]
    .map(c =>
      [
        c.title,
        c.creator ? 'By ' + c.creator : '',
        c.source,
        c.license + (c.licenseVersion ? ' ' + c.licenseVersion : ''),
        c.licenseURL,
        c.ownerLicense ? 'Licensed from ' + c.ownerLicense.licensor : '',
        c.attribution,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n');
}
export function selectedPronunciation(entry: PronunciationEntry) {
  const value = pronunciationEntry.parse(entry);
  return value.alternatives.find(a => a.id === value.chosen) ?? null;
}
