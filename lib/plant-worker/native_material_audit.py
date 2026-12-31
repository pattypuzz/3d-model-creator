"""Read-only material parity audit of an embedded glTF source and its USDZ.

This checks source image bytes and actual connected USD Preview Surface inputs.
It deliberately does not certify optical appearance, device performance, or age.
Unrecognized shader graphs and unsupported multi-material associations remain unverified.
"""
from collections import Counter
from hashlib import sha256
import math
import json
from pathlib import Path, PurePosixPath
import struct
import tempfile
import zipfile

from pxr import Usd, UsdGeom, UsdShade


class UnsupportedMaterial(ValueError):
    pass


def read_glb(path):
    raw = Path(path).read_bytes()
    if len(raw) < 28 or raw[:4] != b'glTF' or struct.unpack_from('<II', raw, 4) != (2, len(raw)):
        raise UnsupportedMaterial('Expected an embedded GLB 2.0 source.')
    size, kind = struct.unpack_from('<II', raw, 12)
    end = 20 + size
    if kind != 0x4E4F534A or end + 8 > len(raw):
        raise UnsupportedMaterial('Invalid GLB JSON/BIN framing.')
    binary_size, binary_kind = struct.unpack_from('<II', raw, end)
    if binary_kind != 0x004E4942 or end + 8 + binary_size != len(raw):
        raise UnsupportedMaterial('Expected a single embedded GLB BIN chunk.')
    return json.loads(raw[20:end]), raw[end+8:]


def source_image(doc, binary, slot):
    if slot.get('texCoord', 0) != 0 or slot.get('extensions'):
        raise UnsupportedMaterial('Texture coordinate set or transformation requires a separate shader audit.')
    texture = doc['textures'][slot['index']]
    if texture.get('extensions'):
        raise UnsupportedMaterial('Texture extension requires a separate decoder.')
    image = doc['images'][texture['source']]
    if image.get('mimeType') not in ('image/png', 'image/jpeg') or 'bufferView' not in image:
        raise UnsupportedMaterial('Expected an embedded PNG or JPEG texture.')
    view = doc['bufferViews'][image['bufferView']]
    start, length = view.get('byteOffset', 0), view['byteLength']
    if view.get('buffer', 0) != 0 or view.get('extensions') or not 0 <= start < start + length <= len(binary):
        raise UnsupportedMaterial('Invalid embedded texture byte range.')
    sampler = doc.get('samplers', [])[texture['sampler']] if 'sampler' in texture else {}
    wraps = {10497: 'repeat', 33071: 'clamp', 33648: 'mirror'}
    wrap = (wraps.get(sampler.get('wrapS', 10497)), wraps.get(sampler.get('wrapT', 10497)))
    if None in wrap:
        raise UnsupportedMaterial('Unsupported texture wrap mode.')
    return binary[start:start+length], image['mimeType'], wrap


def describe_source(doc, binary, material_index=None):
    primitives = [p for mesh in doc.get('meshes', []) for p in mesh.get('primitives', [])]
    if material_index is not None:
        primitives = [p for p in primitives if p.get('material') == material_index]
    indices = {p.get('material') for p in primitives}
    if len(indices) != 1 or None in indices or any('TEXCOORD_0' not in p.get('attributes', {}) for p in primitives):
        raise UnsupportedMaterial('A multi-material, unassigned or untextured mesh needs an explicit face-to-material comparison.')
    material = doc['materials'][next(iter(indices))]
    pbr = material.get('pbrMetallicRoughness', {})
    if material.get('extensions') or material.get('emissiveTexture') or material.get('occlusionTexture'):
        raise UnsupportedMaterial('Additional material channels require an extended shader audit.')
    if any('COLOR_0' in p.get('attributes', {}) for p in primitives):
        raise UnsupportedMaterial('Textured vertex color modulation requires independent shader parity.')
    if pbr.get('baseColorFactor', [1, 1, 1, 1]) != [1, 1, 1, 1] or pbr.get('roughnessFactor', 1) != 1:
        raise UnsupportedMaterial('Additional base-color or roughness factors require an extended shader audit.')
    if 'baseColorTexture' not in pbr:
        raise UnsupportedMaterial('No embedded albedo texture to compare.')
    metallic = pbr.get('metallicFactor', 1)
    if metallic not in (0, 1):
        raise UnsupportedMaterial('Nonbinary metallic factor requires an extended shader audit.')
    maps = {'albedo': (pbr['baseColorTexture'], 'diffuseColor', 'rgb', 'sRGB')}
    alpha = material.get('alphaMode', 'OPAQUE')
    if alpha not in ('OPAQUE', 'MASK', 'BLEND'):
        raise UnsupportedMaterial('Unsupported alpha mode.')
    if alpha != 'OPAQUE':
        maps['opacity'] = (pbr['baseColorTexture'], 'opacity', 'a', 'sRGB')
    if 'normalTexture' in material:
        if material['normalTexture'].get('scale', 1) != 1:
            raise UnsupportedMaterial('Non-unit normal strength requires an extended shader audit.')
        maps['normal'] = (material['normalTexture'], 'normal', 'rgb', 'raw')
    if 'metallicRoughnessTexture' in pbr:
        maps['roughness'] = (pbr['metallicRoughnessTexture'], 'roughness', 'g', 'raw')
        if metallic == 1:
            maps['metallic'] = (pbr['metallicRoughnessTexture'], 'metallic', 'b', 'raw')
    expected = {role: (*source_image(doc, binary, slot), name, channel, space)
                for role, (slot, name, channel, space) in maps.items()}
    return material, pbr, alpha, metallic, expected


def connected(shader, name):
    value = shader.GetInput(name)
    connection = value.GetConnectedSource() if value else None
    if not connection:
        raise RuntimeError(f'Native shader input {name} has no connection.')
    node, output, _ = connection
    return UsdShade.Shader(node.GetPrim()), str(output)


def shader_value(shader, name, default=None):
    value = shader.GetInput(name)
    return value.Get() if value else default


def package_texture(package, shader):
    asset = shader_value(shader, 'file')
    if not asset:
        raise RuntimeError('Native UV texture lacks a packaged asset path.')
    # USDZ first member is its root layer. Resolve its relative asset path only
    # inside this archive. Do not extract or read any filesystem references.
    root = PurePosixPath(package.namelist()[0])
    path = PurePosixPath(asset.path)
    if path.is_absolute() or '..' in path.parts or '[' in asset.path or ']' in asset.path:
        raise RuntimeError('Native shader is not bound to a safe relative USDZ asset.')
    name = str(root.parent / path)
    if name not in package.namelist():
        raise RuntimeError(f'Native texture missing from USDZ: {name}')
    return name, package.read(name)


def zero_channel(data, mime, channel):
    """Read only the native effective metallic channel using Blender's bundled OIIO."""
    import OpenImageIO as oiio
    import numpy as np
    with tempfile.TemporaryDirectory(prefix='creator-material-channel-') as scratch:
        file = Path(scratch) / ('map.png' if mime == 'image/png' else 'map.jpg')
        file.write_bytes(data)
        image = oiio.ImageInput.open(str(file))
        if not image:
            raise RuntimeError('Cannot decode the native texture channel.')
        try:
            pixels = image.read_image(oiio.UINT8)
            if pixels is None or pixels.ndim != 3 or pixels.shape[2] <= channel:
                raise RuntimeError('Decoded native color dimensions are inconsistent.')
            return bool(np.all(pixels[:,:,channel] == 0))
        finally:
            image.close()


def audit_binding(usdz, binding, meshes, material, pbr, alpha, metallic, expected, channels):
    if any(bool(mesh.GetDoubleSidedAttr().Get()) != bool(material.get('doubleSided', False)) for mesh in meshes):
        raise RuntimeError('Native double-sided surface state changed.')
    surface, _, _ = binding.ComputeSurfaceSource()
    if not surface or surface.GetIdAttr().Get() != 'UsdPreviewSurface':
        raise RuntimeError('Native material has no connected USD Preview Surface.')
    cutoff = material.get('alphaCutoff', 0.5) if alpha == 'MASK' else 0.0
    if abs(float(shader_value(surface, 'opacityThreshold', 0)) - cutoff) > 1e-6:
        raise RuntimeError('Native alpha cutoff changed.')
    with zipfile.ZipFile(usdz) as archive:
        for role, (source, mime, wrap, input_name, channel, space) in expected.items():
            texture, output = connected(surface, input_name)
            if texture.GetIdAttr().Get() != 'UsdUVTexture' or output != channel:
                raise RuntimeError(f'Native {role} has an incorrect texture/channel connection.')
            if shader_value(texture, 'sourceColorSpace') != space:
                raise RuntimeError(f'Native {role} color space changed.')
            if (shader_value(texture, 'wrapS', 'repeat'), shader_value(texture, 'wrapT', 'repeat')) != wrap:
                raise RuntimeError(f'Native {role} wrap mode changed.')
            uv, uv_output = connected(texture, 'st')
            if uv.GetIdAttr().Get() != 'UsdPrimvarReader_float2' or uv_output != 'result' or shader_value(uv, 'varname') != 'st':
                raise RuntimeError(f'Native {role} is not bound to the primary UV stream.')
            scale = tuple(shader_value(texture, 'scale', (1,1,1,1)))
            bias = tuple(shader_value(texture, 'bias', (0,0,0,0)))
            required = ((2,2,2,2), (-1,-1,-1,-1)) if role == 'normal' else ((1,1,1,1), (0,0,0,0))
            if (scale, bias) != required:
                raise RuntimeError(f'Native {role} texture decode scale/bias changed.')
            name, native = package_texture(archive, texture)
            if sha256(source).digest() != sha256(native).digest():
                raise RuntimeError(f'Native {role} encoded texture bytes differ from the accepted source.')
            channels[role] = {'input': input_name, 'channel': channel, 'colorSpace': space, 'file': name,
                              'sha256': sha256(native).hexdigest(), 'wrap': list(wrap), 'encodedBytesIdentical': True}
        if metallic == 0:
            native_metal = surface.GetInput('metallic')
            if native_metal and native_metal.GetConnectedSource():
                shader, channel = connected(surface, 'metallic')
                if channel != 'b' or shader.GetIdAttr().Get() != 'UsdUVTexture':
                    raise RuntimeError('Native metallic channel is not the expected blue texture channel.')
                bias = shader.GetInput('bias')
                scale = shader.GetInput('scale')
                if (bias and bias.GetConnectedSource()) or (scale and scale.GetConnectedSource()) or tuple(shader_value(shader, 'bias', (0,0,0,0)))[2] != 0:
                    raise RuntimeError('Native metallic blue channel has an unsupported scale/bias network.')
                name, data = package_texture(archive, shader)
                fmt = 'image/png' if name.lower().endswith('.png') else 'image/jpeg'
                if not zero_channel(data, fmt, 2):
                    raise RuntimeError('Native metallic channel is nonzero for a nonmetallic source.')
            elif abs(float(shader_value(surface, 'metallic', 0))) > 1e-6:
                raise RuntimeError('Native metallic value changed.')
        elif 'metallicRoughnessTexture' not in pbr and abs(float(shader_value(surface, 'metallic', 0))-metallic)>1e-6:
            raise RuntimeError('Native scalar metallic value changed.')
    if alpha == 'OPAQUE':
        opacity = surface.GetInput('opacity')
        if opacity and (opacity.GetConnectedSource() or abs(float(opacity.Get()) - 1.0) > 1e-6):
            raise RuntimeError('Opaque source became transparent in native material.')
    if 'normalTexture' not in material and surface.GetInput('normal') and surface.GetInput('normal').GetConnectedSource():
        raise RuntimeError('Native shader added an unexpected normal texture.')
    if 'metallicRoughnessTexture' not in pbr and abs(float(shader_value(surface, 'roughness', 1))-1)>1e-6:
        raise RuntimeError('Native scalar roughness changed.')
    return {'status': 'verified-texture-bindings', 'material': str(binding.GetPath()), 'meshCount': len(meshes),
            'alphaMode': alpha, 'alphaCutoff': cutoff, 'doubleSided': bool(material.get('doubleSided', False)),
            'channels': channels, 'metallicFactor': metallic, 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}


def accessor_values(doc, binary, index, component, type_name, fmt):
    accessor = doc['accessors'][index]
    view = doc['bufferViews'][accessor['bufferView']]
    size = struct.calcsize(fmt)
    start = view.get('byteOffset', 0)
    relative_offset = accessor.get('byteOffset', 0)
    offset = start + relative_offset
    count = accessor['count']
    stride = view.get('byteStride', size)
    alignment = 4 if component == 5126 else 2
    if (accessor['componentType'] != component or accessor['type'] != type_name or
            accessor.get('sparse') or accessor.get('normalized') or view.get('buffer', 0) != 0 or
            view.get('extensions') or stride < size or
            ('byteStride' in view and (type_name == 'SCALAR' or stride > 252 or stride % 4)) or
            count <= 0 or start < 0 or relative_offset < 0 or relative_offset % alignment or offset % alignment or
            offset + (count - 1) * stride + size > start + view['byteLength'] or
            start + view['byteLength'] > len(binary)):
        raise UnsupportedMaterial('Unsupported native split source accessor.')
    # The editor's GLB writer interleaves position, normal and UV vertex data.
    # Read only this accessor's element at each stride, including its offset.
    values = [struct.unpack_from(fmt, binary, offset + row * stride) for row in range(count)]
    if any(not math.isfinite(value) for row in values for value in row):
        raise UnsupportedMaterial('Nonfinite native split source accessor.')
    return values


def role_for_uv(corners):
    u = [uv[0] for uv in corners]
    if all(0 <= value < 491 / 1024 for value in u):
        return 'bark'
    if all(493 / 1024 <= value <= 1 for value in u):
        return 'leaf'
    raise RuntimeError('Ambiguous or mixed native split triangle UV.')


def face_key(points, uv):
    # The existing Blender converter writes local Z-up float32 corner data with
    # the source V coordinate flipped. Compare oriented (cyclic) triangles.
    corners = [(tuple(round(float(v), 6) for v in point), tuple(round(float(v), 6) for v in coord))
               for point, coord in zip(points, uv)]
    if any(not math.isfinite(value) for point, coord in corners for value in point + coord):
        raise RuntimeError('Nonfinite native split geometry or UV.')
    return min(tuple(corners[i:] + corners[:i]) for i in range(3))


def split_source_inventory(doc, binary):
    primitives = [p for mesh in doc.get('meshes', []) for p in mesh.get('primitives', [])]
    if len(doc['meshes']) != 1 or len(primitives) != 2 or len(doc['materials']) != 2:
        raise UnsupportedMaterial('Only the exact two-role bark/leaf layout is supported.')
    roles = {}
    for primitive in primitives:
        index = primitive['material']
        role = doc['materials'][index]['name'].lower()
        if role not in ('bark', 'leaf') or role in roles or primitive.get('mode', 4) != 4:
            raise UnsupportedMaterial('Unsupported material role or triangle mode.')
        attrs = primitive['attributes']
        positions = accessor_values(doc, binary, attrs['POSITION'], 5126, 'VEC3', '<fff')
        positions = [(x, -z, y) for x, y, z in positions]
        uv = accessor_values(doc, binary, attrs['TEXCOORD_0'], 5126, 'VEC2', '<ff')
        # Match USD texture coordinates with the glTF V flip rounded to float32.
        uv = [(u, struct.unpack('<f', struct.pack('<f', 1-v))[0]) for u, v in uv]
        indices = [row[0] for row in accessor_values(doc, binary, primitive['indices'], 5123, 'SCALAR', '<H')]
        if len(indices) % 3 or len(positions) != len(uv) or any(i >= len(positions) for i in indices):
            raise UnsupportedMaterial('Invalid split source triangle indices.')
        inventory = Counter()
        for offset in range(0, len(indices), 3):
            face = indices[offset:offset+3]
            face_uv = [uv[i] for i in face]
            if role_for_uv(face_uv) != role:
                raise UnsupportedMaterial('Source triangle assigned to the wrong material role.')
            inventory[face_key([positions[i] for i in face], face_uv)] += 1
        roles[role] = (index, inventory)
    if {key: sum(inventory.values()) for key, (_, inventory) in roles.items()} != {'bark': 10335, 'leaf': 5568}:
        raise UnsupportedMaterial('Source does not match verified maple partition counts.')
    return roles


def split_native_inventory(stage, require_normals=True):
    inventories = {'bark': Counter(), 'leaf': Counter()}
    bindings = {}
    role_meshes = {'bark': [], 'leaf': []}
    meshes = [UsdGeom.Mesh(prim) for prim in stage.Traverse() if prim.IsA(UsdGeom.Mesh)]
    for mesh in meshes:
        points = mesh.GetPointsAttr().Get()
        counts = mesh.GetFaceVertexCountsAttr().Get()
        indices = mesh.GetFaceVertexIndicesAttr().Get()
        if (not counts or any(count != 3 for count in counts) or len(indices) != len(counts)*3 or
                any(i < 0 or i >= len(points) for i in indices) or mesh.GetOrientationAttr().Get() != 'rightHanded'):
            raise RuntimeError('Unsupported native split triangle geometry.')
        normals = mesh.GetNormalsAttr().Get()
        normal_interpolation = mesh.GetNormalsInterpolation()
        normal_count = len(indices) if normal_interpolation == 'faceVarying' else (
            len(points) if normal_interpolation in ('vertex', 'varying') else 0)
        if require_normals and (not normal_count or normals is None or len(normals) != normal_count or
                any(not all(math.isfinite(v) for v in normal) or sum(v*v for v in normal) < 1e-12
                    for normal in normals)):
            raise RuntimeError('Native split has missing or invalid corner normals.')
        primvar = UsdGeom.PrimvarsAPI(mesh).GetPrimvar('st')
        if not primvar or not primvar.HasValue():
            raise RuntimeError('Native split lacks primary UV data.')
        uv = primvar.ComputeFlattened()
        interpolation = primvar.GetInterpolation()
        if interpolation == 'faceVarying' and len(uv) == len(indices):
            corner_uv = uv
        elif interpolation in ('vertex', 'varying') and len(uv) == len(points):
            corner_uv = [uv[i] for i in indices]
        else:
            raise RuntimeError('Native split UVs do not cover every face corner.')
        face_bindings = [None] * len(counts)
        for child in mesh.GetPrim().GetChildren():
            if not child.IsA(UsdGeom.Subset):
                continue
            subset = UsdGeom.Subset(child)
            if subset.GetFamilyNameAttr().Get() != 'materialBind' or subset.GetElementTypeAttr().Get() != 'face':
                raise RuntimeError('Unsupported native split subset family.')
            binding = UsdShade.MaterialBindingAPI(child).ComputeBoundMaterial()[0]
            if not binding:
                raise RuntimeError('Native split material subset is unbound.')
            for face_index in subset.GetIndicesAttr().Get():
                if not 0 <= face_index < len(counts) or face_bindings[face_index] is not None:
                    raise RuntimeError('Native split material subset overlaps or exceeds mesh faces.')
                face_bindings[face_index] = binding
        default_binding = UsdShade.MaterialBindingAPI(mesh.GetPrim()).ComputeBoundMaterial()[0]
        for face_index, binding in enumerate(face_bindings):
            binding = binding if binding is not None else default_binding
            if not binding:
                raise RuntimeError('Native split face is unbound.')
            role = binding.GetPrim().GetName().lower()
            start = face_index * 3
            face_uv = list(corner_uv[start:start+3])
            if role not in inventories or role_for_uv(face_uv) != role:
                raise RuntimeError('Native triangle bound to the wrong bark/leaf role.')
            if role in bindings and bindings[role].GetPath() != binding.GetPath():
                raise RuntimeError('Native split role has multiple distinct material bindings.')
            bindings[role] = binding
            if mesh not in role_meshes[role]:
                role_meshes[role].append(mesh)
            inventories[role][face_key([points[i] for i in indices[start:start+3]], face_uv)] += 1
    return inventories, bindings, role_meshes


def audit_split_materials(doc, binary, usdz):
    source = split_source_inventory(doc, binary)
    stage = Usd.Stage.Open(str(usdz))
    if not stage:
        raise RuntimeError('Cannot open native split USD stage.')
    native, bindings, meshes = split_native_inventory(stage)
    receipts = {}
    for role, (index, expected_inventory) in source.items():
        if expected_inventory != native[role]:
            raise RuntimeError('Native split oriented triangle position/UV inventory changed for ' + role)
        material, pbr, alpha, metallic, expected = describe_source(doc, binary, index)
        receipts[role] = audit_binding(usdz, bindings[role], meshes[role], material, pbr, alpha, metallic, expected, {})
        receipts[role]['triangles'] = sum(expected_inventory.values())
    return {'status': 'verified-texture-bindings', 'roles': receipts,
            'orientedTrianglePositionUVParity': True, 'faceMaterialRoleParity': True,
            'nativeCornerNormalsFiniteNonzero': True,
            'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}


def audit_materials(glb, usdz):
    try:
        doc, binary = read_glb(glb)
        used_materials = {p.get('material') for mesh in doc.get('meshes', []) for p in mesh.get('primitives', [])}
        if len(used_materials) == 2:
            try:
                return audit_split_materials(doc, binary, usdz)
            except UnsupportedMaterial as error:
                return {'status': 'unverified', 'reason': str(error), 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}
            except (RuntimeError, OSError, ValueError, TypeError, AttributeError, KeyError, IndexError, zipfile.BadZipFile) as error:
                return {'status': 'failed', 'reason': str(error), 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}
        material, pbr, alpha, metallic, expected = describe_source(doc, binary)
    except (UnsupportedMaterial, KeyError, IndexError, TypeError, ValueError) as error:
        return {'status': 'unverified', 'reason': str(error), 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}
    channels = {}
    try:
        stage = Usd.Stage.Open(str(usdz))
        if not stage:
            raise RuntimeError('Cannot open native USD stage.')
        if any(prim.IsA(UsdGeom.Subset) and any(rel.GetName().startswith('material:binding') and rel.GetTargets() for rel in prim.GetRelationships()) for prim in stage.Traverse()):
            return {'status':'unverified','reason':'Face-level material subsets require an explicit source-to-face material audit.','opticalAppearance':'unverified','devicePlayback':'unverified'}
        meshes = [UsdGeom.Mesh(prim) for prim in stage.Traverse() if prim.IsA(UsdGeom.Mesh)]
        bindings = [UsdShade.MaterialBindingAPI(mesh.GetPrim()).ComputeBoundMaterial()[0] for mesh in meshes]
        if not bindings or not all(bindings) or len({str(binding.GetPath()) for binding in bindings}) != 1:
            raise RuntimeError('Native surface does not share the expected bound material.')
        if any(not UsdGeom.PrimvarsAPI(mesh).GetPrimvar('st').HasValue() for mesh in meshes):
            raise RuntimeError('Native surface is missing primary UV data.')
        return audit_binding(usdz, bindings[0], meshes, material, pbr, alpha, metallic, expected, channels)
    except (RuntimeError, OSError, ValueError, TypeError, AttributeError, zipfile.BadZipFile) as error:
        return {'status': 'failed', 'reason': str(error), 'channels': channels, 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}


if __name__ == '__main__':
    import sys
    args = sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else sys.argv[1:]
    if len(args) != 3:
        raise SystemExit('Supply source GLB, generated USDZ and a fresh JSON output path.')
    result = audit_materials(Path(args[0]), Path(args[1]))
    with Path(args[2]).open('x') as output:
        json.dump(result, output, indent=2)
    print(json.dumps(result))
