"""Pure selection regressions; Blender rendering remains the acceptance gate."""
import ast
import collections
import math
import unittest
from pathlib import Path

source=Path(__file__).resolve().parents[1]/'lib/plant-worker/growth_connected_profiles.py'
tree=ast.parse(source.read_text())
names={'choose_stems','root_of'}
selected=[node for node in tree.body if isinstance(node,ast.FunctionDef) and node.name in names]
namespace={'collections':collections,'math':math,'rank_key':lambda part,*args:part['index']}
exec(compile(ast.Module(body=selected,type_ignores=[]),str(source),'exec'),namespace)
constants={node.targets[0].id:ast.literal_eval(node.value) for node in tree.body if isinstance(node,ast.Assign) and isinstance(node.targets[0],ast.Name) and node.targets[0].id in {'PROFILES','STAGES'}}

class ConnectedSelection(unittest.TestCase):
    def test_guava_nested_parent_closed_scaffolds(self):
        parents={1:0,2:0,3:1,4:1,5:2,6:3,7:5}
        stems=[{'index':i} for i in range(8)]
        previous=set()
        for fraction,_ in constants['PROFILES']['pineapple-guava']:
            chosen=namespace['choose_stems'](stems,stems,{0},parents,'pineapple-guava',None,1,fraction)
            self.assertTrue(previous<=chosen)
            self.assertTrue(all(index not in parents or parents[index] in chosen for index in chosen))
            previous=chosen
        self.assertEqual(previous,set(range(8)))

    def test_guava_unrooted_parts_excluded_until_source_mature(self):
        stems=[{'index':i} for i in range(4)]
        chosen=namespace['choose_stems'](stems,stems[:3],{0},{1:0,2:1},'pineapple-guava',None,1,.92)
        self.assertNotIn(3,chosen)

    def test_guava_large_graph_has_distinct_supported_levels(self):
        # Deterministic branching tree; every selected child must retain its parent.
        stems=[{'index':i} for i in range(184)]
        parents={i:(i-1)//3 for i in range(1,184)}
        counts=[]; previous=set()
        for fraction,_ in constants['PROFILES']['pineapple-guava'][:-1]:
            chosen=namespace['choose_stems'](stems,stems,{0},parents,'pineapple-guava',None,1,fraction)
            self.assertTrue(previous<chosen)
            self.assertTrue(all(i==0 or parents[i] in chosen for i in chosen))
            counts.append(len(chosen));previous=chosen
        self.assertGreaterEqual(counts[0],3)
        self.assertLess(counts[-1],len(stems))

    def test_iris_post_establishment_plateau_and_separate_guava_bloom(self):
        self.assertEqual(constants['PROFILES']['douglas-iris'][2:],((1,1),)*5)
        self.assertTrue(all(bloom==0 for _,bloom in constants['PROFILES']['pineapple-guava'][:-1]))

if __name__=='__main__':
    unittest.main()
