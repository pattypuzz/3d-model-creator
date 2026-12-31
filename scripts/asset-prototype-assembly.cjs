/** Construct an original test arrangement from the actual model corpus and one synthetic paver. */
const fs = require('node:fs/promises');
const path = require('node:path');
const {Document, NodeIO} = require('@gltf-transform/core');
const {createPrototype, selectAssembly, restoreRepresentation, prototypeStats} = require('../lib/assetPrototype');
const [corpusFile, output] = process.argv.slice(2);
if (!corpusFile || !output) throw new Error('Usage: asset-prototype-assembly.cjs corpus.json NEW_OUTPUT');

async function paver() {
  const doc=new Document();
  const buffer=doc.createBuffer();
  const x=.28,y=.08,z=.19;
  const faces=[
    [[-x,0,z],[x,0,z],[x,y,z],[-x,y,z],[0,0,1]],
    [[x,0,-z],[-x,0,-z],[-x,y,-z],[x,y,-z],[0,0,-1]],
    [[x,0,z],[x,0,-z],[x,y,-z],[x,y,z],[1,0,0]],
    [[-x,0,-z],[-x,0,z],[-x,y,z],[-x,y,-z],[-1,0,0]],
    [[-x,y,z],[x,y,z],[x,y,-z],[-x,y,-z],[0,1,0]],
    [[-x,0,-z],[x,0,-z],[x,0,z],[-x,0,z],[0,-1,0]]
  ];
  const positions=[],normals=[],indices=[];
  for (const [a,b,c,d,n] of faces) {
    const start=positions.length/3;
    positions.push(...a,...b,...c,...d);
    normals.push(...n,...n,...n,...n);
    indices.push(start,start+1,start+2,start,start+2,start+3);
  }
  const pos=doc.createAccessor().setType('VEC3').setArray(new Float32Array(positions)).setBuffer(buffer);
  const normal=doc.createAccessor().setType('VEC3').setArray(new Float32Array(normals)).setBuffer(buffer);
  const idx=doc.createAccessor().setType('SCALAR').setArray(new Uint16Array(indices)).setBuffer(buffer);
  const material=doc.createMaterial('Stone test swatch').setBaseColorFactor([.42,.41,.38,1]).setRoughnessFactor(.95).setMetallicFactor(0);
  const primitive=doc.createPrimitive().setAttribute('POSITION',pos).setAttribute('NORMAL',normal).setIndices(idx).setMaterial(material);
  doc.createScene().addChild(doc.createNode('Paver').setMesh(doc.createMesh('Paver').addPrimitive(primitive)));
  return Buffer.from(await new NodeIO().writeBinary(doc));
}

(async()=>{
  const directory=path.resolve(output);
  await fs.mkdir(directory,{recursive:false});
  const corpus=JSON.parse(await fs.readFile(corpusFile,'utf8'));
  const reps=[];
  const originals={};
  for (const [familyId,id] of [['wild-hydrangea','hydrangea'],['japanese-laceleaf-maple','maple']]) {
    const family=corpus.families.find(f=>f.id===familyId);
    const rep=family?.representations.find(r=>r.id==='mature-glb');
    if (!rep) throw new Error('Required actual plant source unavailable: '+familyId);
    const original=path.resolve(path.dirname(corpusFile),rep.path);
    reps.push({...rep,id,state:'illustrative',role:'plant',bytes:await fs.readFile(original)});
    originals[id]=original;
  }
  const stone=await paver();
  originals.paver=path.join(directory,'paver.glb');
  await fs.writeFile(originals.paver,stone,{flag:'wx'});
  reps.push({id:'paver',state:'illustrative',format:'glb',role:'hardscape',hold:'Synthetic original test model',
    bytes:stone,evidence:{source:'Original measured 0.56 × 0.38 × 0.08 m test paver',quality:'Synthetic geometry fixture'}});
  const instances=[
    {id:'left-hydrangea',representationId:'hydrangea',translationM:[-1.2,0,-.7],role:'plant'},
    {id:'right-hydrangea',representationId:'hydrangea',translationM:[1.2,0,-.7],role:'plant'},
    {id:'rear-maple',representationId:'maple',translationM:[0,0,-2.2],role:'plant'}
  ];
  for (let i=0;i<5;i++) instances.push({id:'step-'+(i+1),representationId:'paver',translationM:[0,0,-.4+i*.5],role:'hardscape'});
  const assemblies=[{id:'garden-demo',name:'Illustrative garden arrangement',units:'m',instances,
    constraints:[{status:'unverified',evidence:'Demonstration transforms in meters. Companion suitability, mature spread clearance and planting distances require horticultural verification.'}],
    evidence:{source:'Two actual signed Creator models and an original synthetic paved path',quality:'Research composition only'}}];
  const packageDir=path.join(directory,'garden.morphiv');
  const manifest=createPrototype(packageDir,{assetId:'creator-group-demo',name:'Illustrative grouped garden',representations:reps,assemblies},{chunking:'hybrid-v1'});
  const assembly=selectAssembly(packageDir,'garden-demo');
  for(const rep of reps) if(!restoreRepresentation(packageDir,rep.id).equals(rep.bytes)) throw new Error('Assembly source changed.');
  await fs.writeFile(path.join(directory,'plan.json'),JSON.stringify({packageDir,assemblyId:assembly.id,originals},null,2));
  const result={revision:manifest.revision,contentRevision:manifest.contentRevision,instanceCount:assembly.instances.length,uniqueRepresentations:reps.length,
    stats:prototypeStats(packageDir),status:assembly.status,constraints:assembly.constraints};
  await fs.writeFile(path.join(directory,'assembly-receipt.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify(result));
})().catch(error=>{console.error(error);process.exitCode=1;});
