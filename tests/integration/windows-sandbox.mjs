// 只使用临时 CLI 目录，不读取真实账号。宿主不具备 MXC 时明确报告，不能据此认为隔离通过。
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {windowsEnvironment,windowsSandboxArgs,verifyWindowsIsolation} from '../../steer-engine-management/windows-worker.mjs';
import {probeWindowsReview} from '../../steer-engine-management/lab/codex-local.mjs';
import {permissionArg} from '../../steer-engine-management/worker-runtime.mjs';

const base=realpathSync.native(mkdtempSync(join(tmpdir(),'steer-mxc-')));
const home=join(base,'node'),cwd=join(base,'work');
try {
  const runtime={home,codex:process.execPath,codexScript:realpathSync(process.argv[2]),codexHome:join(base,'codex')};
  for(const dir of [join(home,'steer-node'),cwd,runtime.codexHome]) mkdirSync(dir,{recursive:true});
  const env=windowsEnvironment(runtime);
  delete env.OPENAI_API_KEY;
  const result=spawnSync(process.execPath,[runtime.codexScript,...windowsSandboxArgs(runtime),'sandbox',
    '--include-managed-config','--permission-profile',':workspace','--',env.ComSpec,'/d','/c','echo','MXC_OK'],
    {cwd,env,windowsHide:true,timeout:30000,encoding:'utf8'});
  if (result.status!==0 || !result.stdout.includes('MXC_OK')) {
    console.log('::notice::此运行器未通过 Codex MXC 基础检查，实际沙箱尚未验证。');
    console.log(result.stderr?.slice(0,600) || result.error?.code || result.status);
  } else {
    verifyWindowsIsolation(runtime,cwd,permissionArg(cwd),'steer-job');
    probeWindowsReview(runtime,base);
    console.log('Windows MXC 实际验证通过，拒绝访问节点配置和向相邻目录写入。');
  }
} finally {rmSync(base,{recursive:true,force:true});}
