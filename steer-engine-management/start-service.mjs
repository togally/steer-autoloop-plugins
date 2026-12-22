// 只接管当前数据目录的 Autoloop，复用官方 unit 内容并只启动一次。
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,realpathSync,renameSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

export async function startService(home) {
  const app = realpathSync(join(home,'app'));
  const native = await import(pathToFileURL(join(app,'host/service.ts')).href);
  if (process.platform === 'win32') {
    if (realpathSync(process.env.AGENT_AUTOLOOP_HOME || join(homedir(),'.agent-autoloop'))!==home)
      throw new Error('启动目录与当前实例不一致');
    return native.installService();
  }
  const label = home === join(homedir(),'.agent-autoloop') ? 'agent-autoloop'
    : 'agent-autoloop-' + createHash('sha256').update(home).digest('hex').slice(0,8);
  const linux = process.platform === 'linux';
  const systemd = (...args) => execFileSync('systemctl',['--user',...args],{stdio:'inherit'});
  const gui = 'gui/' + process.getuid();
  if (linux) {
    const runtime = '/run/user/' + process.getuid();
    if (!process.env.XDG_RUNTIME_DIR && existsSync(join(runtime,'bus'))) process.env.XDG_RUNTIME_DIR = runtime;
    execFileSync('systemctl',['--user','show-environment'],{stdio:'ignore'});
  } else {
    execFileSync('launchctl',['print',gui],{stdio:'ignore'});
  }
  if (native.systemUnit()) throw new Error('此 Autoloop 实例由系统级服务管理，请使用该服务的启动配置。');
  const managed = native.serviceRunning();
  if (!managed && native.runningUp() !== null) {
    native.stopUp();
    if (native.runningUp() !== null) throw new Error('当前 Autoloop 进程尚未退出，请稍后重试。');
  }
  if (!linux) {
    if (managed) execFileSync('launchctl',['kickstart','-k',gui + '/' + label],{stdio:'inherit'});
    else native.installService();
    return;
  }

  const dir = join(homedir(),'.config','systemd','user');
  const target = join(dir,label + '.service');
  if (!existsSync(target)) {
    const staging = target + '.' + randomUUID();
    mkdirSync(dir,{recursive:true});
    mkdirSync(join(home,'logs'),{recursive:true,mode:0o700});
    const options = {home,executable:process.execPath,program:join(app,'bin','agent-autoloop.ts')};
    writeFileSync(staging,native.unit(options),{mode:0o644,flag:'wx'});
    renameSync(staging,target);
    systemd('daemon-reload');
    systemd('enable',label);
  }
  systemd('restart',label);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await startService(resolve(process.env.AGENT_AUTOLOOP_HOME || join(homedir(),'.agent-autoloop')));
}
