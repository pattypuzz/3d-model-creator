"""Read-only material parity audit of an embedded glTF source and its USDZ.

This checks source image bytes and actual connected USD Preview Surface inputs.
It deliberately does not certify optical appearance, device performance, or age.
Unrecognized shader graphs and unsupported material associations remain unverified.
"""
from collections import Counter
from hashlib import sha256
import math
import json
from pathlib import Path, PurePosixPath
import struct
import tempfile
import zipfile

from pxr import Gf, Usd, UsdGeom, UsdShade


class UnsupportedMaterial(ValueError):
    pass


def indexed(values, index):
    if type(index) is not int or not 0 <= index < len(values):
        raise UnsupportedMaterial('Invalid source array index.')
    return values[index]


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
    texture = indexed(doc['textures'], slot['index'])
    if texture.get('extensions'):
        raise UnsupportedMaterial('Texture extension requires a separate decoder.')
    image = indexed(doc['images'], texture['source'])
    if image.get('mimeType') not in ('image/png', 'image/jpeg') or 'bufferView' not in image:
        raise UnsupportedMaterial('Expected an embedded PNG or JPEG texture.')
    view = indexed(doc['bufferViews'], image['bufferView'])
    start, length = view.get('byteOffset', 0), view['byteLength']
    if view.get('buffer', 0) != 0 or view.get('extensions') or not 0 <= start < start + length <= len(binary):
        raise UnsupportedMaterial('Invalid embedded texture byte range.')
    sampler = indexed(doc.get('samplers', []), texture['sampler']) if 'sampler' in texture else {}
    if image.get('extensions') or sampler.get('extensions'):
        raise UnsupportedMaterial('Image or sampler extension requires a separate audit.')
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
    if any(doc.get(key) for key in ('extensions','extensionsUsed','extensionsRequired')) or any(p.get('extensions') for p in primitives):
        raise UnsupportedMaterial('Source extensions require a separate shader audit.')
    index = next(iter(indices))
    material = indexed(doc['materials'], index)
    pbr = material.get('pbrMetallicRoughness', {})
    # Validate core source properties before the established single-atlas audit.
    # A supported textured factor can fall through to the explicit PBR audit.
    describe_pbr(doc, binary, index)
    if material.get('extensions') or material.get('emissiveTexture') or material.get('occlusionTexture'):
        raise UnsupportedMaterial('Additional material channels require an extended shader audit.')
    if material.get('emissiveFactor', [0,0,0]) != [0,0,0]:
        raise UnsupportedMaterial('Additional emissive factor requires an extended shader audit.')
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
    connection = value.GetConnectedSource() if value and len(value.GetAttr().GetConnections()) == 1 else None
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
            pixels = image.read_image(oiio.FLOAT)
            if pixels is None or pixels.ndim != 3 or pixels.shape[2] <= channel:
                raise RuntimeError('Decoded native color dimensions are inconsistent.')
            return bool(np.all(pixels[:,:,channel] == 0))
        finally:
            image.close()


def audit_binding(usdz, binding, meshes, material, pbr, alpha, metallic, expected, channels):
    if any(bool(mesh.GetDoubleSidedAttr().Get()) != bool(material.get('doubleSided', False)) for mesh in meshes):
        raise RuntimeError('Native double-sided surface state changed.')
    surface = preview_surface(binding)
    cutoff = material.get('alphaCutoff', 0.5) if alpha == 'MASK' else 0.0
    if not numeric_match(static_value(surface, 'opacityThreshold', 0), cutoff):
        raise RuntimeError('Native alpha cutoff changed.')
    for name, target in {'emissiveColor': (0,0,0), 'useSpecularWorkflow': 0, 'ior': 1.5,
                         'clearcoat': 0, 'displacement': 0, 'occlusion': 1, 'specular': .5}.items():
        if not numeric_match(static_value(surface, name, target), target):
            raise RuntimeError('Native material changed ' + name)
    if static_value(surface, 'opacityMode', 'transparent') != 'transparent':
        raise RuntimeError('Native opacity mode changed.')
    with zipfile.ZipFile(usdz) as archive:
        if len(set(archive.namelist())) != len(archive.namelist()):
            raise RuntimeError('Ambiguous native USDZ package members.')
        for role, (source, mime, wrap, input_name, channel, space) in expected.items():
            texture, output = connected(surface, input_name)
            if texture.GetIdAttr().Get() != 'UsdUVTexture' or output != channel:
                raise RuntimeError(f'Native {role} has an incorrect texture/channel connection.')
            if static_value(texture, 'sourceColorSpace', 'auto') != space:
                raise RuntimeError(f'Native {role} color space changed.')
            if (static_value(texture, 'wrapS', 'useMetadata'), static_value(texture, 'wrapT', 'useMetadata')) != wrap:
                raise RuntimeError(f'Native {role} wrap mode changed.')
            uv, uv_output = connected(texture, 'st')
            if uv.GetIdAttr().Get() != 'UsdPrimvarReader_float2' or uv_output != 'result' or static_value(uv, 'varname', None) != 'st':
                raise RuntimeError(f'Native {role} is not bound to the primary UV stream.')
            scale = tuple(static_value(texture, 'scale', (1,1,1,1)))
            bias = tuple(static_value(texture, 'bias', (0,0,0,0)))
            required = ((2,2,2,2), (-1,-1,-1,-1)) if role == 'normal' else ((1,1,1,1), (0,0,0,0))
            if (scale, bias) != required:
                raise RuntimeError(f'Native {role} texture decode scale/bias changed.')
            static_value(texture, 'file', None)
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
            elif not numeric_match(static_value(surface, 'metallic', 0), 0):
                raise RuntimeError('Native metallic value changed.')
        elif 'metallicRoughnessTexture' not in pbr and not numeric_match(static_value(surface, 'metallic', 0), metallic):
            raise RuntimeError('Native scalar metallic value changed.')
    if alpha == 'OPAQUE':
        opacity = surface.GetInput('opacity')
        if opacity and not numeric_match(static_value(surface, 'opacity', 1), 1):
            raise RuntimeError('Opaque source became transparent in native material.')
    if 'normalTexture' not in material and not numeric_match(static_value(surface, 'normal', (0,0,1)), (0,0,1)):
        raise RuntimeError('Native shader added an unexpected normal input.')
    if 'metallicRoughnessTexture' not in pbr and not numeric_match(static_value(surface, 'roughness', .5), 1):
        raise RuntimeError('Native scalar roughness changed.')
    return {'status': 'verified-texture-bindings', 'material': str(binding.GetPath()), 'meshCount': len(meshes),
            'alphaMode': alpha, 'alphaCutoff': cutoff, 'doubleSided': bool(material.get('doubleSided', False)),
            'channels': channels, 'metallicFactor': metallic, 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}


def accessor_values(doc, binary, index, component, type_name, fmt):
    accessor = indexed(doc['accessors'], index)
    view = indexed(doc['bufferViews'], accessor['bufferView'])
    size = struct.calcsize(fmt)
    start = view.get('byteOffset', 0)
    relative_offset = accessor.get('byteOffset', 0)
    offset = start + relative_offset
    count = accessor['count']
    stride = view.get('byteStride', size)
    alignment = {5121: 1, 5123: 2, 5125: 4, 5126: 4}[component]
    if (accessor['componentType'] != component or accessor['type'] != type_name or
            accessor.get('sparse') or accessor.get('normalized') or accessor.get('extensions') or view.get('buffer', 0) != 0 or
            any(type(value) is not int for value in (count, start, relative_offset, stride, view['byteLength'])) or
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
    if any(doc.get(key) for key in ('extensions','extensionsUsed','extensionsRequired')) or any(
            p.get('extensions') for mesh in doc['meshes'] for p in mesh['primitives']):
        raise UnsupportedMaterial('Source split extensions require a separate audit.')
    source = split_source_inventory(doc, binary)
    stage = Usd.Stage.Open(str(usdz))
    if not stage:
        raise RuntimeError('Cannot open native split USD stage.')
    native, bindings, meshes = split_native_inventory(stage)
    receipts = {}
    for role, (index, expected_inventory) in source.items():
        if expected_inventory != native[role]:
            raise RuntimeError('Native split oriented triangle position/UV inventory changed for ' + role)
        try:
            material, pbr, alpha, metallic, expected = describe_source(doc, binary, index)
        except UnsupportedMaterial:
            if any(set(p['attributes']) - {'POSITION','NORMAL','TEXCOORD_0'} for p in doc['meshes'][0]['primitives']):
                raise
            description = describe_pbr(doc, binary, index)
            with zipfile.ZipFile(usdz) as archive:
                receipts[role] = audit_pbr_binding(archive, bindings[role], meshes[role], description)
        else:
            receipts[role] = audit_binding(usdz, bindings[role], meshes[role], material, pbr, alpha, metallic, expected, {})
        receipts[role]['triangles'] = sum(expected_inventory.values())
    return {'status': 'verified-texture-bindings', 'roles': receipts,
            'orientedTrianglePositionUVParity': True, 'faceMaterialRoleParity': True,
            'nativeCornerNormalsFiniteNonzero': True,
            'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}


def source_number(value, minimum=0, maximum=1):
    if type(value) not in (int, float) or not math.isfinite(value) or not minimum <= value <= maximum:
        raise UnsupportedMaterial('Invalid source material factor.')
    return value


def source_vector(value, count, minimum=0, maximum=1):
    if not isinstance(value, list) or len(value) != count:
        raise UnsupportedMaterial('Invalid source vector.')
    return tuple(source_number(component, minimum, maximum) for component in value)


def describe_pbr(doc, binary, index):
    """Describe only core metallic-roughness inputs with known USD mappings."""
    material = indexed(doc['materials'], index)
    pbr = material.get('pbrMetallicRoughness', {})
    if (set(material) - {'name', 'extras', 'pbrMetallicRoughness', 'alphaMode', 'alphaCutoff',
                        'doubleSided', 'normalTexture', 'emissiveTexture', 'emissiveFactor', 'occlusionTexture'} or
            set(pbr) - {'extras', 'baseColorFactor', 'baseColorTexture', 'metallicFactor',
                        'roughnessFactor', 'metallicRoughnessTexture'}):
        raise UnsupportedMaterial('Additional material channels or extensions require a shader audit.')
    color = source_vector(pbr.get('baseColorFactor', [1,1,1,1]), 4)
    roughness = source_number(pbr.get('roughnessFactor', 1))
    metallic = source_number(pbr.get('metallicFactor', 1))
    emission = source_vector(material.get('emissiveFactor', [0,0,0]), 3)
    alpha = material.get('alphaMode', 'OPAQUE')
    cutoff = source_number(material.get('alphaCutoff', .5), 0, math.inf) if alpha == 'MASK' else 0
    if alpha not in ('OPAQUE', 'MASK', 'BLEND') or (alpha == 'MASK' and cutoff == 0):
        raise UnsupportedMaterial('Unsupported source alpha mode or zero masking cutoff.')
    double_sided = material.get('doubleSided', False)
    if type(double_sided) is not bool:
        raise UnsupportedMaterial('Invalid source double-sided value.')
    values = {'diffuseColor': color[:3], 'roughness': roughness, 'metallic': metallic,
              'opacity': 1 if alpha == 'OPAQUE' else color[3], 'opacityThreshold': cutoff,
              'emissiveColor': emission, 'normal': (0,0,1), 'useSpecularWorkflow': 0,
              'ior': 1.5, 'clearcoat': 0, 'displacement': 0, 'occlusion': 1}
    maps = {}

    def add(role, slot, name, channel, space, scale, bias=None):
        if (set(slot) - {'index', 'texCoord', 'extras', 'scale', 'strength'} or ('scale' in slot and role != 'normal') or
                ('strength' in slot and role != 'occlusion') or
                type(slot.get('texCoord', 0)) is not int):
            raise UnsupportedMaterial('Unsupported source texture binding.')
        maps[role] = (*source_image(doc, binary, slot), name, channel, space, scale, bias or (0,) * len(scale))
        values.pop(name)

    if 'baseColorTexture' in pbr:
        add('albedo', pbr['baseColorTexture'], 'diffuseColor', 'rgb', 'sRGB', color[:3])
        if alpha != 'OPAQUE':
            add('opacity', pbr['baseColorTexture'], 'opacity', 'a', 'sRGB', (color[3],))
    if 'metallicRoughnessTexture' in pbr:
        add('roughness', pbr['metallicRoughnessTexture'], 'roughness', 'g', 'raw', (roughness,))
        add('metallic', pbr['metallicRoughnessTexture'], 'metallic', 'b', 'raw', (metallic,))
    if 'normalTexture' in material:
        if source_number(material['normalTexture'].get('scale', 1), 0, math.inf) != 1:
            raise UnsupportedMaterial('Non-unit normal strength requires a separate shader audit.')
        add('normal', material['normalTexture'], 'normal', 'rgb', 'raw', (2,2,2), (-1,-1,-1))
    if 'emissiveTexture' in material:
        add('emissive', material['emissiveTexture'], 'emissiveColor', 'rgb', 'sRGB', emission)
    if 'occlusionTexture' in material:
        strength = source_number(material['occlusionTexture'].get('strength', 1))
        add('occlusion', material['occlusionTexture'], 'occlusion', 'r', 'raw', (strength,), (1-strength,))
    return material, values, maps, alpha, cutoff, double_sided


def source_matrix(node):
    if node.get('extensions') or 'skin' in node or 'weights' in node:
        raise UnsupportedMaterial('Animated, extended or skinned source nodes require a separate audit.')
    if 'matrix' in node:
        if any(key in node for key in ('translation', 'rotation', 'scale')):
            raise UnsupportedMaterial('Source node mixes matrix and TRS transforms.')
        matrix = source_vector(node['matrix'], 16, -math.inf, math.inf)
        if tuple(matrix[i] for i in (3,7,11,15)) != (0,0,0,1):
            raise UnsupportedMaterial('Non-affine source node matrix.')
        # glTF column-major matrices become USD row-vector matrices directly.
        transform = Gf.Matrix4d(*matrix)
    else:
        scale = source_vector(node.get('scale', [1,1,1]), 3, -math.inf, math.inf)
        translation = source_vector(node.get('translation', [0,0,0]), 3, -math.inf, math.inf)
        rotation = source_vector(node.get('rotation', [0,0,0,1]), 4, -1, 1)
        if abs(sum(value * value for value in rotation) - 1) > 1e-5:
            raise UnsupportedMaterial('Source node quaternion is not normalized.')
        quaternion = Gf.Quatd(rotation[3], Gf.Vec3d(*rotation[:3]))
        transform = (Gf.Matrix4d(1).SetScale(Gf.Vec3d(*scale)) *
                     Gf.Matrix4d(1).SetRotate(Gf.Rotation(quaternion)) *
                     Gf.Matrix4d(1).SetTranslate(Gf.Vec3d(*translation)))
    if not math.isfinite(transform.GetDeterminant()) or transform.GetDeterminant() <= 0:
        raise UnsupportedMaterial('Singular or mirrored source node transforms require a separate audit.')
    return transform


def general_source_inventory(doc, binary):
    """Collect active scene faces by source material index in world meters, Z-up."""
    if any(doc.get(name) for name in ('extensions', 'extensionsRequired', 'extensionsUsed', 'animations', 'skins')):
        raise UnsupportedMaterial('Source extensions or animation require a separate audit.')
    buffers = doc.get('buffers', [])
    if (len(buffers) != 1 or 'uri' in buffers[0] or buffers[0].get('extensions') or
            type(buffers[0].get('byteLength')) is not int or not 0 <= len(binary) - buffers[0]['byteLength'] <= 3):
        raise UnsupportedMaterial('Source requires a single bounded embedded buffer.')
    binary = binary[:buffers[0]['byteLength']]
    bodies = doc.get('scenes', [])
    if not bodies or ('scene' not in doc and len(bodies) != 1):
        raise UnsupportedMaterial('No unambiguous source scene.')
    scene = indexed(bodies, doc.get('scene', 0))
    if scene.get('extensions'):
        raise UnsupportedMaterial('Source scene extension requires a separate audit.')
    records = {}
    visited = set()
    stack = [(root, Gf.Matrix4d(1)) for root in scene['nodes']]
    formats = {5121: '<B', 5123: '<H', 5125: '<I'}
    while stack:
        index, parent = stack.pop()
        if index in visited:
            raise UnsupportedMaterial('Source scene contains duplicate or cyclic node references.')
        visited.add(index)
        node = indexed(doc['nodes'], index)
        world = source_matrix(node) * parent
        stack.extend((child, world) for child in node.get('children', []))
        if 'mesh' not in node:
            continue
        mesh = indexed(doc['meshes'], node['mesh'])
        if mesh.get('extensions') or 'weights' in mesh:
            raise UnsupportedMaterial('Source mesh extensions or morph weights require a separate audit.')
        for primitive in mesh['primitives']:
            attrs = primitive['attributes']
            if (primitive.get('mode', 4) != 4 or primitive.get('extensions') or primitive.get('targets') or
                    set(attrs) - {'POSITION', 'NORMAL', 'TEXCOORD_0'}):
                raise UnsupportedMaterial('Unsupported source triangle attributes or surface mode.')
            key = primitive['material']
            indexed(doc['materials'], key)
            if key not in records:
                description = describe_pbr(doc, binary, key)
                records[key] = (description, Counter(), 'TEXCOORD_0' in attrs)
            description, inventory, has_uv = records[key]
            if has_uv != ('TEXCOORD_0' in attrs) or (description[2] and not has_uv):
                raise UnsupportedMaterial('Source material has missing or inconsistent primary UVs.')
            local_points = accessor_values(doc, binary, attrs['POSITION'], 5126, 'VEC3', '<fff')
            points = []
            for point in local_points:
                x, y, z = world.Transform(Gf.Vec3d(*point))
                points.append((x, -z, y))
            uv = [(u, struct.unpack('<f', struct.pack('<f', 1-v))[0]) for u, v in
                  accessor_values(doc, binary, attrs['TEXCOORD_0'], 5126, 'VEC2', '<ff')] if has_uv else [()] * len(points)
            if 'indices' in primitive:
                accessor = indexed(doc['accessors'], primitive['indices'])
                component = accessor['componentType']
                if component not in formats:
                    raise UnsupportedMaterial('Unsupported source triangle index component.')
                indices = [row[0] for row in accessor_values(doc, binary, primitive['indices'], component, 'SCALAR', formats[component])]
            else:
                indices = list(range(len(points)))
            if not indices or len(indices) % 3 or len(uv) != len(points) or any(i >= len(points) for i in indices):
                raise UnsupportedMaterial('Invalid source triangle indices or UV count.')
            for offset in range(0, len(indices), 3):
                face = indices[offset:offset+3]
                corners = [points[i] for i in face]
                face_uv = [uv[i] for i in face]
                triangle = face_key(corners, face_uv)
                if len({corner[0] for corner in triangle}) != 3:
                    raise UnsupportedMaterial('Source triangle winding is ambiguous at audit precision.')
                inventory[triangle] += 1
    if not records or any(not inventory for _, inventory, _ in records.values()):
        raise UnsupportedMaterial('No active source material faces.')
    signatures = set()
    for (_, values, maps, alpha, cutoff, double_sided), _, _ in records.values():
        signature = (tuple(sorted(values.items())), tuple(sorted((role, sha256(data).digest(), *details)
                     for role, (data, *details) in maps.items())), alpha, cutoff, double_sided)
        if signature in signatures:
            raise UnsupportedMaterial('Indistinguishable source material inputs require a verified semantic role mapping.')
        signatures.add(signature)
    return records


def native_material_faces(stage):
    """Group actual USD faces by effective material, retaining world geometry and UVs."""
    up = UsdGeom.GetStageUpAxis(stage)
    meters = UsdGeom.GetStageMetersPerUnit(stage)
    # USD's token names are y/z, but their serialized values are uppercase Y/Z.
    if up not in (UsdGeom.Tokens.y, UsdGeom.Tokens.z) or not math.isfinite(meters) or meters <= 0:
        raise RuntimeError('Unsupported native stage coordinate system.')
    transforms = UsdGeom.XformCache()
    records = {}
    for prim in stage.Traverse():
        if prim.IsInstance() or prim.IsA(UsdGeom.PointInstancer) or any(a.GetNumTimeSamples() for a in prim.GetAttributes()):
            raise RuntimeError('Native material audit requires a static, non-instanced USD stage.')
        if any(rel.GetName().startswith('material:binding:') and rel.GetTargets() for rel in prim.GetRelationships()):
            raise RuntimeError('Purpose-specific or collection material binding requires a separate audit.')
        if not prim.IsA(UsdGeom.Mesh):
            if prim.IsA(UsdGeom.Gprim):
                raise RuntimeError('Unsupported non-mesh native geometry.')
            continue
        mesh = UsdGeom.Mesh(prim)
        if (mesh.GetOrientationAttr().Get() != 'rightHanded' or mesh.GetSubdivisionSchemeAttr().Get() != 'none' or
                mesh.GetHoleIndicesAttr().Get() or mesh.ComputeVisibility() == 'invisible' or mesh.ComputePurpose() not in ('default', 'render')):
            raise RuntimeError('Unsupported native mesh orientation, subdivision, holes or visibility.')
        matrix = transforms.GetLocalToWorldTransform(prim)
        if (not math.isfinite(matrix.GetDeterminant()) or matrix.GetDeterminant() <= 0 or
                tuple(matrix[row][3] for row in range(4)) != (0,0,0,1)):
            raise RuntimeError('Native mesh transform is singular, mirrored or non-affine.')
        points = []
        for point in mesh.GetPointsAttr().Get():
            x,y,z = matrix.Transform(Gf.Vec3d(*point)) * meters
            points.append((x,-z,y) if up == UsdGeom.Tokens.y else (x,y,z))
        counts = mesh.GetFaceVertexCountsAttr().Get()
        indices = mesh.GetFaceVertexIndicesAttr().Get()
        if not counts or any(c != 3 for c in counts) or len(indices) != len(counts) * 3 or any(i < 0 or i >= len(points) for i in indices):
            raise RuntimeError('Unsupported native triangle geometry.')
        normals = mesh.GetNormalsAttr().Get()
        interpolation = mesh.GetNormalsInterpolation()
        normal_count = len(indices) if interpolation == 'faceVarying' else (len(points) if interpolation in ('vertex', 'varying') else 0)
        if (not normal_count or normals is None or len(normals) != normal_count or
                any(not all(math.isfinite(v) for v in n) or sum(v*v for v in n) < 1e-12 for n in normals)):
            raise RuntimeError('Native face corners have missing or invalid normals.')
        primvar = UsdGeom.PrimvarsAPI(mesh).GetPrimvar('st')
        corner_uv = None
        if primvar and primvar.HasValue():
            uv = primvar.ComputeFlattened()
            interpolation = primvar.GetInterpolation()
            if interpolation == 'faceVarying' and len(uv) == len(indices):
                corner_uv = uv
            elif interpolation in ('vertex', 'varying') and len(uv) == len(points):
                corner_uv = [uv[i] for i in indices]
            else:
                raise RuntimeError('Native primary UVs do not cover every face corner.')
        face_bindings = [None] * len(counts)
        for child in prim.GetChildren():
            if not child.IsA(UsdGeom.Subset):
                continue
            subset = UsdGeom.Subset(child)
            if subset.GetFamilyNameAttr().Get() != 'materialBind' or subset.GetElementTypeAttr().Get() != 'face':
                raise RuntimeError('Unsupported native material subset family.')
            binding = UsdShade.MaterialBindingAPI(child).ComputeBoundMaterial()[0]
            if not binding:
                raise RuntimeError('Native material subset is unbound.')
            for face_index in subset.GetIndicesAttr().Get():
                if not 0 <= face_index < len(counts) or face_bindings[face_index] is not None:
                    raise RuntimeError('Native material subsets overlap or exceed mesh faces.')
                face_bindings[face_index] = binding
        default = UsdShade.MaterialBindingAPI(prim).ComputeBoundMaterial()[0]
        for face_index, binding in enumerate(face_bindings):
            binding = binding if binding is not None else default
            if not binding:
                raise RuntimeError('Native face is unbound.')
            path = str(binding.GetPath())
            if path not in records:
                records[path] = (binding, {}, Counter(), Counter())
            _, bound_meshes, geometry, textured = records[path]
            bound_meshes[str(mesh.GetPath())] = mesh
            start = face_index * 3
            corners = [points[i] for i in indices[start:start+3]]
            triangle = face_key(corners, [()] * 3)
            if len({corner[0] for corner in triangle}) != 3:
                raise RuntimeError('Native triangle winding is ambiguous at audit precision.')
            geometry[triangle] += 1
            if corner_uv is not None:
                textured[face_key(corners, list(corner_uv[start:start+3]))] += 1
    return records


def static_value(shader, name, default):
    shader_input = shader.GetInput(name)
    if shader_input and (shader_input.GetAttr().GetConnections() or shader_input.GetAttr().GetNumTimeSamples()):
        raise RuntimeError(f'Native shader input {name} is not a static value.')
    return shader_value(shader, name, default)


def numeric_match(actual, expected):
    if isinstance(expected, tuple):
        return len(actual) == len(expected) and all(abs(a-b) <= 1e-6 for a,b in zip(actual, expected))
    return abs(float(actual) - expected) <= 1e-6


def preview_surface(binding):
    surface, output, _ = binding.ComputeSurfaceSource()
    if not surface or surface.GetIdAttr().Get() != 'UsdPreviewSurface' or str(output) != 'surface':
        raise RuntimeError('Native material has no connected USD Preview Surface.')
    if (not binding.GetSurfaceOutput() or tuple(binding.GetSurfaceOutput().GetAttr().GetConnections()) != (surface.GetPath().AppendProperty('outputs:surface'),) or
            any(item.GetBaseName() != 'surface' and item.GetAttr().GetConnections() for item in binding.GetOutputs())):
        raise RuntimeError('Native material has an unsupported surface or secondary render-context connection.')
    known = {'diffuseColor','roughness','metallic','opacity','opacityThreshold','emissiveColor','normal',
             'useSpecularWorkflow','ior','clearcoat','displacement','occlusion','specularColor',
             'clearcoatRoughness','opacityMode','specular'}
    if any(str(item.GetBaseName()) not in known for item in surface.GetInputs()):
        raise RuntimeError('Native Preview Surface has an unsupported input.')
    return surface


def audit_pbr_binding(archive, binding, meshes, description):
    _, values, maps, alpha, cutoff, double_sided = description
    if any(bool(mesh.GetDoubleSidedAttr().Get()) != double_sided for mesh in meshes):
        raise RuntimeError('Native double-sided surface state changed.')
    surface = preview_surface(binding)
    defaults = {'normal': (0,0,1), 'useSpecularWorkflow': 0, 'ior': 1.5, 'clearcoat': 0,
                'displacement': 0, 'occlusion': 1, 'opacityThreshold': 0, 'emissiveColor': (0,0,0),
                'diffuseColor': (.18,.18,.18), 'metallic': 0, 'roughness': .5, 'opacity': 1}
    verified_values = {}
    for name, target in values.items():
        actual = static_value(surface, name, defaults.get(name))
        if actual is None or not numeric_match(actual, target):
            raise RuntimeError('Native material changed ' + name)
        verified_values[name] = list(actual) if isinstance(target, tuple) else float(actual)
    if static_value(surface, 'opacityMode', 'transparent') != 'transparent':
        raise RuntimeError('Native opacity mode changed.')
    # Blender 4.5 also authors this non-core compatibility input. Its standard
    # value is the neutral glTF dielectric reflectance control in that exporter.
    if not numeric_match(static_value(surface, 'specular', .5), .5):
        raise RuntimeError('Native compatibility specular factor changed.')
    # These inputs are inactive under the verified metallic workflow and zero clearcoat.
    static_value(surface, 'specularColor', (0,0,0))
    static_value(surface, 'clearcoatRoughness', .01)
    channels = {}
    for role, (source, mime, wrap, name, channel, space, scale, bias) in maps.items():
        if role == 'metallic' and scale == (0,):
            native_input = surface.GetInput(name)
            if not native_input or not native_input.GetConnectedSource():
                if not numeric_match(static_value(surface, name, 0), 0):
                    raise RuntimeError('Native material changed metallic.')
                verified_values[name] = 0
                continue
        texture, output = connected(surface, name)
        if texture.GetIdAttr().Get() != 'UsdUVTexture' or output != channel:
            raise RuntimeError(f'Native {role} has an incorrect texture/channel connection.')
        if any(str(item.GetBaseName()) not in {'file','st','sourceColorSpace','wrapS','wrapT','scale','bias','fallback'} for item in texture.GetInputs()):
            raise RuntimeError(f'Native {role} has an unsupported texture input.')
        if static_value(texture, 'sourceColorSpace', 'auto') != space:
            raise RuntimeError(f'Native {role} color space changed.')
        if (static_value(texture, 'wrapS', 'useMetadata'), static_value(texture, 'wrapT', 'useMetadata')) != wrap:
            raise RuntimeError(f'Native {role} wrap mode changed.')
        uv, uv_output = connected(texture, 'st')
        if uv.GetIdAttr().Get() != 'UsdPrimvarReader_float2' or uv_output != 'result' or static_value(uv, 'varname', '') != 'st':
            raise RuntimeError(f'Native {role} is not bound to primary UVs.')
        if any(str(item.GetBaseName()) not in {'varname','fallback'} for item in uv.GetInputs()):
            raise RuntimeError(f'Native {role} has an unsupported UV reader input.')
        static_value(uv, 'fallback', (0,0))
        static_value(texture, 'fallback', (0,0,0,1))
        actual_scale = tuple(static_value(texture, 'scale', (1,1,1,1)))
        actual_bias = tuple(static_value(texture, 'bias', (0,0,0,0)))
        components = ['rgba'.index(component) for component in channel]
        effective_scale = tuple(actual_scale[i] for i in components)
        effective_bias = tuple(actual_bias[i] for i in components)
        zero_metallic = (role == 'metallic' and scale == (0,) and math.isfinite(effective_scale[0]) and
                         zero_channel(source, mime, 2)) if not numeric_match(effective_scale, scale) else False
        if (not numeric_match(effective_scale, scale) and not zero_metallic) or not numeric_match(effective_bias, bias):
            raise RuntimeError(f'Native {role} texture decode scale/bias changed.')
        static_value(texture, 'file', None)
        file, native = package_texture(archive, texture)
        if sha256(source).digest() != sha256(native).digest():
            raise RuntimeError(f'Native {role} encoded texture bytes differ from the source.')
        channels[role] = {'input': name, 'channel': channel, 'colorSpace': space, 'file': file,
                          'sha256': sha256(native).hexdigest(), 'wrap': list(wrap), 'encodedBytesIdentical': True,
                          'scale': list(effective_scale), 'bias': list(effective_bias)}
        if zero_metallic:
            channels[role]['effectiveMetallicZero'] = True
    return {'status': 'verified-texture-bindings' if maps else 'verified-scalar-bindings',
            'material': str(binding.GetPath()), 'meshCount': len(meshes), 'channels': channels,
            'values': verified_values, 'alphaMode': alpha, 'alphaCutoff': cutoff, 'doubleSided': double_sided,
            'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}


def audit_general_materials(doc, binary, usdz):
    source = general_source_inventory(doc, binary)
    stage = Usd.Stage.Open(str(usdz))
    if not stage:
        raise RuntimeError('Cannot open native USD stage.')
    native = native_material_faces(stage)
    if len(source) != len(native):
        raise RuntimeError('Native active material binding count changed.')
    matches = {}
    receipts = {}
    with zipfile.ZipFile(usdz) as archive:
        if len(set(archive.namelist())) != len(archive.namelist()):
            raise RuntimeError('Ambiguous native USDZ package members.')
        for index, (description, inventory, has_uv) in source.items():
            candidates = [path for path, (_, _, geometry, textured) in native.items()
                          if inventory == (textured if has_uv else geometry)]
            if len(candidates) != 1 or candidates[0] in matches.values():
                raise RuntimeError(f'Native oriented face position/UV material association changed or is ambiguous for source material {index}.')
            path = candidates[0]
            matches[index] = path
            binding, meshes, _, _ = native[path]
            receipt = audit_pbr_binding(archive, binding, list(meshes.values()), description)
            receipt['triangles'] = sum(inventory.values())
            receipt['sourceMaterialIndex'] = index
            receipt['sourceMaterialName'] = description[0].get('name')
            receipts[str(index)] = receipt
    status = 'verified-texture-bindings' if any(item['channels'] for item in receipts.values()) else 'verified-scalar-bindings'
    return {'status': status, 'materials': receipts, 'orientedTrianglePositionUVParity': True,
            'faceMaterialRoleParity': True, 'nativeCornerNormalsFiniteNonzero': True,
            'associationMethod': 'source-material-index-world-oriented-position-UV-inventory',
            'positionAndUVRoundingDecimals': 6, 'textureSamplingFilterParity': 'unverified',
            'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}


def audit_materials(glb, usdz):
    try:
        doc, binary = read_glb(glb)
        used_materials = {p.get('material') for mesh in doc.get('meshes', []) for p in mesh.get('primitives', [])}
        if len(used_materials) > 1:
            try:
                # Existing exact maple semantic partition proof remains mandatory
                # for the named Bark/Leaf derivative. Other materials are matched
                # using source indices and actual face bindings, regardless of names.
                if len(used_materials) == 2 and {m.get('name', '').lower() for m in doc.get('materials', [])} == {'bark', 'leaf'}:
                    return audit_split_materials(doc, binary, usdz)
                return audit_general_materials(doc, binary, usdz)
            except UnsupportedMaterial as error:
                return {'status': 'unverified', 'reason': str(error), 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}
            except (RuntimeError, OSError, ValueError, TypeError, AttributeError, KeyError, IndexError, zipfile.BadZipFile) as error:
                return {'status': 'failed', 'reason': str(error), 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}
        try:
            material, pbr, alpha, metallic, expected = describe_source(doc, binary)
        except UnsupportedMaterial:
            # Factor-bearing textured sources also use the explicit core PBR
            # audit. The editor's established scalar fallback remains intact.
            if len(used_materials) != 1 or None in used_materials:
                raise
            source_material = indexed(doc['materials'], next(iter(used_materials)))
            if not any(key.endswith('Texture') for key in source_material) and not any(
                    key.endswith('Texture') for key in source_material.get('pbrMetallicRoughness', {})):
                raise
            try:
                return audit_general_materials(doc, binary, usdz)
            except UnsupportedMaterial:
                raise
            except (RuntimeError, OSError, ValueError, AttributeError, KeyError, IndexError, TypeError, zipfile.BadZipFile) as error:
                return {'status': 'failed', 'reason': str(error), 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}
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
