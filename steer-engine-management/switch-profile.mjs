// 切换引擎时为新目标使用独立 Hub、Worker 库和规则目录；成功上报后再停原实例。
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,symlinkSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
const root = realpathSync(process.env.STEER_PROFILE_ROOT);
const previous = realpathSync(process.env.AGENT_AUTOLOOP_HOME);
const coordinator = join(root,'steer-node');
const pendingFile = join(coordinator,'pending-profile');
const activeFile = join(coordinator,'active-profile');
const profiles = join(coordinator,'profiles');
mkdirSync(profiles,{recursive:true,mode:0o700});
const target = existsSync(pendingFile) ? readFileSync(pendingFile,'utf8').trim() : mkdtempSync(join(profiles,'node-'));
if (!target.startsWith(realpathSync(profiles)+'/') || realpathSync(target) !== target) throw new Error('待切换目录无效');
writeFileSync(pendingFile,target,{mode:0o600});
for (const part of ['app','plugins']) {
  if (!existsSync(join(target,part))) symlinkSync(realpathSync(join(previous,part)),join(target,part));
}
const env = {...process.env,AGENT_AUTOLOOP_HOME:target,STEER_PROFILE_ROOT:root,STEER_SWITCH_CHILD:'1'};
delete env.AGENT_AUTOLOOP_RULES;
const cli = join(target,'app/bin/agent-autoloop.ts');
if (!existsSync(join(target,'config.json'))) {
  const socket = createServer();
  await new Promise((ok,fail)=>socket.once('error',fail).listen(0,'127.0.0.1',ok));
  const port = String(socket.address().port);
  await new Promise(ok=>socket.close(ok));
  execFileSync(process.execPath,[cli,'init','--port',port,'--no-service'],{env,stdio:'inherit'});
}
console.log('正在配置新引擎。新节点完成上报后将停用原 Autoloop 实例，原规则和运行记录保存在原目录。');
const result = spawnSync('bash',[join(import.meta.dirname,'configure.sh')],{env,stdio:'inherit'});
if (result.status !== 0) process.exit(result.status ?? 1);
if (previous !== target) execFileSync(process.execPath,[join(previous,'app/bin/agent-autoloop.ts'),'service','remove'],
  {env:{...process.env,AGENT_AUTOLOOP_HOME:previous},stdio:'inherit'});
renameSync(pendingFile,activeFile);
console.log('当前 Autoloop 实例目录：'+target);
