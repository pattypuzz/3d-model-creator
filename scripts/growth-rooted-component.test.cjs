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
