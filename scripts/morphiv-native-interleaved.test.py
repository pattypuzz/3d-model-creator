"""Verify the real split source and its editor-rewritten interleaved GLB."""
import copy
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib' / 'plant-worker'))
from native_material_audit import (
    UnsupportedMaterial, accessor_values, read_glb, split_source_inventory,
)


if len(sys.argv) != 3:
    raise SystemExit('Provide the original split GLB and actual Model Editor master GLB.')

original, original_binary = read_glb(sys.argv[1])
master, master_binary = read_glb(sys.argv[2])
attributes = master['meshes'][0]['primitives'][0]['attributes']
position = attributes['POSITION']
view_index = master['accessors'][position]['bufferView']
assert master['bufferViews'][view_index]['byteStride'] > 12

expected = split_source_inventory(original, original_binary)
actual = split_source_inventory(master, master_binary)
assert actual == expected, 'Editor rewrite changed split role, oriented position or UV inventory.'

for attribute, type_name, fmt in (
    ('POSITION', 'VEC3', '<fff'), ('NORMAL', 'VEC3', '<fff'), ('TEXCOORD_0', 'VEC2', '<ff'),
):
    source_index = original['meshes'][0]['primitives'][0]['attributes'][attribute]
    assert accessor_values(original, original_binary, source_index, 5126, type_name, fmt) == accessor_values(
        master, master_binary, attributes[attribute], 5126, type_name, fmt
    ), attribute

for invalid_stride in (8, 14, 256):
    invalid = copy.deepcopy(master)
    invalid['bufferViews'][view_index]['byteStride'] = invalid_stride
    invalid['accessors'][position]['count'] = 1
    try:
        accessor_values(invalid, master_binary, position, 5126, 'VEC3', '<fff')
    except UnsupportedMaterial:
        pass
    else:
        raise AssertionError(f'Invalid stride {invalid_stride} accepted.')

truncated = copy.deepcopy(master)
uv_index = attributes['TEXCOORD_0']
uv_view = truncated['bufferViews'][truncated['accessors'][uv_index]['bufferView']]
uv = truncated['accessors'][uv_index]
uv_view['byteLength'] = uv.get('byteOffset', 0) + (uv['count'] - 1) * uv_view['byteStride'] + 8 - 1
try:
    accessor_values(truncated, master_binary, uv_index, 5126, 'VEC2', '<ff')
except UnsupportedMaterial:
    pass
else:
    raise AssertionError('Truncated vertex stream accepted.')

strided_indices = copy.deepcopy(master)
index_accessor = master['meshes'][0]['primitives'][0]['indices']
index_view = strided_indices['accessors'][index_accessor]['bufferView']
strided_indices['bufferViews'][index_view]['byteStride'] = 4
strided_indices['accessors'][index_accessor]['count'] = 1
try:
    accessor_values(strided_indices, master_binary, index_accessor, 5123, 'SCALAR', '<H')
except UnsupportedMaterial:
    pass
else:
    raise AssertionError('Strided indices accepted.')

print('PASS: real original and editor interleaved split vertex/normal/UV/role inventories exact; malformed strides and bounds rejected.')
