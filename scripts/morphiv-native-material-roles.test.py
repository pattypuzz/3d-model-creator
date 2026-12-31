"""Known-positive multi-material USDZ and adversarial material/face fixtures.

Run with Blender's Python so the same OpenUSD and OIIO bindings are used as
the worker. Optional --convert exercises the unchanged native converter with
an additional unit-factor source. Everything created is in a temporary folder.
"""
import copy
import json
import struct
import subprocess
import sys
import tempfile
import zlib
from pathlib import Path

from pxr import Gf, Sdf, Usd, UsdGeom, UsdShade, Vt

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib' / 'plant-worker'))
from native_material_audit import audit_materials


def png(rgba):
    def chunk(name, payload):
        return struct.pack('>I', len(payload)) + name + payload + struct.pack('>I', zlib.crc32(name + payload))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 6, 0, 0, 0)) +
            chunk(b'IDAT', zlib.compress(b'\0' + bytes(rgba))) + chunk(b'IEND', b''))


IMAGES = {
    'colorA.png': png((220, 30, 40, 180)),
    'colorB.png': png((40, 160, 220, 255)),
    'mrA.png': png((96, 128, 64, 255)),
    'mrB.png': png((255, 96, 0, 255)),
    'normal.png': png((128, 128, 255, 255)),
}
COORDS = [(0, .25), (.5, .25), (0, .75)]
SOURCE_COLOR = (.8, .6, .4, .9)


def glb_fixture(path, *, unit=False, mutate=None):
    binary = bytearray()
    doc = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0, 2]}],
           'nodes': [{'mesh': 0}, {'mesh': 1}, {'translation': [4,0,0], 'children': [1]}],
           'buffers': [], 'bufferViews': [], 'accessors': [], 'meshes': [], 'materials': [],
           'images': [], 'textures': [], 'samplers': [{'wrapS': 10497, 'wrapT': 10497}]}

    def view(data):
        binary.extend(b'\0' * (-len(binary) % 4))
        result = len(doc['bufferViews'])
        doc['bufferViews'].append({'buffer': 0, 'byteOffset': len(binary), 'byteLength': len(data)})
        binary.extend(data)
        return result

    def accessor(values, fmt, component, shape):
        result = len(doc['accessors'])
        data = b''.join(struct.pack(fmt, *row) for row in values)
        entry = {'bufferView': view(data), 'componentType': component, 'count': len(values), 'type': shape}
        if shape == 'VEC3':
            entry['min'] = [min(row[axis] for row in values) for axis in range(3)]
            entry['max'] = [max(row[axis] for row in values) for axis in range(3)]
        doc['accessors'].append(entry)
        return result

    for name, data in IMAGES.items():
        index = len(doc['images'])
        doc['images'].append({'name': name.removesuffix('.png'), 'bufferView': view(data), 'mimeType': 'image/png'})
        doc['textures'].append({'source': index, 'sampler': 0})
    color_a, color_b, mr_a, mr_b, normal = ({'index': i} for i in range(5))
    doc['materials'] = [
        {'name': 'Duplicated display name', 'doubleSided': True, 'alphaMode': 'MASK', 'alphaCutoff': .375,
         'pbrMetallicRoughness': {'baseColorTexture': color_a, 'baseColorFactor': [1,1,1,1] if unit else list(SOURCE_COLOR),
                                  'metallicRoughnessTexture': mr_a, 'metallicFactor': 1 if unit else .4,
                                  'roughnessFactor': 1 if unit else .75},
         'normalTexture': normal},
        {'name': 'Duplicated display name', 'doubleSided': True,
         'pbrMetallicRoughness': {'baseColorTexture': color_b, 'metallicRoughnessTexture': mr_b, 'metallicFactor': 0}},
        {'name': 'Hard surface', 'doubleSided': True, 'pbrMetallicRoughness': {
            'baseColorFactor': [.25,.5,.75,1], 'metallicFactor': .2, 'roughnessFactor': .42},
         'emissiveFactor': [.02,.03,.04]},
    ]
    if not unit:
        doc['materials'][0]['occlusionTexture'] = {'index': 2, 'strength': .6}
    primitives = []
    for material, x in enumerate((0, 2, 0)):
        points = [(x,0,0), (x+1,0,0), (x,1,0)]
        attributes = {'POSITION': accessor(points, '<fff', 5126, 'VEC3'),
                      'NORMAL': accessor([(0,0,1)] * 3, '<fff', 5126, 'VEC3'),
                      'TEXCOORD_0': accessor(COORDS, '<ff', 5126, 'VEC2')}
        component, fmt = ((5121, '<B'), (5123, '<H'), (5125, '<I'))[material]
        primitives.append({'attributes': attributes, 'material': material,
                           'indices': accessor([(0,), (1,), (2,)], fmt, component, 'SCALAR')})
    doc['meshes'] = [{'primitives': primitives[:2]}, {'primitives': primitives[2:]}]
    doc['buffers'] = [{'byteLength': len(binary)}]
    if mutate:
        mutate(doc)
    encoded = json.dumps(doc, separators=(',', ':')).encode()
    encoded += b' ' * (-len(encoded) % 4)
    binary.extend(b'\0' * (-len(binary) % 4))
    header = struct.pack('<4sIIII', b'glTF', 2, 28 + len(encoded) + len(binary), len(encoded), 0x4e4f534a)
    path.write_bytes(header + encoded + struct.pack('<II', len(binary), 0x004e4942) + binary)


def usd_fixture(directory, variant=None):
    directory.mkdir()
    for name, data in IMAGES.items():
        (directory / name).write_bytes(data)
    if variant == 'texture':
        (directory / 'colorA.png').write_bytes(IMAGES['colorB.png'])
    stage = Usd.Stage.CreateNew(str(directory / 'root.usda'))
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.y if variant in ('axis', 'y-correct') else UsdGeom.Tokens.z)
    UsdGeom.SetStageMetersPerUnit(stage, .01 if variant == 'units' else 1)
    root = UsdGeom.Xform.Define(stage, '/Root')
    stage.SetDefaultPrim(root.GetPrim())
    mesh = UsdGeom.Mesh.Define(stage, '/Root/Mesh')
    mesh.CreateSubdivisionSchemeAttr('none')
    mesh.CreateDoubleSidedAttr(variant != 'sidedness')
    points = [(x + a, 0, b) for x in (0,2,4) for a,b in ((0,0),(1,0),(0,1))]
    if variant == 'y-correct':
        points = [(x,z,-y) for x,y,z in points]
    if variant == 'placement':
        points[0] = (.125,0,0)
    mesh.CreatePointsAttr(Vt.Vec3fArray([Gf.Vec3f(*point) for point in points]))
    mesh.CreateFaceVertexCountsAttr(Vt.IntArray([3,3,3]))
    mesh.CreateFaceVertexIndicesAttr(Vt.IntArray([0,2,1,3,4,5,6,7,8] if variant == 'winding' else list(range(9))))
    normal = (0,0,1) if variant == 'y-correct' else (0,-1,0)
    normals = [(0,0,0) if variant == 'normal' else normal] + [normal] * 8
    mesh.CreateNormalsAttr(Vt.Vec3fArray([Gf.Vec3f(*normal) for normal in normals]))
    mesh.SetNormalsInterpolation('faceVarying')
    uv = [(u, 1-v) for u,v in COORDS] * 3
    if variant == 'uv':
        uv[0] = (.125, .75)
    UsdGeom.PrimvarsAPI(mesh).CreatePrimvar('st', Sdf.ValueTypeNames.TexCoord2fArray, 'faceVarying').Set(Vt.Vec2fArray([Gf.Vec2f(*coord) for coord in uv]))

    def surface(index):
        material = UsdShade.Material.Define(stage, f'/Root/M{index}')
        shader = UsdShade.Shader.Define(stage, f'/Root/M{index}/Surface')
        shader.CreateIdAttr('UsdPreviewSurface')
        output = shader.CreateOutput('surface', Sdf.ValueTypeNames.Token)
        material.CreateSurfaceOutput().ConnectToSource(output)
        # Blender 4.5 authors this compatibility input alongside core PBR.
        shader.CreateInput('specular', Sdf.ValueTypeNames.Float).Set(.5)
        return material, shader

    def uv_texture(material, label, filename, space, scale=(1,1,1,1), bias=(0,0,0,0)):
        base = str(material.GetPath())
        reader = UsdShade.Shader.Define(stage, f'{base}/UV_{label}')
        reader.CreateIdAttr('UsdPrimvarReader_float2')
        reader.CreateInput('varname', Sdf.ValueTypeNames.Token).Set('st')
        result = reader.CreateOutput('result', Sdf.ValueTypeNames.Float2)
        texture = UsdShade.Shader.Define(stage, f'{base}/Tex_{label}')
        texture.CreateIdAttr('UsdUVTexture')
        texture.CreateInput('file', Sdf.ValueTypeNames.Asset).Set(Sdf.AssetPath(filename))
        texture.CreateInput('sourceColorSpace', Sdf.ValueTypeNames.Token).Set(space)
        for component in ('wrapS','wrapT'):
            texture.CreateInput(component, Sdf.ValueTypeNames.Token).Set('repeat')
        texture.CreateInput('st', Sdf.ValueTypeNames.Float2).ConnectToSource(result)
        texture.CreateInput('scale', Sdf.ValueTypeNames.Float4).Set(Gf.Vec4f(*scale))
        texture.CreateInput('bias', Sdf.ValueTypeNames.Float4).Set(Gf.Vec4f(*bias))
        for channel in ('r','g','b','a'):
            texture.CreateOutput(channel, Sdf.ValueTypeNames.Float)
        texture.CreateOutput('rgb', Sdf.ValueTypeNames.Float3)
        return texture

    bindings = []
    for i in range(3):
        material, shader = surface(i)
        bindings.append(material)
        if i < 2:
            color = (.8,.6,.4,.9) if i == 0 else (1,1,1,1)
            if i == 0 and variant == 'factor':
                color = (.1,.6,.4,.9)
            tex = uv_texture(material, 'Albedo', 'colorA.png' if i == 0 else 'colorB.png', 'sRGB', color)
            shader.CreateInput('diffuseColor', Sdf.ValueTypeNames.Color3f).ConnectToSource(tex.GetOutput('rgb'))
            if i == 0:
                shader.CreateInput('opacity', Sdf.ValueTypeNames.Float).ConnectToSource(tex.GetOutput('a'))
                shader.CreateInput('opacityThreshold', Sdf.ValueTypeNames.Float).Set(.375)
            mr = uv_texture(material, 'MR', 'mrA.png' if i == 0 else 'mrB.png', 'raw',
                            (.6,.75,.4,1) if i == 0 else (1,1,1,1), (.4,0,0,0) if i == 0 else (0,0,0,0))
            shader.CreateInput('roughness', Sdf.ValueTypeNames.Float).ConnectToSource(mr.GetOutput('r' if variant == 'channel' and i == 0 else 'g'))
            shader.CreateInput('metallic', Sdf.ValueTypeNames.Float).ConnectToSource(mr.GetOutput('b'))
            if i == 0:
                shader.CreateInput('occlusion', Sdf.ValueTypeNames.Float).ConnectToSource(mr.GetOutput('r'))
                normal = uv_texture(material, 'Normal', 'normal.png', 'raw', (2,2,2,1), (-1,-1,-1,0))
                shader.CreateInput('normal', Sdf.ValueTypeNames.Normal3f).ConnectToSource(normal.GetOutput('rgb'))
                if variant == 'unknown-native':
                    shader.CreateInput('customMaterialEffect', Sdf.ValueTypeNames.Float).Set(1)
        else:
            shader.CreateInput('diffuseColor', Sdf.ValueTypeNames.Color3f).Set(Gf.Vec3f(.25,.5,.75))
            shader.CreateInput('metallic', Sdf.ValueTypeNames.Float).Set(.2)
            shader.CreateInput('roughness', Sdf.ValueTypeNames.Float).Set(.1 if variant == 'scalar' else .42)
            shader.CreateInput('emissiveColor', Sdf.ValueTypeNames.Color3f).Set(Gf.Vec3f(.02,.03,.04))
    for index in range(3):
        subset = UsdGeom.Subset.Define(stage, f'/Root/Mesh/Face{index}')
        subset.CreateFamilyNameAttr('materialBind')
        subset.CreateElementTypeAttr('face')
        subset.CreateIndicesAttr(Vt.IntArray([0,1] if variant == 'overlap' and index == 0 else [index]))
        binding_index = 1-index if variant == 'role' and index < 2 else index
        UsdShade.MaterialBindingAPI.Apply(subset.GetPrim()).Bind(bindings[binding_index])
    UsdGeom.Subset.SetFamilyType(mesh, 'materialBind', 'partition')
    stage.GetRootLayer().Save()
    stage = None
    package = directory / 'fixture.usdz'
    subprocess.run(['/usr/bin/usdzip', '--arkitAsset', 'root.usda', package.name], cwd=directory,
                   check=True, capture_output=True, text=True, timeout=60)
    return package


def main(folder, convert):
    source = folder / 'source.glb'
    glb_fixture(source)
    good = usd_fixture(folder / 'positive')
    positive = audit_materials(source, good)
    assert positive['status'] == 'verified-texture-bindings', positive
    assert positive['faceMaterialRoleParity'] and positive['orientedTrianglePositionUVParity'], positive
    assert positive['nativeCornerNormalsFiniteNonzero'], positive
    assert positive['opticalAppearance'] == positive['devicePlayback'] == 'unverified', positive
    assert {i: r['triangles'] for i,r in positive['materials'].items()} == {'0': 1, '1': 1, '2': 1}, positive
    assert set(positive['materials']['0']['channels']) == {'albedo','opacity','roughness','metallic','normal','occlusion'}, positive
    assert positive['materials']['1']['channels']['metallic']['effectiveMetallicZero'], positive
    assert positive['materials']['2']['status'] == 'verified-scalar-bindings', positive
    y_up = audit_materials(source, usd_fixture(folder / 'y-correct', 'y-correct'))
    assert y_up['status'] == 'verified-texture-bindings' and y_up['faceMaterialRoleParity'], y_up
    for variant, expected in (('role','opacityThreshold'), ('winding','association'), ('uv','association'),
                              ('placement','association'), ('axis','association'), ('units','association'),
                              ('texture','albedo'), ('channel','roughness'), ('factor','albedo'),
                              ('scalar','roughness'), ('overlap','overlap'), ('normal','normal'),
                              ('sidedness','double-sided'), ('unknown-native','unsupported input')):
        failed = audit_materials(source, usd_fixture(folder / variant, variant))
        assert failed['status'] == 'failed' and expected in failed['reason'], (variant, failed)
    unknown = folder / 'extended.glb'
    glb_fixture(unknown, mutate=lambda doc: doc['materials'][0].update({'extensions': {'KHR_materials_clearcoat': {'clearcoatFactor': .5}}}))
    unsupported = audit_materials(unknown, good)
    assert unsupported['status'] == 'unverified' and 'extensions' in unsupported['reason'], unsupported
    ambiguous = folder / 'indistinguishable.glb'
    glb_fixture(ambiguous, mutate=lambda doc: doc['materials'].__setitem__(1, copy.deepcopy(doc['materials'][0])))
    unsupported = audit_materials(ambiguous, good)
    assert unsupported['status'] == 'unverified' and 'Indistinguishable' in unsupported['reason'], unsupported
    print('PASS: three source indices, heterogeneous textured/scalar materials, Y/Z-up world faces/UVs, texture factors, 14 known native failures, unsupported extension and ambiguous identity; optics held.')
    if convert:
        # This second proof uses the normal converter and exporter entry point.
        from morphiv_ar_export import main as export
        unit_source, output, receipt = folder / 'unit.glb', folder / 'actual.usdz', folder / 'actual.json'
        glb_fixture(unit_source, unit=True)
        export(unit_source, output, receipt)
        actual = json.loads(receipt.read_text())
        assert actual['verified'] and actual['nativeMaterialAudit']['status'] == 'verified-texture-bindings', actual
        assert actual['nativeMaterialAudit']['faceMaterialRoleParity'], actual
        assert actual['nativeMaterialAudit']['opticalAppearance'] == 'unverified', actual
        print('PASS: actual converter, distinct materials and original native binding audit.')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='creator-native-material-roles-') as scratch:
        main(Path(scratch), '--convert' in sys.argv)
