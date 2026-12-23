import {privateDir} from '../steer-engine-management/lab/private-directory.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {crc32,deflateRawSync} from 'node:zlib';
import {loadCatalog} from '../steer-engine-management/lab/nacos.mjs';
import {skillBody} from '../steer-engine-management/lab/nacos-archive.mjs';

function zip(entries,{store=false,descriptor=false}={}){
  const chunks=[],directory=[];
  let offset=0;
  for(const [path,text] of entries){
    const name=Buffer.from(path),bytes=Buffer.from(text),body=store?bytes:deflateRawSync(bytes);
    const header=Buffer.alloc(30),tail=Buffer.alloc(descriptor?16:0);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(descriptor?0x808:0x800,6);
    header.writeUInt16LE(store?0:8,8);
    header.writeUInt32LE(crc32(bytes),14);
    header.writeUInt32LE(body.length,18);
    header.writeUInt32LE(bytes.length,22);
    header.writeUInt16LE(name.length,26);
    const central=Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    header.copy(central,6,4);
    central.writeUInt32LE(offset,42);
    if(descriptor){
      tail.writeUInt32LE(0x08074b50);
      header.copy(tail,4,14,26);
      header.fill(0,14,26);
    }
    directory.push(central,name);
    chunks.push(header,name,body,tail);
    offset+=header.length+name.length+body.length+tail.length;
  }
  const end=Buffer.alloc(22),list=Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length,8);
  end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(list.length,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...chunks,list,end]);
}

const manual=body=>'---\r\nname: ignored\r\n---\r\n'+body+'\r\n';
test('Skill ZIP 仅取根目录或同名目录的纯文本，拒绝覆盖、过大、不完整与不安全附件',()=>{
  const entry=['SKILL.md',manual('验收\n---\n正文')];
  for(const options of [{store:true},{descriptor:true},{}]){
    assert.equal(skillBody(zip([entry,['scripts/unused','ignore']],options),'demo'),'验收\n---\n正文');
    assert.equal(skillBody(zip([['demo/SKILL.md',manual('正文')]],options),'demo'),'正文');
  }
  const damaged=zip([entry],{store:true});damaged[45]^=1;
  for(const bytes of [damaged,zip([entry]).subarray(1),zip([entry,entry]),zip([entry,['../bad','bad']]),
    zip([['SKILL.md','missing metadata']]),zip([['SKILL.md',manual('a'.repeat(4001))]]),
    zip([['demo/SKILL.md',manual('正文')],['sibling/abc','bad']]),zip([entry,['x','x'.repeat(256*1024+1)]])]){
    assert.throws(()=>skillBody(bytes,'demo'));
  }
});

async function fixture(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'Steer 角色 ')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const cacheDir=join(base,'private');
  privateDir(cacheDir);
  const state={cacheDir,version:'1.0.0',calls:[],manifest:{
    roles:[{name:'经验优化专家',prompt:'learn',skills:[]},{name:'架构师',prompt:'arch',skills:['build','reviewer']}],
    skills:{reviewer:'复审',build:'构建','steer-review-dialog':'问答'},sources:{build:'manual-source'},analysis:'analysis'
  }};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    const query=url.searchParams,path=url.pathname.split('/').at(-1);
    state.calls.push([req.method,url.pathname]);
    const answer=data=>res.end(JSON.stringify({code:0,data}));
    if(req.url==='/nacos/v3/auth/user/login'){
      let body='';
      for await(const data of req)body+=data;
      const params=new URLSearchParams(body);
      if(req.method!=='POST'||params.get('username')!=='reader'||params.get('password')!=='safe & secret'){
        res.writeHead(401);res.end();return;
      }
      res.end(JSON.stringify({accessToken:'ephemeral-access',noise:'hidden-login'}));return;
    }
    if(req.headers.accesstoken!=='ephemeral-access'||req.method!=='GET'||query.has('version')||
        !url.pathname.startsWith('/nacos/v3/client/')||query.get('namespaceId')!=='test'){
      res.writeHead(403);res.end();return;
    }
    if(path==='config'&&query.get('groupName')==='STEER_ROLES'&&query.get('group')==='STEER_ROLES'&&
       query.get('dataId')==='steer-role-catalog'){
      const content=JSON.stringify(state.manifest);
      if(state.changeManifest)state.manifest.analysis='new-report';
      return answer({content,noise:'hidden-config'});
    }
    if(path==='prompt'){
      const name=query.get('promptKey');
      if(name==='arch'&&state.fail){
        res.writeHead(403);res.end('ephemeral-access');return;
      }
      if(name==='learn'&&state.redirect){
        res.writeHead(302,{location:'/unsafe-secret'});res.end();return;
      }
      const version=name==='arch'&&state.swapped?'1.0.0':state.version;
      if(name==='arch'&&state.inconsistent)state.version='100.0.0';
      return answer({version,template:name==='arch'&&state.inject?'ephemeral-access':state.swapped?'替换内容':'职责 '+name,noise:'hidden-prompt'});
    }
    if(path==='skills'){
      const name=query.get('name');
      if(!state.missingVersion)res.setHeader('X-Nacos-Skill-Resolved-Version',state.version);
      res.end(state.invalid?'bad zip':zip([[name+'/SKILL.md',manual('正文 '+name)]],{descriptor:true}));return;
    }
    res.writeHead(404);res.end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  state.env={STEER_ROLE_NAMESPACE:'test',STEER_NACOS_SERVER_ADDR:'127.0.0.1:'+server.address().port,
    STEER_NACOS_USERNAME:'reader',STEER_NACOS_PASSWORD:'safe & secret'};
  state.file=join(cacheDir,'nacos-catalog.json');
  return state;
}

test('读取上线版本、按绑定顺序编译 Prompt 与手册，完整快照不含登录信息，离线读取不发请求',async t=>{
  const f=await fixture(t);
  const first=await loadCatalog(f);
  assert.equal(first.source,'nacos');
  assert.equal(first.roles.length,2);
  assert.equal(first.roles[1].prompt,'职责 arch');
  assert.deepEqual(first.roles[1].skills.map(s=>s.name),['build','reviewer']);
  assert.equal(first.roles[1].skills[0].body,'正文 manual-source');
  assert.equal(first.roles[1].promptVersion,'1.0.0');
  assert.equal(first.analysis.prompt,'职责 analysis');
  assert.equal(first.skills[2].body,'职责 steer-review-reply\n正文 steer-review-dialog');
  const versions=Object.fromEntries(['@role/reviewer','@role/build','@role/steer-review-dialog','steer-review-reply',
    'learn','arch','analysis'].map(k=>[k,f.version]));
  const expected=createHash('sha256').update(JSON.stringify([JSON.stringify(f.manifest),versions])).digest('hex').slice(0,12);
  assert.equal(first.revision,expected);
  assert.deepEqual(readdirSync(f.cacheDir),['nacos-catalog.json']);
  assert.doesNotMatch(readFileSync(f.file,'utf8'),/safe & secret|ephemeral-access|reader|hidden-|127\.0\.0\.1/);
  assert.equal(f.calls.filter(([m])=>m!=='GET').length,1);
  assert.equal(f.calls.filter(([,path])=>path.endsWith('/cs/config')).length,2);
  f.calls.length=0;
  const cached=await loadCatalog({cacheDir:f.cacheDir,env:{},refresh:false});
  assert.deepEqual(cached,{...first,source:'cache'});
  assert.equal(f.calls.length,0);
  f.version='1.1.0';
  const second=await loadCatalog(f);
  assert.notEqual(second.revision,first.revision);
  f.version='1.0.0';
  assert.equal((await loadCatalog(f)).revision,first.revision);
});

test('一项失败、目录变化、角色或手册丢失均保留完整旧版，拒绝重定向及凭据回显',async t=>{
  const f=await fixture(t);
  const first=await loadCatalog(f),original=readFileSync(f.file);
  for(const change of ['swapped','fail','missingVersion','invalid','changeManifest','redirect','inject','remove','dropSkill','inconsistent']){
    const manifest=structuredClone(f.manifest);
    f.version='2.0.0';f[change]=true;
    if(change==='remove')f.manifest.roles.pop();
    if(change==='dropSkill'){delete f.manifest.skills.reviewer;f.manifest.roles[1].skills.pop();}
    if(change==='inconsistent')f.manifest.analysis='arch';
    const result=await loadCatalog(f);
    assert.equal(result.source,'cache',change);
    assert.ok(result.warning);
    assert.equal(result.revision,first.revision);
    assert.deepEqual(result.roles,first.roles);
    assert.deepEqual(readFileSync(f.file),original);
    delete f[change];f.manifest=manifest;
  }
  assert.ok(!f.calls.some(([,p])=>p==='/unsafe-secret'));
});

test('兼容服务发现变量，不跨命名空间复用缓存，损坏的旧版不可冒充完整目录',async t=>{
  const f=await fixture(t);
  const env=Object.fromEntries(Object.entries(f.env).map(([k,v])=>[k.replace('STEER_NACOS_','SPRING_CLOUD_NACOS_DISCOVERY_'),v]));
  const catalog=await loadCatalog({...f,env});
  assert.equal(catalog.source,'nacos');
  await assert.rejects(loadCatalog({...f,env:{...env,STEER_ROLE_NAMESPACE:'elsewhere'},refresh:false}),/不可用/);
  const invalid=JSON.parse(readFileSync(f.file,'utf8'));
  invalid.payload.raw.prompts.arch.prompt='错误文本';
  writeFileSync(f.file,JSON.stringify(invalid));
  await assert.rejects(loadCatalog({...f,refresh:false}),/不可用/);
});

test('首次失败没有猜测的角色，不外发明文和跨配置的凭据',async t=>{
  const f=await fixture(t);
  await assert.rejects(loadCatalog({...f,refresh:false}),/不可用/);
  for(const address of ['http://not-local.invalid:8848','https://user:secret@invalid.invalid','http://localhost@invalid.invalid']){
    await assert.rejects(loadCatalog({...f,env:{...f.env,STEER_NACOS_SERVER_ADDR:address}}),/不可用/);
  }
  const mixed={...f.env,SPRING_CLOUD_NACOS_DISCOVERY_PASSWORD:f.env.STEER_NACOS_PASSWORD};
  delete mixed.STEER_NACOS_PASSWORD;
  await assert.rejects(loadCatalog({...f,env:mixed}),/不可用/);
  assert.equal(f.calls.length,0);
  f.fail=true;
  await assert.rejects(loadCatalog(f),e=>e.message.includes('不可用')&&!JSON.stringify(e).includes('ephemeral-access'));
  assert.deepEqual(readdirSync(f.cacheDir),[]);
});

test('控制台隧道固定 online 版本并逐项复核，禁止草稿、混用版本和跨接口缓存',async t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'Steer 控制台 ')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const cacheDir=join(base,'private');
  privateDir(cacheDir);
  const env={STEER_NACOS_API:'console',STEER_NACOS_SERVER_ADDR:'127.0.0.1:18848',STEER_ROLE_NAMESPACE:'rd-test',
    STEER_NACOS_USERNAME:'reader',STEER_NACOS_PASSWORD:'safe & secret'};
  const manifest={roles:[{name:'经验优化专家',prompt:'learn',skills:['example']}],
    skills:{example:'手册'},sources:{example:'demo'},analysis:'retrospective'};
  const query=(extra={})=>loadCatalog({cacheDir,env:{...env,...extra}});
  let fault='',checked=0;
  const calls=[];
  t.mock.method(globalThis,'fetch',async(address,options)=>{
    const url=new URL(address),params=url.searchParams;
    calls.push([options.method||'GET',url.pathname]);
    assert.equal(url.origin,'http://127.0.0.1:18848');
    assert.equal(options.redirect,'error');
    if(url.pathname==='/v3/auth/user/login'){
      assert.equal(options.method,'POST');
      assert.equal(options.body.get('username'),'reader');
      assert.equal(options.body.get('password'),'safe & secret');
      return Response.json({accessToken:'ephemeral-access'});
    }
    assert.equal(options.method,undefined);
    assert.equal(options.headers.Authorization,'Bearer ephemeral-access');
    assert.equal(params.get('namespaceId'),'rd-test');
    const answer=data=>Response.json({code:0,data});
    const promptKey=params.get('promptKey');
    const status=fault==='draft'?'draft':'online',version='1.0.3';
    const latest={labels:{latest:version}};
    switch(url.pathname){
      case '/v3/console/cs/config':return answer({content:JSON.stringify(manifest)});
      case '/v3/console/ai/prompt/governance':return answer({...latest,promptKey,latestVersion:version,
        versionDetails:[{version,status},{version:'1.0.4',status:'draft'}]});
      case '/v3/console/ai/prompt/version':
        assert.equal(params.get('version'),version);
        return answer({promptKey,status,version:fault==='mixed'?'1.0.4':version,template:'职责 '+promptKey});
      case '/v3/console/ai/skills':
        assert.equal(params.get('skillName'),'demo');
        checked++;
        return answer({...latest,name:'demo',enable:fault!=='disabled',namespaceId:fault==='wrong'?'other':'rd-test',
          versions:[{version,status:checked===2&&fault==='removed'?'offline':status}]});
      case '/v3/console/ai/skills/version/download':
        assert.equal(params.get('version'),version);
        return new Response(zip([['demo/SKILL.md',manual('正式版手册')]]));
      default:throw new Error('unexpected endpoint');
    }
  });
  const first=await query();
  assert.equal(first.source,'nacos');
  assert.equal(first.skills[0].body,'正式版手册');
  assert.equal(first.roles[0].promptVersion,'1.0.3');
  assert.equal(checked,2);
  assert.equal(calls.filter(([m])=>m!=='GET').length,1);
  await assert.rejects(loadCatalog({cacheDir,refresh:false,env:{...env,STEER_NACOS_API:'client'}}),/不可用/);
  for(fault of ['draft','mixed','disabled','wrong','removed']){
    checked=0;
    const result=await query();
    assert.equal(result.source,'cache',fault);
    assert.equal(result.revision,first.revision);
    assert.ok(result.warning);
  }
  const offline=await loadCatalog({cacheDir,env:{},refresh:false});
  assert.deepEqual(offline,{...first,source:'cache'});
});
