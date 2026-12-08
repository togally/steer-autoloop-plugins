import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';

export async function readCode() {
  if (!process.stdin.isTTY) {
    let text = '';
    for await (const chunk of process.stdin) {
      text += chunk;
      if (text.length > 256) throw new Error('接入码过长');
    }
    return text.trim();
  }
  process.stderr.write('请输入列表中的一次性接入码（输入隐藏）: ');
  const muted = new Writable({write(_chunk, _encoding, callback) {callback();}});
  const input = createInterface({input:process.stdin,output:muted,terminal:true});
  try {return (await input.question('')).trim();}
  finally {input.close(); process.stderr.write('\n');}
}
