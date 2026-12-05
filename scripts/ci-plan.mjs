import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const qaOnlyFiles = new Set([
 'README.md', 'AGENTS.md', '.gitignore', 'package-lock.json',
 '.github/workflows/ci.yml', 'scripts/ci-plan.mjs',
]);
const qaOnlyDirectories = ['docs/', 'tests/', 'android/app/src/androidTest/'];

function isQaOnlyChange(changed) {
 return changed.length > 0 && changed.every(file =>
  qaOnlyFiles.has(file) || qaOnlyDirectories.some(directory => file.startsWith(directory)));
}

export function planJobs({event,ref,changed=[],tagExists=false,target='all',publish=true,qaOnly=false}){
 const manual=event==='workflow_dispatch',main=ref==='refs/heads/main';
 const canPublish=main&&publish&&!qaOnly;
 const shared=changed.some(p=>/^(dist\/|package\.json$|\.gitattributes$|\.github\/workflows\/ci\.yml$)/.test(p));
 const release=canPublish&&!tagExists&&(!manual||target==='all');
 const selected=kind=>manual?target==='all'||target===kind:false;
 const web=release||selected('web')||!manual&&(shared||changed.some(p=>/^(scripts\/package_web\.py|scripts\/verify-pages\.py|\.github\/workflows\/pages\.yml)$/.test(p)));
 const android=release||selected('android')||!manual&&(shared||changed.some(p=>/^(android\/|scripts\/(package_release\.py|check_draft_screenshots\.py|start-android-emulator\.sh)$|\.github\/workflows\/android\.yml$)/.test(p)));
 const windows=release||selected('windows')||!manual&&(shared||changed.some(p=>/^(windows\/|scripts\/(prepare-windows\.mjs|package_windows\.mjs|smoke_windows\.ps1)$|\.github\/workflows\/windows\.yml$)/.test(p)));
 return {web,android,windows,release,deploy_web:canPublish&&web,sign_android:canPublish&&android};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const event=JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH));
 const git=(...args)=>execFileSync('git',args,{encoding:'utf8'});
 const {GITHUB_EVENT_NAME: eventName,GITHUB_REF: ref,GITHUB_SHA: revision}=process.env;
 const version=JSON.parse(fs.readFileSync('package.json')).version,tag=`v${version}`;
 let tagExists=false;try{git('rev-parse','--verify',`refs/tags/${tag}`);tagExists=true;}catch{}
 const base=event.pull_request?.base?.sha||event.before;
 const hasBase = /^[0-9a-f]{40}$/.test(base ?? '') && !/^0+$/.test(base);
 if(base&&!hasBase&&!/^0{40}$/.test(base)){
  throw Error('The workflow event contains an invalid Git base revision.');
 }
 // Include both sides of renames so a move out of a runtime directory cannot make this a QA-only change.
 const changed=(hasBase
  ? git('diff','--name-only','--no-renames','-z',base,'HEAD','--')
  : git('show','--pretty=','--name-only','--no-renames','-z','HEAD','--')).split('\0').filter(Boolean);
 const message=event.head_commit?.message||'';
 const markedMainPush=eventName==='push'&&ref==='refs/heads/main'&&message.includes('[qa-only]');
 let qaOnly=false;
 if(markedMainPush&&message.split(/\r?\n/,1)[0].includes('[qa-only]')&&
    hasBase&&base===event.before&&isQaOnlyChange(changed)){
  const head=git('rev-parse','HEAD').trim();
  if(event.ref===ref&&event.after===head&&event.head_commit.id===head&&revision===head&&
     event.forced===false&&event.created===false&&event.deleted===false&&
     git('show','-s','--format=%s',head).includes('[qa-only]')){
   try{git('merge-base','--is-ancestor',base,head);qaOnly=true;}catch{}
  }
 }
 if(tagExists&&ref==='refs/heads/main'&&!qaOnly){
  const runtimeDiff=git('diff','--name-only',tag,'HEAD','--','dist','android/app/src/main','windows/main.cjs','windows/package.json','windows/package-lock.json').trim();
  if(runtimeDiff)throw Error(`Published ${tag} is immutable. Increment game/Windows versions before runtime changes.\n${runtimeDiff}`);
 }
 if(markedMainPush&&!qaOnly){
  throw Error('[qa-only] requires a verified main push with a nonempty docs or CI-only diff.');
 }
 const plan=planJobs({event:eventName,ref,changed,tagExists,target:event.inputs?.target||'all',publish:event.inputs?.publish!=='false',qaOnly});
 const outputs={version,...plan};
 fs.appendFileSync(process.env.GITHUB_OUTPUT,Object.entries(outputs).map(([k,v])=>`${k}=${v}\n`).join(''));
 console.log(JSON.stringify({changed,...outputs},null,2));
}
