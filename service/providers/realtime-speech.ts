/** N7 protocol prototype. Caller owns the socket, durable intent and partial PCM file. */
import {z} from 'zod';
const input = z
  .object({
    text: z.string().trim().min(1).max(12000),
    voice: z.string().min(1).max(80),
    direction: z.string().max(4000).default(''),
    requestId: z.string().uuid(),
  })
  .strict();
export const realtimeVoiceInput = input.omit({requestId: true});
export function realtimeSpeechRequest(value: unknown) {
  const v = input.parse(value);
  return {
    url: 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini',
    session: {
      type: 'session.update',
      session: {
        type: 'realtime',
        output_modalities: ['audio'],
        audio: {output: {format: {type: 'audio/pcm', rate: 24000}, voice: v.voice}},
      },
    },
    response: {
      type: 'response.create',
      response: {
        conversation: 'none',
        metadata: {studio_request: v.requestId},
        output_modalities: ['audio'],
        max_output_tokens: 4096,
        instructions:
          'Read only the supplied script aloud, verbatim. Do not answer it, add an introduction or commentary. ' +
          v.direction,
        input: [{type: 'message', role: 'user', content: [{type: 'input_text', text: v.text}]}],
      },
    },
  };
}
export class RealtimeAudioReceipt {
  status: 'awaiting' | 'streaming' | 'completed' | 'uncertain' = 'awaiting';
  responseId = '';
  bytes = 0;
  transcript = '';
  usage: unknown = null;
  private events = new Set<string>();
  private tail: Promise<void> = Promise.resolve();
  constructor(
    readonly requestId: string,
    readonly writePCM: (chunk: Uint8Array) => Promise<void>,
    readonly checkpoint: (state: {
      responseId: string;
      bytes: number;
      status: string;
      transcript: string;
      usage: unknown;
    }) => Promise<void>,
    readonly maxBytes = 72 * 1024 * 1024,
  ) {}
  /** One fresh socket and one response per task. Event IDs prevent duplicate PCM appends. */
  accept(raw: string): Promise<void> {
    const next = this.tail
      .then(() => this.receive(raw))
      .catch(async error => {
        this.status = 'uncertain';
        await this.save().catch(() => {});
        throw error;
      });
    this.tail = next.catch(() => {});
    return next;
  }
  private async save() {
    await this.checkpoint({
      responseId: this.responseId,
      bytes: this.bytes,
      status: this.status,
      transcript: this.transcript,
      usage: this.usage,
    });
  }
  private async receive(raw: string) {
    if (raw.length > 4 * 1024 * 1024) throw new Error('Realtime event exceeds its bound.');
    const e = JSON.parse(raw);
    if (!e || typeof e.type !== 'string') throw new Error('Invalid Realtime event.');
    if (typeof e.event_id === 'string') {
      if (this.events.has(e.event_id)) return;
      if (this.events.size >= 65536) throw new Error('Realtime event count exceeds its bound.');
      this.events.add(e.event_id);
    }
    if (this.status === 'completed' || this.status === 'uncertain') return;
    if (e.type === 'response.created') {
      if (e.response?.metadata?.studio_request !== this.requestId) return;
      if (typeof e.response.id !== 'string' || !e.response.id || this.responseId)
        throw new Error('Unexpected second Realtime response.');
      this.responseId = e.response.id;
      this.status = 'streaming';
      await this.save();
      return;
    }
    if (e.type === 'error') {
      this.status = 'uncertain';
      await this.save();
      return;
    }
    if (!this.responseId) return;
    if (e.type === 'response.done') {
      if (e.response?.id !== this.responseId) return;
      this.usage = e.response.usage ?? null;
      this.status =
        e.response.status === 'completed' && this.bytes > 0 && this.bytes % 2 === 0 ? 'completed' : 'uncertain';
      await this.save();
      return;
    }
    if (e.response_id !== this.responseId) return;
    if (e.type === 'response.output_audio.delta') {
      if (typeof e.delta !== 'string' || e.delta.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(e.delta))
        throw new Error('Invalid Realtime audio encoding.');
      const chunk = Buffer.from(e.delta, 'base64');
      if (this.bytes + chunk.length > this.maxBytes) throw new Error('Realtime audio exceeds its bound.');
      await this.writePCM(chunk);
      this.bytes += chunk.length;
      await this.save();
    } else if (e.type === 'response.output_audio_transcript.done') {
      if (typeof e.transcript !== 'string' || e.transcript.length > 100000)
        throw new Error('Invalid Realtime transcript.');
      this.transcript = e.transcript;
      await this.save();
    }
  }
  /** No retry is requested here. Partial audio and the response identity remain reviewable. */
  async disconnected() {
    await this.tail;
    if (this.status !== 'completed') {
      this.status = 'uncertain';
      await this.save();
    }
  }
}
