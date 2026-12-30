"""Regression for wind and growth on static GLBs with rigid node rotation/translation."""
import importlib.util
import json
import math
import struct
import tempfile
import unittest
from pathlib import Path

worker_path = Path(__file__).resolve().parents[1] / 'lib/plant-worker/animation_geometry.py'
spec = importlib.util.spec_from_file_location('animation_geometry',worker_path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def fixture(path, points, normals, node):
    doc={'asset':{'version':'2.0'},'buffers':[{'byteLength':0}],'bufferViews':[], 'accessors':[],
         'meshes':[{'primitives':[]}],'nodes':[{'mesh':0,**node}],'scenes':[{'nodes':[0]}],'scene':0}
    builder=worker.Builder(doc,b'')
    positions=builder.append(points,'VEC3'); directions=builder.append(normals,'VEC3')
    doc['meshes'][0]['primitives'].append({'attributes':{'POSITION':positions,'NORMAL':directions}})
    path.write_bytes(builder.pack())


class RigidNodes(unittest.TestCase):
    def test_world_motion_matches_untransformed_fixture(self):
        rotation=(math.sqrt(.5),0,0,math.sqrt(.5)); inverse=(-rotation[0],0,0,rotation[3]); translation=(2,3,-1)
        points=[(2,3,-1),(3,4,-1),(2,5,0)]
        normals=[(0,0,1)]*3
        local=[worker.rotate(tuple(v-t for v,t in zip(p,translation)),inverse) for p in points]
        local_normals=[worker.rotate(n,inverse) for n in normals]
        with tempfile.TemporaryDirectory(prefix='creator-rigid-motion-') as directory:
            root=Path(directory); plain=root/'plain.glb'; rigid=root/'rigid.glb'
            fixture(plain,points,normals,{})
            fixture(rigid,local,local_normals,{'rotation':list(rotation),'translation':list(translation)})
            for mode in ('wind','growth'):
                with self.subTest(mode=mode):
                    outputs=[]
                    for name,source in [('plain',plain),('rigid',rigid)]:
                        output=root/f'{name}-{mode}.glb'; receipt=root/f'{name}-{mode}.json'
                        evidence=worker.generate(source,{'mode':mode,'duration':2,'intensity':.5},output,receipt)
                        self.assertTrue(evidence['sourceNodeTransformsPreserved']);self.assertEqual(evidence['groundErrorNativeUnits'],0)
                        raw=output.read_bytes(); size=struct.unpack_from('<I',raw,12)[0]
                        doc=json.loads(raw[20:20+size]); binary=raw[28+size:]
                        src=source.read_bytes(); src_length=struct.unpack_from('<I',src,12)[0]
                        self.assertTrue(binary.startswith(src[28+src_length:])); self.assertEqual(doc['nodes'],json.loads(src[20:20+src_length])['nodes'])
                        builder=worker.Builder(doc,binary)
                        outputs.append([[builder.read_vectors(target[k]) for k in ('POSITION','NORMAL')] for target in doc['meshes'][0]['primitives'][0]['targets']])
                    for plain_stage,rigid_stage in zip(*outputs):
                        for plain_channel,rigid_channel in zip(plain_stage,rigid_stage):
                            for expected,delta in zip(plain_channel,rigid_channel):
                                actual=worker.rotate(delta,rotation)
                                for a,b in zip(expected,actual):self.assertAlmostEqual(a,b,places=5)

    def test_rejects_differently_transformed_instances(self):
        with self.assertRaisesRegex(ValueError,'differently transformed instances'):
            worker.mesh_transforms({'nodes':[{'mesh':0},{'mesh':0,'translation':[1,0,0]}]})


if __name__=='__main__':
    unittest.main()
