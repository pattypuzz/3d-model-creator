"""Read-only material parity audit of an embedded glTF source and its USDZ.

This checks source image bytes and actual connected USD Preview Surface inputs.
It deliberately does not certify optical appearance, device performance, or age.
Unrecognized shader graphs and multi-material associations remain unverified.
"""
from hashlib import sha256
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


def describe_source(doc, binary):
    primitives = [p for mesh in doc.get('meshes', []) for p in mesh.get('primitives', [])]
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


def audit_materials(glb, usdz):
    try:
        doc, binary = read_glb(glb)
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
        if any(bool(mesh.GetDoubleSidedAttr().Get()) != bool(material.get('doubleSided', False)) for mesh in meshes):
            raise RuntimeError('Native double-sided surface state changed.')
        surface, _, _ = bindings[0].ComputeSurfaceSource()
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
        return {'status': 'verified-texture-bindings', 'material': str(bindings[0].GetPath()), 'meshCount': len(meshes),
                'alphaMode': alpha, 'alphaCutoff': cutoff, 'doubleSided': bool(material.get('doubleSided', False)),
                'channels': channels, 'metallicFactor': metallic, 'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}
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
