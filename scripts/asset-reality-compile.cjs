/** Local, optional Apple-native compiler. Requires Xcode's realitytool on macOS. */
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {spawnSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const {constants}=require('node:fs');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const [input,destination,platform='macosx',deployment='26.0',textureSize='disabled']=process.argv.slice(2);

(async()=>{
  if(process.platform!=='darwin') throw new Error('The Apple-native compiler requires macOS and Xcode.');
  if(!input || !destination || path.extname(destination).toLowerCase()!=='.reality' ||
    !['.usd','.usda','.usdc','.usdz'].includes(path.extname(input).toLowerCase()) ||
    !['macosx','iphoneos','iphonesimulator','appletvos','appletvsimulator','xros','xrsimulator'].includes(platform) ||
    !/^\d+(\.\d+){1,2}$/.test(deployment) ||
    !['disabled','standard','small','smallest'].includes(textureSize)) {
    throw new Error('Usage: asset-reality-compile.cjs input.usdz NEW.reality [platform] [deployment-target] [texture-size]');
  }
  const source=await fs.realpath(input);
  const bytes=await fs.readFile(source);
  const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'asset-reality-compile-'));
  const assets=path.join(scratch,'Source.rkassets');
  await fs.mkdir(assets);
  await fs.copyFile(source,path.join(assets,path.basename(source)));
  const compiled=path.join(scratch,'compiled.reality');
  try {
    const result=spawnSync('xcrun',['realitytool','compile','--output-reality',compiled,'--platform',platform,
      '--deployment-target',deployment,'--use-metal','auto','--reduced-texture-file-size',textureSize,assets],
      {encoding:'utf8',stdio:['ignore','pipe','pipe']});
    if(result.error || result.status!==0) throw result.error || new Error(result.stderr || result.stdout || 'Reality compiler failed.');
    const output=await fs.readFile(compiled);
    if(await fs.lstat(compiled).then(stat=>!stat.isFile()) || !output.length) throw new Error('No compiled Reality artifact.');
    await fs.copyFile(compiled,destination,constants.COPYFILE_EXCL);
    console.log(JSON.stringify({sourceSha256:hash(bytes),compiledSha256:hash(output),sourceBytes:bytes.length,compiledBytes:output.length,
      platform,deployment,textureSize, status:'compiled-appearance-and-device-playback-unverified'},null,2));
  } finally {
    // The only removed path is the unique temporary directory created above.
    await fs.rm(scratch,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
