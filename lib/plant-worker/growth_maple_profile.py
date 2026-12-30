"""Preserve a catalog maple's source geometry while varying crown architecture.

Welded source connectivity is used only to identify independent cards. Structural
components receive a continuous deformation; attached cards follow their nearest
structural source points. No structural geometry is removed; only independently identified attached cards
are thinned when requested by catalog canopy density. The profile
is an illustrative visual estimate, not a measured or authored branch hierarchy.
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
    ground_anchor, matches, meshes, reset_and_import, run_converter, snapshot,
    transform_stage,
)

from maple_growth_source import SOURCE_HASH, verifies_maple_pbr_source
PROFILE = 'japanese-laceleaf-maple'
# Visual weights only, independent of botanical age validation. The early
# estimates concentrate the existing crown around a narrower main axis; later
# stages progressively recover the source's original spreading architecture.
STAGE_STRENGTH = {'atPlanting': 1., 'year1': .82, 'year3': .62, 'year5': .44,
                  'year10': .22, 'year20': .08, 'mature': 0.}
CARD_RETENTION = {'sparse': .55, 'moderate': .78, 'dense': 1.}


def profile_for_source(source, requested, original=None):
    if requested != PROFILE or (file_hash(source) != SOURCE_HASH and
            not (original and verifies_maple_pbr_source(source, original))):
        raise RuntimeError('Maple morphology requires the calibrated source or verified direct PBR derivative.')
    return PROFILE


def source_components(mesh):
    """Group seam-split vertices by position without rewriting the source mesh."""
    canonical = {}
    identifiers = []
    members = []
    for vertex in mesh.vertices:
        key = tuple(round(float(value), 6) for value in vertex.co)
        index = canonical.get(key)
        if index is None:
            index = len(members)
            canonical[key] = index
            members.append([])
        identifiers.append(index)
        members[index].append(vertex.index)
    adjacency = [set() for _ in members]
    triangles_at = [[] for _ in members]
    mesh.calc_loop_triangles()
    for triangle in mesh.loop_triangles:
        ids = {identifiers[index] for index in triangle.vertices}
        for index in ids:
            triangles_at[index].append(triangle.index)
            adjacency[index].update(ids - {index})
    seen = set()
    components = []
    for first in range(len(members)):
        if first in seen:
            continue
        pending = [first]
        seen.add(first)
        vertices, faces = [], set()
        while pending:
            index = pending.pop()
            vertices.extend(members[index])
            faces.update(triangles_at[index])
            for neighbor in adjacency[index] - seen:
                seen.add(neighbor)
                pending.append(neighbor)
        components.append((vertices, faces))
    return components


def displaced(point, anchor, height, strength):
    relative = point - anchor
    t = max(0., min(1., relative.z / height))
    # An anchored smooth radial squeeze and vertical redistribution preserve
    # shared vertices and avoid discontinuous gaps at unknown branch junctions.
    radius = 1. - strength * .56 * t * (2. - t)
    z = relative.z + height * strength * .15 * t * (1. - t)
    return anchor + Vector((relative.x * radius, relative.y * radius, z))


def reshape(obj, anchor, height, strength, density):
    mesh = obj.data
    matrix = obj.matrix_world.copy()
    inverse = matrix.inverted()
    points = [matrix @ vertex.co for vertex in mesh.vertices]
    groups = source_components(mesh)
    uv_layer = mesh.uv_layers.active
    if uv_layer is None:
        raise RuntimeError('Maple source requires its tested atlas UVs.')
    structure, cards = [], []
    for indices, faces in groups:
        # The exact-source GLB audit found its 2,784 leaf cards occupy the
        # right-hand atlas region; structural pieces use the left region.
        corners = [loop for face in faces for loop in mesh.loop_triangles[face].loops]
        is_card = len(faces) == 2 and all(uv_layer.data[loop].uv.x > .48 for loop in corners)
        if is_card:
            # GLTF V is inverted on Blender import; the lowest Blender V is
            # the observed stalk edge on this exact atlas. Average the two
            # distinct stalk-edge vertices before locating its support.
            base_vertices = {}
            for corner in sorted(corners, key=lambda i: uv_layer.data[i].uv.y):
                point = points[mesh.loops[corner].vertex_index]
                coordinate = tuple(round(float(value), 6) for value in point)
                base_vertices.setdefault(coordinate, point)
            base_edge = list(base_vertices.values())[:2]
            if len(base_edge) != 2:
                raise RuntimeError('Maple leaf card has no distinct attachment edge.')
            cards.append((indices, sum(base_edge, Vector()) / 2))
        else:
            structure.append(indices)
    if len(cards) != 2784:
        raise RuntimeError('Maple atlas leaf-component inventory did not match the tested source.')
    if not structure or not cards:
        raise RuntimeError('Maple source lacks separable structural and card groups.')
    structural_indices = [index for group in structure for index in group]
    tree = KDTree(len(structural_indices))
    for index in structural_indices:
        tree.insert(points[index], index)
    tree.balance()
    transformed = [displaced(point, anchor, height, strength) for point in points]
    close = 0
    furthest = 0.
    max_gap_change = 0.
    sectors = collections.defaultdict(list)
    # Retain foliage shape and orientation for nearby independently connected
    # cards, following the same attachment displacement as source wood. Cards
    # with ambiguous attachment use the continuous warp and are never deleted.
    for indices, base_point in cards:
        _, attachment, distance = tree.find(base_point)
        if distance <= .045 * height:
            offset = transformed[attachment] - points[attachment]
            for index in indices:
                transformed[index] = points[index] + offset
            close += 1
            furthest = max(furthest, distance)
            candidate_gap = (base_point + offset - transformed[attachment]).length
            max_gap_change = max(max_gap_change, abs(candidate_gap - distance))
            # Spread retention across source support sectors. Ranking is fixed
            # in source space for nested sparse/moderate/dense selection.
            support = points[attachment] - anchor
            angle = math.atan2(support.y, support.x)
            sector = (int((angle + math.pi) / (2 * math.pi) * 8) % 8,
                      min(3, max(0, int(support.z / height * 4))))
            signature = ','.join(str(round(float(value), 6)) for value in base_point)
            ranking = hashlib.sha256(signature.encode()).hexdigest()
            sectors[sector].append((ranking, indices))
    retain_fraction = CARD_RETENTION[density]
    removed_cards = []
    for group in sectors.values():
        retain = max(1, math.ceil(len(group) * retain_fraction))
        ordered = sorted(group, key=lambda item: (item[0], item[1][0]))
        removed_cards.extend(indices for _, indices in ordered[retain:])
    if strength or removed_cards:
        if mesh.has_custom_normals:
            # Custom source normals describe the undeformed shape. Recompute
            # geometric shading from the deformed mesh before the final resize.
            bpy.context.view_layer.objects.active = obj
            bpy.ops.mesh.customdata_custom_splitnormals_clear()
        for vertex, point in zip(mesh.vertices, transformed):
            vertex.co = inverse @ point
        mesh.update()
    if removed_cards:
        bm = bmesh.new()
        try:
            bm.from_mesh(mesh)
            bm.verts.ensure_lookup_table()
            bmesh.ops.delete(bm, geom=[bm.verts[index] for indices in removed_cards
                                       for index in indices], context='VERTS')
            bm.to_mesh(mesh)
            mesh.update()
        finally:
            bm.free()
    return {
        'sourceStructuralComponents': len(structure),
        'retainedStemSegments': len(structure),
        'sourceCardComponents': len(cards),
        'retainedCardComponents': len(cards) - len(removed_cards),
        'removedCardComponents': len(removed_cards),
        'attachmentEligibleCardRetentionFraction': retain_fraction,
        'sourceSupportSectorCount': len(sectors),
        'cardAttachmentCount': close,
        'ambiguousAttachmentCount': len(cards) - close,
        'maxSourceAttachedCardGapM': furthest,
        'maxPreResizeAttachmentGapChangeM': max_gap_change,
        'attachmentLimitSourceHeightFraction': .045,
        'morphologyStrength': strength,
        'attachmentHeuristic': 'Welded source connectivity; nearest structural points to independent cards’ stalk-edge midpoints; continuous anchored warp elsewhere',
        'organIdentity': 'Inferred mesh component groups, not verified botanical organs',
    }


def generate_stage(source, growth, key, out, profile, include_usdz, include_preview, original_source=None):
    profile_for_source(source, profile, original_source)
    objects = reset_and_import(source)
    if len(objects) != 1 or len(objects[0].data.materials) != 1:
        raise RuntimeError('Unexpected maple source mesh layout.')
    obj = objects[0]
    original = snapshot(objects)
    anchor = ground_anchor(objects, original)
    if obj.data.users != 1:
        obj.data = obj.data.copy()
    if obj.data.shape_keys or obj.data.color_attributes:
        raise RuntimeError('Maple morphology requires static atlas geometry.')
    milestone = growth[key]
    detail = reshape(obj, anchor, original['heightM'], STAGE_STRENGTH[key], milestone['canopyDensity'])
    # The source-specific profile already changes the crown shape. The common
    # transform now performs only the final affine size/grounding match, so
    # attached cards and their supports undergo exactly the same resize.
    transformation = transform_stage(objects, milestone, milestone, anchor, original)
    for scene_object in list(bpy.context.scene.objects):
        if scene_object not in objects:
            bpy.data.objects.remove(scene_object, do_unlink=True)
    out = Path(out)
    glb = out / (key + '.glb')
    exported = bpy.ops.export_scene.gltf(filepath=str(glb), export_format='GLB',
                                        export_texcoords=True, export_normals=True, export_extras=True)
    if 'FINISHED' not in exported or not glb.is_file():
        raise RuntimeError('Failed to export maple morphology stage ' + key)
    actual = snapshot(reset_and_import(glb))
    expected_triangles = original['triangles'] - 2 * detail['removedCardComponents']
    if not matches(actual, milestone) or actual['triangles'] != expected_triangles:
        raise RuntimeError('Maple stage did not preserve structural triangles, grounding and target dimensions.')
    detail.update({'kind': PROFILE, 'variant': 'attached-crown-deformation', 'estimate': True,
                   'sourceSha256': file_hash(source), 'calibratedSourceSha256': SOURCE_HASH,
                   'sourceApplicability': 'verified direct PBR derivative' if file_hash(source) != SOURCE_HASH else 'exact calibrated GLB',
                   'densityEstimate': 'Illustrative card retention by catalog density; age-specific foliage counts are unmeasured.',
                   'scriptSha256': file_hash(__file__),
                   'candidateSha256': file_hash(glb), 'candidateBytes': glb.stat().st_size,
                   'growthHelperSha256': file_hash(Path(__file__).with_name('growth_stages.py')),
                   'converterSha256': file_hash(Path(__file__).with_name('catalog_blender_glb2usdz.py'))})
    stage = {'key': key, 'target': milestone, 'source': original, 'actual': actual,
             'transformation': transformation, 'estimate': True,
             'foliage': {'eligibleFoliageComponents': detail['sourceCardComponents'],
                         'removedFoliageComponents': detail['removedCardComponents'],
                         'method': 'Preserve structural geometry; shift nearby independent atlas cards with inferred attachments and retain a deterministic nested subset by source support sector and target density'},
             'flowerChanges': 'None; flowering and botanical age are unverified.',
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
