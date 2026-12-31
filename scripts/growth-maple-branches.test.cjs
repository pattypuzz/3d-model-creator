const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {spawnSync}=require('node:child_process');

test('maple developmental scaffold selection is nested and parent closed with a dominant early crown',()=>{
  const worker=path.resolve(__dirname,'../lib/plant-worker');
  const result=spawnSync('python3',['-B','-c',`
import sys
sys.path.insert(0,sys.argv[1])
from maple_branch_selection import branch_selection
parents={0:None}
for primary in range(1,9):
    parents[primary]=0
    for twig in range(1,13):
        parents[primary*100+twig]=primary
        parents[primary*1000+twig]=primary*100+twig
order=list(parents)
last=set()
for fraction in (.09,.18,.34,.52,.73,.94,1):
    selected=branch_selection(parents,0,order,fraction)
    assert last < selected
    assert all(parents[group] is None or parents[group] in selected for group in selected)
    if not last:
        assert len(selected & set(range(1,9)))<=3
        assert len(selected)<len(parents)*.2
    last=selected
assert last==set(parents)
# A leaf-supported leader on a low-ranking scaffold must be retained at
# all ages with its source parent chain and leave the other scaffolds nested.
priority=[8012]
last=set()
for fraction in (.09,.18,.34,.52,.73,.94,1):
    selected=branch_selection(parents,0,order,fraction,priority)
    assert {8012,812,8,0} <= selected
    assert last < selected
    assert all(parents[group] is None or parents[group] in selected for group in selected)
    assert len(selected)==__import__('math').ceil(len(parents)*fraction)
    last=selected
assert last==set(parents)
`,worker],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});

test('triangle multiset roundtrip allows reordering and tiny seam split errors but rejects changed topology',()=>{
  const worker=path.resolve(__dirname,'../lib/plant-worker');
  const result=spawnSync('python3',['-B','-c',`
import sys
sys.path.insert(0,sys.argv[1])
from triangle_roundtrip import match_triangles
p=(0.,0.,0.); q=(1.,0.,0.); r=(0.,1.,0.); s=(1.,1.,0.)
expected=[(p,q,r),(r,q,s)]
actual=[((1.+1e-8,1.,0.),q,r),(r,p,q)]
assert 0 < match_triangles(expected,actual,1e-6) < 2e-8
for altered in [[(p,q,s),(p,r,s)],[(p,q,r),(p,q,r)]]:
    try: match_triangles(expected,altered,1e-6)
    except ValueError: pass
    else: raise AssertionError('changed triangle topology passed')
`,worker],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});
