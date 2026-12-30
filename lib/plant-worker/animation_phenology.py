"""Opt-in, exact-source seasonal canopy and flowering morph clips.

The source atlas and source topology are retained. This is an illustrative
component-specific appearance cycle, with no claim about actual bloom dates,
seasonal color, individual growth rate or organ anatomy.
"""
import collections
import json
import math
import struct
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))

import bpy
from mathutils import Vector

from growth_component_profiles import SOURCE_HASHES, file_hash, get_atlas, sample_color
from growth_maple_profile import SOURCE_HASH as MAPLE_HASH, source_components
from growth_stages import reset_and_import, snapshot
from animation_season import animate_season, add_animated_autumn
from animation_flower_refined import animate_flowering


PROFILES = {
    'season': (MAPLE_HASH, 'japanese-laceleaf-maple'),
    'flower': (SOURCE_HASHES['hydrangea'], 'hydrangea'),
}


def leaf_cards(obj):
    mesh = obj.data
    uv_layer = mesh.uv_layers.active
    if uv_layer is None:
        raise RuntimeError('Maple source lacks its calibrated UV atlas.')
    cards = []
    for indices, faces in source_components(mesh):
        corners = [loop for face in faces for loop in mesh.loop_triangles[face].loops]
        if len(faces) != 2 or not all(uv_layer.data[i].uv.x > .48 for i in corners):
            continue
        base_vertices = {}
        for corner in sorted(corners, key=lambda i: uv_layer.data[i].uv.y):
            point = mesh.vertices[mesh.loops[corner].vertex_index].co.copy()
            base_vertices.setdefault(tuple(round(float(v), 6) for v in point), point)
        edge = list(base_vertices.values())[:2]
        if len(edge) != 2:
            raise RuntimeError('Maple leaf card lacks its distinct source attachment edge.')
        cards.append((indices, sum(edge, Vector()) / 2))
    return cards


def flower_cards(obj):
    # Existing exact-source hydrangea atlas and per-component color test.
    mesh = obj.data
    uv_layer = mesh.uv_layers.active
    if uv_layer is None or len(mesh.materials) != 1:
        raise RuntimeError('Hydrangea source lacks its calibrated diffuse atlas.')
    width, height, pixels = get_atlas(mesh.materials[0])
    cards = []
    for indices, faces in source_components(mesh):
        if not faces or len(faces) > 8:
            continue
        counts = collections.Counter()
        for face in faces:
            a, b, c = [uv_layer.data[i].uv for i in mesh.loop_triangles[face].loops]
            for i, j in ((2, 2), (2, 5), (5, 2), (3, 3)):
                uv = (a * i + b * j + c * (10 - i - j)) / 10
                x = int(uv.x % 1 * width)
                y = int(uv.y % 1 * height)
                index = (y * width + x) * 4
                color = sample_color(*pixels[index:index + 4])
                if color:
                    counts[color] += 1
        if counts['white'] / max(1, sum(counts.values())) > .55:
            center = sum((mesh.vertices[i].co for i in indices), Vector()) / len(indices)
            cards.append((indices, center))
    return cards


def animate(obj, cards, mode, frames, intensity):
    if obj.data.shape_keys is not None:
        raise RuntimeError('Source has authored shape keys; refusing to replace them.')
    obj.shape_key_add(name='Basis', from_mix=False)
    # Separate cohorts produce a staggered transition between source and reduced
    # states while independent foliage stays attached to its original base.
    for cohort in range(4):
        selected = [card for index, card in enumerate(cards) if index % 4 == cohort]
        if not selected:
            continue
        key = obj.shape_key_add(name=f'{mode}-{cohort + 1}', from_mix=False)
        for indices, anchor in selected:
            for index in indices:
                key.data[index].co = anchor.lerp(obj.data.vertices[index].co, 1 - intensity)
        shift = cohort * .035
        if mode == 'season':
            samples = ((0, 0), (.18 + shift, 0), (.42 + shift, 1),
                       (.59 + shift, 1), (.86 + shift, 0), (1, 0))
        else:
            samples = ((0, 1), (.08 + shift, 1), (.34 + shift, 0),
                       (.54 + shift, 0), (.84 + shift, 1), (1, 1))
        for progress, value in samples:
            key.value = value
            key.keyframe_insert(data_path='value', frame=1 + frames * progress)
    animation_data = obj.data.shape_keys.animation_data
    if animation_data and animation_data.action:
        animation_data.action.name = 'Seasonal canopy' if mode == 'season' else 'Flowering cycle'


def separate_autumn_material(obj, cards):
    """Assign a copy only to the exact-source independent foliage triangles."""
    foliage = {index for indices, _ in cards for index in indices}
    if len(obj.data.materials) != 1:
        raise RuntimeError('Seasonal color requires the calibrated maple atlas material.')
    material = obj.data.materials[0].copy()
    material.name = 'Illustrative autumn foliage'
    obj.data.materials.append(material)
    polygons = [polygon for polygon in obj.data.polygons if all(i in foliage for i in polygon.vertices)]
    if len(polygons) != 2 * len(cards):
        raise RuntimeError('Cannot isolate autumn foliage from structural triangles.')
    for polygon in polygons:
        polygon.material_index = 1


def tint_exported_autumn(output):
    # Set the copied material's glTF PBR multiplier directly to retain the
    # original atlas texture. The copied material is exclusively leaf cards.
    data = output.read_bytes()
    length = struct.unpack_from('<I', data, 12)[0]
    document = json.loads(data[20:20 + length])
    matches = [material for material in document.get('materials', [])
               if material.get('name', '').startswith('Illustrative autumn foliage')]
    if not matches:
        raise RuntimeError('Export did not preserve the independently assigned foliage material.')
    for material in matches:
        pbr = material.setdefault('pbrMetallicRoughness', {})
        if 'baseColorTexture' not in pbr:
            raise RuntimeError('Autumn material lost its source atlas texture.')
        original = pbr.get('baseColorFactor', [1, 1, 1, 1])
        pbr['baseColorFactor'] = [value * factor for value, factor in zip(original, (1, .52, .28, 1))]
    encoded = json.dumps(document, ensure_ascii=False, separators=(',', ':')).encode()
    encoded += b' ' * (-len(encoded) % 4)
    binary = data[20 + length:]
    header = struct.pack('<4sIIII', b'glTF', 2, len(encoded) + len(binary) + 20, len(encoded), 0x4E4F534A)
    output.write_bytes(header + encoded + binary)


def verify_export(output):
    data = output.read_bytes()
    magic, version, size, json_length, json_type = struct.unpack_from('<4sIIII', data)
    if magic != b'glTF' or version != 2 or size != len(data) or json_type != 0x4E4F534A:
        raise RuntimeError('Animated candidate did not export as a complete GLB.')
    document = json.loads(data[20:20 + json_length])
    channels = [channel for animation in document.get('animations', [])
                for channel in animation.get('channels', [])]
    if not any(channel['target']['path'] == 'weights' for channel in channels) or any(channel['target']['path'] not in ('weights','pointer') for channel in channels):
        raise RuntimeError('Animated GLB lacks its expected morph-weight track.')
    targets = [target for mesh in document.get('meshes', []) for primitive in mesh['primitives']
               for target in primitive.get('targets', [])]
    if not targets or any('POSITION' not in target for target in targets):
        raise RuntimeError('Animated GLB lacks geometry morph targets.')
    return len(channels), len(targets)


def run(source, config_path, output, receipt):
    if len({path.resolve() for path in (source, config_path, output, receipt)}) != 4:
        raise ValueError('Input asset, config, output and receipt paths must be distinct.')
    if output.exists() or receipt.exists():
        raise ValueError('Cannot overwrite an existing animation candidate or receipt.')
    config = json.loads(config_path.read_text())
    mode = config.get('mode')
    if mode not in PROFILES:
        raise ValueError('Mode must be season or flower.')
    duration = float(config.get('duration', 6))
    intensity = float(config.get('intensity', 1))
    if not math.isfinite(duration) or not 1 <= duration <= 60 or not math.isfinite(intensity) or not 0 < intensity <= 1:
        raise ValueError('Duration must be 1–60 seconds and intensity must be in (0, 1].')
    autumn = config.get('autumnColor', False)
    if not isinstance(autumn, bool) or (autumn and mode != 'season'):
        raise ValueError('autumnColor is a boolean seasonal appearance option.')
    digest = file_hash(source)
    expected, profile = PROFILES[mode]
    if digest != expected:
        raise RuntimeError(f'{mode.title()} animation requires the exact calibrated {profile} source GLB.')
    objects = reset_and_import(source)
    before = snapshot(objects)
    cards = [(obj, leaf_cards(obj) if mode == 'season' else flower_cards(obj)) for obj in objects]
    count = sum(len(groups) for _, groups in cards)
    if (mode == 'season' and count != 2784) or (mode == 'flower' and count < 4):
        raise RuntimeError('Expected recognizable independent botanical components.')
    scene = bpy.context.scene
    scene.render.fps = 24
    frames = round(duration * scene.render.fps)
    scene.frame_start, scene.frame_end = 1, frames + 1
    animated_count = 0
    flower_details = []
    for obj, groups in cards:
        if groups:
            if mode == 'season':
                if autumn:
                    separate_autumn_material(obj, groups)
                animated_count += animate_season(obj, groups, frames, intensity)
            else:
                flower_details.append(animate_flowering(obj, groups, frames, intensity))
                animated_count += len(groups)
    scene.frame_set(1)
    result = bpy.ops.export_scene.gltf(filepath=str(output), export_format='GLB',
        export_texcoords=True, export_normals=True, export_animations=True,
        export_animation_mode='SCENE', export_morph=True, export_morph_normal=False,
        export_frame_range=True, export_force_sampling=True)
    if 'FINISHED' not in result or not output.is_file():
        raise RuntimeError('Could not export the animated GLB.')
    if autumn:
        add_animated_autumn(output, pointer=True)
    channels, targets = verify_export(output)
    if file_hash(source) != digest:
        raise RuntimeError('Source asset changed during export.')
    receipt.write_text(json.dumps({
        'mode': mode, 'profile': profile, 'sourceSha256': digest,
        'outputSha256': file_hash(output), 'duration': frames / 24,
        'intensity': intensity, 'animatedComponents': animated_count,
        'sourceComponentCount': count,
        'flowering': flower_details if flower_details else None,
        'autumnColor': autumn, 'autumnColorAnimated': autumn,
        'autumnColorScope': 'GLB animation pointer and Creator preview; native export receives separate optical verification' if autumn else None,
        'sourceGeometry': before, 'geometry': snapshot(objects), 'animationType': 'glTF morph weights',
        'verified': True, 'animationChannels': channels, 'morphTargets': targets,
        'description': ('Staggered falling leaf paths and regrowth at original attachments.' if mode == 'season'
                        else 'Curved individual sepals reconstructed at source floret positions, with staggered bud development and unfolding.'),
        'limitations': 'Illustrative motion and source-atlas color curve. No measured phenology, cultivar asset identity, individual organ dimensions or on-device native color-track parity verified.',
    }, indent=2) + '\n')


if __name__ == '__main__':
    run(*(Path(arg) for arg in sys.argv[sys.argv.index('--') + 1:]))
