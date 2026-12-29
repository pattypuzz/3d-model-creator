"""Opt-in, exact-source visual morphology estimates for four benchmarked assets.

Components are inferred from source topology and atlas colors. They are not
measured botanical organs, validated calendar ages, or flowering predictions.
"""
import array
import collections
import hashlib
import math
from pathlib import Path

import bmesh
import bpy
from mathutils import Vector
from mathutils.kdtree import KDTree

from growth_stages import (
    component_groups, ground_anchor, matches, meshes, reset_and_import,
    run_converter, snapshot, transform_stage,
)


# Profile applicability tracks exact tested GLB bytes, never names or taxonomy.
SOURCE_HASHES = {
    'hydrangea': '2effb24490d6768234e9dd64a7a6f96d789dcaf4ab4148b6e202111d2fa4f06d',
    'lavender': 'e2fe6ef12236abe4d4f671cfba0c5c7746195b6b87c3c78e86c921faf58c40df',
    'pineapple-sage': '8477f3745eace09c009808ccede876bff34848c17b4654506751048ba9590c3e',
    'silver-bush-lupine': '8755dfdec8986bb3bd6365c2ed637c05a43b87a9bc7972154c0e4202f0e0ff6c',
}
STAGES = ('atPlanting', 'year1', 'year3', 'year5', 'year10', 'year20', 'mature')
# Stem and inferred bloom-group retention fractions are visual design assumptions.
PROFILES = {
    'hydrangea': ((.30, .10), (.48, .35), (.78, .75), (.94, .95), (1, 1), (1, 1), (1, 1)),
    'lavender': ((.20, .015), (.42, .20), (.76, .72), (1, 1), (1, 1), (1, 1), (1, 1)),
    'pineapple-sage': ((.25, .10), (.60, .50), (.85, .80), (.96, .96), (1, 1), (1, 1), (1, 1)),
    'silver-bush-lupine': ((.25, .10), (.48, .42), (.78, .75), (.94, .95), (1, 1), (1, 1), (1, 1)),
}
BRANCHED = {'hydrangea', 'pineapple-sage', 'silver-bush-lupine'}
ATTACHMENT_LIMIT = .045
LOW_ROOT_LIMIT = .15
BRANCH_PARENT_LIMIT = .12


def file_hash(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def profile_for_source(source, requested='auto'):
    """Return an applicable profile, or None for an unrecognized auto source."""
    if requested in (None, 'none'):
        return None
    source_hash = file_hash(source)
    if requested == 'auto':
        return next((key for key, expected in SOURCE_HASHES.items() if source_hash == expected), None)
    if requested not in SOURCE_HASHES or source_hash != SOURCE_HASHES[requested]:
        raise RuntimeError('The component morphology profile requires its exact tested source asset.')
    return requested


def get_atlas(material):
    shader = next(node for node in material.node_tree.nodes if node.type == 'BSDF_PRINCIPLED')
    node = shader.inputs['Base Color'].links[0].from_node
    if node.type != 'TEX_IMAGE':
        node = next(node for node in material.node_tree.nodes
                    if node.type == 'TEX_IMAGE' and node.image
                    and ('diffuse' in node.image.name.lower() or '_co' in node.image.name.lower()))
    image = node.image.copy()
    try:
        if max(image.size) > 1024:
            width, height = image.size
            scale = 1024 / max(width, height)
            image.scale(max(1, round(width * scale)), max(1, round(height * scale)))
        width, height = image.size
        pixels = array.array('f', [0]) * len(image.pixels)
        image.pixels.foreach_get(pixels)
        return width, height, pixels
    finally:
        bpy.data.images.remove(image)


def sample_color(r, g, b, alpha):
    if alpha < .3:
        return None
    if r > 1.35 * g and r > 1.35 * b:
        return 'red'
    if b > 1.15 * g and r > 1.05 * g:
        return 'purple'
    if min(r, g, b) > .21 and max(r, g, b) < 1.35 * min(r, g, b):
        return 'white'
    if g > 1.05 * r and g > 1.1 * b:
        return 'green'
    return 'other'


def discover_parts(obj, bm, kind, height):
    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=1e-6)
    width, image_height, pixels = get_atlas(obj.data.materials[0])
    uv_layer = bm.loops.layers.uv.active
    bloom_color = {'hydrangea': 'white', 'pineapple-sage': 'red'}.get(kind, 'purple')
    parts = []
    for index, group in enumerate(component_groups(bm)):
        points = [obj.matrix_world @ vertex.co for vertex in group]
        faces = {face for vertex in group for face in vertex.link_faces}
        if not faces:
            continue
        center = sum(points, Vector()) / len(points)
        low = min(points, key=lambda point: point.z)
        high = max(points, key=lambda point: point.z)
        counts = collections.Counter()
        for face in faces:
            if len(face.loops) != 3:
                continue
            a, b, c = [loop[uv_layer].uv for loop in face.loops]
            for i, j in ((2, 2), (2, 5), (5, 2), (3, 3)):
                uv = (a * i + b * j + c * (10 - i - j)) / 10
                x = int(uv.x % 1 * width)
                y = int(uv.y % 1 * image_height)
                color = sample_color(*pixels[(y * width + x) * 4:(y * width + x) * 4 + 4])
                if color:
                    counts[color] += 1
        strength = counts[bloom_color] / max(1, sum(counts.values()))
        if len(faces) <= 8 and strength > .55:
            label = 'flower'
        elif len(faces) > 8 and (kind in BRANCHED or high.z - low.z > .15 * height):
            label = 'stem'
        elif len(faces) <= 8:
            label = 'foliage'
        else:
            label = 'other'
        parts.append({'index': index, 'verts': group, 'points': points,
                      'center': center, 'lo': low, 'label': label})
    return parts


def assign_attachments(parts, kind, height):
    stems = [part for part in parts if part['label'] == 'stem']
    if not stems:
        raise RuntimeError('No source stem components identified for morphology profile.')
    parents = {}
    if kind in BRANCHED:
        for stem in sorted(stems, key=lambda part: part['lo'].z):
            lower = [candidate for candidate in stems
                     if candidate['lo'].z < stem['lo'].z - .012 * height]
            nearest = min(((min((point - stem['lo']).length for point in candidate['points']),
                            candidate['index']) for candidate in lower), default=None)
            if nearest and nearest[0] < BRANCH_PARENT_LIMIT * height:
                parents[stem['index']] = nearest[1]

    def root_of(index):
        while index in parents:
            index = parents[index]
        return index

    # Measure actual nearest geometry points instead of the centroid of a card.
    tree = KDTree(sum(len(stem['points']) for stem in stems))
    lookup = []
    for stem in stems:
        for point in stem['points']:
            tree.insert(point, len(lookup))
            lookup.append(stem['index'])
    tree.balance()
    for part in parts:
        if part['label'] == 'stem':
            part['attachment'] = part['index']
            part['distance'] = 0.
        else:
            _, index, distance = min((tree.find(point) for point in part['points']),
                                     key=lambda hit: (hit[2], hit[1]))
            part['attachment'] = lookup[index]
            part['distance'] = distance
        part['root'] = root_of(part['attachment'])
    return stems, parents


def rank_key(part, anchor, height):
    delta = part['center'] - anchor
    radius = math.hypot(delta.x, delta.y) / height
    angle = math.atan2(delta.y, delta.x)
    return radius + .08 * math.sin(3 * angle + 1.1) + .025 * (part['index'] % 7)


def choose_stems(stems, parents, kind, anchor, height, fraction):
    roots = [stem for stem in stems if stem['index'] not in parents]
    basal = {stem['index'] for stem in roots if stem['lo'].z - anchor.z < LOW_ROOT_LIMIT * height}
    if fraction == 1:
        return {stem['index'] for stem in stems}, len(roots)
    if not basal:
        raise RuntimeError('No inferred stem roots are sufficiently close to source planting base.')
    eligible = [stem for stem in stems if stem['root'] in basal]
    ranked = sorted(eligible, key=lambda part: rank_key(part, anchor, height))
    chosen = {stem['index'] for stem in ranked[:max(1, round(fraction * len(ranked)))]}
    if kind in BRANCHED:
        chosen |= basal
        for stem in list(chosen):
            while stem in parents:
                stem = parents[stem]
                chosen.add(stem)
    return chosen, len(roots)


def select_parts(parts, stems, parents, kind, key, anchor, height):
    fraction, bloom_fraction = PROFILES[kind][STAGES.index(key)]
    variant = 'stage-profile'
    if kind == 'hydrangea' and key == 'atPlanting':
        bloom_fraction = 0.
        variant = 'pre-flowering'
    elif kind == 'lavender' and key in ('atPlanting', 'year1'):
        variant = 'connected-juvenile'

    chosen, root_count = choose_stems(stems, parents, kind, anchor, height, fraction)
    stem_by_id = {stem['index']: stem for stem in stems}
    flowering = collections.defaultdict(list)
    for part in parts:
        if part['label'] == 'flower':
            flowering[part['attachment']].append(part)

    # Dense end stages retain exact source components, including high/ambiguous geometry.
    pruned = fraction != 1 or bloom_fraction != 1
    eligible = [part for part in parts
                if part['attachment'] in chosen
                and (not pruned or part['distance'] <= ATTACHMENT_LIMIT * height)]
    bloom_groups = collections.Counter(part['attachment'] for part in eligible
                                       if part['label'] == 'flower')
    ordered = sorted(bloom_groups, key=lambda index: (
        -bloom_groups[index], rank_key(stem_by_id[index], anchor, height)))
    keep_bloom = set(ordered[:round(len(ordered) * bloom_fraction)])
    keep = []
    discard = []
    for part in parts:
        selected = part['attachment'] in chosen and (
            not pruned or part['distance'] <= ATTACHMENT_LIMIT * height)
        if part['label'] == 'flower':
            selected = selected and part['attachment'] in keep_bloom
        (keep if selected else discard).append(part)
    return keep, discard, stem_by_id, keep_bloom, {
        'kind': kind, 'variant': variant, 'stemFraction': fraction,
        'bloomGroupFraction': bloom_fraction, 'sourceStemSegments': len(stems),
        'sourceRootGroups': root_count, 'retainedStemSegments': len(chosen),
        'sourceInferredFlowerGroups': len(flowering),
        'retainedInferredFlowerGroups': len(keep_bloom),
        'attachmentLimitSourceHeightFraction': ATTACHMENT_LIMIT,
        'branchParentLimitSourceHeightFraction': BRANCH_PARENT_LIMIT,
        'rootLimitSourceHeightFraction': LOW_ROOT_LIMIT,
        'estimate': True, 'organIdentity': 'Inferred source component groups, not verified botanical organs',
    }


def compact_lavender(obj, keep, stems, bloom, key, anchor, height):
    inverse = obj.matrix_world.inverted()
    matrix = obj.matrix_world.copy()
    for part in keep:
        stem = stems[part['attachment']]
        base = stem['lo'].z
        shift = max(0., base - anchor.z - .012 * height)
        if part['attachment'] in bloom:
            factor = .76 if key == 'atPlanting' else .87
        else:
            factor = .58 if key == 'atPlanting' else .78
        for vertex in part['verts']:
            point = matrix @ vertex.co
            point.z = base + (point.z - base) * factor - shift
            vertex.co = inverse @ point


def generate_stage(source, growth, key, out, profile, include_usdz, include_preview):
    """Produce fresh stage files and the standard growth worker receipt shape."""
    kind = profile_for_source(source, profile)
    if not kind:
        raise RuntimeError('No exact-source morphology profile selected.')
    out = Path(out)
    objects = reset_and_import(source)
    if len(objects) != 1 or len(objects[0].data.materials) != 1:
        raise RuntimeError('Unexpected source geometry layout for exact-source morphology.')
    obj = objects[0]
    original = snapshot(objects)
    anchor = ground_anchor(objects, original)
    height = original['heightM']
    if obj.data.users != 1:
        obj.data = obj.data.copy()
    if obj.data.shape_keys or obj.data.color_attributes:
        raise RuntimeError('Source morphology profile requires static atlas geometry.')
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    try:
        parts = discover_parts(obj, bm, kind, height)
        stems, parents = assign_attachments(parts, kind, height)
        keep, discard, stem_map, retained_bloom, detail = select_parts(
            parts, stems, parents, kind, key, anchor, height)
        compact = detail['variant'] == 'connected-juvenile'
        for label, subset in (('sourceComponents', parts), ('retainedComponents', keep),
                              ('removedComponents', discard)):
            detail[label] = dict(collections.Counter(part['label'] for part in subset))
        if compact:
            compact_lavender(obj, keep, stem_map, retained_bloom, key, anchor, height)
        if discard:
            bmesh.ops.delete(bm, geom=[vertex for part in discard for vertex in part['verts']],
                             context='VERTS')
        if discard or compact:
            bm.to_mesh(obj.data)
            obj.data.update()
    finally:
        bm.free()
    milestone = growth[key]
    transformation = transform_stage(objects, milestone, growth['mature'], anchor, original)
    for scene_object in list(bpy.context.scene.objects):
        if scene_object not in objects:
            bpy.data.objects.remove(scene_object, do_unlink=True)
    glb = out / (key + '.glb')
    exported = bpy.ops.export_scene.gltf(filepath=str(glb), export_format='GLB',
                                        export_texcoords=True, export_normals=True, export_extras=True)
    if 'FINISHED' not in exported or not glb.is_file():
        raise RuntimeError('Failed to export morphology growth stage ' + key)
    actual = snapshot(reset_and_import(glb))
    if not matches(actual, milestone):
        raise RuntimeError('Roundtrip morphology stage dimensions or grounding differ from target.')
    if actual['triangles'] > original['triangles']:
        raise RuntimeError('Morphology stage exceeded original triangle budget.')
    detail['sourceSha256'] = file_hash(source)
    detail['scriptSha256'] = file_hash(__file__)
    detail['candidateSha256'] = file_hash(glb)
    detail['candidateBytes'] = glb.stat().st_size
    flower_changes = (
        'Pre-flowering visual scenario; all inferred bloom groups omitted. Plant age and season are unverified.'
        if detail['variant'] == 'pre-flowering'
        else 'Inferred bloom components retained by an illustrative fraction. Age, bloom season and abundance are unverified.')
    stage = {'key': key, 'target': milestone, 'source': original, 'actual': actual,
             'transformation': transformation, 'estimate': True,
             'foliage': {'eligibleFoliageComponents': detail['sourceComponents'].get('foliage', 0),
                         'removedFoliageComponents': detail['removedComponents'].get('foliage', 0),
                         'method': 'Experimental exact-source inferred stem and foliage profile'},
             'flowerChanges': flower_changes, 'componentMorphology': detail}
    usd = out / (key + '.usdz') if include_usdz else None
    preview = out / (key + '.png') if include_preview else None
    if usd or preview:
        try:
            run_converter(glb, usd, preview)
        except Exception as error:
            stage['optionalExportError'] = str(error)
        stage['previewGenerated'] = bool(preview and preview.is_file())
        if usd and usd.is_file():
            try:
                bpy.ops.wm.read_factory_settings(use_empty=True)
                bpy.ops.wm.usd_import(filepath=str(usd))
                bpy.context.view_layer.update()
                bounds = snapshot(meshes())
                stage['usdzBounds'] = bounds
                stage['usdzPlacementVerified'] = matches(bounds, milestone)
                detail['usdzSha256'] = file_hash(usd)
            except Exception as error:
                stage['usdzError'] = str(error)
        if stage['previewGenerated']:
            detail['previewSha256'] = file_hash(preview)
    return stage
