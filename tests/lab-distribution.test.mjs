import test from 'node:test';
import assert from 'node:assert/strict';
import {distributionIssues} from '../steer-engine-management/lab/ios-build.mjs';

const universal={UIDeviceFamily:[1,2]};
const directions=['Portrait','LandscapeLeft','LandscapeRight','PortraitUpsideDown']
  .map(x=>'UIInterfaceOrientation'+x);
const icon={AssetType:'Icon Image',PixelWidth:1024,Opaque:true};

test('一次返回 iPad 无方向声明和大图标透明两项问题，同类图标只提示一次',()=>{
  const issues=distributionIssues(universal,[{...icon,Opaque:false},{...icon,PixelWidth:2048,Opaque:false}]);
  assert.equal(issues.length,2);
  assert.ok(issues.some(x=>x.includes('iPad')));
  assert.ok(issues.some(x=>x.includes('透明')));
});

test('iPad 多任务默认采用通用方向，缺任意一种或重复填充都不能通过',()=>{
  const check=values=>distributionIssues({UIDeviceFamily:[2],UISupportedInterfaceOrientations:values},[icon]);
  assert.deepEqual(check(directions),[]);
  for(const omitted of directions){
    const others=directions.filter(x=>x!==omitted);
    assert.match(check([...others,others[0]])[0],/iPad/);
  }
});

test('iPad 专用方向优先于通用声明，允许 iPhone 只支持竖屏',()=>{
  const check=(general,pad)=>distributionIssues({...universal,UISupportedInterfaceOrientations:general,
    'UISupportedInterfaceOrientations~ipad':pad},[icon]);
  assert.deepEqual(check([directions[0]],directions),[]);
  assert.match(check(directions,[directions[0]])[0],/iPad/);
  assert.match(check(directions,[])[0],/iPad/);
});

test('仅 iPhone 或全屏运行时无多任务方向限制，仍需核对大图标',()=>{
  for(const info of [{UIDeviceFamily:[1]},{...universal,UIRequiresFullScreen:true}]){
    assert.deepEqual(distributionIssues(info,[icon]),[]);
    assert.match(distributionIssues(info,[{...icon,Opaque:false}])[0],/透明/);
  }
});

test('允许普通图片和小图标透明，资源清单格式错误需提示',()=>{
  assert.deepEqual(distributionIssues({},[icon,{...icon,PixelWidth:180,Opaque:false},
    {...icon,AssetType:'Image',Opaque:false}]),[]);
  assert.match(distributionIssues({},null)[0],/图标/);
});

test('图标不透明仍会被 Apple 拒绝，归档切片不能继续使用 SVG 扩展名',()=>{
  assert.match(distributionIssues({},[{...icon,RenditionName:'Logo.SVG'}])[0],/SVG/);
  assert.deepEqual(distributionIssues({},[{...icon,RenditionName:'Logo.png'},{AssetType:'Image',RenditionName:'pic.svg'}]),[]);
});

import {existsSync,mkdtempSync,realpathSync,rmSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compileDistributionIcons} from '../steer-engine-management/lab/ios-build.mjs';
function iconFixture(t,filename){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'distribution-fixture-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'Images.xcassets','Logo.appiconset'),index=join(dir,'Contents.json');
  mkdirSync(dir,{recursive:true});
  writeFileSync(index,JSON.stringify({images:[{size:'1024x1024',filename},{filename:'other.png'}]}));
  return {root,dir,index};
}

test('拒绝从应用图标目录以外取件，拒绝外部图像引用',async t=>{
  const bad=iconFixture(t,'../x.svg');
  await assert.rejects(compileDistributionIcons(bad.root),/工程含/);
  const {root,dir}=iconFixture(t,'sample.svg');
  writeFileSync(join(dir,'sample.svg'),'<svg><image href="https://example.com"/></svg>');
  await assert.rejects(compileDistributionIcons(root),/工程含/);
});
test('交付副本的 SVG 图标编译为同尺寸不透明 PNG，保留其他条目和源图，重复打包无变更',
  {skip:!['/opt/homebrew/bin/rsvg-convert','/usr/local/bin/rsvg-convert'].some(f=>existsSync(f))},async t=>{
  const {root,dir,index}=iconFixture(t,'sample.svg');
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="blue"/></svg>';
  writeFileSync(join(dir,'sample.svg'),svg);
  const [info]=await compileDistributionIcons(root);
  const {images}=JSON.parse(readFileSync(index));
  assert.equal(images[0].filename,info.out);
  assert.equal(images[1].filename,'other.png');
  const file=readFileSync(join(dir,info.out));
  assert.equal(file.readUInt32BE(16),1024);assert.equal(file[25],2);
  assert.equal(readFileSync(join(dir,'sample.svg'),'utf8'),svg);
  assert.deepEqual(await compileDistributionIcons(root),[]);
});
