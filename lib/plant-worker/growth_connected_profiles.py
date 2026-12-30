"""Exact-source connected morphology profiles for two catalog benchmark assets.

Structural groups and attachment distances are inferred from texture and mesh
geometry. Stage profiles are visual estimates, independent of botanical age and
season evidence. Planting depicts a separately chosen pre-flowering scenario.
"""
import collections
import math
from pathlib import Path

import bmesh
import bpy
from mathutils import Vector
from mathutils.kdtree import KDTree
from mathutils.bvhtree import BVHTree
from triangle_roundtrip import match_triangles

from growth_component_profiles import file_hash, get_atlas
from growth_stages import (
    component_groups, ground_anchor, matches, meshes, reset_and_import,
    run_converter, snapshot, transform_stage,
)

SOURCE_HASHES = {
    'douglas-iris': '420da1ca8cf92571992507a4954952643ac852a152f1fa11a6403fe55fc80c71',
    'pineapple-guava': '73ee708e2e2294d69b9b421f2fccff59c92c6f57e75e9725e4f0762099110121',
}
STAGES = ('atPlanting', 'year1', 'year3', 'year5', 'year10', 'year20', 'mature')
PROFILES = {
    'douglas-iris': ((.13, 0), (.68, .50), (1, 1), (1, 1), (1, 1), (1, 1), (1, 1)),
    'pineapple-guava': ((.12, 0), (.25, 0), (.42, 0), (.60, 0), (.78, 0), (.92, 0), (1, 1)),
}
ROOT_LIMIT = {'douglas-iris': .18, 'pineapple-guava': .015}
BRANCH_PARENT_LIMIT = {'douglas-iris': .10, 'pineapple-guava': .008}
ATTACHMENT_LIMIT = {'douglas-iris': .075, 'pineapple-guava': .008}
# Conservative engineering allowance, not a measured botanical/source-ring scale.
GUAVA_CONTACT_CAP_M = .003
CONTACT_EPSILON_M = .000003


def profile_for_source(source, requested='auto'):
    if requested in (None, 'none'):
        return None
    source_hash = file_hash(source)
    if requested == 'auto':
        return next((key for key, expected in SOURCE_HASHES.items()
                     if source_hash == expected), None)
    if requested not in SOURCE_HASHES or source_hash != SOURCE_HASHES[requested]:
        raise RuntimeError('The connected morphology profile requires its exact tested source asset.')
    return requested


def sample_color(r, g, blue, alpha):
    if alpha < .3:
        return None
    if r > 1.35 * g and r > 1.35 * blue:
        return 'red'
    if blue > 1.10 * g and r > g:
        return 'purple'
    if min(r, g, blue) > .21 and max(r, g, blue) < 1.35 * min(r, g, blue):
        return 'white'
    if g > 1.05 * r and g > 1.1 * blue:
        return 'green'
    return 'other'


def classify_part(kind, dominant, face_count):
    if kind == 'douglas-iris':
        if dominant in ('purple', 'white') and face_count <= 12:
            return 'flower'
        return 'stem' if face_count >= 50 else 'foliage'
    if face_count >= 12:
        return 'stem'
    return 'flower' if dominant in ('red', 'white', 'purple') else 'foliage'


def discover_parts(obj, bm, kind):
    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=1e-6)
    width, image_height, pixels = get_atlas(obj.data.materials[0])
    uv_layer = bm.loops.layers.uv.active
    if uv_layer is None:
        raise RuntimeError('Connected morphology requires the tested source UV atlas.')
    parts = []
    for index, vertices in enumerate(component_groups(bm)):
        points = [obj.matrix_world @ vertex.co for vertex in vertices]
        faces = {face for vertex in vertices for face in vertex.link_faces}
        if not faces:
            continue
        center = sum(points, Vector()) / len(points)
        low = min(points, key=lambda point: point.z)
        counts = collections.Counter()
        for face in faces:
            if len(face.loops) != 3:
                continue
            a, b, c = [loop[uv_layer].uv for loop in face.loops]
            for i, j in ((1, 1), (2, 2), (2, 5), (5, 2), (3, 3)):
                uv = (a * i + b * j + c * (10 - i - j)) / 10
                x = int(uv.x % 1 * width)
                y = int(uv.y % 1 * image_height)
                color = sample_color(*pixels[(y * width + x) * 4:(y * width + x) * 4 + 4])
                if color:
                    counts[color] += 1
        dominant = max(counts, key=counts.get) if counts else 'other'
        label = classify_part(kind, dominant, len(faces))
        parts.append({'index': index, 'verts': vertices, 'points': points,
                      'center': center, 'lo': low, 'label': label, 'faces': faces})
    return parts


def make_index(stems):
    tree = KDTree(sum(len(stem['points']) for stem in stems))
    lookup = []
    for stem in stems:
        for point in stem['points']:
            tree.insert(point, len(lookup))
            lookup.append(stem['index'])
    tree.balance()
    return tree, lookup


def nearest(tree, lookup, points):
    hit = min((tree.find(point) for point in points), key=lambda result: result[2])
    return lookup[hit[1]], hit[2]


def rank_key(part, anchor, height):
    delta = part['center'] - anchor
    radius = math.hypot(delta.x, delta.y) / height
    angle = math.atan2(delta.y, delta.x)
    return radius + .08 * math.sin(3 * angle + 1.1) + .025 * (part['index'] % 7)


def find_parent_links(stems, kind, anchor, height):
    root_ids = {stem['index'] for stem in stems
                if stem['lo'].z - anchor.z < ROOT_LIMIT[kind] * height}
    if not root_ids:
        raise RuntimeError('No inferred basal stem or fan found in tested source mesh.')
    parents = {}
    distances = {}
    if kind == 'pineapple-guava':
        for stem in sorted(stems, key=lambda part: part['lo'].z):
            if stem['index'] in root_ids:
                continue
            lower = [candidate for candidate in stems
                     if candidate['lo'].z < stem['lo'].z - .006 * height]
            if not lower:
                continue
            candidate, distance = min(((candidate, min((point - stem['lo']).length
                                                       for point in candidate['points']))
                                       for candidate in lower), key=lambda pair: pair[1])
            if distance < min(BRANCH_PARENT_LIMIT[kind] * height, GUAVA_CONTACT_CAP_M):
                parents[stem['index']] = candidate['index']
                distances[stem['index']] = distance
    else:
        basal_tree, basal_lookup = make_index([stem for stem in stems
                                             if stem['index'] in root_ids])
        for stem in stems:
            if stem['index'] in root_ids:
                continue
            candidate, distance = nearest(basal_tree, basal_lookup, [stem['lo']])
            if distance < BRANCH_PARENT_LIMIT[kind] * height:
                parents[stem['index']] = candidate
                distances[stem['index']] = distance
    return root_ids, parents, distances


def root_of(index, parents):
    while index in parents:
        index = parents[index]
    return index


def choose_stems(stems, rooted, root_ids, parents, kind, anchor, height, fraction):
    if fraction == 1:
        return {stem['index'] for stem in stems}
    if kind == 'pineapple-guava':
        # A parent-before-child breadth-first prefix gives nested scaffold levels.
        children = collections.defaultdict(list)
        for stem in rooted:
            if stem['index'] in parents:
                children[parents[stem['index']]].append(stem)
        by_id = {stem['index']: stem for stem in rooted}
        queue = sorted(root_ids, key=lambda index: (rank_key(by_id[index],anchor,height),index))
        ordered = []
        while queue:
            index = queue.pop(0)
            ordered.append(index)
            queue.extend(part['index'] for part in sorted(children[index],
                         key=lambda part: (rank_key(part,anchor,height),part['index'])))
        count = max(len(root_ids), math.ceil(fraction*len(ordered)))
        return set(ordered[:count])
    ranked = sorted((stem for stem in stems if stem['index'] in root_ids),
                    key=lambda stem: rank_key(stem, anchor, height))
    selected_roots = {stem['index'] for stem in ranked[:max(2, round(fraction * len(root_ids)))]}
    return {stem['index'] for stem in rooted
            if root_of(stem['index'], parents) in selected_roots}


def select_parts(parts, kind, key, anchor, height, seed_grown=False):
    fraction, bloom_fraction = PROFILES[kind][STAGES.index(key)]
    if seed_grown and kind == 'douglas-iris' and key == 'year1':
        fraction, bloom_fraction = .34, 0
    preflowering = kind == 'douglas-iris' and (key == 'atPlanting' or (seed_grown and key == 'year1'))
    stems = [part for part in parts if part['label'] == 'stem']
    if not stems:
        raise RuntimeError('No inferred structural groups found in tested source mesh.')
    by_index = {stem['index']: stem for stem in stems}
    tree, lookup = make_index(stems)
    root_ids, parents, parent_distances = find_parent_links(stems, kind, anchor, height)
    rooted = [stem for stem in stems if root_of(stem['index'], parents) in root_ids]
    chosen = choose_stems(stems, rooted, root_ids, parents, kind, anchor, height, fraction)
    if kind == 'pineapple-guava' and key != 'mature':
        counts = [len(choose_stems(stems,rooted,root_ids,parents,kind,anchor,height,f))
                  for f,_ in PROFILES[kind][:-1]]
        if len(chosen-root_ids)<2 or any(later<=earlier for earlier,later in zip(counts,counts[1:])):
            raise RuntimeError('Pineapple guava source held: supported rooted graph cannot produce distinct developing scaffolds; refusing lone-trunk or repeated juvenile geometry.')

    flowers = collections.defaultdict(list)
    max_distance = ATTACHMENT_LIMIT[kind] * height
    if kind == 'pineapple-guava':
        max_distance = min(max_distance, GUAVA_CONTACT_CAP_M)
    for part in parts:
        if part['label'] == 'stem':
            attachment, distance = part['index'], 0.
        else:
            # Use the same bounded source-point sample exercised in the benchmark.
            sample_points = [part['lo'], part['center']] + part['points'][:8]
            attachment, distance = nearest(tree, lookup, sample_points)
        part['attachment'] = attachment
        part['distance'] = distance
        if part['label'] == 'flower':
            flowers[attachment].append(part)
    eligible_bloom = [index for index in flowers if index in chosen]
    eligible_bloom.sort(key=lambda index: (
        -len(flowers[index]), rank_key(by_index[index], anchor, height)))
    keep_bloom = set(eligible_bloom[:round(bloom_fraction * len(flowers))])
    if bloom_fraction == 1:
        keep_bloom = set(eligible_bloom)

    keep = []
    discard = []
    far_count = 0
    for part in parts:
        retain = part['attachment'] in chosen
        if part['label'] == 'flower':
            retain = retain and part['attachment'] in keep_bloom
        if fraction < 1 and part['label'] != 'stem' and part['distance'] > max_distance:
            retain = False
            far_count += 1
        if preflowering:
            # Suppress unrooted upper flower-support pieces in the flowerless fan scenario.
            if part['label'] in ('stem', 'foliage') and part['attachment'] not in root_ids:
                retain = False
        (keep if retain else discard).append(part)

    if kind == 'pineapple-guava' and key != 'mature' and not any(part['label']=='foliage' for part in keep):
        raise RuntimeError('Pineapple guava source held: no safely supported foliage remains on the juvenile scaffold.')
    component_counts = lambda subset: dict(collections.Counter(part['label'] for part in subset))
    retained_flowers = {part['attachment'] for part in keep if part['label'] == 'flower'}
    detail = {
        'kind': kind, 'variant': 'pre-flowering' if preflowering else 'stage-profile',
        'stemFraction': fraction, 'bloomGroupFraction': bloom_fraction,
        'sourceStemSegments': len(stems), 'sourceRootGroups': len(root_ids),
        'inferredRootedStemSegments': len(rooted),
        'retainedStemSegments': component_counts(keep).get('stem', 0),
        'sourceInferredFlowerGroups': len(flowers),
        'retainedInferredFlowerGroups': len(retained_flowers),
        'farComponentRejections': far_count,
        'maxAttachmentDistanceM': max_distance,  # Legacy field: configured acceptance cap, not an observation.
        'configuredAttachmentDistanceCapM': max_distance,
        'maxObservedRetainedDependentDistanceM': max((part['distance'] for part in keep if part['label'] != 'stem'), default=0.),
        'maxObservedInferredParentGapM': max(parent_distances.values(), default=0.),
        'attachmentLimitSourceHeightFraction': ATTACHMENT_LIMIT[kind],
        'branchParentLimitSourceHeightFraction': BRANCH_PARENT_LIMIT[kind],
        'rootLimitSourceHeightFraction': ROOT_LIMIT[kind], 'estimate': True,
        'organIdentity': 'Inferred source component groups, not verified botanical organs',
        'attachmentHeuristic': 'Nearest sampled source points and lower structural parent links; dense end stages retain original geometry',
        'sourceComponents': component_counts(parts),
        'retainedComponents': component_counts(keep),
        'removedComponents': component_counts(discard),
    }
    detail.update({'ageValidation': 'Unverified; catalog dimensions do not establish age.',
                   'floweringValidation': 'Separate visual scenario; no plant-age flowering claim.',
                   'maturePlateau': kind == 'douglas-iris' and key in STAGES[2:]})
    if kind == 'pineapple-guava':
        detail['scienceHold'] = 'Exact catalog age/size trajectory remains unverified; envelope matching is not growth-rate validation.'
        detail['growthScenario'] = 'Independent vegetative scaffold illustration; omitted blooms do not predict flowering at this age.' if key!='mature' else 'Original mature source appearance; age and flowering unverified.'
    if seed_grown:
        detail.update({
            'growthScenario': 'seed-grown-iris',
            'scenarioSource': 'https://plants.sc.egov.usda.gov/DocumentLibrary/plantguide/pdf/pg_irdo.pdf#page=2',
            'scenarioBasis': 'USDA Plant Guide describes seed-grown propagation with flowering by the second year under its conditions. Early-stage vegetative fan choice is illustrative; dimensions and component proportions remain catalog-based estimates.',
        })
    return keep, discard, detail



def guava_contacts(parts, keep, obj, anchor, height):
    """Translate whole selected pieces onto source-near support; never cut faces."""
    stems = [part for part in parts if part['label']=='stem']
    roots, parents, _ = find_parent_links(stems,'pineapple-guava',anchor,height)
    kept = {part['index']:part for part in keep}
    offsets = {index:Vector() for index in roots}
    inverse = obj.matrix_world.inverted()
    surfaces = {}
    maximum = 0.
    final_gaps = []
    def surface(part):
        vertices = list(part['verts']); mapping = {v:i for i,v in enumerate(vertices)}
        return BVHTree.FromPolygons([obj.matrix_world@v.co for v in vertices],
               [tuple(mapping[v] for v in face.verts) for face in part['faces']], all_triangles=True)
    for part in sorted((p for p in keep if p['label']=='stem'),key=lambda p:p['lo'].z):
        index = part['index']
        if index in roots:
            continue
        parent = parents.get(index)
        if parent not in offsets or parent not in kept:
            raise RuntimeError('Guava retained branch lacks a rooted retained parent.')
        if parent not in surfaces:
            surfaces[parent]=surface(kept[parent])
        parent_surface=surfaces[parent]
        point = part['lo']+offsets[parent]
        nearest_point,_,_,gap = parent_surface.find_nearest(point)
        if nearest_point is None or gap>min(BRANCH_PARENT_LIMIT['pineapple-guava']*height,GUAVA_CONTACT_CAP_M):
            raise RuntimeError('Guava branch requires unsupported contact displacement.')
        offsets[index] = offsets[parent]+nearest_point-point
        maximum = max(maximum,gap)
        for vertex in part['verts']:
            vertex.co = inverse@(obj.matrix_world@vertex.co+offsets[index])
        actual_base = min((obj.matrix_world@vertex.co for vertex in part['verts']),key=lambda point:point.z)
        _,_,_,actual_gap=parent_surface.find_nearest(actual_base)
        if actual_gap>CONTACT_EPSILON_M:
            raise RuntimeError('Guava actual translated branch base contact failed.')
        final_gaps.append(actual_gap)
    for part in keep:
        if part['label']=='stem':
            continue
        support = part['attachment']
        if support not in kept:
            raise RuntimeError('Guava foliage lacks retained support.')
        offset = offsets[support]
        for vertex in part['verts']:
            vertex.co = inverse@(obj.matrix_world@vertex.co+offset)
    return {'wholeBranchContactSnapped':len(offsets)-len(roots),
            'maxLocalBranchContactSnapM':maximum,'newWoodCuts':0,
            'maxActualBranchBaseContactGapPreResizeM':max(final_gaps,default=0.),
            'branchBaseContactsMeasured':len(final_gaps),
            'sourceContactEngineeringCapM':GUAVA_CONTACT_CAP_M,
            'contactLimit': 'Branch base points contact retained parent surfaces; foliage retains bounded source gaps, not welded attachment.'}


def world_triangles(objects):
    result=[]
    for obj in objects:
        obj.data.calc_loop_triangles()
        points=[tuple(obj.matrix_world@v.co) for v in obj.data.vertices]
        result.extend(tuple(points[i] for i in face.vertices) for face in obj.data.loop_triangles)
    return result


def generate_stage(source, growth, key, out, profile, include_usdz, include_preview, seed_grown=False):
    """Generate a source-profile stage and return the standard growth receipt."""
    kind = profile_for_source(source, profile)
    if seed_grown and kind != 'douglas-iris':
        raise RuntimeError('Seed-grown option requires the exact Douglas iris source.')
    if kind is None:
        raise RuntimeError('No exact-source connected morphology profile selected.')
    out = Path(out)
    objects = reset_and_import(source)
    if len(objects) != 1 or len(objects[0].data.materials) != 1:
        raise RuntimeError('Unexpected source mesh layout for connected morphology.')
    obj = objects[0]
    original = snapshot(objects)
    anchor = ground_anchor(objects, original)
    if obj.data.users != 1:
        obj.data = obj.data.copy()
    if obj.data.shape_keys or obj.data.color_attributes:
        raise RuntimeError('Connected morphology requires static atlas geometry.')
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    try:
        parts = discover_parts(obj, bm, kind)
        keep, discard, detail = select_parts(parts, kind, key, anchor, original['heightM'], seed_grown=seed_grown)
        if not keep:
            raise RuntimeError('Connected morphology selected no source geometry.')
        if kind=='pineapple-guava' and key!='mature':
            detail.update(guava_contacts(parts,keep,obj,anchor,original['heightM']))
        if discard:
            bmesh.ops.delete(bm, geom=[vertex for part in discard for vertex in part['verts']],
                             context='VERTS')
            bm.to_mesh(obj.data)
            obj.data.update()
    finally:
        bm.free()
    milestone = growth[key]
    transformation = transform_stage(objects, milestone, milestone if kind=='pineapple-guava' and key!='mature' else growth['mature'], anchor, original)
    for scene_object in list(bpy.context.scene.objects):
        if scene_object not in objects:
            bpy.data.objects.remove(scene_object, do_unlink=True)
    before_export = world_triangles(objects)
    glb = out / (key + '.glb')
    exported = bpy.ops.export_scene.gltf(filepath=str(glb), export_format='GLB',
                                        export_texcoords=True, export_normals=True, export_extras=True)
    if 'FINISHED' not in exported or not glb.is_file():
        raise RuntimeError('Failed to export connected morphology stage ' + key)
    imported = reset_and_import(glb)
    actual = snapshot(imported)
    tolerance=max(3e-7,actual['heightM']*5e-7)
    detail['maxSerializedTriangleCornerErrorM']=match_triangles(before_export,world_triangles(imported),tolerance)
    detail['serializedGeometryTrianglesVerified']=len(before_export)
    if kind=='pineapple-guava' and key!='mature':
        scale=max(transformation['spreadScale'],transformation['heightScale'])
        bound=detail['maxActualBranchBaseContactGapPreResizeM']*scale+2*detail['maxSerializedTriangleCornerErrorM']
        limit=CONTACT_EPSILON_M*max(1.,scale)
        if bound>limit:
            raise RuntimeError('Guava serialized base-contact bound exceeds tolerance.')
        detail.update({'maxSerializedBranchBaseContactBoundM':bound,'serializedBranchBaseContactToleranceM':limit})
    if not matches(actual, milestone):
        raise RuntimeError('Roundtrip connected stage dimensions or grounding differ from target.')
    if actual['triangles'] > original['triangles']:
        raise RuntimeError('Connected morphology stage exceeded original triangle budget.')
    detail.update({
        'sourceSha256': file_hash(source), 'scriptSha256': file_hash(__file__),
        'growthHelperSha256': file_hash(Path(__file__).with_name('growth_stages.py')),
        'atlasHelperSha256': file_hash(Path(__file__).with_name('growth_component_profiles.py')),
        'converterSha256': file_hash(Path(__file__).with_name('catalog_blender_glb2usdz.py')),
        'candidateSha256': file_hash(glb), 'candidateBytes': glb.stat().st_size,
    })
    flower_changes = (
        'Pre-flowering visual scenario; all inferred bloom components omitted. Age and season are unverified.'
        if detail['variant'] == 'pre-flowering'
        else 'Illustrative flowering-season component retention. Age, season and abundance are unverified.')
    if kind == 'pineapple-guava' and key != 'mature':
        flower_changes = 'Independent vegetative scaffold illustration; inferred blooms omitted. This is not a flowering prediction for the stage age; actual flowering and season remain unverified.'
    stage = {'key': key, 'target': milestone, 'source': original, 'actual': actual,
             'transformation': transformation, 'estimate': True,
             'foliage': {'eligibleFoliageComponents': detail['sourceComponents'].get('foliage', 0),
                         'removedFoliageComponents': detail['removedComponents'].get('foliage', 0),
                         'method': 'Experimental exact-source connected structural and foliage profile'},
             'flowerChanges': flower_changes, 'componentMorphology': detail,
             'previewGenerated': False, 'usdzPlacementVerified': False}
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
