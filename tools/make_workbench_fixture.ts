import {workbenchHistory} from '../studio/workbench-fixture';
import {openDocument, commit, editGain, currentProject} from '../studio/model';
import {packDocument} from '../studio/document-codec';
const minutes = Number(process.argv[2]),
  path = process.argv[3],
  edits = Number(process.argv[4] || 0),
  mode = process.argv[5] || 'gain',
  passages = Number(process.argv[6] || minutes * 10);
if (
  ![10, 60].includes(minutes) ||
  !path ||
  !Number.isInteger(edits) ||
  edits < 0 ||
  edits > 5000 ||
  !['gain', 'mixed', 'split', 'remove'].includes(mode) ||
  !Number.isInteger(passages) ||
  passages < 2 ||
  passages > 2000
)
  throw new Error(
    'Usage: bun tools/make_workbench_fixture.ts <10|60> <scratch-project.json> [0..5000 edits] [gain|mixed|split|remove] [passages]',
  );
const doc = workbenchHistory(minutes as 10 | 60, edits, mode as 'gain' | 'mixed' | 'split' | 'remove', passages);
const body = JSON.stringify(packDocument(doc));
await Bun.write(path, body);
console.log(
  JSON.stringify({
    path,
    minutes,
    clips: currentProject(doc).segments.length,
    revisions: doc.states.length,
    bytes: new TextEncoder().encode(body).length,
    synthetic: true,
    note: 'Repeated bundled system-voice recording; no provider calls.',
  }),
);
