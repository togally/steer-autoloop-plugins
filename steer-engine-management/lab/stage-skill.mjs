// 只写新目录，原快照和在途任务不受影响。候选目录配合单独的指纹显式启用。
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {loadCatalog} from './nacos.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const read=(cacheDir,pin)=>loadCatalog({cacheDir,env:{STEER_LAB_RD_SNAPSHOT_SHA256:pin}});

export async function stageSkill(base,pin,manual,out){
  const catalog=await read(base,pin);
  const bytes=await readFile(join(base,'rd-snapshot.json'));
  if(sha(bytes)!==pin||catalog.source!=='rd-snapshot')throw Error('需要已核对的原始快照');
  const md=(await readFile(manual,'utf8')).replaceAll('\r\n','\n');
  const match=/^---\n([\s\S]+?)\n---\n([\s\S]+)$/.exec(md);
  const name=match?.[1].match(/^name: *([a-zA-Z0-9_.-]+) *$/m)?.[1],body=match?.[2].trim();
  const skill=catalog.skills.find(s=>s.name===name);
  if(!skill||!body||body.length>4000||body.includes('\0'))throw Error('手册未绑定或格式无效');
  const raw=JSON.parse(bytes),{manifest,prompts,manuals,observations,revision:candidateOf}=raw;
  manuals[skill.source]={body,version:'sha256:'+sha(body)};
  const revision=sha(JSON.stringify([candidateOf,manifest,prompts,manuals,observations])).slice(0,12);
  const content=JSON.stringify({format:raw.format,revision,manifest,prompts,manuals,observations,candidateOf});
  await mkdir(out,{mode:0o700});
  await writeFile(join(out,'rd-snapshot.json'),content,{flag:'wx',mode:0o600});
  const fingerprint=sha(content),result=await read(out,fingerprint);
  if(result.source!=='skill-candidate'||!result.skills.some(s=>s.name===name&&s.body===body))throw Error('手册读回不符');
  return {candidateOf,revision,name,fingerprint};
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [base,manual,out]=process.argv.slice(2);
  console.log(JSON.stringify(await stageSkill(resolve(base),process.env.STEER_LAB_RD_SNAPSHOT_SHA256,resolve(manual),resolve(out))));
}
