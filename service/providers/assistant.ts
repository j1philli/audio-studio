import {acceptProposal} from '../../studio/proposals';
import {openDocument} from '../../studio/model';
/** Responses-backed assistant. Output becomes a pending edit proposal, never an applied edit. */
import {z} from 'zod';
import {Agents} from '../agents';
import {assistantRequest, assistantPlan} from './assistant-plan';
import type {TaskIntent} from './journal';
import {boundedJSON, explicitRejection, responseReceipt, type HTTPTransport} from './http-result';
import type {SpeechOutcome} from './xai-speech';
export const assistantInput = z
  .object({context: z.string().uuid(), prompt: z.string().trim().min(1).max(8000)})
  .strict();
function request(agents: Agents, intent: Readonly<TaskIntent>) {
  if (intent.provider !== 'openai' || intent.operation !== 'assistant')
    throw new Error('Unsupported assistant operation.');
  const input = assistantInput.parse(intent.input),
    context = agents.context(input.context),
    project = agents.project(context.id);
  if (
    intent.source.episode !== context.episode ||
    intent.source.revision !== project.revision ||
    intent.source.clips.some(id => !project.segments.some(c => c.id === id))
  )
    throw new Error('The assistant request does not match its shared episode state.');
  const wire = assistantRequest(project, input.prompt);
  if (Buffer.byteLength(JSON.stringify(wire.body)) > 2 * 1024 * 1024)
    throw new Error('The assistant context exceeds its size limit.');
  return {input, context, project, wire};
}
export function quoteAssistant(agents: Agents, intent: Readonly<TaskIntent>) {
  const {wire} = request(agents, intent);
  // Conservative long-context rates: input tokens <= UTF-8 bytes, plus bounded output.
  // 2026-11-17 gpt-6.2-sol ceilings: $4/M input, $15/M output tokens.
  return Buffer.byteLength(JSON.stringify(wire.body)) * 4 + 4096 * 15;
}
export async function runAssistant(
  agents: Agents,
  intent: Readonly<TaskIntent>,
  key: string,
  taskId: string,
  checkpoint: (receipt: unknown) => void,
  transport: HTTPTransport = fetch,
  publish: <T>(run: () => T) => T = run => run(),
): Promise<SpeechOutcome> {
  const {input, project, wire} = request(agents, intent);
  if (!key || /[\u0000-\u0020\u007f]/.test(key))
    return {
      kind: 'rejected' as const,
      receipt: {provider: 'openai', classification: 'local-validation', submitted: false},
    };
  let receipt: unknown = {provider: 'openai', submitted: true};
  try {
    const response = await transport(wire.url, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
      body: JSON.stringify(wire.body),
      signal: AbortSignal.timeout(180000),
    });
    receipt = responseReceipt('openai', response);
    checkpoint(receipt);
    if (!response.ok)
      return (await explicitRejection(response))
        ? {kind: 'rejected' as const, receipt}
        : {
            kind: 'uncertain' as const,
            receipt,
            reason:
              'The assistant submission has an uncertain provider response. Inspect its request before trying again.',
          };
    const body = await boundedJSON(response);
    const complete = typeof body?.id === 'string' && !!body.id && body.status === 'completed';
    if (complete) {
      receipt = {...(receipt as object), responseId: body.id, usage: body.usage ?? null};
      checkpoint(receipt);
    }
    let parsed: ReturnType<typeof assistantPlan>;
    try {
      parsed = assistantPlan(project, taskId, body);
      if (parsed.proposal) acceptProposal(openDocument(project), parsed.proposal);
    } catch (error) {
      if (!complete) throw error;
      const refusal = Array.isArray(body.output)
        ? body.output
            .flatMap((o: any) => (Array.isArray(o?.content) ? o.content : []))
            .find((c: any) => c?.type === 'refusal')
        : null;
      const reason = (error as Error).message,
        classification = refusal ? 'refused' : reason.includes('no change') ? 'no-change' : 'invalid-plan';
      const message = refusal
        ? String(refusal.refusal || 'The assistant declined this request.').slice(0, 3800) + ' No edit was applied.'
        : classification === 'no-change'
          ? 'The response does not change this audio. No edit was applied.'
          : 'The assistant returned an unusable edit plan. No edit was applied; review the request or choose a passage more precisely.';
      receipt = {...(receipt as object), classification, validationReason: reason.slice(0, 1000)};
      checkpoint(receipt);
      return {
        kind: 'completed',
        receipt,
        artifact: {type: 'assistant', message, responseId: body.id, proposalId: null, classification},
      };
    }
    receipt = {...(receipt as object), responseId: parsed.responseId, usage: body.usage ?? null};
    checkpoint(receipt);
    const proposal = parsed.proposal
      ? publish(() =>
          agents.propose(
            {
              context: input.context,
              requestKey: 'assistant-task:' + taskId,
              label: parsed.proposal!.label,
              explanation: parsed.proposal!.explanation,
              operations: parsed.proposal!.operations,
            },
            true,
          ),
        )
      : null;
    return {
      kind: 'completed' as const,
      receipt,
      artifact: {
        type: 'assistant',
        message: parsed.message,
        responseId: parsed.responseId,
        proposalId: proposal?.id ?? null,
      },
    };
  } catch {
    return {
      kind: 'uncertain' as const,
      receipt,
      reason:
        'The assistant was submitted, but a complete validated result was not retained. No edit was applied and no automatic retry will be made.',
    };
  }
}
