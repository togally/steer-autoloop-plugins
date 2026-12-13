// 在独立主目录中验证真实原生授权、消息投递和旧授权兼容，不访问任何线上来源。
import assert from 'node:assert/strict';
import {randomUUID, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {applyBusinessBinding, submitBusinessEvent} from '../../steer-engine-management/business-bindings.mjs';
import {developmentSource as key} from '../../steer-engine-management/builtin-source.mjs';

const home = mkdtempSync(join(tmpdir(), 'steer-binding-'));
const load = file => import(pathToFileURL(resolve(process.argv[2], file)).href);
const settings = {engineId:'101',engineEpoch:'epoch',clientId:'fixture'};
const messages = [];
const send = (type,id,payload) => messages.push({type,id,payload});
const file = join(home,'steer-node','development-source.key');
let runtime, server;
function request(generation, bound=true, pluginKey=key) {
  const id = randomUUID();
  return {...settings, schemaVersion:1,tenant:'steer',type:'PLUGIN_BINDING',traceId:id,operationId:id,
    createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),
    payload:{pluginKey, bound, generation:String(generation)}};
}
const bind = m => applyBusinessBinding(home,settings,m,send,undefined,{runtime:async()=>runtime});
try {
  process.env.AGENT_AUTOLOOP_HOME=home;
  process.env.AGENT_AUTOLOOP_RULES=join(home,'rules.json');
  delete process.env.STEER_EXTERNAL_SOURCE_KEYS_FILE;
  const rules={agents:{},sources:{},channels:{},rules:[]};
  writeFileSync(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify(rules));
  runtime=await load('host/runtime.ts');
  const lookup=()=>runtime.db.prepare("SELECT hash FROM keys WHERE kind='source' AND name=?").get(key)?.hash;
  await bind({...request(1),engineEpoch:'old'});
  await bind({...request(1),expiresAt:new Date(0).toISOString()});
  assert.equal(messages.length,0);
  await bind(request(1,true,'steer-ext-123'));
  assert.equal(messages.at(-1).type,'PLUGIN_BINDING_REJECTED');
  await bind(request(2,false));
  await bind(request(1));
  assert.equal(lookup(),undefined);
  assert.equal(existsSync(file),false);
  const first=request(3);
  await bind(first);
  assert.equal(messages.at(-1).type,'PLUGIN_BOUND');
  assert.equal(statSync(file).mode & 0o777,0o600);
  const original=lookup();
  assert.ok(original);
  const secret=readFileSync(file,'utf8').trim();
  await bind(first);
  await bind(request(4));
  assert.equal(lookup(),original);
  assert.ok(!JSON.stringify(messages).includes(secret));
  assert.ok(!readFileSync(join(home,'steer-node','business-bindings.json'),'utf8').includes(secret));

  // 规则在绑定后单独发布；绑定本身不能替换用户的其他配置。
  assert.deepEqual(JSON.parse(readFileSync(process.env.AGENT_AUTOLOOP_RULES)),rules);
  rules.sources[key]={name:'研发'};
  writeFileSync(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify(rules));
  assert.equal(runtime.reloadRules().problem,undefined);
  server=(await load('host/http.ts')).serve(0,'127.0.0.1',{commit:'integration'});
  await once(server,'listening');
  writeFileSync(join(home,'config.json'),JSON.stringify({url:'http://127.0.0.1:'+server.address().port}));
  const event={...request(1),type:'PLUGIN_EVENT',operationId:'42',traceId:'42',
    payload:{pluginKey:key,type:'rd.plan',subject:'demo/42',summary:'本机验证'}};
  const emit=()=>submitBusinessEvent(home,settings,event,send,new AbortController().signal);
  await emit();
  assert.equal(messages.at(-1).type,'PLUGIN_EVENT_ACCEPTED');
  const accepted=messages.at(-1).payload.nativeEvent;
  await emit();
  assert.equal(messages.at(-1).payload.nativeEvent,accepted);
  await bind(request(5,false));
  const count=messages.length;
  await emit();
  assert.equal(messages.length,count);
  await bind(request(6));
  assert.equal(messages.at(-1).type,'PLUGIN_BOUND');
  assert.equal(lookup(),original);

  chmodSync(file,0o644);
  await bind(request(7));
  assert.equal(messages.at(-1).type,'PLUGIN_BINDING_REJECTED');
  chmodSync(file,0o600);
  writeFileSync(file,randomBytes(32).toString('base64url'));
  await bind(request(8));
  assert.equal(messages.at(-1).type,'PLUGIN_BINDING_REJECTED');
  assert.equal(lookup(),original);
  rmSync(file);
  await bind(request(9));
  assert.equal(messages.at(-1).type,'PLUGIN_BINDING_REJECTED');
  assert.equal(lookup(),original);
  const legacy=join(home,'old.key');
  writeFileSync(legacy,secret,{mode:0o600});
  process.env.STEER_EXTERNAL_SOURCE_KEYS_FILE=join(home,'refs.json');
  writeFileSync(process.env.STEER_EXTERNAL_SOURCE_KEYS_FILE,JSON.stringify({[key]:legacy}));
  await bind(request(10));
  assert.equal(messages.at(-1).type,'PLUGIN_BOUND');
  assert.equal(existsSync(file),false);
  assert.equal(lookup(),original);
  console.log('内置来源授权、旧代次、外部隔离、原生事件重放、解绑、权限和旧凭据兼容通过');
} finally {
  if (server) {
    server.closeAllConnections();
    await new Promise(done=>server.close(done));
  }
  if (runtime?.db.isOpen) runtime.db.close();
  rmSync(home,{recursive:true,force:true});
}
