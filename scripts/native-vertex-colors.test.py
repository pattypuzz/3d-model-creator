"""Pure verification regression tests; no Blender render or production assets."""
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'lib'/'plant-worker'))
from native_vertex_colors import verify_native_vertex_colors


def write_glb(path):
    positions = struct.pack('<9f',0,0,0,1,0,0,0,1,0)
    primary = bytes([255,0,0,255,0,255,0,128,0,0,255,255])
    secondary = struct.pack('<9f',.25,.5,.75,1,0,0,0,1,0)
    binary = positions+primary+secondary
    doc = {'meshes':[{'primitives':[{'attributes':{'POSITION':0,'COLOR_0':1,'COLOR_1':2}}]}],
           'accessors':[{'bufferView':0,'componentType':5126,'count':3,'type':'VEC3'},
                        {'bufferView':1,'componentType':5121,'count':3,'type':'VEC4','normalized':True},
                        {'bufferView':2,'componentType':5126,'count':3,'type':'VEC3'}],
           'bufferViews':[{'byteOffset':0,'byteLength':36},{'byteOffset':36,'byteLength':12},{'byteOffset':48,'byteLength':36}]}
    data = json.dumps(doc).encode()
    data += b' ' * (-len(data)%4)
    path.write_bytes(struct.pack('<5I',0x46546c67,2,28+len(data)+len(binary),len(data),0x4e4f534a)+data+struct.pack('<2I',len(binary),0x004e4942)+binary)


USD = '''#usda 1.0
 def Mesh "test" {
  point3f[] points = [(0,0,0),(1,0,0),(0,0,1)]
  int[] faceVertexCounts = [3]
  int[] faceVertexIndices = [1,2,0]
  color4f[] primvars:Color = [(0,1,0,0.5019608),(0,0,1,1),(1,0,0,1)] (
      interpolation = "faceVarying"
  )
  color4f[] primvars:Color_001 = [(1,0,0,1),(0,1,0,1),(0.25,0.5,0.75,1)] (
      interpolation = "faceVarying"
  )
 }
'''


class NativeVertexColorsTest(unittest.TestCase):
    def verify(self, text):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)/'source.glb'
            write_glb(source)
            with patch('native_vertex_colors.subprocess.run',return_value=subprocess.CompletedProcess([],0,stdout=text)):
                return verify_native_vertex_colors(source,Path(directory)/'candidate.usdz')

    def test_reordered_triangle_corners_preserve_both_channels(self):
        result = self.verify(USD)
        self.assertEqual(result['faceCorners'],3)
        self.assertEqual(result['channels'],{'COLOR_0':'primvars:Color','COLOR_1':'primvars:Color_001'})

    def test_modified_alpha_fails(self):
        with self.assertRaisesRegex(RuntimeError,'parity failed'):
            self.verify(USD.replace('0.5019608','1'))

    def test_per_corner_mapping_swap_fails(self):
        with self.assertRaisesRegex(RuntimeError,'parity failed'):
            self.verify(USD.replace('[1,2,0]','[2,1,0]'))

    def test_reversed_winding_fails_even_with_corresponding_colors(self):
        reversed_usd = USD.replace('[1,2,0]','[2,1,0]').replace('(0,1,0,0.5019608),(0,0,1,1)','(0,0,1,1),(0,1,0,0.5019608)').replace('(1,0,0,1),(0,1,0,1)','(0,1,0,1),(1,0,0,1)')
        with self.assertRaisesRegex(RuntimeError,'parity failed'):
            self.verify(reversed_usd)

    def test_left_handed_fails(self):
        with self.assertRaisesRegex(RuntimeError,'left-handed'):
            self.verify(USD.replace('point3f[] points','uniform token orientation = "leftHanded"\n  point3f[] points'))

    def test_secondary_loss_fails(self):
        with self.assertRaisesRegex(RuntimeError,'lost authored array'):
            self.verify(USD.replace('primvars:Color_001','primvars:Other'))

    def test_color_interpolation_mismatch_fails(self):
        with self.assertRaisesRegex(RuntimeError,'interpolation'):
            self.verify(USD.replace('faceVarying','vertex',1))


if __name__ == '__main__':
    unittest.main()
