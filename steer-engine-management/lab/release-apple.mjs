import {lstatSync} from 'node:fs';
import {join} from 'node:path';
import {trustedPath} from '../private-path.mjs';
import {load,uuid} from './files.mjs';
import {ensure,checkRelease} from './release-flow.mjs';

const origin='https://api.appstoreconnect.apple.com';
export function appleTransport(home){
  // 私有目录只接收外部授信进程提供的短期令牌，不读取浏览器、系统钥匙串或个人密钥。
  return async(url,body)=>{
    const file=join(home,'release-access.json');
    ensure(trustedPath(file,lstatSync(file)),'缺少受信的临时令牌文件');
    const {jwt}=load(file);
    ensure(typeof jwt==='string'&&/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt),'临时令牌格式错误');
    const response=await fetch(url,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(20000),
      headers:{Authorization:'Bearer '+jwt,...(body?{'Content-Type':'application/json'}:{})},
      ...(body?{body:JSON.stringify(body)}:{})});
    ensure(response.status===(body?204:200),'App Store Connect 请求未完成，状态 '+response.status);
    return !body?response.json():undefined;
  };
}

export function appleClient(spec,request){
  checkRelease(spec);
  const app='/v1/apps/'+spec.app,group='/v1/betaGroups/'+spec.group;
  async function pages(path,query={}){
    let url=origin+path+'?'+new URLSearchParams({...query,limit:'200'});
    const result=[];
    for(let i=0;i<50;i++){
      const page=await request(url);
      ensure(Array.isArray(page.data),'Apple 返回的资源列表无效');
      result.push(page);
      url=page.links?.next;
      if(!url)return result;
      const next=new URL(url);
      ensure(next.origin===origin&&next.pathname===path&&!next.username&&!next.password,'分页目标不匹配');
    }
    throw Error('Apple 分页超过限制，无法排除其他构建或自动接收组');
  }
  async function builds(){
    const rows=[];
    for(const page of await pages('/v1/builds',{'filter[app]':spec.app,include:'preReleaseVersion,app'})){
      for(const b of page.data){
        const id=b.relationships?.preReleaseVersion?.data?.id;
        const train=page.included?.find(v=>v.type==='preReleaseVersions'&&v.id===id);
        ensure(b.type==='builds'&&b.relationships?.app?.data?.id===spec.app&&train?.attributes?.platform&&
          train.attributes.version,'无法确认 Apple 构建的平台或归属');
        if(train.attributes.platform==='IOS'&&train.attributes.version===spec.marketing)
          rows.push({...b.attributes,id:b.id});
      }
    }
    return rows;
  }
  return {
    async checkDestination(){
      const {data}=await request(origin+app);
      ensure(data?.type==='apps'&&data.id===spec.app&&data.attributes?.bundleId===spec.bundle,'Apple 应用与授权不一致');
      const groups=(await pages(app+'/betaGroups')).flatMap(p=>p.data);
      ensure(groups.some(g=>g.type==='betaGroups'&&g.id===spec.group&&g.attributes?.isInternalGroup===true),
        '无法确认指定分组为该应用内部测试组');
      ensure(groups.every(g=>g.id===spec.group||g.attributes?.isInternalGroup===false||
        g.attributes?.isInternalGroup===true&&g.attributes.hasAccessToAllBuilds===false),
        '其他内部组可能自动接收此构建，已停止');
    },
    async assertUnused(){
      for(const b of await builds()){
        ensure(typeof b.version==='string'&&/^\d+$/.test(b.version)&&Number(b.version)<Number(spec.build),
          '该版本已有同号、更高或无法比较的构建，请先核对');
      }
    },
    async find(){
      const matches=(await builds()).filter(b=>b.version===spec.build);
      ensure(matches.length<=1,'存在多个同号构建，不能自动分配');
      return matches[0];
    },
    async contains(id){
      return (await pages(group+'/builds')).some(p=>p.data.some(b=>b.type==='builds'&&b.id===id));
    },
    async assign(id){
      ensure(uuid(id),'Apple 构建编号错误');
      await request(origin+group+'/relationships/builds',{data:[{type:'builds',id}]});
    }
  };
}
