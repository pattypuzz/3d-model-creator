"""Run on a real source GLB, its accepted USDZ, and a distinct mismatched USDZ.

Use the bundled Blender Python, which provides OpenUSD and OpenImageIO.
No production assets are modified and no files are deleted.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib' / 'plant-worker'))
sys.dont_write_bytecode = True
from native_material_audit import audit_materials

if len(sys.argv) != 4:
    raise SystemExit('Provide accepted GLB, corresponding native USDZ, and mismatched USDZ.')
source, native, mismatch = map(Path, sys.argv[1:])
positive = audit_materials(source, native)
assert positive['status'] == 'verified-texture-bindings', positive
assert set(positive['channels']) == {'albedo', 'opacity', 'normal', 'roughness'}, positive
assert all(channel['encodedBytesIdentical'] for channel in positive['channels'].values())
assert positive['doubleSided'] and positive['alphaMode'] == 'MASK' and positive['alphaCutoff'] == .5
assert positive['opticalAppearance'] == positive['devicePlayback'] == 'unverified'
negative = audit_materials(source, mismatch)
assert negative['status'] == 'failed', negative
assert 'albedo' in negative['reason'], negative
print('PASS: actual source/native bindings and texture identity; mismatched USDZ rejected; optical/device claims remain unverified.')
