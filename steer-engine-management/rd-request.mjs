// Windows 仅在沙箱内运行本轮生成的 Node 客户端。与 sh 使用相同的有界文件协议，
// 不传入宿主工具地址或命令，不从项目加载模块，最终实测结果由协调器独立持有。
export function toolCommand(name,node=process.platform==='win32'){
  return (node?'node ':'sh ')+'.steer-'+name+(node?'.mjs':'.sh');
}

export function toolText(text,node=process.platform==='win32'){
  return node?text.replaceAll('sh .steer-verify.sh',toolCommand('verify',true))
    .replaceAll('sh .steer-ui.sh',toolCommand('ui',true)):text;
}

// 保持生成入口自包含。该函数不会在 Worker 宿主执行。
async function request({token,help,timeout,ui,field}){
  const fs=await import('node:fs/promises');
  const {setTimeout:delay}=await import('node:timers/promises');
  const argv=process.argv.slice(2);
  if(argv.length===1&&argv[0]==='--help'){
    console.log(help);
    return 0;
  }
  const readField=ui&&field&&argv.length===1&&argv[0]==='--field';
  if(!argv.length||argv.length>(ui?105:108)||argv.some(arg=>!arg||/[\r\n\0]/.test(arg))||
      ui&&!readField&&(argv[0]!=='--steps'||argv.length<2)){
    console.error('请用 --help 核对参数。每项操作限一个单行参数。');
    return 2;
  }
  const text=[process.pid,...argv,''].join('\n');
  if(Buffer.byteLength(text)>65536){console.error('参数超过 64 KiB。');return 2;}
  const key=token+'.'+process.pid;
  const out=key+'.out',tmp=key+'.tmp',ask=token+'.ask';
  const same=(a,b)=>a.isFile()&&a.nlink===1&&a.dev===b.dev&&a.ino===b.ino;
  const cleanup=async(name,stat)=>{
    if(!stat)return;
    try{if(same(await fs.lstat(name),stat))await fs.unlink(name);}catch{}
  };
  let input,output;
  try{
    await fs.writeFile(tmp,text,{flag:'wx',mode:0o600});
    input=await fs.lstat(tmp);
    // 请求写完才公开。已有请求或响应时不覆盖，不重放尚未确认的操作。
    if(await fs.lstat(out).catch(e=>{if(e.code!=='ENOENT')throw e;}))throw Error();
    await fs.link(tmp,ask);
    await fs.unlink(tmp);
    const due=performance.now()+timeout;
    while(performance.now()<due){
      await delay(125);
      const stat=await fs.lstat(out).catch(e=>{if(e.code!=='ENOENT')throw e;});
      if(!stat)continue;
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size>65536)throw Error();
      if(!stat.size||stat.nlink!==1)continue;
      const handle=await fs.open(out,'r');
      let reply;
      try{
        if(!same(await handle.stat(),stat))throw Error();
        const body=Buffer.alloc(stat.size+1);
        if((await handle.read(body)).bytesRead!==stat.size)throw Error();
        output=stat;
        reply=body.subarray(0,stat.size).toString('utf8');
      }finally{await handle.close();}
      process.stdout.write(reply);
      const pass=readField?/^独立实测回执/:ui?/^离线自测通过 /:/^(通过|已截图) /;
      return pass.test(reply)?0:1;
    }
    console.error('等待本轮工具超时，不能作为通过依据。');
    return 1;
  }finally{
    await cleanup(tmp,input);
    await cleanup(ask,input);
    await cleanup(out,output);
  }
}

export function nodeRequest({token,help,seconds,ui=false,field=false}){
  const options={token,help:toolText(help,true),timeout:seconds*1000,ui,field};
  return 'try { process.exitCode = await ('+request.toString()+')('+JSON.stringify(options)+'); }'+
    ' catch { console.error("无法取得本轮工具回执，请串行检查。"); process.exitCode=1; }\n';
}
