const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {PlantWorkspace}=require('../lib/plantEnhancement');
const {exportAccepted}=require('../lib/plantExport');
const {auditBase}=require('../lib/plantBase');
const config=process.env.ISCAPE_PLANT_BASE_FIXTURES;

test('known root balls cannot be accepted or exported; operator-selected cleanup preserves unselected pixels', {skip:!config}, async()=>{
  const fixture=JSON.parse(await fs.readFile(config,'utf8'));
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'plant-base-test-'));
  const workspace=new PlantWorkspace(path.join(root,'workspace'));
  const destination=path.join(root,'exports');await fs.mkdir(destination);
  try {
    for(const known of fixture.failures){
      const [raw,cutout]=await Promise.all([fs.readFile(known.raw),fs.readFile(known.source)]);
      const audit=await auditBase(cutout);
      assert.equal(audit.status,'base-risk',known.label);
      const asset=await workspace.importBytes({bytes:raw,ext:'.png',name:'Known failure',generatedCandidate:{bytes:cutout,evidence:{baseAudit:audit}}});
      const parent=asset.versions.at(-1);
      await assert.rejects(workspace.decide(asset.assetId,parent.versionId,'accept',true),/root ball or earthy base/);
      await assert.rejects(exportAccepted(workspace,asset.assetId,destination),/accept the transparent cutout/);
      const cleaned=await workspace.cleanPlantBase(asset.assetId,parent.versionId,known.polygons);
      const candidate=cleaned.versions.at(-1);
      assert.equal(candidate.parentSha256,parent.sha256);
      assert.equal(candidate.evidence.outsideSelectionPreservedExactly,true);
      assert.equal(candidate.evidence.rgbPreservedExactly,true);
      assert.equal(candidate.evidence.auditAfter.status,'needs-human-review',known.label);
      await assert.rejects(workspace.decide(asset.assetId,candidate.versionId,'accept'),/Confirm the plant-only base/);
      const result=await workspace.readVersion(asset.assetId,candidate.versionId);
      await fs.writeFile(path.join(fixture.output,`${known.label}-cleanup.png`),result.bytes,{flag:'wx'});
      await fs.writeFile(path.join(fixture.output,`${known.label}-evidence.json`),JSON.stringify(candidate.evidence,null,2),{flag:'wx'});
      assert.equal(cleaned.decisions.length,0);
      console.log(`${known.label}: risk blocked, cleanup remains unreviewed; ${candidate.evidence.changedAlphaPixels} alpha pixels changed`);
    }
    for(const control of fixture.controls){
      const audit=await auditBase(await fs.readFile(control.source));
      assert.equal(audit.status,'needs-human-review',control.label);
      console.log(`${control.label}: no broad earthy alarm; still needs human review`);
    }
  }finally {await fs.rm(root,{recursive:true,force:true});}
});
