"""Exact-source visual clump morphology for the tested Siberian iris mesh.

Source atlas leaf cards form irregular grounded growing points with arching
foliage. The optional flowering assembly retains its protected upper geometry.
Stage recruitment and season are illustrations; botanical ages are unverified.
"""
import collections
import hashlib
import math
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector

from growth_component_profiles import file_hash
from growth_maple_profile import source_components, world_triangles
from triangle_roundtrip import match_triangles
from growth_stages import (
    ground_anchor, matches, meshes, reset_and_import,
    run_converter, snapshot, transform_stage,
)

PROFILE = 'siberian-iris'
SOURCE_HASH = '25f42918032947fd8c1a847daed6d1fd9a859dede65baab81c591b56c40668e9'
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


# Visual recruitment weights and clump patches, not botanical organ counts or
# age-indexed observations. Repeated catalog envelopes may contain different
# densities; this distinction remains explicit in the receipt.
FAN_RECRUITMENT = {
    'atPlanting': (.18, 1), 'year1': (.36, 3), 'year3': (.57, 5),
    'year5': (.72, 7), 'year10': (.84, 8), 'year20': (.84, 8),
    'mature': (1., 10),
}


def clump_centers(anchor, height, count, open_center=False):
    """Stagger irregular basal growing points outward from a shared crown."""
    centers = []
    for index in range(count):
        angle = index * math.pi * (3-math.sqrt(5)) + .33 * deterministic(index)
        radius = 0. if index == 0 and not open_center else height * (.085 + .155 * math.sqrt((index+1)/count))
        centers.append(anchor + Vector((radius * math.cos(angle), radius * math.sin(angle), 0.)))
    return centers


def source_parts(obj, anchor, height):
    mesh = obj.data
    matrix = obj.matrix_world
    uv_layer = mesh.uv_layers.active
    if uv_layer is None:
        raise RuntimeError('Siberian iris source atlas UVs are missing.')
    leaves, stalks, upper = [], [], []
    for index, (indices, faces) in enumerate(source_components(mesh)):
        points = [matrix @ mesh.vertices[vertex].co for vertex in indices]
        low, high = min(point.z for point in points), max(point.z for point in points)
        roots = [point for point in points if point.z <= low + 5e-6]
        base = sum(roots, Vector()) / len(roots)
        part = {'id': index, 'indices': indices, 'faces': faces, 'points': points,
                'low': low, 'high': high, 'base': base}
        if low <= anchor.z + .23 * height and high - low > .20 * height:
            corners = [loop for face in faces for loop in mesh.loop_triangles[face].loops]
            us = [uv_layer.data[loop].uv.x for loop in corners]
            if .42 <= min(us) and max(us) <= .54:
                leaves.append(part)
            elif 0 <= min(us) and max(us) <= .13:
                stalks.append(part)
            else:
                raise RuntimeError('Siberian iris basal group does not match the exact calibrated atlas.')
        else:
            upper.append(part)
    if (len(leaves), len(stalks), len(upper)) != (SOURCE_EXPECTED_LEAF_BLADES, SOURCE_EXPECTED_BASE_STALKS, 228):
        raise RuntimeError('Siberian iris source atlas inventory mismatch.')
    return leaves, stalks, upper


def cluster_for(part, centers, anchor):
    base = part['base']
    base_xy = Vector((base.x, base.y, anchor.z))
    index = min(range(len(centers)), key=lambda index: (centers[index]-base_xy).length_squared)
    center = centers[index]
    # Retain some source basal variation inside each local fan. This prevents
    # a point bouquet and avoids ten identical, evenly spaced tufts.
    return index, center + .14 * (base_xy-center)


def morph_clump(obj, anchor, height, key, season):
    mesh = obj.data
    matrix = obj.matrix_world.copy()
    inverse = matrix.inverted()
    leaves, stalks, upper = source_parts(obj, anchor, height)
    fraction, count = FAN_RECRUITMENT[key]
    open_center = key == 'year20'
    centers = clump_centers(anchor, height, count, open_center)
    ranked = sorted(leaves, key=lambda part: ((part['base']-anchor).length / height + .24 * deterministic(part['id']), part['id']))
    retained_count = round(fraction * len(ranked))
    # Same occupancy, different source blades and a more peripheral set of
    # basal growing points illustrate one possible established clump. The
    # source does not establish when this turnover would occur in a garden.
    first = min(len(ranked)-retained_count, retained_count//6) if open_center else 0
    selected = ranked[first:first+retained_count]
    flowering = season == 'source'
    if flowering and max(abs(part['low']-anchor.z) for part in stalks) > 5e-6:
        raise RuntimeError('Source rooted stalks cannot be safely grounded.')
    taper = .42 * height
    lowest_upper = min(part['low'] for part in upper) - anchor.z
    if flowering and taper + 5e-6 >= lowest_upper:
        raise RuntimeError('Iris stalk taper would affect upper attachments.')
    clusters = collections.Counter()
    basal_gaps = []
    max_protected_displacement = 0.
    base_radius = 0.
    for ordinal, part in enumerate(selected):
        cluster = ordinal % count
        row = ordinal // count
        clusters[cluster] += 1
        base = part['base']
        span = part['high']-part['low']
        seed = deterministic(part['id'] + 101)
        fan_angle = cluster * math.pi * (3-math.sqrt(5)) + .34 * deterministic(cluster+77)
        fan_direction = Vector((math.cos(fan_angle), math.sin(fan_angle), 0.))
        side = -1. if row%2 else 1.
        # Overlapping rows of leaf bases lie in the local fan plane. Small
        # perpendicular variation prevents an unnaturally flat planar sheet.
        alongside = Vector((-fan_direction.y, fan_direction.x, 0.))
        target = centers[cluster] + side*fan_direction*height*min(.018, .002*(row//2+1))
        target += alongside*height*.006*(seed-.5)
        top = sum((point for point in part['points'] if point.z >= part['high']-.08*span), Vector())
        top_count = sum(point.z >= part['high']-.08*span for point in part['points'])
        source_direction = top/top_count-base
        source_direction.z = 0.
        source_angle = math.atan2(source_direction.y, source_direction.x)
        target_angle = fan_angle + (math.pi if side < 0. else 0.) + .50*(seed-.5)
        rotation = Matrix.Rotation(target_angle-source_angle, 3, 'Z')
        direction = Vector((math.cos(target_angle), math.sin(target_angle), 0.))
        # Preserve the original card width and atlas. Longer peripheral
        # blades bow outward; shorter upright blades fill the fan interior.
        outward = min(1., row/6)
        arc = span * (.12 + .30*outward + .12*seed)
        upright = .88 - .24*outward + .11*deterministic(part['id'] + 577)
        drop = span * (.035 + .16*outward + .10*seed)
        for index, original in zip(part['indices'], part['points']):
            t = min(1., max(0., (original.z-part['low'])/span))
            point = target + rotation @ (original-base) + direction * (arc * t*t)
            point.z = anchor.z + upright*(original.z-part['low']) - drop*t*t*t
            mesh.vertices[index].co = inverse @ point
        basal_gaps.append(abs(min((matrix @ mesh.vertices[index].co).z for index in part['indices'])-anchor.z))
        base_radius = max(base_radius, (target-anchor).length)
    for part in stalks if flowering else ():
        _, target = cluster_for(part, centers, anchor)
        base = part['base']
        displacement = Vector((target.x-base.x, target.y-base.y, 0.))
        for index, original in zip(part['indices'], part['points']):
            t = min(1., max(0., (original.z-anchor.z)/taper))
            point = original + displacement * (1.-t*t*(3.-2.*t))
            mesh.vertices[index].co = inverse @ point
            if t == 1.:
                max_protected_displacement = max(max_protected_displacement, (matrix @ mesh.vertices[index].co-original).length)
        basal_gaps.append(abs(min((matrix @ mesh.vertices[index].co).z for index in part['indices'])-anchor.z))
    if max(basal_gaps, default=0.) > 5e-6 or max_protected_displacement > 5e-6:
        raise RuntimeError('Iris rooted clump loses grounding or shifts protected flowering geometry.')
    retained = selected + (stalks + upper if flowering else [])
    retained_ids = {part['id'] for part in retained}
    omitted = [part for part in leaves+stalks+upper if part['id'] not in retained_ids]
    expected = sum(len(part['faces']) for part in retained)
    # Prune whole cards only; BMesh preserves per-corner atlas UVs, and updated
    # geometry normals follow the arching surfaces. Source remains immutable.
    if omitted:
        bm = bmesh.new()
        try:
            bm.from_mesh(mesh)
            bm.verts.ensure_lookup_table()
            bmesh.ops.delete(bm, geom=[bm.verts[index] for part in omitted for index in part['indices']], context='VERTS')
            bm.normal_update()
            bm.to_mesh(mesh)
        finally:
            bm.free()
    mesh.update()
    return expected, {
        'variant': 'grounded-multiple-source-fan-clumps',
        'retainedFanCount': len(selected)+(len(stalks) if flowering else 0),
        'groundedFanCount': len(basal_gaps), 'groundedIndependentLeafBlades': len(selected),
        'selectedFanIDs': sorted(part['id'] for part in selected),
        'illustrativeBasalClusterCount': len(clusters),
        'establishedArchitectureScenario': ('Alternative established periphery' if open_center else 'Illustrative layered fan clump'),
        'establishedArchitectureBasis': 'Rhizomatous irises renew outward from older growing points. The retained source leaf cards illustrate fan placement and alternative occupancy, with no measured age, turnover rate, or survival claim.',
        'candidateBaseCenterRadiusPreResizeM': base_radius,
        'maxFanBaseGapPreResizeM': max(basal_gaps, default=0.),
        'originalGroundedFlowerStalks': len(stalks) if flowering else 0,
        'originalUpperGroupsUnmoved': len(upper) if flowering else 0,
        'basalTaperHeightSourceM': taper,
        'lowestUpperComponentHeightSourceM': lowest_upper,
        'maxProtectedStalkDisplacementSourceM': max_protected_displacement,
        'seasonProfile': season,
        'retainedInferredFlowerGroups': len(stalks) if flowering else 0,
        'seasonScenario': 'Illustrative flowering source assembly' if flowering else 'Illustrative vegetative clump; season independent of landscape age',
        'sourceAttachmentStatus': 'Source upper groups and protected stalk attachment region remain in place in the flowering scenario; exact anatomy unverified.',
        'method': 'Recruitment and alternative established occupancy of exact atlas leaf cards, overlapping rows in ground-level local fan planes, outward arch and staggered tip deflection; whole source flowering assembly is optional independent of age.',
        'visualHold': 'Revised multi-fan architecture and arching leaves require independent actual visual review; scientific age, cultivar and survival remain unverified.',
    }

def generate_stage(source, growth, key, out, profile, include_usdz, include_preview, season='source'):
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
    if season not in ('source', 'vegetative'):
        raise RuntimeError('Unsupported Siberian iris growth season.')
    expected_triangles, morphology = morph_clump(obj, anchor, height, key, season)
    detail.update(morphology)
    flower_changes = detail['seasonScenario'] + '; no calendar flowering prediction.'
    transformation = transform_stage(objects, milestone, milestone, anchor, original)
    detail['maxFinalFanBaseGapM'] = 2. * detail['maxFanBaseGapPreResizeM'] * transformation['heightScale']
    if detail['maxFinalFanBaseGapM'] > 5e-6:
        raise RuntimeError('Siberian iris scaled fan bases exceed grounding tolerance.')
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
    detail['maxSerializedFanBaseGapBoundM'] = detail['maxFinalFanBaseGapM'] + serialization_error
    if detail['maxSerializedFanBaseGapBoundM'] > 5e-6:
        raise RuntimeError('Siberian iris serialized bases exceed ground-plane tolerance.')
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
