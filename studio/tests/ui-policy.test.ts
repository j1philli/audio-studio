import {expect, test} from 'bun:test';
import {readdirSync} from 'node:fs';
import {answer} from '../app';
import {createLocalShow, defaultLibrary, readLibrary} from '../production';
import type {Storage, Store} from '../app.contract.d.ts';

// Exercise the actual pure Contract policies. No parallel TypeScript copy can
// drift from the functions that native views and controller derives call.
// Every studio contract except tests: a policy may live in any leaf file (policy.contract today).
const studioDir = new URL('../', import.meta.url);
const contract = (
  await Promise.all(
    readdirSync(studioDir)
      .filter(name => name.endsWith('.contract') && !name.endsWith('.test.contract'))
      .sort()
      .map(name => Bun.file(new URL(name, studioDir)).text()),
  )
).join('\n');
// Dependencies first: each policy may call the ones listed before it.
const names = [
  'routeControl',
  'episodeSectionRoute',
  'editorRoute',
  'scorePaneRoute',
  'clipPaneRoute',
  'episodeWorkspaceRoute',
  'providerTaskRoute',
  'settingsPushRoute',
  'agentConnectionRoute',
  'mcpAuthHeader',
  'mcpSetupCommand',
  'connectionLapsed',
  'markComposerRoute',
  'episodeSectionFor',
  'editorTransportRoute',
  'fullTransportRoute',
  'compactTransportRoute',
  'auditionTransportRoute',
  'browserTransportRoute',
  'keyboardTransportRoute',
  'auditionRepairRoute',
  'transportPresentation',
  'episodeShellRoute',
  'clipIdentity',
  'needsRouteParent',
  'navigationDisposition',
];
const policy: Record<string, (...args: any[]) => any> = {};
for (const name of names) {
  const line = contract.split('\n').find(line => line.startsWith(`fn ${name}(`));
  if (!line) throw new Error(`Missing production UI policy ${name}`);
  const signature = line.match(/^fn \w+\((.*?)\): (?:bool|string) = (.*)$/)!;
  const parameters = signature[1].split(',').map(parameter => parameter.trim().split(':')[0]);
  const expression = signature[2]
    .replace(/\band\b/g, '&&')
    .replace(/\bor\b/g, '||')
    .replace(/\bnot\b/g, '!');
  policy[name] = new Function(...Object.keys(policy), ...parameters, `return (${expression});`).bind(
    null,
    ...Object.values(policy),
  );
}

// transportPresentation(route, owned, audition, paused, available, at, expanded, wide)
test('outside the episode the mini-player shows only while playing or paused mid-episode', () => {
  for (const route of ['shows', 'show', 'production', 'storage', 'voices']) {
    for (const wide of [false, true]) {
      expect(policy.transportPresentation(route, false, false, true, true, 0, false, wide)).toBe('none');
      expect(policy.transportPresentation(route, false, false, true, true, 12, false, wide)).toBe('mini');
      expect(policy.transportPresentation(route, false, false, false, true, 0, false, wide)).toBe('mini');
      expect(policy.transportPresentation(route, false, false, false, false, 0, false, wide)).toBe('none');
    }
    expect(policy.editorTransportRoute(route)).toBe(false);
  }
  // Another episode's route, before it is the open one, offers the open episode's mini-player.
  expect(policy.transportPresentation('home', false, false, false, true, 3, false, false)).toBe('mini');
  for (const route of ['notfound', 'import', 'send', 'approval', 'newShow', 'range', 'outline', 'export']) {
    expect(policy.transportPresentation(route, false, false, false, true, 3, false, false)).toBe('none');
    expect(policy.transportPresentation(route, true, false, false, true, 3, false, false)).toBe('none');
  }
});

test('nothing under Settings plays: no player and no keyboard Play, playing or paused', () => {
  for (const route of [
    'settings',
    'connection',
    'providers',
    'providerWork',
    'providerReceipt',
    'connections',
    'deviceStorage',
  ]) {
    for (const owned of [false, true]) {
      for (const wide of [false, true]) {
        expect(policy.transportPresentation(route, owned, false, false, true, 7, false, wide)).toBe('none');
        expect(policy.transportPresentation(route, owned, false, true, true, 7, true, wide)).toBe('none');
      }
      expect(policy.keyboardTransportRoute(route, owned)).toBe(false);
    }
  }
  // Forms and sheets never borrow playback for their keyboard either.
  for (const route of ['send', 'approval', 'newShow', 'import', 'export', 'production', 'shows', 'show', 'voices']) {
    expect(policy.keyboardTransportRoute(route, true)).toBe(false);
  }
});

test('every episode section keeps one full transport; only pushed tools collapse, and never in a wide window', () => {
  for (const route of [
    'home',
    'performance',
    'clipMix',
    'produce',
    'agent',
    'review',
    'note',
    'receipt',
    'history',
    'revision',
    'sync',
    'syncCompare',
    'quality',
    'transcription',
  ]) {
    for (const wide of [false, true]) {
      expect(policy.transportPresentation(route, true, false, true, true, 0, false, wide)).toBe('full');
      expect(policy.transportPresentation(route, true, false, false, true, 4, false, wide)).toBe('full');
    }
    expect(policy.keyboardTransportRoute(route, true)).toBe(true);
    expect(policy.keyboardTransportRoute(route, false)).toBe(false);
  }
  // The four sections share one form, so a section switch never changes the player.
  const forms = ['home', 'produce', 'review', 'agent'].map(route =>
    policy.transportPresentation(route, true, false, true, true, 3, false, false),
  );
  expect(new Set(forms).size).toBe(1);
  for (const route of ['proposal', 'providerTask', 'generation', 'pronunciation', 'music', 'storage']) {
    expect(policy.transportPresentation(route, true, false, true, true, 0, false, false)).toBe('collapsed');
    expect(policy.transportPresentation(route, true, false, true, true, 0, true, false)).toBe('full');
    expect(policy.transportPresentation(route, true, false, true, true, 0, false, true)).toBe('full');
  }
  for (const route of [
    'home',
    'performance',
    'review',
    'note',
    'receipt',
    'history',
    'revision',
    'proposal',
    'sync',
    'syncCompare',
    'transcription',
    'pronunciation',
    'music',
    'quality',
    'clipMix',
  ]) {
    expect(policy.transportPresentation(route, true, true, true, true, 0, false, false)).toBe('preview');
  }
  expect(policy.transportPresentation('voices', false, true, true, true, 0, false, false)).toBe('preview');
  expect(policy.transportPresentation('providers', false, true, true, true, 0, false, false)).toBe('none');
  // Review is where marking matters most: it always has the full transport (layout.md P0-3).
  expect(policy.transportPresentation('review', true, false, true, true, 0, false, false)).toBe('full');
});

test('the episode header is shared by the four sections and a wide clip', () => {
  for (const route of ['home', 'produce', 'review', 'agent']) expect(policy.episodeShellRoute(route, false)).toBe(true);
  expect(policy.episodeShellRoute('performance', true)).toBe(true);
  expect(policy.episodeShellRoute('performance', false)).toBe(false);
  for (const route of ['note', 'history', 'proposal']) expect(policy.episodeShellRoute(route, true)).toBe(false);
  expect(policy.routeControl(2, 2, 'play')).toBe('play');
  expect(policy.routeControl(1, 2, 'play')).toBe('background-1-play');
});

test('named route sets: score and clip panes follow the window width; sections are the four shell roots', () => {
  expect(policy.scorePaneRoute('home', false)).toBe(true);
  expect(policy.scorePaneRoute('performance', false)).toBe(false);
  expect(policy.scorePaneRoute('performance', true)).toBe(true);
  expect(policy.clipPaneRoute('performance', false)).toBe(true);
  expect(policy.clipPaneRoute('home', false)).toBe(false);
  expect(policy.clipPaneRoute('home', true)).toBe(true);
  for (const route of ['home', 'performance']) expect(policy.editorRoute(route)).toBe(true);
  for (const route of ['home', 'produce', 'review', 'agent']) {
    expect(policy.episodeSectionRoute(route)).toBe(true);
    expect(policy.episodeWorkspaceRoute(route)).toBe(true);
  }
  for (const route of ['performance', 'note', 'receipt', 'history', 'revision', 'proposal', 'providerTask']) {
    expect(policy.episodeSectionRoute(route)).toBe(false);
    expect(policy.episodeWorkspaceRoute(route)).toBe(true);
  }
  for (const route of ['providerTask', 'providerReceipt']) expect(policy.providerTaskRoute(route)).toBe(true);
  expect(policy.providerTaskRoute('providerWork')).toBe(false);
  for (const route of [
    'connection',
    'providers',
    'providerWork',
    'providerReceipt',
    'voices',
    'connections',
    'newConnection',
    'connectionDetail',
  ])
    expect(policy.settingsPushRoute(route)).toBe(true);
  for (const route of ['deviceStorage', 'home', 'settings']) expect(policy.settingsPushRoute(route)).toBe(false);
});

test('a clip address wins immediately over saved selection and mismatched episode owners get no clip', () => {
  expect(policy.clipIdentity('audio-a', 'show-a', 'clip-3', 'audio-a', 'show-a', 'clip-1')).toBe('clip-3');
  expect(policy.clipIdentity('audio-a', 'show-a', '', 'audio-a', 'show-a', 'clip-2')).toBe('clip-2');
  expect(policy.clipIdentity('audio-b', 'show-a', 'clip-3', 'audio-a', 'show-a', 'clip-1')).toBe('');
  expect(policy.clipIdentity('audio-a', 'show-b', 'clip-3', 'audio-a', 'show-a', 'clip-1')).toBe('');
  expect(policy.clipIdentity('', '', '', 'audio-a', 'show-a', 'clip-2')).toBe('clip-2');
});

test('episode destinations group child routes by the visible workflow section', () => {
  for (const route of ['home', 'performance', 'clipMix']) expect(policy.episodeSectionFor(route)).toBe('edit');
  for (const route of ['produce', 'pronunciation', 'music', 'generation', 'storage'])
    expect(policy.episodeSectionFor(route)).toBe('produce');
  for (const route of [
    'review',
    'note',
    'receipt',
    'send',
    'quality',
    'transcription',
    'history',
    'revision',
    'sync',
    'syncCompare',
  ])
    expect(policy.episodeSectionFor(route)).toBe('review');
  for (const route of ['agent', 'proposal', 'providerTask', 'approval'])
    expect(policy.episodeSectionFor(route)).toBe('agents');
});

test('ordinary episode tools retain their caller while addressed details and new episodes get declared parents', () => {
  for (const route of ['music', 'pronunciation', 'quality', 'transcription']) {
    expect(policy.navigationDisposition(false, true, policy.needsRouteParent(route), true, true)).toBe('visit');
  }
  for (const route of ['generation', 'clipMix', 'note', 'proposal', 'revision', 'syncCompare']) {
    expect(policy.navigationDisposition(false, true, policy.needsRouteParent(route), false, true)).toBe('canonical');
    expect(policy.navigationDisposition(false, true, policy.needsRouteParent(route), true, true)).toBe('visit');
  }
  expect(policy.navigationDisposition(true, false, false, false, true)).toBe('existing');
  expect(policy.navigationDisposition(false, false, false, true, true)).toBe('canonical');
  expect(policy.navigationDisposition(false, false, false, true, false)).toBe('parent');
});

test('New episode creates a fresh draft for the requested show and preserves its previous script', async () => {
  const files = new Map<string, Uint8Array>();
  const library = createLocalShow(defaultLibrary(), 'Second show');
  files.set('app:/data/production.json', new TextEncoder().encode(JSON.stringify(library)));
  const storage = {
    fs: {
      flock: async () => ({unlock: async () => {}}),
      readFile: async (path: string) => {
        const value = files.get(path);
        if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return value;
      },
      atomicWriteFile: async (path: string, value: Uint8Array) => {
        files.set(path, value.slice());
      },
    },
  } as unknown as Storage;
  const store = {get: () => null, set: () => {}} as unknown as Store;
  const previous = await readLibrary(storage);
  const invoke = answer as (...args: any[]) => Promise<any>;
  expect((await invoke('createDraft', ['1', 'new-draft-test'], store, storage)).ok).toBe(true);
  const next = await readLibrary(storage);
  expect(next.selectedShow).toBe('1');
  expect(next.draft.script).toBe('');
  expect(next.draft.title).toBe('Untitled episode');
  expect(next.draft.id).not.toBe(previous.selectedDrafts!['1']);
  expect(next.drafts!['1'].find(draft => draft.id === previous.selectedDrafts!['1'])?.script).not.toBe('');
  expect(next.drafts!['2']).toEqual(previous.drafts!['2']);
  expect((await invoke('createDraft', ['missing-show', 'new-draft-test'], store, storage)).ok).toBe(false);
  expect((await readLibrary(storage)).draft.id).toBe(next.draft.id);
});

test('agent connection setup reads as an MCP client takes it, and a connection lapses at its expiry', () => {
  for (const route of ['connections', 'newConnection', 'connectionDetail'])
    expect(policy.agentConnectionRoute(route)).toBe(true);
  for (const route of ['connection', 'providers', 'pairedDevices'])
    expect(policy.agentConnectionRoute(route)).toBe(false);
  expect(policy.mcpAuthHeader('mcp_abc')).toBe('Authorization: Bearer mcp_abc');
  expect(policy.mcpSetupCommand('https://audio.example.com', 'mcp_abc')).toBe(
    'claude mcp add --transport http audio-studio https://audio.example.com/mcp --header "Authorization: Bearer mcp_abc"',
  );
  // The detail page can't show the credential again: its command names where it goes.
  expect(policy.mcpSetupCommand('https://audio.example.com', '<credential>')).toContain('Bearer <credential>"');
  expect(policy.connectionLapsed(1000, 999)).toBe(false);
  expect(policy.connectionLapsed(1000, 1000)).toBe(true);
  // Before the pages' clock first ticks, nothing reads as expired.
  expect(policy.connectionLapsed(1000, 0)).toBe(false);
  expect(policy.connectionLapsed(0, 5000)).toBe(false);
});
