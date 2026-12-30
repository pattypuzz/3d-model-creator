"""Translate the source GLB leaf factor curve into native USD shading samples.

This is an authored and verified USD track, not a claim of RealityKit playback.
"""
import json
import math
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path


def source_tracks(source):
    raw = source.read_bytes()
    length, chunk = struct.unpack_from('<I4s', raw, 12)
    if chunk != b'JSON':
        raise RuntimeError('Missing GLB JSON.')
    doc = json.loads(raw[20:20 + length])
    animation, = doc['animations']
    pointers = [channel for channel in animation['channels'] if channel['target']['path'] == 'pointer']
    if not pointers:
        return []
    size, chunk = struct.unpack_from('<I4s', raw, 20 + length)
    binary = raw[28 + length:]
    if chunk != b'BIN\0' or size != len(binary):
        raise RuntimeError('Missing GLB animation buffer.')

    def values(accessor_index, count):
        accessor = doc['accessors'][accessor_index]
        view = doc['bufferViews'][accessor['bufferView']]
        if accessor['componentType'] != 5126 or accessor['type'] != ('SCALAR' if count == 1 else 'VEC4'):
            raise RuntimeError('Unsupported seasonal color accessor.')
        offset = view.get('byteOffset', 0) + accessor.get('byteOffset', 0)
        stride = view.get('byteStride', count * 4)
        return [struct.unpack_from('<' + 'f' * count, binary, offset + stride * i)
                for i in range(accessor['count'])]

    tracks = []
    for channel in pointers:
        pointer = channel['target']['extensions']['KHR_animation_pointer']['pointer'].split('/')
        if len(pointer) != 5 or pointer[1] != 'materials' or pointer[3:] != ['pbrMetallicRoughness', 'baseColorFactor']:
            raise RuntimeError('Unsupported seasonal material pointer.')
        material = doc['materials'][int(pointer[2])]
        sampler = animation['samplers'][channel['sampler']]
        factors = values(sampler['output'], 4)
        times = [row[0] for row in values(sampler['input'], 1)]
        name = material['name']
        if (not name.startswith('Illustrative autumn foliage') or sampler['interpolation'] != 'LINEAR'
                or len(times) != len(factors) or len(times) < 2
                or not all(math.isfinite(t) for t in times)
                or any(a >= b for a, b in zip(times, times[1:]))
                or any(not all(0 <= v <= 1 for v in row) for row in factors)
                or len(set(factors)) < 2
                or len({row[3] for row in factors}) != 1):
            raise RuntimeError('Invalid seasonal leaf factor track.')
        tracks.append((name, times, factors))
    if len({name for name, _, _ in tracks}) != len(tracks):
        raise RuntimeError('Duplicate seasonal leaf material.')
    return tracks


def geometry_only_glb(source, target):
    # Blender 4.5's pointer importer fails for textured PBR factor animation.
    # Keep all geometry, materials and textures and bypass only that channel;
    # native USD authoring separately consumes the verified original GLB track.
    raw = source.read_bytes()
    length = struct.unpack_from('<I', raw, 12)[0]
    doc = json.loads(raw[20:20 + length])
    for animation in doc['animations']:
        animation['channels'] = [channel for channel in animation['channels']
                                 if channel['target']['path'] != 'pointer']
    for key in ('extensionsUsed', 'extensionsRequired'):
        if key in doc:
            doc[key] = [value for value in doc[key] if value != 'KHR_animation_pointer']
            if not doc[key]:
                del doc[key]
    encoded = json.dumps(doc, separators=(',', ':')).encode()
    encoded += b' ' * (-len(encoded) % 4)
    binary = raw[20 + length:]
    target.write_bytes(struct.pack('<4sIIII', b'glTF', 2, 20 + len(encoded) + len(binary),
                                   len(encoded), 0x4E4F534A) + encoded + binary)


def connected_texture(stage, material_name):
    from pxr import UsdShade
    materials = [prim for prim in stage.Traverse() if prim.IsA(UsdShade.Material)
                 and prim.GetAttribute('userProperties:blender:data_name').Get() == material_name]
    if len(materials) != 1:
        raise RuntimeError('USD export could not uniquely identify the leaf material.')
    material = UsdShade.Material(materials[0])
    surface = material.ComputeSurfaceSource()[0]
    if not surface or surface.GetIdAttr().Get() != 'UsdPreviewSurface':
        raise RuntimeError('Seasonal material has no USD Preview Surface.')
    connection = surface.GetInput('diffuseColor').GetConnectedSource()
    alpha = surface.GetInput('opacity').GetConnectedSource()
    if not connection or connection[1] != 'rgb' or not alpha or alpha[1] != 'a' or alpha[0].GetPrim() != connection[0].GetPrim():
        raise RuntimeError('Seasonal texture must retain its RGB and alpha connections.')
    texture = UsdShade.Shader(connection[0].GetPrim())
    if texture.GetIdAttr().Get() != 'UsdUVTexture' or not texture.GetInput('file').Get():
        raise RuntimeError('Seasonal shading requires a preserved USD UV texture.')
    bias = texture.GetInput('bias').Get()
    if bias is not None and any(abs(value)>1e-6 for value in bias):
        raise RuntimeError('Seasonal texture has nonzero bias.')
    for prim in stage.Traverse():
        if prim == surface.GetPrim() or not prim.IsA(UsdShade.Shader):
            continue
        other_input = UsdShade.Shader(prim).GetInput('diffuseColor')
        if not other_input:
            continue
        other = other_input.GetConnectedSource()
        if other and other[0].GetPrim() == texture.GetPrim():
            raise RuntimeError('Seasonal texture is shared by another surface.')
    return texture


def author_and_verify(source, output):
    tracks = source_tracks(source)
    if not tracks:
        return None
    from pxr import Gf, Sdf, Usd
    records = []
    with tempfile.TemporaryDirectory(prefix='iscape-native-color-', dir=output.parent) as scratch:
        folder = Path(scratch)
        with zipfile.ZipFile(output) as package:
            names = package.namelist()
            if not names or not names[0].endswith(('.usd', '.usdc', '.usda')):
                raise RuntimeError('Native USDZ has no root USD layer.')
            for name in names:
                member = Path(name)
                if member.is_absolute() or '..' in member.parts:
                    raise RuntimeError('Invalid native USDZ member.')
            package.extractall(folder)
        root = folder / names[0]
        stage = Usd.Stage.Open(str(root))
        if not stage:
            raise RuntimeError('Could not open native USD stage.')
        rate = stage.GetTimeCodesPerSecond()
        start = stage.GetStartTimeCode()
        for name, times, factors in tracks:
            texture = connected_texture(stage, name)
            scale = texture.CreateInput('scale', Sdf.ValueTypeNames.Float4)
            scale.GetAttr().Clear()
            scale.Set(Gf.Vec4f(*factors[0]))
            for seconds, factor in zip(times, factors):
                scale.Set(Gf.Vec4f(*factor), start + rate * seconds)
        stage.GetRootLayer().Save()
        stage = None
        candidate = folder / 'repacked.usdz'
        subprocess.run(['/usr/bin/usdzip', '--arkitAsset', names[0], 'repacked.usdz'],
            cwd=folder, capture_output=True, text=True, check=True, timeout=60)
        packed_stage = Usd.Stage.Open(str(candidate))
        if not packed_stage:
            raise RuntimeError('Could not reopen repackaged native USDZ.')
        for name, times, factors in tracks:
            texture = connected_texture(packed_stage, name)
            attribute = texture.GetInput('scale').GetAttr()
            actual_times = attribute.GetTimeSamples()
            expected_times = [start + rate * seconds for seconds in times]
            if len(actual_times) != len(expected_times) or any(abs(a-b)>1e-5 for a,b in zip(actual_times, expected_times)):
                raise RuntimeError('Native seasonal color sample times changed during packaging.')
            for time, expected in zip(actual_times, factors):
                actual = attribute.Get(time)
                if not actual or any(abs(a-b)>1e-5 for a,b in zip(actual, expected)):
                    raise RuntimeError('Native seasonal color factor changed during packaging.')
            records.append({'material': name, 'shaderPath': str(texture.GetPath()),
                            'timeCodes': actual_times, 'factors': factors})
        packed_stage = None
        candidate.replace(output)
    return {'status': 'structurally-verified', 'tracks': records, 'opticalPlayback': 'unverified',
            'reason': 'Native seasonal color sample values verified. Optical playback is unverified.'}
