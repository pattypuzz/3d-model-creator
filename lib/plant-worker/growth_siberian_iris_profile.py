"""Exact-source visual basal fan morphology for the tested Siberian iris mesh.

The two early vegetative illustrations preserve each retained source leaf
shape and ground its base in a shared basal cluster. Upper source groups with
unproven anatomical attachments are excluded from these illustrations.
Later stages retain the full source triangle inventory and ground the exact
atlas-identified leaf blades; original rooted stalks and upper flower groups
stay in their original relative positions. Cultivar identity, individual plant
age, flowering timing and anatomical attachments remain unverified.
"""
import collections
import hashlib
import math
from pathlib import Path

import bmesh
import bpy
from mathutils import Vector

from growth_component_profiles import file_hash
from growth_maple_profile import source_components, world_triangles
from triangle_roundtrip import match_triangles
from growth_stages import (
    component_groups, ground_anchor, matches, meshes, reset_and_import,
    run_converter, snapshot, transform_stage,
)

PROFILE = 'siberian-iris'
SOURCE_HASH = '25f42918032947fd8c1a847daed6d1fd9a859dede65baab81c591b56c40668e9'
EARLY_PROFILES = {'atPlanting': (.18, .12), 'year1': (.60, .52)}
SOURCE_EXPECTED_TRIANGLES = 7206
SOURCE_EXPECTED_FANS = 162
SOURCE_EXPECTED_LEAF_BLADES = 143
SOURCE_EXPECTED_BASE_STALKS = 19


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
                      'lo': low, 'center': center, 'label': label,
                      'triangles': sum(len(face.verts) - 2 for face in faces)})
    return parts


def radius(part, anchor, height):
    offset = part['lo'] - anchor
    return math.hypot(offset.x, offset.y) / height + .018 * deterministic(part['id'])


def select(parts, fans, key, anchor, height):
    fraction = EARLY_PROFILES[key][0]
    ranked = sorted(fans, key=lambda part: radius(part, anchor, height))
    selected = ranked[:max(2, round(fraction * len(ranked)))]
    selected_ids = {part['id'] for part in selected}
    keep = [part for part in parts if part['id'] in selected_ids]
    drop = [part for part in parts if part['id'] not in selected_ids]
    return keep, drop, selected


def compact_fans(obj, selected, anchor, key):
    _, horizontal = EARLY_PROFILES[key]
    original_bases, adjusted_bases, offsets = [], [], {}
    for fan in selected:
        base = fan['lo']
        relative = base - anchor
        target = anchor + Vector((relative.x * horizontal, relative.y * horizontal, 0.))
        offsets[fan['id']] = target - base
        original_bases.append(base)
        adjusted_bases.append(target)
    matrix = obj.matrix_world.copy()
    inverse = matrix.inverted()
    base_errors = []
    for part in selected:
        offset = offsets[part['id']]
        for vertex in part['verts']:
            vertex.co = inverse @ (matrix @ vertex.co + offset)
        base_errors.append(abs(min((matrix @ vertex.co).z for vertex in part['verts']) - anchor.z))
    if max(base_errors, default=0.) > 1e-6:
        raise RuntimeError('Siberian iris retained leaf base does not reach the common ground plane.')

    def radial_span(points):
        return max(math.hypot(point.x - anchor.x, point.y - anchor.y) for point in points)

    def vertical_span(points):
        return max(point.z for point in points) - min(point.z for point in points)

    return {'rootHorizontalFraction': horizontal, 'rootVerticalFraction': 0.,
            'sourceBaseRadiusM': radial_span(original_bases),
            'candidateBaseRadiusPreResizeM': radial_span(adjusted_bases),
            'sourceBaseVerticalRangeM': vertical_span(original_bases),
            'candidateBaseVerticalRangePreResizeM': vertical_span(adjusted_bases),
            'groundedFanCount': len(selected), 'maxFanBaseGapPreResizeM': max(base_errors, default=0.),
            'attachedComponentCount': 0,
            'method': 'Whole source leaf groups translated to a shared basal cluster and ground plane; unproven upper attachments omitted; no new organs'}


def ground_full_leaf_blades(obj, anchor, height):
    """Ground whole atlas-identified leaf blades without moving flowering stalks.

    The exact source UV inventory has 143 independent green leaf cards with
    some tips above ground, 19 already grounded stem-strip stalks, and 228
    upper components. Only leaf cards translate; the intact reproductive
    arrangement and original stalk-to-upper placement remain untouched.
    """
    mesh = obj.data
    matrix = obj.matrix_world.copy()
    inverse = matrix.inverted()
    uv_layer = mesh.uv_layers.active
    if uv_layer is None:
        raise RuntimeError('Siberian iris source atlas UVs are missing.')
    leaves, stalks, upper = [], [], []
    for indices, faces in source_components(mesh):
        points = [matrix @ mesh.vertices[index].co for index in indices]
        low, high = min(point.z for point in points), max(point.z for point in points)
        if low <= anchor.z + .23 * height and high - low > .20 * height:
            corners = [loop for face in faces for loop in mesh.loop_triangles[face].loops]
            us = [uv_layer.data[loop].uv.x for loop in corners]
            if .42 <= min(us) and max(us) <= .54:
                leaves.append((indices, low))
            elif 0. <= min(us) and max(us) <= .13:
                stalks.append((indices, low))
            else:
                raise RuntimeError('Siberian iris basal group does not match the exact calibrated atlas.')
        else:
            upper.append(indices)
    if (len(leaves),len(stalks),len(upper)) != (SOURCE_EXPECTED_LEAF_BLADES,SOURCE_EXPECTED_BASE_STALKS,228):
        raise RuntimeError('Siberian iris full-source atlas and basal inventory mismatch.')
    max_root_stalk_gap = max(abs(low-anchor.z) for _,low in stalks)
    if max_root_stalk_gap > 5e-6:
        raise RuntimeError('Source flowering stalks are not grounded; their upper assembly cannot be translated safely.')
    max_correction = 0.
    for indices, low in leaves:
        offset = anchor.z - low
        max_correction = max(max_correction, abs(offset))
        for index in indices:
            point = matrix @ mesh.vertices[index].co
            point.z += offset
            mesh.vertices[index].co = inverse @ point
    mesh.update()
    bases = [indices for indices,_ in leaves+stalks]
    max_base_gap = max(abs(min((matrix @ mesh.vertices[index].co).z for index in indices)-anchor.z) for indices in bases)
    if max_base_gap > 5e-6:
        raise RuntimeError('Siberian iris full-stage basal geometry did not reach the shared ground plane.')
    return ({'variant':'grounded-source-clump','retainedFanCount':len(bases),
             'groundedFanCount':len(bases),'groundedIndependentLeafBlades':len(leaves),
             'originalGroundedFlowerStalks':len(stalks),'originalUpperGroupsUnmoved':len(upper),
             'maxLeafVerticalCorrectionSourceM':max_correction,
             'maxFanBaseGapPreResizeM':max_base_gap,
             'sourceAttachmentStatus':'Rooted original stalks and upper relative positions preserved; exact flower anatomy remains unverified.',
             'method':'Translate whole independent source atlas leaf cards to the common ground plane; preserve original stalk and upper geometry'},bases)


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
    grounded_bases = None
    if key in EARLY_PROFILES:
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        try:
            parts = source_parts(obj, bm, anchor, height)
            fans = [part for part in parts if part['label'] == 'leaf-fan']
            if len(fans) != SOURCE_EXPECTED_FANS:
                raise RuntimeError('Siberian iris source fan inventory did not match the tested source.')
            keep, drop, selected = select(parts, fans, key, anchor, height)
            detail.update(compact_fans(obj, selected, anchor, key))
            detail.update({'variant': 'vegetative-basal-cluster',
                           'retainedFanCount': len(selected), 'selectedFanIDs': sorted(part['id'] for part in selected),
                           'sourceComponents': dict(collections.Counter(part['label'] for part in parts)),
                           'retainedComponents': dict(collections.Counter(part['label'] for part in keep)),
                           'removedComponents': dict(collections.Counter(part['label'] for part in drop))})
            expected_triangles = sum(part['triangles'] for part in keep)
            if drop:
                bmesh.ops.delete(bm, geom=[vertex for part in drop for vertex in part['verts']], context='VERTS')
            bm.to_mesh(obj.data)
            obj.data.update()
        finally:
            bm.free()
        flower_changes = 'Vegetative illustration with unproven upper reproductive-or-foliage attachments omitted. Actual flowering depends on season and establishment; this is not a no-bloom prediction for the stage year.'
    else:
        expected_triangles = original['triangles']
        grounded_detail, grounded_bases = ground_full_leaf_blades(obj, anchor, height)
        detail.update(grounded_detail)
        detail['visualHold'] = 'Independent reviewers disagreed on mature basal appearance despite measured grounding; hold for visual resolution.'
        flower_changes = 'Full source morphology, including source flower appearance; actual season, age and cultivar unverified.'
    # The refined scenario already defines morphology; final fit is affine, so
    # the same transformation applies to each fan and its attached components.
    transformation = transform_stage(objects, milestone, milestone, anchor, original)
    if key in EARLY_PROFILES and detail['maxFanBaseGapPreResizeM'] * transformation['heightScale'] > 2e-6:
        raise RuntimeError('Siberian iris final resized leaf base is outside the ground tolerance.')
    if grounded_bases is not None:
        detail['maxFinalFanBaseGapM'] = max(abs(min((obj.matrix_world @ obj.data.vertices[index].co).z for index in indices)) for indices in grounded_bases)
        if detail['maxFinalFanBaseGapM'] > 5e-6:
            raise RuntimeError('Siberian iris mature stage failed final grounded leaf and stalk base check.')
    original_geometry = world_triangles(objects)
    for scene_object in list(bpy.context.scene.objects):
        if scene_object not in objects:
            bpy.data.objects.remove(scene_object, do_unlink=True)
    out = Path(out)
    glb = out / (key + '.glb')
    result = bpy.ops.export_scene.gltf(filepath=str(glb), export_format='GLB', export_texcoords=True,
                                      export_normals=True, export_extras=True)
    if 'FINISHED' not in result or not glb.is_file():
        raise RuntimeError('Siberian iris stage GLB export failed.')
    actual_objects = reset_and_import(glb)
    actual = snapshot(actual_objects)
    geometry_tolerance = max(3e-7, 5e-7 * max(milestone['heightFt'], milestone['spreadFt']) * .3048)
    serialization_error = match_triangles(original_geometry, world_triangles(actual_objects), geometry_tolerance)
    if key in EARLY_PROFILES:
        detail['maxSerializedFanBaseGapBoundM'] = detail['maxFanBaseGapPreResizeM'] * transformation['heightScale'] + serialization_error
        if detail['maxSerializedFanBaseGapBoundM'] > 2e-6:
            raise RuntimeError('Siberian iris serialized leaf bases failed ground-plane verification.')
    elif grounded_bases is not None:
        detail['maxSerializedFanBaseGapBoundM'] = detail['maxFinalFanBaseGapM'] + serialization_error
        if detail['maxSerializedFanBaseGapBoundM'] > 5e-6:
            raise RuntimeError('Siberian iris mature serialized bases failed ground-plane verification.')
    detail.update({'serializedGeometryTrianglesVerified': len(original_geometry),
                   'maxLiveToSerializedTriangleCornerErrorM': serialization_error,
                   'serializedGeometryToleranceM': geometry_tolerance})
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
