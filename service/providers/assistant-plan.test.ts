import {test, expect} from 'bun:test';
import {makeProject} from '../../studio/model';
import {assistantRequest, assistantPlan} from './assistant-plan';
const id = '11111111-1111-4111-8111-111111111111';
const response = (plan: unknown) => ({
  id: 'response-example',
  status: 'completed',
  output: [{type: 'message', content: [{type: 'output_text', text: JSON.stringify(plan)}]}],
});
test('assistant receives an isolated bounded edit context and returns a guarded proposal, never an applied edit', () => {
  const p = makeProject(),
    request = assistantRequest(p, 'Lower Maya a little.');
  expect(request.body.store).toBe(false);
  expect(request.body.max_output_tokens).toBe(4096);
  expect(request.body.text.format.strict).toBe(true);
  const result = assistantPlan(
    p,
    id,
    response({
      message: 'I suggest a quieter welcome.',
      label: 'Quieter welcome',
      operations: [{kind: 'gain', clip: '1', gain: 0.7}],
    }),
  );
  expect(result.proposal?.source).toBe(p.src);
  expect(result.proposal?.operations[0].kind).toBe('gain');
  expect(p.segments[0].gain).toBe(1);
  expect(
    assistantPlan(p, id, response({message: 'Which speaker?', label: 'Clarification', operations: []})).proposal,
  ).toBeNull();
});
test('refusal, incomplete output, invalid clip and command-like fields never become an accepted plan', () => {
  const p = makeProject();
  expect(() => assistantRequest(p, ' ')).toThrow();
  expect(() => assistantPlan(p, id, {id: 'response', status: 'incomplete', output: []})).toThrow();
  expect(() =>
    assistantPlan(p, id, {
      id: 'response',
      status: 'completed',
      output: [{type: 'message', content: [{type: 'refusal', refusal: 'No'}]}],
    }),
  ).toThrow('declined');
  expect(() =>
    assistantPlan(
      p,
      id,
      response({message: 'Done', label: 'Bad clip', operations: [{kind: 'gain', clip: 'not-a-clip', gain: 0.5}]}),
    ),
  ).toThrow();
  expect(() =>
    assistantPlan(p, id, response({message: 'Done', label: 'Commands', operations: [], shell: 'run'})),
  ).toThrow();
  expect(() =>
    assistantPlan(
      p,
      id,
      response({message: 'Done', label: 'Approve', operations: [{kind: 'gain', clip: '1', gain: 0.5, approved: true}]}),
    ),
  ).toThrow();
});
