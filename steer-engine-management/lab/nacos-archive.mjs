// Nacos 客户端返回 ZIP。仅读取内存中的 SKILL.md，其他条目也要符合服务端大小及路径约束。
import {crc32,inflateRawSync} from 'node:zlib';

const maximum=2*1024*1024;
const decode=bytes=>new TextDecoder('utf-8',{fatal:true}).decode(bytes);
const ensure=ok=>{if(!ok)throw Error('手册压缩包无效');};

export function skillBody(archive,source){
  ensure(Buffer.isBuffer(archive)&&archive.length>=22&&archive.length<=maximum);
  // 仅支持单卷普通 ZIP，拒绝 ZIP64、加密和不完整或互相重叠的条目。
  const u16=index=>archive.readUInt16LE(index);
  const u32=index=>archive.readUInt32LE(index);
  const end=archive.lastIndexOf(Buffer.from([0x50,0x4b,0x05,0x06]));
  ensure(end>=0&&end+22+u16(end+20)===archive.length&&u32(end+4)===0);
  const count=u16(end+10),directory=u32(end+16);
  ensure(count>0&&count<=128&&u16(end+8)===count&&directory+u32(end+12)===end);
  const names=new Set(),files=new Map(),spans=[];
  let cursor=directory,remaining=maximum;
  for(let i=0;i<count;i++){
    ensure(u32(cursor)===0x02014b50&&u16(cursor+34)===0);
    const flags=u16(cursor+8),method=u16(cursor+10),crc=u32(cursor+16),packed=u32(cursor+20),size=u32(cursor+24);
    const length=u16(cursor+28),kind=(u32(cursor+38)>>>16)&0xf000,local=u32(cursor+42);
    ensure((flags&~0x080e)===0&&(method===0||method===8)&&size<=256*1024&&(remaining-=size)>=0);
    const encoded=archive.subarray(cursor+46,cursor+46+length),name=decode(encoded);
    ensure(name&&name.length<=512&&!/[\\:\x00-\x1f\x7f-\x9f]/.test(name)&&!name.startsWith('/')&&
      !name.includes('//')&&!name.split('/').some(s=>s==='.'||s==='..')&&!names.has(name)&&
      (!kind||kind===(name.endsWith('/')?0x4000:0x8000)));
    names.add(name);
    cursor+=46+length+u16(cursor+30)+u16(cursor+32);
    ensure(cursor<=end&&u32(local)===0x04034b50&&u16(local+6)===flags&&u16(local+8)===method&&
      u16(local+26)===length&&archive.subarray(local+30,local+30+length).equals(encoded));
    const start=local+30+length+u16(local+28),stop=start+packed;
    ensure(stop<=directory);
    // Java ZipOutputStream 将大小与 CRC 放在压缩数据后的描述符中。
    const descriptor=flags&8?stop+(u32(stop)===0x08074b50?4:0):local+14;
    ensure(u32(descriptor)===crc&&u32(descriptor+4)===packed&&u32(descriptor+8)===size);
    spans.push([local,flags&8?descriptor+12:stop]);
    const data=archive.subarray(start,stop);
    const body=method===0?data:inflateRawSync(data,{maxOutputLength:Math.max(1,size)});
    ensure(body.length===size&&crc32(body)===crc&&!body.includes(0));
    if(!name.endsWith('/'))files.set(name,decode(body));
  }
  ensure(cursor===end);
  let offset=0;
  for(const [start,stop] of spans.sort((a,b)=>a[0]-b[0])){ensure(start===offset);offset=stop;}
  ensure(offset===directory);
  const folder=source+'/';
  const path=[...files.keys()].every(k=>k.startsWith(folder))?folder+'SKILL.md':'SKILL.md';
  const manual=files.get(path);
  ensure(manual&&manual.length<=24000);
  const md=manual.replaceAll('\r\n','\n'),boundary=md.indexOf('\n---\n');
  ensure(md.startsWith('---\n')&&boundary>3);
  const body=md.slice(boundary+5);
  ensure(body.length<=4000&&body.trim());
  return body.trim();
}
