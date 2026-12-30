const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {spawnSync}=require('node:child_process');

test('rooted shrub cohort selection drops unsupported terminal stalks and preserves parents of supported groups',()=>{
  const worker=path.resolve(__dirname,'../lib/plant-worker');
  const result=spawnSync('python3',['-B','-c',`
import sys
sys.path.insert(0,sys.argv[1])
from rooted_component_selection import productive_closure
parents={0:None,1:0,2:0,3:1,4:None,5:4}
assert productive_closure(parents,set(parents),{3:4,5:0}) == {0,1,3}
assert productive_closure(parents,set(parents),{2:1,5:3}) == {0,2,4,5}
try: productive_closure(parents,{0,3},{3:1})
except RuntimeError: pass
else: raise AssertionError('unselected parent passed')
`,worker],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});

test('bloom cohort rejects a far card and a disconnected floating subcluster',()=>{
  const worker=path.resolve(__dirname,'../lib/plant-worker');
  const result=spawnSync('python3',['-B','-c',`
import sys
sys.path.insert(0,sys.argv[1])
from rooted_component_selection import anchored_cohort
contacts={frozenset(pair) for pair in [(0,1),(1,2),(3,4)]}
links=anchored_cohort(range(6),{0},lambda a,b:frozenset((a,b)) in contacts)
assert links=={0:None,1:0,2:1}
`,worker],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});

test('exact atlas organ masks identify lavender bracts and lupine gray raceme tips as reproductive',()=>{
  const worker=path.resolve(__dirname,'../lib/plant-worker');
  const result=spawnSync('python3',['-B','-c',`
import sys
sys.path.insert(0,sys.argv[1])
from rooted_component_selection import exact_atlas_organ
assert exact_atlas_organ('lavender',.59,.24,2)=='flower'
assert exact_atlas_organ('lavender',.84,.76,2)=='flower'
assert exact_atlas_organ('lavender',.85,.25,2)=='foliage'
assert exact_atlas_organ('silver-bush-lupine',.52,.56,2)=='flower'
assert exact_atlas_organ('silver-bush-lupine',.42,.21,4)=='foliage'
assert exact_atlas_organ('silver-bush-lupine',.81,.57,4)=='foliage'
assert exact_atlas_organ('silver-bush-lupine',.12,.57,2)=='support-detail'
assert exact_atlas_organ('silver-bush-lupine',.52,.56,12) is None
assert exact_atlas_organ('hydrangea',.72,.7,2) is None
`,worker],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});
