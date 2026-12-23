// Windows 用户目录仅为当前普通用户持有。只给新建目录设置 ACL，已有目录权限不可靠就退出。
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {existsSync,lstatSync,readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute,join,resolve} from 'node:path';
import {trustedPath} from '../private-path.mjs';
import {privateDir} from './private-directory.mjs';
import {loadCatalog} from './nacos.mjs';

const windows=process.platform==='win32';
const dir=import.meta.dirname;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');


function copyCatalog(cacheDir){
  const bundle=join(dir,'private');
  if(!existsSync(bundle)) return;
  const {file,sha256}=JSON.parse(readFileSync(join(bundle,'catalog-pin.json'),'utf8'));
  if(!['rd-snapshot.json','nacos-catalog.json'].includes(file)||typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256))
    throw Error('离线目录标识无效。');
  const bytes=readFileSync(join(bundle,file));
  if(sha(bytes)!==sha256) throw Error('离线目录摘要不符。');
  const frozen=file==='rd-snapshot.json';
  const pin=process.env.STEER_LAB_RD_SNAPSHOT_SHA256;
  if(pin!==undefined && (!frozen||pin!==sha256)) throw Error('已指定的研发快照与离线包不符。');
  const output=join(cacheDir,file);
  if(!existsSync(output)) writeFileSync(output,bytes,{mode:0o600,flag:'wx',flush:true});
  const stat=lstatSync(output);
  if(!stat.isFile()||stat.nlink!==1||!trustedPath(output,stat)||sha(readFileSync(output))!==sha256)
    throw Error('本机已有其他目录版本，未覆盖。请使用新的 STEER_LAB_HOME。');
  // 私有包离线复现，不向本机其他 Nacos 连接发送请求。
  for(const name of ['STEER_NACOS_SERVER_ADDR','SPRING_CLOUD_NACOS_DISCOVERY_SERVER_ADDR','STEER_ROLE_NAMESPACE'])
    delete process.env[name];
  if(frozen) process.env.STEER_LAB_RD_SNAPSHOT_SHA256=sha256;
  return file;
}

async function start(){
  if(Number(process.versions.node.split('.')[0])<24) throw Error('需要 Node.js 24 或更新版本。');
  if(process.argv.length>3||!['--check','--verify',undefined].includes(process.argv[2])) throw Error('不支持的启动参数。');
  const home=process.env.STEER_LAB_HOME||join(homedir(),'.steer-lab');
  if(!isAbsolute(home)) throw Error('请使用绝对路径设置 STEER_LAB_HOME。');
  const cacheDir=join(resolve(home),'nacos');
  privateDir(resolve(home));
  privateDir(cacheDir);
  process.env.STEER_LAB_HOME=resolve(home);
  const bundled=copyCatalog(cacheDir);
  if(bundled||process.env.STEER_LAB_RD_SNAPSHOT_SHA256){
    const catalog=await loadCatalog({cacheDir,refresh:false});
    console.log('已核验本机离线资料，来源 %s，岗位 %d 个。',catalog.source,catalog.roles.length);
  }
  try{await Promise.all([import('aedes'),import('mqtt')]);}
  catch{throw Error('缺少完整的 Worker Lab 依赖。请重新解压完整包。');}
  if(process.argv[2]==='--check'){
    console.log('本机私有目录与依赖检查通过，未连接模型或启动任务。');
    return;
  }
  const child=spawn(process.execPath,[join(dir,'main.mjs'),...process.argv.slice(2)],{cwd:dir,stdio:'inherit'});
  child.on('error',()=>{process.exitCode=1;console.error('Worker Lab 入口启动失败。');});
  child.on('close',code=>{process.exitCode=code??1;});
}
start().catch(error=>{
  console.error(error.code||error instanceof SyntaxError?'启动文件不可用，请核对安装包和目录。':error.message);
  process.exitCode=1;
});
