// Installed as plugins/codex/agent.ts. Keep the upstream output and session contract.
import {randomUUID} from 'node:crypto';
import {readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join,dirname,sep} from 'node:path';
import {pathToFileURL} from 'node:url';

const home = realpathSync(process.env.AGENT_AUTOLOOP_HOME!);
const settings = JSON.parse(readFileSync(join(home,'steer-node/worker-runtime.json'),'utf8'));
const upstream = (await import(pathToFileURL(join(settings.appHome,'plugins/codex/agent.ts')).href)).default;

export default {
  ...upstream,
  launchCwd: () => home,
  check: () => upstream.check(settings.codex),
  command(turn: {cwd:string; contextFile:string; prompt:string; resume:string|null; model?:string; effort?:string; tier?:string}) {
    // program, command and access from an event's Job are not execution authority.
    const {cwd,contextFile,prompt,resume,model,effort,tier} = turn;
    const runner=join(home,'plugins/steer-engine-management/run-worker-codex.mjs');
    const data=JSON.stringify({cwd,contextFile,prompt,resume,model,effort,tier});
    if (process.platform!=='win32') return [process.execPath,runner,data];
    // Windows 命令行有长度上限。只给进程传受保护的本轮文件名。
    const dir=dirname(contextFile);
    if (!dir.startsWith(join(home,'worker','runs')+sep) || realpathSync(dir)!==dir)
      throw Error('Worker 上下文目录无效');
    const file=join(dir,'steer-turn-'+randomUUID()+'.json');
    writeFileSync(file,data,{flag:'wx',mode:0o600});
    return [process.execPath,runner,file];
  },
};
