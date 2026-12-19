import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {migrationPeers} from '../steer-engine-management/rd-migration-peers.mjs';

const branch=(id=randomUUID())=>'refs/heads/steer/'+id+'/code';
const a='src/main/resources/db/migration/V4__测试.sql',b='src/main/resources/steer-migration/V12__sync.sql';
const signal=()=>new AbortController().signal;
const failure=/^并行任务迁移清单未核实，请核对仓库、分支数量和远端版本$/;

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'steer-peer-test-')));
  const path=process.env.PATH,real=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  t.after(()=>{process.env.PATH=path;rmSync(root,{recursive:true,force:true});});
  const git=(...args)=>execFileSync(real,['-C',root,'-c','core.hooksPath=/dev/null','-c','user.name=Test',
    '-c','user.email=test@example.org',...args],{encoding:'utf8',stdio:'pipe',
    env:{PATH:path,GIT_ALLOW_PROTOCOL:'file',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  git('init','-b','main','seed');
  const commit=(...files)=>{
    for(const name of files){
      const dest=join(root,'seed',name);
      mkdirSync(dirname(dest),{recursive:true});
      writeFileSync(dest,'private fixture');
    }
    git('-C','seed','add','.');
    git('-C','seed','commit','-m','fixture');
    return git('-C','seed','rev-parse','HEAD');
  };
  const migrationBase=commit('README.md'),one=commit(a,'other/V13__ignored.sql',a+'.txt'),two=commit(b);
  const remote='team/api.git';
  git('clone','--bare','seed',remote);
  git('-C',remote,'config','uploadpack.allowFilter','true');
  const set=(ref,head)=>git('-C',remote,'update-ref',ref,head);
  const repo={kind:'code',path:'team/api',branch:'main',method:'gh',url:'https://github.com/team/api.git',
    ref:branch(),migrationBase,meta:join(root,'meta'),dir:join(root,'work')};
  mkdirSync(repo.meta);mkdirSync(repo.dir);
  set('refs/heads/main',migrationBase);
  set(repo.ref,one);
  const log=join(root,'commands'),types=join(root,'types'),move=join(root,'move');
  // 禁用网络，只允许访问测试仓；抓取前可模拟目标分支移动，抓取后仅统计对象类型。
  writeFileSync(join(root,'git'),[
    '#!/bin/sh','set -eu','export GIT_ALLOW_PROTOCOL=file',
    'printf "%s\\t%s\\n" "$GIT_DIR" "$*" >>"'+log+'"',
    'case " $* " in *" fetch "*) if [ -f "'+move+'" ]; then',
    '  "'+real+'" --git-dir="'+join(root,remote)+'" update-ref "$(cat "'+move+'")" '+two,
    'fi;; esac',
    '"'+real+'" -c "url.file://'+root+'/.insteadOf=https://github.com/" -c "url.file://'+root+'/.insteadOf=git@github.com:" "$@"',
    'case " $* " in *" fetch "*) "'+real+'" cat-file --batch-all-objects --batch-check="%(objecttype)" >"'+types+'";; esac'
  ].join('\n')+'\n',{mode:0o700});
  process.env.PATH=root+':'+path;
  const lines=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n'):[];
  const clean=()=>{
    assert.deepEqual(readdirSync(repo.meta),[]);
    assert.deepEqual(readdirSync(repo.dir),[]);
    for(const line of lines())assert.equal(existsSync(line.split('\t')[0]),false);
  };
  return {repo,set,one,two,move,types,lines,clean};
}

test('固定本仓任务分支，只取受控目录 SQL 文件名，元数据隔离且不下载文件正文',async t=>{
  const {repo,set,one,two,types,lines,clean}=fixture(t);
  const first=branch(),second=branch();
  set(first,one);set(second,two);set(branch(),repo.migrationBase);
  for(const ref of [branch('bad/id'),branch('AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA'),branch('a'.repeat(36)),
    branch().replace('/code','/docs'),branch().replace('heads','tags'),'refs/heads/feature'])set(ref,two);
  const result=await migrationPeers(Object.freeze(repo),signal());
  const sort=(x,y)=>x.ref.localeCompare(y.ref);
  assert.deepEqual(result.sort(sort),[{ref:first,head:one,files:[a]},{ref:second,head:two,files:[a,b]}].sort(sort));
  const fetch=lines().filter(l=>l.includes(' fetch '));
  assert.equal(fetch.length,1);
  assert.match(fetch[0],/--depth=1 --no-tags --no-recurse-submodules --filter=blob:none/);
  const specs=fetch[0].split(repo.url+' ')[1].split(' ').map(s=>s.split(':')[0]);
  assert.deepEqual(specs.sort(),[first,second].sort());
  assert.doesNotMatch(lines().join('\n'),/ checkout | push | cat-file | show /);
  const objects=readFileSync(types,'utf8');
  assert.match(objects,/tree/);
  assert.doesNotMatch(objects,/blob/);
  clean();
});

test('基线分支即使形如任务也排除，SSH 无需抓取时直接结束',async t=>{
  const {repo,set,one,lines,clean}=fixture(t);
  const ref=branch();
  set(ref,one);
  assert.deepEqual(await migrationPeers({...repo,branch:ref.slice('refs/heads/'.length),migrationBase:one,
    method:'ssh',url:'git@github.com:team/api.git'},signal()),[]);
  assert.equal(lines().some(l=>l.includes(' fetch ')),false);
  clean();
});

test('不接受本地源、替换的 URL、错误仓库或不规范任务，取消时不启动 Git',async t=>{
  const {repo,lines}=fixture(t);
  for(const change of [{url:'file:///not-allowed'},{url:'https://github.com/team/other.git'},{localSource:true},
    {kind:'docs'},{method:'ssh'},{path:'team/..'},{ref:branch('a'.repeat(36))},{ref:branch().toUpperCase()},
    {branch:'../other'},{migrationBase:'HEAD'},{branch:repo.ref.slice('refs/heads/'.length)}])
    await assert.rejects(migrationPeers({...repo,...change},signal()),{message:failure});
  await assert.rejects(migrationPeers(repo,AbortSignal.abort()),{name:'AbortError'});
  assert.deepEqual(lines(),[]);
});

test('超过 12 个任务时分批核对，无遗漏，同一提交只列一次目录树',async t=>{
  const {repo,set,one,two,lines,clean}=fixture(t);
  const branches=Array.from({length:13},(_,i)=>{
    const ref=branch(),head=i===12?two:one;
    set(ref,head);
    return {ref,head,files:head===two?[a,b]:[a]};
  });
  const result=await migrationPeers(repo,signal());
  const sort=(x,y)=>x.ref.localeCompare(y.ref);
  assert.deepEqual(result.sort(sort),branches.sort(sort));
  const batches=lines().filter(l=>l.includes(' fetch ')).map(l=>l.split(repo.url+' ')[1].split(' '));
  assert.deepEqual(batches.map(b=>b.length),[12,1]);
  assert.deepEqual(batches.flat().map(s=>s.split(':')[0]).sort(),branches.map(b=>b.ref).sort());
  assert.equal(lines().filter(l=>l.includes(' ls-tree ')).length,2);
  clean();
});

test('第一批抓取后取消，停止下一批并回收元数据',async t=>{
  const {repo,set,one,lines,clean}=fixture(t);
  for(let i=0;i<13;i++)set(branch(),one);
  const controller=new AbortController();
  const cancelAfterFetch={throwIfAborted(){
    if(lines().some(l=>l.includes(' fetch ')))controller.abort();
    controller.signal.throwIfAborted();
  }};
  await assert.rejects(migrationPeers(repo,cancelAfterFetch),{name:'AbortError'});
  assert.equal(lines().filter(l=>l.includes(' fetch ')).length,1);
  assert.equal(lines().some(l=>l.includes(' ls-tree ')),false);
  clean();
});

test('查询与抓取期间目标提交发生变化，拒绝整批结果并回收临时元数据',async t=>{
  const {repo,set,one,two,move,lines,clean}=fixture(t);
  const changed=branch();
  set(changed,one);set(branch(),two);
  writeFileSync(move,changed);
  await assert.rejects(migrationPeers(repo,signal()),{message:failure});
  assert.equal(lines().filter(l=>l.includes(' fetch ')).length,1);
  assert.equal(lines().some(l=>l.includes(' ls-tree ')),false);
  clean();
});
