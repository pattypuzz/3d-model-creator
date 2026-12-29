"""Exact-source visual basal fan morphology for the tested Siberian iris mesh.

The two early scenarios preserve each retained source fan shape and move its
inferred attached components as a rigid cohort toward a shared basal cluster.
Later stages retain the full source geometry. Cultivar identity, individual
plant age, flowering timing and anatomical attachments remain unverified.
"""
import collections
import hashlib
import math
from pathlib import Path

import bmesh
import bpy
from mathutils import Vector
from mathutils.kdtree import KDTree

from growth_component_profiles import file_hash
from growth_stages import (
    component_groups, ground_anchor, matches, meshes, reset_and_import,
    run_converter, snapshot, transform_stage,
)

PROFILE = 'siberian-iris'
SOURCE_HASH = '25f42918032947fd8c1a847daed6d1fd9a859dede65baab81c591b56c40668e9'
EARLY_PROFILES = {'atPlanting': (.18, .12, .03, 506), 'year1': (.60, .52, .22, 4050)}
SOURCE_EXPECTED_TRIANGLES = 7206
SOURCE_EXPECTED_FANS = 162


def profile_for_source(source, requested):
    if requested != PROFILE or file_hash(source) != SOURCE_HASH:
        raise RuntimeError('Siberian iris fan morphology requires the exact tested source asset.')
    return PROFILE


def deterministic(index):
    return int.from_bytes(hashlib.sha256(str(index).encode()).digest()[:8], 'big') / 2**64


def source_parts(obj, bm, anchor, height):
    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=1e-6)
    parts = []
    for index, group in enumerate(component_groups(bm)):
        faces = {face for vertex in group for face in vertex.link_faces}
        if not faces:
            continue
        points = [obj.matrix_world @ vertex.co for vertex in group]
        low = min(points, key=lambda point: point.z)
        high = max(points, key=lambda point: point.z)
        center = sum(points, Vector()) / len(points)
        if low.z <= anchor.z + .23 * height and high.z - low.z > .20 * height:
            label = 'leaf-fan'
        elif low.z > anchor.z + .20 * height:
            label = 'upper-reproductive-or-foliage'
        else:
            label = 'basal-other'
        parts.append({'id': index, 'verts': group, 'points': points,
                      'lo': low, 'center': center, 'label': label})
    return parts


def fan_index(fans):
    tree = KDTree(sum(len(part['points']) for part in fans))
    lookup = []
    for part in fans:
        for point in part['points']:
            tree.insert(point, len(lookup))
            lookup.append(part['id'])
    tree.balance()
    return tree, lookup


def nearest_fan(tree, lookup, part):
    samples = [part['lo'], part['center']] + part['points'][::max(1, len(part['points']) // 5)]
    _, index, distance = min((tree.find(point) for point in samples), key=lambda hit: hit[2])
    return lookup[index], distance


def radius(part, anchor, height):
    offset = part['lo'] - anchor
    return math.hypot(offset.x, offset.y) / height + .018 * deterministic(part['id'])


def select(parts, fans, key, anchor, height):
    fraction = EARLY_PROFILES[key][0]
    ranked = sorted(fans, key=lambda part: radius(part, anchor, height))
    selected = ranked[:max(2, round(fraction * len(ranked)))]
    selected_ids = {part['id'] for part in selected}
    tree, lookup = fan_index(fans)
    keep, drop = [], []
    for part in parts:
        if part['label'] == 'leaf-fan':
            parent, gap = part['id'], 0.
            retain = parent in selected_ids
        elif key == 'atPlanting':
            parent, gap = None, None
            retain = False
        else:
            parent, gap = nearest_fan(tree, lookup, part)
            retain = parent in selected_ids and gap < .13 * height
        part['attachment'], part['attachmentGapM'] = parent, gap
        (keep if retain else drop).append(part)
    return keep, drop, selected


def compact_fans(obj, keep, drop, selected, anchor, key):
    _, horizontal, vertical, _ = EARLY_PROFILES[key]
    original_bases, adjusted_bases, offsets = [], [], {}
    for fan in selected:
        base = fan['lo']
        relative = base - anchor
        target = anchor + Vector((relative.x * horizontal, relative.y * horizontal, relative.z * vertical))
        offsets[fan['id']] = target - base
        original_bases.append(base)
        adjusted_bases.append(target)
    # Preserve the tested scratch cohort lookup order for ties between source
    # attachment candidates.
    tree, lookup = fan_index([part for part in keep + drop if part['label'] == 'leaf-fan'])
    matrix = obj.matrix_world.copy()
    inverse = matrix.inverted()
    attachment_gaps = []
    for part in keep:
        if part['label'] == 'leaf-fan':
            parent = part['id']
        else:
            parent, distance = nearest_fan(tree, lookup, part)
            attachment_gaps.append(distance)
        if parent not in offsets:
            raise RuntimeError('Retained source component lacks its selected fan.')
        offset = offsets[parent]
        for vertex in part['verts']:
            vertex.co = inverse @ (matrix @ vertex.co + offset)

    def radial_span(points):
        return max(math.hypot(point.x - anchor.x, point.y - anchor.y) for point in points)

    def vertical_span(points):
        return max(point.z for point in points) - min(point.z for point in points)

    return {'rootHorizontalFraction': horizontal, 'rootVerticalFraction': vertical,
            'sourceBaseRadiusM': radial_span(original_bases),
            'candidateBaseRadiusPreResizeM': radial_span(adjusted_bases),
            'sourceBaseVerticalRangeM': vertical_span(original_bases),
            'candidateBaseVerticalRangePreResizeM': vertical_span(adjusted_bases),
            'attachedComponentCount': len(attachment_gaps),
            'maxInferredAttachmentGapM': max(attachment_gaps, default=0.),
            'method': 'Rigid source fan and inferred attached-component translation toward common basal cluster; no new organs'}


def generate_stage(source, growth, key, out, profile, include_usdz, include_preview):
    profile_for_source(source, profile)
    objects = reset_and_import(source)
    original = snapshot(objects)
    if len(objects) != 1 or len(objects[0].data.materials) != 1 or original['triangles'] != SOURCE_EXPECTED_TRIANGLES:
        raise RuntimeError('Unexpected tested Siberian iris source geometry layout.')
    obj = objects[0]
    if obj.data.users != 1:
        obj.data = obj.data.copy()
    if obj.data.shape_keys or obj.data.color_attributes:
        raise RuntimeError('Siberian iris fan morphology requires static atlas geometry.')
    anchor = ground_anchor(objects, original)
    milestone = growth[key]
    height = original['heightM']
    detail = {'kind': PROFILE, 'estimate': True,
              'organIdentity': 'Inferred basal fans and upper mesh components; anatomical attachments and cultivar identity unverified',
              'sourceFanCount': SOURCE_EXPECTED_FANS}
    if key in EARLY_PROFILES:
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        try:
            parts = source_parts(obj, bm, anchor, height)
            fans = [part for part in parts if part['label'] == 'leaf-fan']
            if len(fans) != SOURCE_EXPECTED_FANS:
                raise RuntimeError('Siberian iris source fan inventory did not match the tested source.')
            keep, drop, selected = select(parts, fans, key, anchor, height)
            detail.update(compact_fans(obj, keep, drop, selected, anchor, key))
            detail.update({'variant': 'vegetative-basal-cluster' if key == 'atPlanting' else 'illustrative-nursery-stock',
                           'retainedFanCount': len(selected), 'selectedFanIDs': sorted(part['id'] for part in selected),
                           'sourceComponents': dict(collections.Counter(part['label'] for part in parts)),
                           'retainedComponents': dict(collections.Counter(part['label'] for part in keep)),
                           'removedComponents': dict(collections.Counter(part['label'] for part in drop))})
            if drop:
                bmesh.ops.delete(bm, geom=[vertex for part in drop for vertex in part['verts']], context='VERTS')
            bm.to_mesh(obj.data)
            obj.data.update()
        finally:
            bm.free()
        expected_triangles = EARLY_PROFILES[key][3]
        flower_changes = ('Vegetative illustration; upper reproductive-or-foliage components omitted.' if key == 'atPlanting'
                          else 'Illustrative nursery-stock scenario; upper reproductive-or-foliage components follow retained fan attachments. Flower timing and cultivar are unverified.')
    else:
        expected_triangles = original['triangles']
        detail.update({'variant': 'full-source-geometry', 'retainedFanCount': SOURCE_EXPECTED_FANS,
                       'method': 'Retain complete original source geometry at catalog stage dimensions'})
        flower_changes = 'Full source morphology, including source flower appearance; actual season, age and cultivar unverified.'
    # The refined scenario already defines morphology; final fit is affine, so
    # the same transformation applies to each fan and its attached components.
    transformation = transform_stage(objects, milestone, milestone, anchor, original)
    for scene_object in list(bpy.context.scene.objects):
        if scene_object not in objects:
            bpy.data.objects.remove(scene_object, do_unlink=True)
    out = Path(out)
    glb = out / (key + '.glb')
    result = bpy.ops.export_scene.gltf(filepath=str(glb), export_format='GLB', export_texcoords=True,
                                      export_normals=True, export_extras=True)
    if 'FINISHED' not in result or not glb.is_file():
        raise RuntimeError('Siberian iris stage GLB export failed.')
    actual = snapshot(reset_and_import(glb))
    if not matches(actual, milestone) or actual['triangles'] != expected_triangles:
        raise RuntimeError('Siberian iris stage differs from tested topology or exact growth placement.')
    detail.update({'sourceSha256': file_hash(source), 'scriptSha256': file_hash(__file__),
                   'candidateSha256': file_hash(glb), 'candidateBytes': glb.stat().st_size,
                   'growthHelperSha256': file_hash(Path(__file__).with_name('growth_stages.py')),
                   'converterSha256': file_hash(Path(__file__).with_name('catalog_blender_glb2usdz.py'))})
    stage = {'key': key, 'target': milestone, 'source': original, 'actual': actual,
             'transformation': transformation, 'estimate': True,
             'foliage': {'eligibleFoliageComponents': SOURCE_EXPECTED_FANS,
                         'removedFoliageComponents': SOURCE_EXPECTED_FANS - detail['retainedFanCount'],
                         'method': detail['method']}, 'flowerChanges': flower_changes,
             'componentMorphology': detail, 'previewGenerated': False, 'usdzPlacementVerified': False}
    usd = out / (key + '.usdz') if include_usdz else None
    preview = out / (key + '.png') if include_preview else None
    if usd or preview:
        try:
            run_converter(glb, usd, preview)
        except Exception as error:
            stage['optionalExportError'] = str(error)
        stage['previewGenerated'] = bool(preview and preview.is_file())
        if usd and usd.is_file():
            detail['usdzSha256'] = file_hash(usd)
            detail['usdzBytes'] = usd.stat().st_size
            try:
                bpy.ops.wm.read_factory_settings(use_empty=True)
                bpy.ops.wm.usd_import(filepath=str(usd))
                bpy.context.view_layer.update()
                bounds = snapshot(meshes())
                stage['usdzBounds'] = bounds
                stage['usdzPlacementVerified'] = matches(bounds, milestone)
            except Exception as error:
                stage['usdzError'] = str(error)
        if stage['previewGenerated']:
            detail['previewSha256'] = file_hash(preview)
    return stage
