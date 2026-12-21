import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,mkdir,realpath,writeFile,readFile,chmod,rm,symlink,readdir,unlink} from 'node:fs/promises';
import {supplyFrontend,frontendKey} from '../steer-engine-management/rd-frontend.mjs';

async function setup(t){
  const home=await mkdtemp(join(await realpath(tmpdir()),'steer-npm-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const cwd=join(home,'job'),prefix='code/project/web',dir=join(cwd,prefix),cache=join(home,'steer-node','frontend');
  await mkdir(dir,{recursive:true});
  await mkdir(cache,{recursive:true});
  for(const name of ['package.json','package-lock.json'])await writeFile(join(dir,name),'{}');
  const key=await frontendKey(dir),base=join(cache,key);
  const put=(suffix,data)=>writeFile(base+suffix,data,{mode:0o600});
  await put('.tgz','deps');
  await put('.node.gz','node');
  await put('.sha256',createHash('sha256').update('depsnode').digest('hex'));
  const scope={cwd,home,draftWorker:true,repos:[{dir,prefix,kind:'code'}],input:{config:{key:24},handoff:true,githubDelivery:true}};
  async function supply(input={},extra={}){
    const job={rule:{prompt:''}};
    await supplyFrontend({...scope,...extra,input:{...scope.input,...input}},job);
    return job.rule.prompt;
  }
  return {home,cwd,dir,key,base,put,supply};
}

test('离线包只投放到工作区根且不改动仓库或旧文件',async t=>{
  const {cwd,dir,key,supply}=await setup(t);
  assert.match(await supply(),/vite\.js build/);
  assert.equal(await readFile(join(cwd,'.steer-web-'+key+'.tgz'),'utf8'),'deps');
  assert.equal(await readFile(join(cwd,'.steer-node.gz'),'utf8'),'node');
  assert.equal(await supply(),'');
  assert.deepEqual((await readdir(dir)).sort(),['package-lock.json','package.json']);
});
test('清单或锁文件变化、授权和只读沟通阶段不派发前端包',async t=>{
  const {cwd,dir,supply}=await setup(t);
  for(const input of [{kickoff:true},{documentationDelivery:1},{migration:true},{analysis:true},
    {handoff:false},{alignment:true},{config:{key:8}},{authorizedAction:true},{deliveryOnly:true}]){
    assert.equal(await supply(input),'');
  }
  assert.equal(await supply({},{draftWorker:false}),'');
  for(const name of ['package.json','package-lock.json']){
    await writeFile(join(dir,name),'{"v":2}');
    assert.equal(await supply(),'');
    await writeFile(join(dir,name),'{}');
  }
  assert.deepEqual(await readdir(cwd),['code']);
});
test('离线前端包覆盖全部普通测试岗位，排除文档、只读、授权和策略错配',async t=>{
  const management='@role/steer-branch-management',integration='@role/steer-branch-integration';
  for(const key of [10,11,12,14,22,23]){
    const {cwd,supply}=await setup(t);
    const config=key===23?{type:'rd.verify',key}:{type:'rd.role.qa',stepType:'rd.verify',key};
    const input={config,authorizedAction:false,branchPolicy:{skill:key>=12?integration:management}};
    for(const patch of [{quality:{documentScope:true}},{documentationDelivery:1},{authorizedAction:true},
      {authorization:{}},{codeDelivery:1},{readOnly:true},{repair:{}},{review:{}},{rerunOf:'1'},
      {config:{type:'rd.develop',key}},{branchPolicy:{skill:key>=12?management:integration}}]){
      assert.equal(await supply({...input,...patch}),'');
    }
    assert.deepEqual(await readdir(cwd),['code']);
    assert.match(await supply(input),/离线构建不能证明真实联调通过/);
  }
});
test('篡改运行时、包、清单链接或宽松权限不提供缓存',async t=>{
  const {cwd,dir,base,put,supply}=await setup(t);
  await put('.tgz','other');
  assert.equal(await supply(),'');
  await put('.tgz','deps');
  await put('.node.gz','changed');
  assert.equal(await supply(),'');
  await put('.node.gz','node');
  await chmod(base+'.tgz',0o644);
  assert.equal(await supply(),'');
  await chmod(base+'.tgz',0o600);
  await unlink(join(dir,'package.json'));
  await symlink(join(dir,'package-lock.json'),join(dir,'package.json'));
  assert.equal(await supply(),'');
  assert.deepEqual(await readdir(cwd),['code']);
});

test('仅原型对照用例取得原有锁文件匹配的离线依赖及固定页面入口',async t=>{
  const {supply}=await setup(t);
  const config={key:3,stepType:'rd.design'},quality={due:[{kind:'browser',action:'交付两种宽度改前改后截图'}]};
  for(const item of [{config},{config:{...config,key:8},quality},{config,quality,authorizedAction:true},
    {config,quality,alignment:true},{config,quality: {due:[{kind:'browser',action:'检查键盘操作'}]}}]){
    assert.equal(await supply(item),'');
  }
  const guide=await supply({config,quality});
  assert.match(guide,/\.steer-build\/web\/\.steer-before\.html --capture before/);
  assert.match(guide,/不要交付打包页/);
  assert.match(guide,/不能用新稿重绘旧版/);
});

test('补查缺少旧版构建依赖时保留缺口且不建议编造画面',async t=>{
  const {supply,dir}=await setup(t);
  await writeFile(join(dir,'package.json'),'{"version":"2"}');
  const guide=await supply({config:{key:54,type:'rd.design'},captureRecheck:'123'});
  assert.match(guide,/无法取得真实旧版时保留受阻/);
  assert.doesNotMatch(guide,/打包页/);
});
