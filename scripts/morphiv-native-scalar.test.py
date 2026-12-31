"""Run against an actual scalar-material GLB and its exported USDZ in Blender."""
import json
from pathlib import Path
import struct
import sys
import tempfile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib' / 'plant-worker'))
from morphiv_ar_export import audit_scalar_material

source, native = map(Path, sys.argv[sys.argv.index('--') + 1:])
positive = audit_scalar_material(source, native)
assert positive and positive['status'] == 'verified-scalar-bindings', positive
assert positive['opticalAppearance'] == positive['devicePlayback'] == 'unverified'

raw = source.read_bytes()
length = struct.unpack_from('<I', raw, 12)[0]
doc = json.loads(raw[20:20 + length])
material = doc['materials'][0]['pbrMetallicRoughness']
material['roughnessFactor'] = .9 if material.get('roughnessFactor', 1) < .5 else .1
encoded = json.dumps(doc, separators=(',', ':')).encode()
encoded += b' ' * (-len(encoded) % 4)
binary = raw[20 + length:]
header = struct.pack('<4sIIII', b'glTF', 2, 20 + len(encoded) + len(binary), len(encoded), 0x4e4f534a)
with tempfile.TemporaryDirectory(prefix='morphiv-scalar-negative-') as scratch:
    mismatch = Path(scratch) / 'different-roughness.glb'
    mismatch.write_bytes(header + encoded + binary)
    try:
        audit_scalar_material(mismatch, native)
    except RuntimeError as error:
        assert 'roughness' in str(error), error
    else:
        raise AssertionError('Wrong edited roughness was accepted.')
print('PASS: actual scalar-material bindings and known wrong roughness rejected.')
