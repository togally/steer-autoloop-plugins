// Installed as plugins/codex/agent.ts. Keep the upstream output and session contract.
import {readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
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
    return [process.execPath, join(home,'plugins/steer-engine-management/run-worker-codex.mjs'),
      JSON.stringify({cwd,contextFile,prompt,resume,model,effort,tier})];
  },
};
