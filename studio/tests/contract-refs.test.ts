import {expect, test} from 'bun:test';
import {readdirSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';

// Static guard for references the Contract compiler and `contract test` do not
// check (architecture review 2026-11-18, studio F4/F5):
// - route-name literals (`.name == "x"`, `[...].includes(route)`, `path("x", ...)`)
//   and `at "/url"` targets must match the `routes nav` block, in every studio contract
//   (app.contract, its members-*.contract files, policy.contract and the UI files);
// - `viewLocation` suffixes in studio/navigation.ts must match episode route patterns;
// - `expect state` / `clock until state` roots must be declared members;
// - literal testIds in `expect tree missing` must exist somewhere in the contracts,
//   otherwise the assertion can never fail.
// It reads source text only; it does not need the Exact toolchain.

const root = join(import.meta.dir, '..', '..');
const studio = join(root, 'studio');
const read = (path: string) => readFileSync(path, 'utf8');
const list = (dir: string, match: (name: string) => boolean) => {
  try {
    return readdirSync(dir)
      .filter(match)
      .sort()
      .map(name => join(dir, name));
  } catch {
    return [];
  }
};
const isTest = (name: string) => /\.test\.contract(\.in)?$/.test(name);
const sources = list(studio, name => name.endsWith('.contract') && !isTest(name));
const tests = [...list(studio, isTest), ...list(join(studio, 'tools'), isTest), ...list(join(root, 'tools'), isTest)];
const rel = (path: string) => relative(root, path);
const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

// Known vacuous assertions (testIds that exist nowhere). UI U1 fixed the last ones.
const knownVacuous = new Set<string>([]);

function routeTable() {
  const app = read(join(studio, 'app.contract'));
  const block = app.match(/^routes nav\n((?:[ \t]+.*\n|[ \t]*\n)+)/m);
  if (!block) throw new Error('studio/app.contract has no `routes nav` block');
  const routes = new Map<string, string>();
  for (const line of block[1].split('\n')) {
    // `name "/pattern"`, or a bare `notfound` (fallback route without a pattern).
    const route = line.match(/^\s+([A-Za-z_]\w*)(?:\s+"([^"]*)")?\s*$/);
    if (route) routes.set(route[1], route[2] ?? '');
  }
  return routes;
}
const routes = routeTable();
const segments = (path: string) => path.split('/').filter(Boolean);
const matchesPattern = (url: string, pattern: string) => {
  const actual = segments(url.split(/[?#]/)[0]),
    expected = segments(pattern);
  return actual.length === expected.length && expected.every((part, i) => part.startsWith(':') || part === actual[i]);
};

test('routes block parses', () => {
  expect(routes.size).toBeGreaterThan(10);
  expect(routes.has('home')).toBe(true);
});

test('route-name literals in contracts are declared routes', () => {
  const unknown: string[] = [];
  const check = (file: string, text: string, index: number, name: string, how: string) => {
    if (!routes.has(name)) unknown.push(`${rel(file)}:${lineOf(text, index)} ${how} "${name}"`);
  };
  for (const file of [...sources, ...tests]) {
    const text = read(file);
    for (const m of text.matchAll(
      /(?:\b(?:e|entry|destination|route)|\btop\(\w+\)|\.stack\.\d+\s*)\.name\s*[!=]=\s*"([^"]*)"/g,
    ))
      check(file, text, m.index!, m[1], '.name ==');
    // A policy fn's `route` parameter is a route name (policy.contract: `route == "performance"`).
    for (const m of text.matchAll(/\broute\s*[!=]=\s*"([^"]*)"/g)) check(file, text, m.index!, m[1], 'route ==');
    for (const m of text.matchAll(
      /\[((?:\s*"[^"]*"\s*,?)+)\]\.includes\(\s*(?:route\b|\w+\.name\b|top\(\w+\)\.name\b)/g,
    )) {
      for (const name of m[1].matchAll(/"([^"]*)"/g)) check(file, text, m.index!, name[1], 'includes list');
    }
    for (const m of text.matchAll(/\bpath\(\s*"([^"]*)"/g)) check(file, text, m.index!, m[1], 'path(');
  }
  expect(unknown).toEqual([]);
});

test('every members file is listed by the root and scanned by these checks', () => {
  // Studio's members live in studio/members-*.contract (architecture review, studio Stage 3);
  // the checks below read them like any other contract.
  const app = read(join(studio, 'app.contract'));
  const listed = [...app.matchAll(/^  members "\.\/([^"]+)"$/gm)].map(m => `studio/${m[1]}`).sort();
  const files = sources
    .map(file => rel(file))
    .filter(file => /^studio\/members-[\w-]+\.contract$/.test(file))
    .sort();
  expect(listed.length).toBeGreaterThan(10);
  expect(listed).toEqual(files);
  for (const file of files) expect(read(join(root, file))).toMatch(/^\/\/ .+\n(?:use .+\n)*\nmembers Studio\n/);
});

test('route-name lists live in policy.contract', () => {
  // A list of two or more route names is a named policy (studio F4): written once, in
  // policy.contract, and called by name from the root, its members files and the UI files.
  expect(sources.map(file => rel(file))).toContain('studio/policy.contract');
  const stray: string[] = [];
  for (const file of sources) {
    if (file.endsWith('/policy.contract')) continue;
    const text = read(file);
    for (const m of text.matchAll(
      /\[((?:\s*"[^"]*"\s*,?){2,})\]\.includes\(\s*(?:route\b|\w+\.name\b|top\(\w+\)\.name\b)/g,
    )) {
      stray.push(`${rel(file)}:${lineOf(text, m.index!)} [${m[1].trim()}]`);
    }
  }
  expect(stray).toEqual([]);
});

test('`at` URLs in contract tests match a declared route pattern', () => {
  const unmatched: string[] = [];
  const patterns = [...routes.values()].filter(Boolean);
  for (const file of tests) {
    const text = read(file);
    for (const m of text.matchAll(/^\s*at\s+"([^"]*)"/gm)) {
      if (!patterns.some(pattern => matchesPattern(m[1], pattern)))
        unmatched.push(`${rel(file)}:${lineOf(text, m.index!)} at "${m[1]}"`);
    }
  }
  expect(unmatched).toEqual([]);
});

test('viewLocation suffixes match episode route patterns', () => {
  const navigation = read(join(studio, 'navigation.ts'));
  const body = navigation.match(/export function viewLocation\([^)]*\)\s*\{([\s\S]*?)\n\}/);
  expect(body).not.toBeNull();
  const episode = [...routes.values()].find(pattern => /^\/shows\/:\w+\/episodes\/:\w+$/.test(pattern));
  expect(episode).toBeDefined();
  const below = [...routes.values()]
    .filter(pattern => pattern.startsWith(episode! + '/'))
    .map(pattern => segments(pattern.slice(episode!.length)));
  const suffixes = [...body![1].matchAll(/prefix\s*\+\s*'([^']*)'/g)].map(m => m[1]);
  expect(suffixes.length).toBeGreaterThan(5);
  const stray = suffixes.filter(suffix => {
    const want = segments(suffix);
    return !below.some(
      route => route.length >= want.length && want.every((part, i) => route[i].startsWith(':') || route[i] === part),
    );
  });
  expect(stray).toEqual([]);
});

test('`expect state` roots are declared members', () => {
  const members = new Set(['nav']);
  for (const file of sources) {
    for (const m of read(file).matchAll(/^\s*(?:state|derive|resource|mutation|task|action|prop)\s+([A-Za-z_]\w*)\b/gm))
      members.add(m[1]);
  }
  const unknown: string[] = [];
  for (const file of tests) {
    const text = read(file);
    for (const m of text.matchAll(/^\s*(?:expect state|clock until state)\s+([A-Za-z_]\w*)/gm)) {
      if (!members.has(m[1])) unknown.push(`${rel(file)}:${lineOf(text, m.index!)} ${m[1]}`);
    }
  }
  expect(unknown).toEqual([]);
});

test('literal testIds in `expect tree missing` exist in some contract', () => {
  const literals = new Set<string>(),
    families = new Set<string>();
  for (const file of sources) {
    const text = read(file);
    for (const m of text.matchAll(/"([^"\n]*)"/g)) {
      literals.add(m[1]);
      if (/^[a-z][\w-]*[-:]$/.test(m[1])) families.add(m[1]);
    }
    // Computed families such as `clip-${id}` or `catalog-${kind}:${id}`.
    for (const m of text.matchAll(/`([a-z][\w-]*[-:])\$\{/g)) families.add(m[1]);
  }
  const exists = (id: string) =>
    literals.has(id) || [...families].some(prefix => id.startsWith(prefix) && id.length > prefix.length);
  const missing: string[] = [],
    allowed = new Set<string>();
  for (const file of tests) {
    const text = read(file);
    for (const m of text.matchAll(/^\s*expect tree missing\s+"([^"]*)"/gm)) {
      if (exists(m[1])) continue;
      const key = `${rel(file)} expect tree missing "${m[1]}"`;
      if (knownVacuous.has(key)) {
        allowed.add(key);
        continue;
      }
      missing.push(`${rel(file)}:${lineOf(text, m.index!)} expect tree missing "${m[1]}"`);
    }
  }
  expect(missing).toEqual([]);
  // Stale allow-list entries are reported, not failed, so the UI fix can land independently.
  for (const key of knownVacuous)
    if (!allowed.has(key)) console.warn(`contract-refs: allow-list entry no longer needed: ${key}`);
});
