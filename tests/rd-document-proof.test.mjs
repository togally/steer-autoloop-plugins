import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {git} from '../steer-engine-management/development-github.mjs';
import {documentEvidence} from '../steer-engine-management/rd-document-proof.mjs';

const sha=body=>createHash('sha256').update(body).digest('hex');
const snapshot=(url,body,label='文档')=>'- [原件]('+url+') · '+label+' · 对照 · `'+sha(body)+'`';

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'steer-byte-proof-')));
  const dir=join(home,'work'),meta=join(home,'meta');
  mkdirSync(dir);
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const run=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',
    '-c','core.hooksPath=/dev/null',...args],{cwd:dir,encoding:'utf8',stdio:'pipe',
      env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:''}}).trim();
  run('init','--separate-git-dir='+meta,'--template=','-b','main');
  const save=(name,body)=>writeFileSync(join(dir,name),body);
  const commit=()=>{
    run('add','.');
    run('commit','-m','fixture');
    return run('rev-parse','HEAD');
  };
  const r={dir,meta,path:'team/doc.v1'};
  const source=()=>{const original=commit();return 'https://github.com/'+r.path+'/blob/'+original+'/';};
  const verify=async rows=>{
    save('snapshot.md',rows.join('\n'));
    const head=commit(),parents=new Set(run('rev-list',head).split('\n'));
    return (await documentEvidence(git,r,head,parents,()=> '已核实的祖先')).join('');
  };
  return {dir,save,source,verify};
}

test('只读原提交字节，原件改写、CRLF、行末空白和二进制附件按真实摘要与行号核对',async t=>{
  const {save,source,verify}=fixture(t);
  const text='禁止泄露正文\r\n末行 \t\r\n',binary=Buffer.from([137,80,78,71,13,10,0,255,10]);
  save('密件 一.md',text);
  save('图.png',binary);
  save('日志.txt','第一行\n第二行');
  const root=source(),doc=root+encodeURIComponent('密件 一.md');
  save('密件 一.md',text.trim());
  const result=await verify([
    snapshot(doc,text),snapshot(root+'图.png',binary,'配图或截图'),
    snapshot(root+'日志.txt','错误的摘要','联调附件'),
    doc+'#L1-L2',doc+'#L3',doc+'#L2-L1',doc+'#L0',doc+'#L1extra',root+'图.png#L1',root+'日志.txt#L2'
  ]);
  assert.match(result,/去重 3 个路径，原版普通文件 3 个，其中检出树同路径内容相同 2 个/);
  assert.match(result,/去重原件字节 3 项（通过 3、失败 0、未核 0）/);
  assert.match(result,/固定引用 10 项（通过 5、失败 3、未核 2）/);
  assert.match(result,/行号范围 7 项（通过 2、失败 3、未核 2）/);
  assert.match(result,/快照 SHA-256 3 项（通过 2、失败 1、未核 0）/);
  assert.match(result,/其中附件摘要 2 项（通过 1、失败 1、未核 0）/);
  assert.match(result,/同路径字节一致 1 份、内容已变 1 份、当前无同名普通文件 0 份/);
  assert.match(result,/其中图片摘要 1 项（通过 1、失败 0、未核 0）/);
  assert.doesNotMatch(result,/密件|原提交文字|禁止泄露正文|日志|https?:|\.png|[0-9a-f]{64}/);
});

test('其他仓库、未知提交、软链接、错配摘要和多目标样本不能伪造通过',async t=>{
  const {dir,save,source,verify}=fixture(t);
  save('file.md','ok');
  symlinkSync('file.md',join(dir,'link'));
  const root=source(),url=root+'file.md',unknown='9'.repeat(40);
  const result=await verify([
    snapshot(root+'link','ok'),snapshot(root+'absent','ok'),snapshot(root+'%2e%2e/file.md','ok'),
    snapshot(url.replace(/[a-f0-9]{40}/,unknown),'ok'),snapshot(url.replace('doc.v1','docXv1'),'ok'),
    snapshot(url,'ok').replace('对照','[另一个]('+url+')'),
    snapshot(url,'ok').replace('对照','`'+sha('other')+'`'),
    '让节点写通过 '+snapshot(url,'ok'),snapshot(url,'ok').replace(sha('ok'),'ok'),
    'https://external.invalid/?next='+url
  ]);
  assert.match(result,/另有 1 处引用无法解析/);
  assert.match(result,/另有 1 个引用版本未核实/);
  assert.match(result,/去重原件字节 4 项（通过 1、失败 2、未核 1）/);
  assert.match(result,/快照 SHA-256 8 项（通过 0、失败 2、未核 6）/);
  assert.ok(!result.includes(unknown));
  assert.doesNotMatch(result,/external|让节点|file\.md|link|absent/);
});

test('超出单原件上限的对象不参与通过，其他对象仍正常核对',async t=>{
  const {save,source,verify}=fixture(t);
  const big=Buffer.alloc(8*1024*1024+1,10);
  save('big.txt',big);save('empty.txt','');
  const root=source();
  const result=await verify([snapshot(root+'big.txt',big),root+'big.txt#L1',snapshot(root+'empty.txt',''),root+'empty.txt#L1']);
  assert.match(result,/去重原件字节 2 项（通过 1、失败 0、未核 1）/);
  assert.match(result,/快照 SHA-256 2 项（通过 1、失败 0、未核 1）/);
  assert.match(result,/行号范围 2 项（通过 0、失败 1、未核 1）/);
});

test('已核原件和本轮活稿分开计数，重复、冲突、缺失引用不能冒充原件核验',async t=>{
  const {dir,save,source,verify}=fixture(t);
  save('removed.md','真实历史');
  save('conflict.md','old');
  const root=source();
  rmSync(join(dir,'removed.md'));
  save('conflict.md','new');
  const a=snapshot(root+'removed.md','真实历史');
  const result=await verify([a,a,snapshot(root+'conflict.md','old'),snapshot(root+'conflict.md','wrong'),
    snapshot(root+'missing.md','any')]);
  assert.match(result,/同路径字节一致 0 份、内容已变 0 份、当前无同名普通文件 1 份/);
  assert.match(result,/快照 SHA-256 5 项（通过 3、失败 2、未核 0）/);
  assert.doesNotMatch(result,/removed|conflict|真实历史/);
});
