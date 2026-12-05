import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {planJobs} from '../scripts/ci-plan.mjs';
const main={event:'push',ref:'refs/heads/main',tagExists:true};
test('new unpublished versions build all platforms before release and Pages',()=>{
 const p=planJobs({...main,tagExists:false,changed:['package.json']});
 assert.deepEqual(p,{web:true,android:true,windows:true,release:true,deploy_web:true,sign_android:true});
});
test('native QA and desktop-only edits skip unrelated platform jobs',()=>{
 const a=planJobs({...main,qaOnly:true,tagExists:false,changed:['android/app/src/androidTest/Smoke.java']});
 assert.deepEqual(a,{web:false,android:true,windows:false,release:false,deploy_web:false,sign_android:false});
 const w=planJobs({...main,changed:['scripts/smoke_windows.ps1']});
 assert.equal(w.android,false);assert.equal(w.windows,true);assert.equal(w.deploy_web,false);
});
test('rules-only tests run the shared quality job without native rebuilds',()=>{
 const p=planJobs({...main,changed:['tests/core.test.mjs']});
 assert.equal(p.android,false);assert.equal(p.windows,false);assert.equal(p.web,false);assert.equal(p.release,false);
});
test('shared runtime edits validate both native packages',()=>{
 const p=planJobs({...main,changed:['dist/app.mjs']});
 assert.equal(p.android,true);assert.equal(p.windows,true);assert.equal(p.deploy_web,true);
});
test('cross-platform checkout policy changes revalidate all packages',()=>{
 const p=planJobs({...main,changed:['.gitattributes']});
 assert.equal(p.android,true);assert.equal(p.windows,true);assert.equal(p.deploy_web,true);
});
test('pull requests never publish or request Android signing',()=>{
 const p=planJobs({event:'pull_request',ref:'refs/pull/12/merge',changed:['dist/app.mjs']});
 assert.equal(p.android,true);assert.equal(p.windows,true);assert.equal(p.release,false);assert.equal(p.sign_android,false);assert.equal(p.deploy_web,false);
});
test('manual target check does not accidentally publish a missing version',()=>{
 const p=planJobs({...main,event:'workflow_dispatch',tagExists:false,target:'check'});
 assert.deepEqual(p,{web:false,android:false,windows:false,release:false,deploy_web:false,sign_android:false});
});
test('manual web deploy can repair Pages without rebuilding or replacing packages',()=>{
 const p=planJobs({...main,event:'workflow_dispatch',target:'web'});
 assert.equal(p.deploy_web,true);assert.equal(p.android,false);assert.equal(p.windows,false);assert.equal(p.release,false);
});
test('manual dry run builds all packages without external publication',()=>{
 const p=planJobs({...main,event:'workflow_dispatch',tagExists:false,target:'all',publish:false});
 assert.equal(p.android,true);assert.equal(p.windows,true);assert.equal(p.web,true);
 assert.equal(p.release,false);assert.equal(p.sign_android,false);assert.equal(p.deploy_web,false);
});

function pushFixture(t, { runtimeDrift = true } = {}) {
 const fixture = mkdtempSync(join(tmpdir(), 'ember-ci-plan-'));
 t.after(() => rmSync(fixture, { recursive: true, force: true }));
 const repo = join(fixture, 'repo');
 mkdirSync(repo);
 const git = (...args) => execFileSync('git', [
  '-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.invalid',
  '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', ...args,
 ], { cwd: repo, encoding: 'utf8' }).trim();
 const write = (file, body) => {
  const target = join(repo, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
 };
 const commit = message => {
  git('add', '--all');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
 };
 git('init', '-q');
 write('package.json', '{"version":"1.13.3"}\n');
 write('dist/sw.js', '// Published worker\n');
 write('README.md', '# Repository\n');
 const published = commit('publish fixture');
 git('tag', 'v1.13.3');
 let before = published;
 if (runtimeDrift) {
  write('dist/sw.js', '// Runtime update already in main\n');
  before = commit('unreleased runtime update');
 }
 const simulate = (after, overrides = {}, eventName = 'push') => {
  const message = git('show', '-s', '--format=%B', after);
  const output = join(fixture, 'output');
  const event = join(fixture, 'event.json');
  rmSync(output, { force: true });
  writeFileSync(event, JSON.stringify({
   ref: main.ref, before, after, forced: false, created: false, deleted: false,
   head_commit: { id: after, message }, ...overrides,
  }));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/ci-plan.mjs', import.meta.url))], {
   cwd: repo, encoding: 'utf8',
   env: { ...process.env, GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: eventName,
    GITHUB_REF: main.ref, GITHUB_SHA: after, GITHUB_OUTPUT: output },
  });
  return { ...run, outputs: existsSync(output) ? readFileSync(output, 'utf8') : null };
 };
 return { git, write, commit, simulate, published, before };
}

test('valid QA-only main push checks the current tree with old tag drift and disables all publication outputs', t => {
 const { write, commit, simulate } = pushFixture(t);
 write('README.md', '# Checklist\n');
 write('.github/workflows/ci.yml', '# Quality checks\n');
 write('package-lock.json', '{}\n');
 const run = simulate(commit('chore: update repository checklist [qa-only]'));
 assert.equal(run.status, 0, run.stderr);
 assert.match(run.outputs, /^version=1.13.3$/m);
 for (const key of ['release', 'deploy_web', 'sign_android']) {
  assert.match(run.outputs, new RegExp(`^${key}=false$`, 'm'));
 }
 assert.match(run.outputs, /^android=true$/m);
 assert.match(run.outputs, /^windows=true$/m);
});

test('QA-only marker cannot hide a runtime rename or a manual publication path', t => {
 const { git, write, commit, simulate } = pushFixture(t);
 write('docs/README.md', '# Docs\n');
 git('mv', 'dist/sw.js', 'docs/runtime-worker.md');
 write('README.md', '# Review\n');
 const head = commit('chore: marked but includes runtime [qa-only]');
 for (const run of [simulate(head), simulate(head, { inputs: { target: 'web' } }, 'workflow_dispatch')]) {
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Published v1\.13\.3 is immutable[\s\S]*dist\/sw\.js/);
  assert.equal(run.outputs, null);
 }
});

test('QA-only marker requires a verified full event range', t => {
 const { git, write, commit, simulate, published, before } = pushFixture(t);
 write('README.md', '# Updated\n');
 const head = commit('docs: update maintenance guide [qa-only]');
 const unrelated = git('commit-tree', git('rev-parse', `${before}^{tree}`), '-p', published, '-m', 'non-ancestor');
 for (const overrides of [
  { before: '0'.repeat(40) }, { before: published }, { before: unrelated }, { after: published }, { forced: true },
 ]) {
  const run = simulate(head, overrides);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Published v1\.13\.3 is immutable/);
  assert.equal(run.outputs, null);
 }
 const malformed = simulate(head, { before: 'not-a-commit' });
 assert.notEqual(malformed.status, 0);
 assert.match(malformed.stderr, /invalid Git base revision/);
 assert.equal(malformed.outputs, null);
});

test('marked main push with unapproved tooling fails before writing outputs even without old tag drift', t => {
 const { write, commit, simulate } = pushFixture(t, { runtimeDrift: false });
 write('scripts/package_web.py', '# Changed packaging\n');
 const run = simulate(commit('chore: packaging change [qa-only]'));
 assert.notEqual(run.status, 0);
 assert.match(run.stderr, /\[qa-only\] requires a verified main push/);
 assert.equal(run.outputs, null);
});
