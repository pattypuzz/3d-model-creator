"""Prepare a paired static GLB alpha-overdraw comparison for the Metal probe."""
import argparse
import hashlib
import json
import math
import struct
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_glb(path):
    raw = path.read_bytes()
    require(len(raw) >= 28, 'Incomplete GLB')
    magic, version, total, json_size, json_type = struct.unpack_from('<5I', raw)
    require(magic == 0x46546C67 and version == 2 and total == len(raw), 'GLB 2 required')
    require(json_type == 0x4E4F534A and 28 + json_size <= len(raw), 'Invalid JSON chunk')
    bin_size, bin_type = struct.unpack_from('<2I', raw, 20 + json_size)
    require(bin_type == 0x004E4942 and 28 + json_size + bin_size == len(raw),
            'Exactly one embedded BIN chunk required')
    gltf = json.loads(raw[20:20 + json_size])
    data = raw[28 + json_size:]
    require(len(gltf.get('buffers', [])) == 1 and 'uri' not in gltf['buffers'][0],
            'Only an embedded static GLB is supported')
    require(not gltf.get('skins') and not gltf.get('animations'), 'Animated/skinned geometry is unsupported')
    require(not gltf.get('extensionsRequired'), 'Required glTF extensions are unsupported')
    nodes = gltf.get('nodes', [])
    scenes = gltf.get('scenes', [])
    require(len(nodes) == 1 and set(nodes[0]) <= {'mesh', 'name'} and nodes[0].get('mesh') == 0,
            'Exactly one identity-transformed static mesh node required')
    require(len(scenes) == 1 and scenes[gltf.get('scene', 0)].get('nodes') == [0],
            'Exactly one scene referencing the mesh required')
    meshes = gltf.get('meshes', [])
    require(len(meshes) == 1 and len(meshes[0].get('primitives', [])) == 1
            and not meshes[0].get('weights'), 'Exactly one unweighted mesh primitive required')
    primitive = meshes[0]['primitives'][0]
    require(primitive.get('mode', 4) == 4 and not primitive.get('targets')
            and not primitive.get('extensions'), 'Only uncompressed static TRIANGLES supported')

    def read_accessor(index, shape, legal_types):
        accessor = gltf['accessors'][index]
        view = gltf['bufferViews'][accessor['bufferView']]
        require(accessor['type'] == shape and accessor['componentType'] in legal_types
                and not accessor.get('normalized') and not accessor.get('sparse'),
                'Unsupported accessor format')
        require(view.get('buffer', 0) == 0 and not view.get('extensions'), 'Unsupported buffer view')
        fmt = '<' + {5126: 'f', 5125: 'I', 5123: 'H', 5121: 'B'}[accessor['componentType']] * {
            'VEC2': 2, 'VEC3': 3, 'SCALAR': 1
        }[shape]
        element_size = struct.calcsize(fmt)
        stride = view.get('byteStride', element_size)
        relative_offset = accessor.get('byteOffset', 0)
        view_offset = view.get('byteOffset', 0)
        count = accessor['count']
        require(count > 0 and stride >= element_size and relative_offset >= 0 and view_offset >= 0
                and relative_offset + (count - 1) * stride + element_size <= view['byteLength']
                and view_offset + view['byteLength'] <= len(data), 'Invalid accessor range')
        return [struct.unpack_from(fmt, data, view_offset + relative_offset + i * stride) for i in range(count)]

    require('COLOR_0' not in primitive['attributes'], 'Vertex colors are unsupported')
    position = read_accessor(primitive['attributes']['POSITION'], 'VEC3', (5126,))
    uv = read_accessor(primitive['attributes']['TEXCOORD_0'], 'VEC2', (5126,))
    indices = [value[0] for value in read_accessor(primitive['indices'], 'SCALAR', (5121, 5123, 5125))]
    require(len(position) == len(uv) and len(indices) % 3 == 0 and max(indices) < len(position),
            'Invalid triangle indices or UV count')
    require(all(math.isfinite(n) for row in position + uv for n in row), 'Non-finite vertex or UV data')
    material = gltf['materials'][primitive['material']]
    require(material.get('alphaMode') == 'MASK' and material.get('doubleSided') is True,
            'Only double-sided alpha MASK assets are supported')
    pbr = material['pbrMetallicRoughness']
    require(pbr.get('baseColorFactor', [1, 1, 1, 1]) == [1, 1, 1, 1],
            'Base color factor must be identity')
    base_color = pbr['baseColorTexture']
    require(base_color.get('texCoord', 0) == 0 and not base_color.get('extensions'),
            'Only untransformed TEXCOORD_0 is supported')
    texture = gltf['textures'][base_color['index']]
    require(not texture.get('extensions'), 'Extended texture formats are unsupported')
    sampler_index = texture.get('sampler')
    sampler = gltf['samplers'][sampler_index] if sampler_index is not None else {}
    require(sampler.get('wrapS', 10497) == 10497 and sampler.get('wrapT', 10497) == 10497
            and sampler.get('magFilter', 9729) == 9729,
            'Only repeat/linear atlas sampling is supported')
    require(sampler.get('minFilter', 9987) in (9729, 9985, 9987),
            'Nearest-filter production samplers are unsupported')
    image = gltf['images'][texture['source']]
    require(image.get('mimeType') == 'image/png' and 'bufferView' in image and 'uri' not in image,
            'Only directly embedded PNG atlases are supported')
    view = gltf['bufferViews'][image['bufferView']]
    start = view.get('byteOffset', 0)
    length = view['byteLength']
    require(view.get('buffer', 0) == 0 and start >= 0 and length > 0 and start + length <= len(data),
            'Invalid PNG buffer view')
    atlas = data[start:start + length]
    require(atlas.startswith(b'\x89PNG\r\n\x1a\n'), 'Invalid PNG signature')
    cutoff = float(material.get('alphaCutoff', .5))
    require(math.isfinite(cutoff) and 0 <= cutoff <= 1, 'Invalid alpha cutoff')
    return position, uv, indices, atlas, cutoff, hashlib.sha256(raw).hexdigest()


def prepare(baseline, candidate, out):
    models = {'baseline': read_glb(baseline), 'candidate': read_glb(candidate)}
    reference = models['baseline'][0]
    minima = [min(v[a] for v in reference) for a in range(3)]
    maxima = [max(v[a] for v in reference) for a in range(3)]
    cx, cy, cz = [(lo + hi) / 2 for lo, hi in zip(minima, maxima)]
    extent = max(maxima[1] - minima[1], math.hypot(maxima[0] - minima[0], maxima[2] - minima[2]))
    require(extent > 0, 'Baseline dimensions are degenerate')
    scale = 1.8 / extent
    out.mkdir(parents=True, exist_ok=False)
    cases = []
    for name, (position, uv, indices, atlas, cutoff, source_hash) in models.items():
        atlas_name = name + '.png'
        (out / atlas_name).write_bytes(atlas)
        for angle in (0, 60, 120):
            theta = math.radians(angle)
            cosine, sine = math.cos(theta), math.sin(theta)
            coords = [((x - cx) * cosine + (z - cz) * sine, y - cy) for x, y, z in position]
            vertex_name = f'{name}-{angle}.bin'
            projected = bytearray()
            for index in indices:
                x, y = coords[index]
                u, v = uv[index]
                projected.extend(struct.pack('<4f', x * scale, y * scale, u, v))
            (out / vertex_name).write_bytes(projected)
            cases.append({
                'name': name, 'azimuth': angle, 'vertices': vertex_name, 'atlas': atlas_name,
                'cutoff': cutoff, 'triangles': len(indices) // 3, 'sourceSHA256': source_hash,
                'atlasSHA256': hashlib.sha256(atlas).hexdigest(),
                'verticesSHA256': hashlib.sha256(projected).hexdigest(), 'cameraScale': scale,
                'clippedVertexCount': sum(abs(x * scale) > 1 or abs(y * scale) > 1 for x, y in coords),
            })
    (out / 'cases.json').write_text(json.dumps(cases, indent=2) + '\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline', type=Path, required=True)
    parser.add_argument('--candidate', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True, help='New, nonexistent output directory')
    args = parser.parse_args()
    try:
        prepare(args.baseline, args.candidate, args.out)
    except (ValueError, OSError, KeyError, IndexError, TypeError, struct.error) as error:
        parser.exit(1, f'Cannot prepare GLBs: {error}\n')


if __name__ == '__main__':
    main()
