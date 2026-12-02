#!/usr/bin/env node
/**
 * check-built-assets.mjs
 *
 * Fail if the committed design assets were built from other @dataimago versions than
 * ui/package.json pins. `node ui/build.js` copies @dataimago/tokens, css and ui into
 * ui/dist/, inst/quarto-assets/, docs/assets/ and ui/www/, and records the versions it
 * copied in ui/dist/manifest.json (`sources`). A pin bumped without a rebuild leaves
 * every package site on the old palette, fonts and tokens; this makes that visible.
 *
 * dataimago-design's update robot rebuilds these files in its own PR (the registry
 * entry dataimago-rpkg-ui declares `node build.js`; dataimago-design
 * wi-20261201-design-update-stale-built-assets). If its build failed, or someone bumped
 * a pin by hand, this check fails the PR until `pnpm install && node build.js` is run
 * in ui/ and the result committed.
 *
 *   node tools/check-built-assets.mjs              check this repository
 *   node tools/check-built-assets.mjs --self-test  run the built-in cases
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILT_FROM = ['@dataimago/tokens', '@dataimago/css', '@dataimago/ui'];
const PLAIN = /^[\^~]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** The mismatches between the pins and the manifest's sources; an empty list means current. */
export function compare(pkg, manifest) {
  const problems = [];
  const deps = { ...(pkg?.devDependencies ?? {}), ...(pkg?.dependencies ?? {}) };
  const sources = manifest?.sources ?? {};
  for (const name of BUILT_FROM) {
    const spec = deps[name];
    if (spec === undefined) continue;
    const m = PLAIN.exec(String(spec));
    if (!m) {
      problems.push(`${name} is pinned as ${JSON.stringify(spec)}, not a version; the build's source cannot be checked`);
      continue;
    }
    const built = sources[name];
    if (built == null) problems.push(`${name} ${m[1]} is pinned, but ui/dist/manifest.json records no build from it`);
    else if (built !== m[1]) problems.push(`${name}: ui/package.json pins ${m[1]}, but the committed assets were built from ${built}`);
  }
  return problems;
}

function selfTest() {
  const pkg = (deps) => ({ dependencies: deps });
  const man = (sources) => ({ sources });
  const cases = [
    ['current', pkg({ '@dataimago/css': '0.1.0-alpha.58', '@dataimago/tokens': '0.1.0-alpha.58' }),
      man({ '@dataimago/css': '0.1.0-alpha.58', '@dataimago/tokens': '0.1.0-alpha.58' }), 0],
    ['a caret pin matches its version', pkg({ '@dataimago/css': '^0.1.0-alpha.58' }), man({ '@dataimago/css': '0.1.0-alpha.58' }), 0],
    ['stale (alpha.13 assets under alpha.58 pins)', pkg({ '@dataimago/css': '0.1.0-alpha.58', '@dataimago/ui': '0.1.0-alpha.58' }),
      man({ '@dataimago/css': '0.1.0-alpha.13', '@dataimago/ui': '0.1.0-alpha.11' }), 2],
    ['a pinned package the manifest does not record', pkg({ '@dataimago/ui': '0.1.0-alpha.58' }), man({}), 1],
    ['a link: pin cannot be checked', pkg({ '@dataimago/css': 'link:../design' }), man({ '@dataimago/css': '0.1.0-alpha.58' }), 1],
    ['packages not built from are ignored', pkg({ '@dataimago/brand': '0.1.0-alpha.10' }), man({}), 0],
  ];
  let failed = 0;
  for (const [name, p, m, want] of cases) {
    const got = compare(p, m).length;
    if (got !== want) { failed += 1; console.log(`  ✗ ${name}: ${got} problem(s), expected ${want}`); }
    else console.log(`  ✓ ${name}`);
  }
  if (failed) { console.error(`${failed} case(s) failed`); process.exit(1); }
  console.log('check-built-assets self-test: all cases passed');
}

function readJson(rel) {
  const file = resolve(root, rel);
  if (!existsSync(file)) {
    console.error(`❌ ${rel} not found.`);
    process.exit(2);
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`❌ Could not parse ${rel}: ${err.message}`);
    process.exit(2);
  }
}

if (process.argv.includes('--self-test')) {
  selfTest();
} else {
  const problems = compare(readJson('ui/package.json'), readJson('ui/dist/manifest.json'));
  if (problems.length) {
    console.error('❌ The committed design assets do not match ui/package.json:');
    for (const p of problems) console.error(`   - ${p}`);
    console.error('   Rebuild them: `pnpm install && node build.js` in ui/, then commit what it writes.');
    process.exit(1);
  }
  console.log('✅ The committed design assets were built from the versions ui/package.json pins.');
}
