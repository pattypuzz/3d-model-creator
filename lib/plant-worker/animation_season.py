"""Illustrative exact-card canopy cycle with per-card flight variation.

Normalized cycle phase is a design preview, independent of region and dates.
Geometry is kept as morph targets so source UVs and indices remain intact.
"""
import hashlib
import json
import math
import random
import struct

from mathutils import Quaternion, Vector
from animation_geometry import Builder


def animate_season(obj, cards, frames, intensity):
    if obj.data.shape_keys is not None:
        raise RuntimeError('Source has authored shape keys; refusing to replace them.')
    obj.shape_key_add(name='Basis', from_mix=False)
    points = [vertex.co.copy() for vertex in obj.data.vertices]
    ground = min(point.z for point in points)
    height = max(point.z for point in points) - ground
    if height <= 0:
        raise RuntimeError('Canopy requires a positive local height.')

    # Spatially interleaved, repeatable groups keep target count finite while
    # flight angle, travel, folding, and participation vary for individual cards.
    cohort_count = 8
    cohorts = [[] for _ in range(cohort_count)]
    fallback = None
    for indices, anchor in cards:
        signature = repr(tuple(round(float(value), 6) for value in anchor))
        seed = int.from_bytes(hashlib.sha256(signature.encode()).digest()[:8], 'little')
        rng = random.Random(seed)
        if fallback is None:
            fallback = (indices, anchor, rng)
        if rng.random() > intensity:
            continue
        cohorts[rng.randrange(cohort_count)].append((indices, anchor, rng))

    if not any(cohorts) and fallback is not None:
        cohorts[0].append(fallback)
    for cohort, members in enumerate(cohorts):
        if not members:
            continue
        flight = obj.shape_key_add(name=f'leaf-flight-{cohort}', from_mix=False)
        exit_key = obj.shape_key_add(name=f'leaf-exit-{cohort}', from_mix=False)
        bud = obj.shape_key_add(name=f'leaf-bud-{cohort}', from_mix=False)
        for indices, anchor, rng in members:
            theta = rng.uniform(-math.pi, math.pi)
            direction = Vector((math.cos(theta), math.sin(theta), 0))
            distance = height * rng.uniform(.025, .105)
            available = max(0., anchor.z - ground)
            drop = min(available * .7, height * rng.uniform(.14, .38))
            midpoint = anchor + distance * direction - Vector((0, 0, drop))
            end = anchor + distance * rng.uniform(1.15, 1.7) * direction
            end.z = ground
            rotation = Quaternion(Vector((math.cos(theta), math.sin(theta), .3)),
                                  rng.uniform(-1.25, 1.25))
            for index in indices:
                flight.data[index].co = midpoint + rotation @ ((points[index] - anchor) * .88)
                # All triangles have zero area during the winter. No free
                # floating textured card or added ground-plane geometry remains.
                exit_key.data[index].co = end
                bud.data[index].co = anchor
        phase = cohort / max(1, cohort_count - 1)
        detach = .16 + .26 * phase
        mid = detach + .045 + .013 * (1 - phase)
        land = mid + .065 + .02 * phase
        spring = .73 + .1 * ((cohort * 5) % cohort_count) / (cohort_count - 1)

        def track(key, samples):
            for progress, value in samples:
                key.value = value
                key.keyframe_insert(data_path='value', frame=1 + frames * progress)

        # Piecewise interpolation between distinct morph states. The invisible
        # collapse moves back to its own attachment before spring unfolding.
        track(flight, ((0, 0), (detach, 0), (mid, 1), (land, 0), (1, 0)))
        track(exit_key, ((0, 0), (mid, 0), (land, 1), (.64, 1), (.69, 0), (1, 0)))
        track(bud, ((0, 0), (.64, 0), (.69, 1), (spring, 1),
                    (spring + .14 - .035 * phase, 0), (1, 0)))
    animation_data = obj.data.shape_keys.animation_data
    if not animation_data or not animation_data.action:
        raise RuntimeError('No selected card could be animated.')
    animation_data.action.name = 'Seasonal canopy'
    # Export samples preserve the explicitly complementary morph weights.
    action = animation_data.action
    fcurves = getattr(action, 'fcurves', None)
    if fcurves is None:
        for layer in action.layers:
            for strip in layer.strips:
                channelbag = strip.channelbag(animation_data.action_slot)
                if channelbag:
                    for fcurve in channelbag.fcurves:
                        for keyframe in fcurve.keyframe_points:
                            keyframe.interpolation = 'LINEAR'
    else:
        for fcurve in fcurves:
            for keyframe in fcurve.keyframe_points:
                keyframe.interpolation = 'LINEAR'
    return sum(len(members) for members in cohorts)


def add_animated_autumn(output, pointer=False):
    """Optional glTF KHR_animation_pointer leaf color over the same atlas.

    Default export stores a color curve in animation extras for the application.
    Enabling pointer adds optional interoperable material-animation channels.
    Viewers without support see the original material.
    """
    raw = output.read_bytes()
    size, kind = struct.unpack_from('<I4s', raw, 12)
    if kind != b'JSON':
        raise RuntimeError('Expected GLB JSON.')
    doc = json.loads(raw[20:20 + size])
    length, kind = struct.unpack_from('<I4s', raw, 20 + size)
    binary = raw[28 + size:]
    if kind != b'BIN\0' or length != len(binary):
        raise RuntimeError('Expected embedded GLB binary.')
    builder = Builder(doc, binary)
    animation, = doc['animations']
    duration = max(doc['accessors'][sampler['input']]['max'][0]
                   for sampler in animation['samplers'])
    phases = (0, .06, .17, .29, .48, .63, .70, .84, 1)
    factors = ((1, 1, 1, 1), (1, 1, 1, 1), (1, .75, .52, 1),
               (1, .52, .28, 1), (1, .55, .3, 1), (1, .55, .3, 1),
               (1, .92, .79, 1), (1, 1, 1, 1), (1, 1, 1, 1))
    time = builder.append([(p * duration,) for p in phases], 'SCALAR') if pointer else None
    preview_materials = []
    matches = 0
    for material_index, material in enumerate(doc.get('materials', [])):
        if not material.get('name', '').startswith('Illustrative autumn foliage'):
            continue
        pbr = material.setdefault('pbrMetallicRoughness', {})
        if 'baseColorTexture' not in pbr:
            raise RuntimeError('Leaf material must retain its source atlas.')
        original = pbr.setdefault('baseColorFactor', [1, 1, 1, 1])
        values = [tuple(v * f for v, f in zip(original, factor)) for factor in factors]
        preview_materials.append({'materialIndex': material_index, 'factors': values})
        matches += 1
        if not pointer:
            continue
        builder.binary.extend(b'\0' * (-len(builder.binary) % 4))
        offset = len(builder.binary)
        for value in values:
            builder.binary.extend(struct.pack('<4f', *value))
        view = len(doc['bufferViews'])
        doc['bufferViews'].append({'buffer': 0, 'byteOffset': offset,
                                  'byteLength': len(builder.binary) - offset})
        accessor = len(doc['accessors'])
        doc['accessors'].append({'bufferView': view, 'componentType': 5126,
                                'count': len(values), 'type': 'VEC4'})
        sampler = len(animation['samplers'])
        animation['samplers'].append({'input': time, 'output': accessor, 'interpolation': 'LINEAR'})
        material_pointer = f'/materials/{material_index}/pbrMetallicRoughness/baseColorFactor'
        animation['channels'].append({'sampler': sampler, 'target': {'path': 'pointer',
            'extensions': {'KHR_animation_pointer': {'pointer': material_pointer}}}})
    if not matches:
        raise RuntimeError('Export did not isolate the leaf material.')
    animation.setdefault('extras', {})['iscapeSeasonColor'] = {
        'timesSeconds': [p * duration for p in phases],
        'materials': preview_materials,
        'interpolation': 'LINEAR',
        'appearance': 'Illustrative source-atlas color multiplier',
    }
    if pointer:
        used = doc.setdefault('extensionsUsed', [])
        if 'KHR_animation_pointer' not in used:
            used.append('KHR_animation_pointer')
    output.write_bytes(builder.pack())
    return matches
