#!/usr/bin/env node
// Runs pieces of the review workflows, taken from the files as they stand:
//   - the line that writes pr.diff: a PR's own .gitattributes must not hide its changes (`* -diff` makes
//     git print "Binary files differ" and no patch);
//   - the fingerprint that decides whether a PR changed since its last review: the same trick must not
//     make a later change look like none;
//   - the command that starts the model: the key is inherited, never on a command line, and nothing else
//     of the runner's environment goes along;
//   - log_safe: text the model can influence cannot give the runner a workflow command;
//   - the step that decides whether a PR gets the second reviewer: the list of risky paths comes from the
//     base branch, so a PR cannot narrow its own scope, and a list that cannot be used is an error.
import {execFileSync, spawnSync} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

const {PATH} = process.env;
let bad = 0;
const t = (name, ok) => { console.log(ok ? 'ok  ' : 'FAIL', name); if (!ok) bad++; };

const dir = mkdtempSync(join(tmpdir(), 'review-step-'));
const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], {encoding: 'utf8'}).trim();
const commit = files => {
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  git('add', '-Af'); git('commit', '-qm', 'c');
  return git('rev-parse', 'HEAD');
};
git('init', '-q');
const BASE_SHA = commit({'a.ts': 'before\n', 'p.png': Buffer.from([0, 1, 2])});
const HEAD_SHA = commit({'a.ts': 'the hidden change\n', 'p.png': Buffer.from([0, 3, 4]), '.gitattributes': '* -diff\n'});
const LATER_SHA = commit({'a.ts': 'a second hidden change\n'});
const run = line => spawnSync('bash', ['-c', `set -euo pipefail\n${line}\nexit 1\nfi\ncat "$DIFF_FILE"`],
  {cwd: dir, encoding: 'utf8', env: {...process.env, BASE_SHA, HEAD_SHA, DIFF_FILE: join(dir, '.git', 'pr.diff')}}).stdout;

const [major, minor] = execFileSync('git', ['--version'], {encoding: 'utf8'}).match(/(\d+)\.(\d+)/).slice(1).map(Number);
t('git is 2.41 or later (--attr-source)', major > 2 || (major === 2 && minor >= 41));

const file = wf => new URL('../../.github/workflows/' + wf, import.meta.url);
const flows = ['composer-review.yml', 'shadow-review.yml'].filter(wf => wf.startsWith('composer') || existsSync(file(wf)));
for (const wf of flows) {
  const text = readFileSync(file(wf), 'utf8');
  const lines = text.split('\n').filter(l => /^\s*if ! git .*diff .*> "\$DIFF_FILE"; then$/.test(l));
  t(`${wf} writes pr.diff in one place`, lines.length === 1);
  const out = lines.length === 1 ? run(lines[0]) : '';
  t(`${wf} shows a change the PR's .gitattributes tries to hide`, out.includes('+the hidden change'));
  t(`${wf} still leaves a real binary file out`, /^Binary files .*p\.png differ$/m.test(out));

  const body = text.match(/^ +bash -c '([^']*cursor-agent --print [^']*)' "\$PROMPT"/m)?.[1] ?? '';
  t(`${wf} never writes the key on a command line`, body !== '' && !body.includes('$CURSOR_API_KEY') && !/\benv\b/.test(body));
  const stub = join(dir, '.git', 'agent');
  writeFileSync(stub, '#!/bin/bash\n/usr/bin/env\nprintf "arg=%s\\n" "$@"\n'); chmodSync(stub, 0o755);
  const seen = spawnSync('bash', ['-c', body.replace('/opt/cursor-agent/cursor-agent', stub).replaceAll('/opt/review-ws', dir), 'the prompt', 'the-model'],
    {encoding: 'utf8', env: {PATH, HOME: '/runner', GITHUB_ENV: '/x', SUDO_USER: 'runner', ACTIONS_RUNTIME_TOKEN: 'x', UNRELATED: 'x', CURSOR_API_KEY: 'k3y', CURSOR_CONFIG_DIR: '/cfg', HTTPS_PROXY: 'p1', HTTP_PROXY: 'p2'}}).stdout.split('\n');
  t(`${wf} hands the model the key, its settings and its arguments`, ['CURSOR_API_KEY=k3y', 'CURSOR_CONFIG_DIR=/cfg', 'HTTPS_PROXY=p1', 'HTTP_PROXY=p2', 'NODE_USE_ENV_PROXY=1', 'HOME=/home/cursor-review', 'arg=the prompt', ...(body.includes('--model "$1"') ? ['arg=the-model'] : [])].every(l => seen.includes(l)));
  t(`${wf} hands it nothing else of the runner's`, seen.filter(l => /^\w+=/.test(l) && !l.startsWith('arg=')).map(l => l.split('=')[0])
    .every(n => ['CURSOR_API_KEY', 'CURSOR_CONFIG_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NODE_USE_ENV_PROXY', 'HOME', 'USER', 'PATH', 'PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING'].includes(n)));

  const all = text.split('\n'), id = all.findIndex(l => l.trim() === 'id: id');
  if (id >= 0) {
    const from = all.findIndex((l, i) => i > id && l.trim() === 'run: |'), to = all.findIndex((l, i) => i > from && l.trim() !== '' && l.search(/\S/) < 10);
    const code = all.slice(from + 1, to).map(l => l.slice(10)).join('\n'), out = join(dir, '.git', 'id');
    const finger = head => { writeFileSync(out, ''); spawnSync('bash', ['-c', code], {cwd: dir, env: {...process.env, BASE_SHA, HEAD_SHA: head, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '/dev/null'}}); return readFileSync(out, 'utf8').trim(); };
    const [a, b] = [HEAD_SHA, LATER_SHA].map(finger);
    t(`${wf} sees a later change under the same .gitattributes as a new diff`, /^patch_id=[0-9a-f]{40}$/.test(a) && /^patch_id=[0-9a-f]{40}$/.test(b) && a !== b);
  }

  const safe = text.match(/^ +(log_safe\(\) \{.*\})$/m)?.[1] ?? '';
  const printed = spawnSync('bash', ['-c', `${safe}\nlog_safe`], {input: '    ::add-mask::a\n:::error::b\n# x ##[add-mask]c\n###[error]d\nplain\n', encoding: 'utf8'}).stdout;
  t(`${wf} breaks up workflow commands in the log`, printed.includes('plain') && !/^\s*::|##\[/m.test(printed));
  t(`${wf} uses log_safe on every printout of the model's words`, (() => {
    const prints = text.split('\n').filter(l => /(^\s*' review-events\.jsonl|tail .*review-stderr\.log)\b.*>&2/.test(l) || /^\s*\} \|.*tee -a "\$GITHUB_STEP_SUMMARY"/.test(l));
    return prints.length >= 2 && prints.every(l => l.includes('| log_safe |') || l.includes('| log_safe >&2'));
  })());
}
t('the test fails on a plain git diff', !run('if ! git diff "${BASE_SHA}...${HEAD_SHA}" > "$DIFF_FILE"; then').includes('+the hidden change'));

if (flows.includes('shadow-review.yml')) scopeStep();

rmSync(dir, {recursive: true});
process.exit(bad ? 1 : 0);

// The scope step. Each case: the base's files, then the PR's files, and the labels.
function scopeStep() {
  const shadow = readFileSync(file('shadow-review.yml'), 'utf8').split('\n');
  const at = shadow.findIndex((l, i) => l.trim() === 'run: |' && i > shadow.findIndex(x => x.trim() === 'id: scope'));
  const end = shadow.findIndex((l, i) => i > at && l.trim() !== '' && l.search(/\S/) < 10);
  const step = shadow.slice(at + 1, end).map(l => l.slice(10)).join('\n');
  const LIST = '.github/shadow-review-paths';
  const scope = (base, pr, labels = '') => {
    const repo = mkdtempSync(join(tmpdir(), 'review-scope-'));
    const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], {encoding: 'utf8'}).trim();
    const add = files => {
      for (const [name, body] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, name)), {recursive: true});
        if (body === null) rmSync(join(repo, name)); else writeFileSync(join(repo, name), body);
      }
      g('add', '-Af'); g('commit', '-qm', 'c');
      return g('rev-parse', 'HEAD');
    };
    g('init', '-q');
    const b = add({'README.md': 'a\n', ...base}), h = add(pr), out = join(repo, '.git', 'out');
    writeFileSync(out, '');
    const r = spawnSync('bash', ['-c', step], {cwd: repo, encoding: 'utf8', env: {...process.env, BASE_SHA: b, HEAD_SHA: h, LABELS: labels, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '/dev/null'}});
    const said = readFileSync(out, 'utf8').trim();
    rmSync(repo, {recursive: true});
    return r.status === 0 ? said : 'error';
  };
  const list = '# risky\n\nhost/\n(.*/)?AGENTS\\.md$\n';
  const yes = 'shadow=yes', no = 'shadow=no';
  t('scope: a risky path gets the second reviewer', scope({[LIST]: list}, {'host/a.sh': 'x'}) === yes);
  t('scope: any other path does not', scope({[LIST]: list}, {'src/host/a.sh': 'x', 'AGENTS.md.txt': 'x'}) === no);
  t('scope: one risky path among others is enough', scope({[LIST]: list}, {'a.txt': 'x', 'b/AGENTS.md': 'x'}) === yes);
  t('scope: a deleted risky file counts', scope({[LIST]: list, 'host/a.sh': 'x'}, {'host/a.sh': null}) === yes);
  t('scope: a file moved out of a risky folder counts', scope({[LIST]: list, 'host/a.sh': 'long enough to be seen as a move\n'}, {'host/a.sh': null, 'a.sh': 'long enough to be seen as a move\n'}) === yes);
  t("scope: a PR cannot narrow the base's list", scope({[LIST]: list}, {[LIST]: 'nothing/\n', 'host/a.sh': 'x'}) === yes);
  t('scope: the label asks for it on any path', scope({[LIST]: list}, {'a.txt': 'x'}, 'bug,second-opinion') === yes);
  t('scope: a label that only looks like it does not', scope({[LIST]: list}, {'a.txt': 'x'}, 'no-second-opinion') === no);
  t('scope: with no list, the built-in one applies', scope({}, {'.github/workflows/a.yml': 'x'}) === yes && scope({}, {'a.txt': 'x'}) === no);
  for (const [name, bad] of [['is not a valid pattern', 'host/(\n'], ['would match everything', 'x*\n'], ['has an empty alternative', 'host/|\n'], ['is empty', '# only a comment\n']])
    t(`scope: a list that ${name} is an error, not a no`, scope({[LIST]: bad}, {'host/a.sh': 'x'}) === 'error');
}
