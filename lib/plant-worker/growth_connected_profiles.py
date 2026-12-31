"""Exact-source connected morphology profiles for two catalog benchmark assets.

Structural groups and attachment distances are inferred from texture and mesh
geometry. Stage profiles are visual estimates, independent of botanical age and
season evidence. Douglas iris chronology depicts a matched foliage season.
"""
import collections
import math
import statistics
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector
from mathutils.kdtree import KDTree
from mathutils.bvhtree import BVHTree
from triangle_roundtrip import match_triangles

from growth_component_profiles import (file_hash, get_atlas, part_geometry,
    surface_for, surface_contact, translated_geometry)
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


def iris_clonal_stage(parts, obj, anchor, height, key, seed_grown):
    """Rearrange actual grounded source cohorts into illustrative local fan planes."""
    # USDA describes radial clonal growth and overlapping double-row leaves.
    # The occupancy and local fan-plane layout are visual parameters only.
    # The later equal-size examples include an alternative cohort occupancy.
    fractions = (.13, .34, .55, .70, .82, .82, 1.)
    fan_counts = (1, 3, 5, 7, 9, 9, 10)
    stage_index = STAGES.index(key)
    fraction = fractions[stage_index]
    ground_cap = .06 * height
    attachment_cap = .035 * height
    basal = [part for part in parts if part['label'] == 'stem'
             and part['lo'].z - anchor.z <= ground_cap]
    if not basal:
        raise RuntimeError('Douglas iris source held: no near-ground structural groups.')
    roots = {part['index']: part for part in basal}
    geometry = {index: part_geometry(obj, part) for index, part in roots.items()}
    offsets = {index: Vector((0., 0., anchor.z-part['lo'].z))
               for index, part in roots.items()}
    surfaces = {index: surface_for(translated_geometry(geometry[index], offsets[index]))
                for index in roots}
    tree, lookup = make_index(basal)
    assigned = collections.defaultdict(list)
    unsupported = 0
    direct_ground = set()
    dependent_offsets = {}
    source_gaps = {}
    witnesses = {}
    for part in parts:
        if part['label'] != 'foliage':
            continue
        index = part['index']
        low = part['lo']
        parent, basal_distance = nearest(tree, lookup, [low])
        if low.z - anchor.z <= ground_cap and basal_distance <= ATTACHMENT_LIMIT['douglas-iris'] * height:
            # The leaf itself reaches the source's basal band. Ground its
            # lower end without displacing the blade relative to the clump in XY.
            offset = Vector((0., 0., anchor.z-low.z))
            direct_ground.add(index)
        else:
            # Require the lower end, not an intersecting upper leaf tip, to
            # approach a retained basal group. Snap only small source gaps.
            contacts = []
            candidate_ids = {lookup[result[1]] for result in tree.find_n(low, 24)}
            for candidate in sorted(candidate_ids):
                shifted_low = low + offsets[candidate]
                hit, _, _, gap = surfaces[candidate].find_nearest(shifted_low)
                if hit is not None and gap <= attachment_cap:
                    contacts.append((gap, candidate, hit))
            if not contacts:
                unsupported += 1
                continue
            gap, parent, hit = min(contacts, key=lambda item: item[:2])
            offset = hit-low
            source_gaps[index] = gap
        part['attachment'] = parent
        witnesses[index] = min(part['verts'], key=lambda vertex: (obj.matrix_world @ vertex.co).z)
        dependent_offsets[index] = offset
        assigned[parent].append(part)
    # Restrict the scenario to productive, near-ground groups. Use source
    # basal positions rather than centers of curved leaves or seeded variation.
    productive = [part for part in basal if assigned[part['index']]]
    ranked = sorted(productive, key=lambda part: (
        math.hypot(part['lo'].x-anchor.x, part['lo'].y-anchor.y), part['index']))
    if len(ranked) < 2:
        raise RuntimeError('Douglas iris source held: insufficient supported basal foliage.')
    counts = [max(2, round(value * len(ranked))) for value in fractions]
    count = counts[stage_index]
    # An alternative established patch includes peripheral source cohorts and
    # omits some central cohorts, rather than indefinitely recruiting leaves.
    # This models one possible spatial arrangement, not observed turnover.
    first = min(len(ranked)-count, max(1, count//6)) if key == 'year20' else 0
    selected = ranked[first:first+count]
    chosen = {part['index'] for part in selected}
    keep = selected + [leaf for part in selected for leaf in assigned[part['index']]]
    inverse = obj.matrix_world.inverted()
    fan_count = min(fan_counts[stage_index], count)
    fan_centers = []
    fan_angles = []
    for fan in range(fan_count):
        angle = fan * math.pi * (3-math.sqrt(5))
        # Leave more space near the original center in one alternate example.
        radius = 0. if fan == 0 and key != 'year20' else height * (.075 + .20 * math.sqrt((fan+1)/fan_count))
        fan_centers.append(anchor+Vector((radius*math.cos(angle), radius*math.sin(angle), 0.)))
        fan_angles.append(angle + .38 + .23*math.sin(fan*1.7))
    # A root group and all its dependents share the same rigid world-space
    # transform. This preserves lower-end surface contacts, card UVs and the
    # ground plane while arranging two overlapping rows of blades in a fan.
    for ordinal, root in enumerate(selected):
        index = root['index']
        fan = ordinal % fan_count
        row = ordinal // fan_count
        fan_angle = fan_angles[fan]
        direction = Vector((math.cos(fan_angle), math.sin(fan_angle), 0.))
        side = -1. if row % 2 else 1.
        target = fan_centers[fan] + direction * side * height * (.003 + .004*(row//2))
        low = root['lo'] + offsets[index]
        span = max(point.z for point in root['points'])-root['lo'].z
        top = [point for point in root['points'] if point.z >= root['lo'].z+.82*span]
        source_direction = sum(top, Vector())/len(top)-root['lo']
        source_direction.z = 0.
        source_angle = math.atan2(source_direction.y, source_direction.x)
        target_angle = fan_angle + (math.pi if side < 0. else 0.) + .10*math.sin(index*1.9)
        rotation = Matrix.Rotation(target_angle-source_angle, 3, 'Z')
        for part in [root, *assigned[index]]:
            offset = offsets[index] if part is root else dependent_offsets[part['index']]
            for vertex in part['verts']:
                point = obj.matrix_world @ vertex.co + offset
                vertex.co = inverse @ (target + rotation @ (point-low))
    # The verification observes the actual moved mesh. A dependent must have
    # a ground witness or a measured lower-end contact on the retained surface.
    actual_surfaces = {index: surface_for(part_geometry(obj, roots[index])) for index in chosen}
    ground_gaps = []
    attachment_gaps = []
    for part in keep:
        index = part['index']
        low = min((obj.matrix_world @ vertex.co for vertex in part['verts']), key=lambda point: point.z)
        if index in chosen or index in direct_ground:
            ground_gaps.append(abs(low.z-anchor.z))
        else:
            witness = obj.matrix_world @ witnesses[index].co
            _, _, _, gap = actual_surfaces[part['attachment']].find_nearest(witness)
            if witness.z-low.z > CONTACT_EPSILON_M:
                raise RuntimeError('Douglas iris retained contact is not at the foliage lower end.')
            attachment_gaps.append(gap if gap is not None else math.inf)
    if max(ground_gaps + attachment_gaps, default=0.) > CONTACT_EPSILON_M:
        raise RuntimeError('Douglas iris retained basal contact failed on actual geometry.')
    kept = {part['index'] for part in keep}
    discard = [part for part in parts if part['index'] not in kept]
    component_counts = lambda subset: dict(collections.Counter(part['label'] for part in subset))
    detail = {
        'kind': 'douglas-iris', 'variant': 'radial-clump-occupancy',
        'illustrativeBasalClusterCount': fan_count,
        'retainedSourceBasalIDs': sorted(chosen),
        'candidateBaseCenterRadiusPreResizeM': max((point-anchor).length for point in fan_centers),
        'establishedArchitectureScenario': ('Alternative established fan occupancy' if key == 'year20' else 'Illustrative radial local fan occupancy'),
        'establishedArchitectureBasis': 'Grounded source groups arranged in local fan planes; equal projected mature dimensions can contain alternative leaf cohorts. Counts and turnover are illustrative, with no dated measurement or survival claim.',
        'stemFraction': fraction, 'bloomGroupFraction': 0.,
        'sourceStemSegments': sum(part['label']=='stem' for part in parts),
        'sourceRootGroups': len(basal), 'sourceProductiveBasalGroups': len(ranked),
        'retainedStemSegments': len(selected), 'inferredRootedStemSegments': len(ranked),
        'sourceInferredFlowerGroups': len({nearest(tree, lookup, [part['lo']])[0]
                                          for part in parts if part['label']=='flower'}),
        'retainedInferredFlowerGroups': 0,
        'sourceComponents': component_counts(parts), 'retainedComponents': component_counts(keep),
        'removedComponents': component_counts(discard),
        'organIdentity': 'Inferred source mesh groups; groups are not measured botanical fans.',
        'attachmentHeuristic': 'Near-ground source groups with lower-end surface contact or direct ground witness; rigid local fan placement preserves each whole cohort and its contacts.',
        'sourceGroundAllowanceM': ground_cap,
        'maxSourceGroundCorrectionM': max((abs(offsets[part['index']].z) if part['index'] in chosen else abs(dependent_offsets[part['index']].z) for part in keep if part['index'] in chosen or part['index'] in direct_ground), default=0.),
        'configuredAttachmentDistanceCapM': attachment_cap,
        'maxObservedRetainedDependentDistanceM': max((source_gaps.get(part['index'], 0.) for part in keep), default=0.),
        'maxActualBasalGapPreResizeM': max(ground_gaps, default=0.),
        'maxActualDependentContactGapPreResizeM': max(attachment_gaps, default=0.),
        'groundedSourceGroups': len(ground_gaps),
        'surfaceAttachedSourceGroups': len(attachment_gaps),
        'farComponentRejections': unsupported,
        'estimate': True,
        'ageValidation': 'Unverified; catalog dimensions do not establish age.',
        'floweringValidation': 'Matched vegetative season; original bloom source is a separate appearance reference.',
        'catalogEnvelopePlateauIllustration': key in STAGES[2:],
        'growthScenario': 'seed-grown-iris' if seed_grown else 'illustrative-radial-clump',
        'scenarioSource': 'https://plants.sc.egov.usda.gov/DocumentLibrary/plantguide/pdf/pg_irdo.pdf#page=2',
        'scenarioBasis': 'USDA describes radial clonal growth and overlapping double-row leaves. Grounded source cohorts are arranged in illustrative local fan planes; the late alternative recruits peripheral cohorts with a more open center. Age-specific establishment, counts, renewal and survival are unverified.',
        'scienceHold': 'No measured age-specific fan counts, validated age/size trajectory or exact asset identity. Changing occupancy depicts a possible developing clump, not calendar-age evidence.',
        'seasonProfile': 'vegetative',
    }
    detail['visualHold'] = 'Rearranged local source fan planes require actual multi-angle appearance review; exact identity, age, renewal and survival remain unverified.'
    return keep, discard, detail


def select_parts(parts, kind, key, anchor, height, seed_grown=False, season="source"):
    fraction, bloom_fraction = PROFILES[kind][STAGES.index(key)]
    if season == "vegetative":
        bloom_fraction = 0.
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
        detail['growthScenario'] = 'Matched foliage-season illustration; omitted blooms do not predict flowering at this age.' if season=='vegetative' else ('Independent vegetative scaffold illustration; omitted blooms do not predict flowering at this age.' if key!='mature' else 'Original mature source appearance; age and flowering unverified.')
    if seed_grown:
        detail.update({
            'growthScenario': 'seed-grown-iris',
            'scenarioSource': 'https://plants.sc.egov.usda.gov/DocumentLibrary/plantguide/pdf/pg_irdo.pdf#page=2',
            'scenarioBasis': 'USDA Plant Guide describes seed-grown propagation with flowering by the second year under its conditions. Planting target follows the documented typical seedling height range; spread and later dimensions and component proportions remain illustrative estimates.',
        })
    return keep, discard, detail



def lower_juvenile_crown(parts, root_part, obj, anchor, key):
    """Illustratively shorten only clear basal stem while keeping the crown rigid.

    This uses the actual first occupied crown envelope and protects every source
    trunk triangle that could support retained organs. It is a trained-source
    architecture hypothesis, not a measured growth rate or natural shrub model.
    """
    ratios = {'atPlanting': .28, 'year1': .42, 'year3': .56, 'year5': .73, 'year10': .87, 'year20': .96}
    factor = ratios[key]
    matrix, inverse = obj.matrix_world, obj.matrix_world.inverted()
    crown_min = min((matrix @ vertex.co).z for part in parts if part is not root_part for vertex in part['verts'])
    # Any root triangle high enough to meet a crown component is kept wholly
    # on the rigid-translation side of the deformation. No dependent-bearing
    # triangle is compressed through the piecewise boundary.
    source_root_points = [(matrix @ vertex.co).z for vertex in root_part['verts']]
    support_floor = min(min((matrix @ vertex.co).z for vertex in face.verts)
                        for face in root_part['faces']
                        if max((matrix @ vertex.co).z for vertex in face.verts) >= crown_min - CONTACT_EPSILON_M)
    z0 = min(source_root_points)
    clear = max(0., min(crown_min, support_floor) - z0)
    if clear < .025 * max(1e-6, max(source_root_points) - z0):
        raise RuntimeError('Pineapple guava source held: no sufficiently clear trunk interval for progressive crown development.')
    cutoff = z0 + clear
    offset = clear * (1. - factor)
    for part in parts:
        for vertex in part['verts']:
            point = matrix @ vertex.co
            point.z = z0 + (point.z-z0)*factor if point.z < cutoff else point.z-offset
            vertex.co = inverse @ point
    return {'variant':'illustrative-clear-stem-architecture','sourceClearStemM':clear,
            'retainedClearStemMBeforeCrownFit':clear * factor,'illustrativeClearStemFactor':factor,
            'protectedCrownRigidTranslationM':offset,'crownStartSourceM':crown_min-anchor.z,
            'method':'Compress only clear source trunk below protected support faces; translate the supported crown rigidly; remeasure source-contact incidence.'}


def guava_rooted_stage(parts, obj, anchor, height, key, season="source"):
    """Infer a source-supported tree using real boundary/triangle contacts."""
    stems=[part for part in parts if part['label']=='stem']
    by_id={part['index']:part for part in stems}
    geometry={part['index']:part_geometry(obj,part) for part in parts}
    surfaces={index:surface_for(geometry[index]) for index in by_id}
    scales={}
    for index in by_id:
        points,_,edges,_=geometry[index]
        lengths=[(points[a]-points[b]).length for a,b in edges if (points[a]-points[b]).length>1e-8]
        if lengths:scales[index]=statistics.median(lengths)
    if not scales:
        raise RuntimeError('Pineapple guava source held: no measurable woody boundary rings.')
    sorted_scales=sorted(scales.values())
    ring_cap=sorted_scales[min(len(sorted_scales)-1,math.ceil(.95*len(sorted_scales))-1)]
    root=max(stems,key=lambda part:(len(part['faces']),-part['index']))['index']
    if by_id[root]['lo'].z-anchor.z>CONTACT_EPSILON_M:
        raise RuntimeError('Pineapple guava source held: largest trunk does not reach the source ground.')
    parents={root:None};offsets={root:Vector()};source_gaps={}
    tree,lookup=make_index(stems)
    remaining=sorted((index for index in scales if index!=root),key=lambda index:(-len(by_id[index]['faces']),index))
    for _ in range(len(stems)):
        deferred=[]
        for index in remaining:
            geom=geometry[index]
            boundary_vertices=sorted({vertex for edge in geom[2] for vertex in edge})
            samples=[geom[0][vertex] for vertex in boundary_vertices]+[by_id[index]['lo']]
            candidates={lookup[hit[1]] for point in samples for hit in tree.find_n(point,32)} & parents.keys()
            matches=[]
            limit=min(scales[index],ring_cap)
            for parent in sorted(candidates):
                distance,delta=surface_contact(geom,surfaces[parent],True)
                if distance<=limit:
                    matches.append((distance,-len(by_id[parent]['faces']),parent,delta))
            if not matches:
                deferred.append(index);continue
            distance,_,parent,delta=min(matches,key=lambda row:row[:3])
            parents[index]=parent;offsets[index]=offsets[parent]+delta;source_gaps[index]=distance
        if len(deferred)==len(remaining):break
        remaining=deferred
        if not remaining:break
    rooted=[by_id[index] for index in parents]
    links={index:parent for index,parent in parents.items() if parent is not None}
    fractions=[fraction for fraction,_ in PROFILES['pineapple-guava'][:-1]]
    selections=[choose_stems(stems,rooted,{root},links,'pineapple-guava',anchor,height,fraction) for fraction in fractions]
    counts=[len(selection) for selection in selections]
    if counts[0]<3 or any(b<=a for a,b in zip(counts,counts[1:])):
        raise RuntimeError('Pineapple guava source held: surface-supported graph lacks distinct developing scaffolds.')
    chosen=selections[STAGES.index(key)]
    keep=[by_id[index] for index in parents if index in chosen]
    dependent_offsets={};dependent_gaps=[];dependent_caps=[]
    for part in parts:
        if part['label']!='foliage':continue
        index=part['index'];geom=geometry[index]
        candidates={lookup[hit[1]] for point in part['points'] for hit in tree.find_n(point,4)}
        matches=[]
        for parent in sorted(candidates):
            if parent not in scales:continue
            distance,delta=surface_contact(geom,surfaces[parent])
            limit=min(scales[parent],ring_cap)
            if distance<=limit:matches.append((distance,parent,delta,limit))
        if not matches:continue
        distance,parent,delta,limit=min(matches,key=lambda row:row[:2])
        # Do not transfer a leaf away from its closest supported source branch.
        if parent not in chosen:continue
        part['attachment']=parent
        dependent_offsets[index]=offsets[parent]+delta
        dependent_gaps.append(distance);dependent_caps.append(limit);keep.append(part)
    if len(dependent_offsets)<len(chosen):
        raise RuntimeError('Pineapple guava source held: selected scaffold has insufficient supported leaf groups.')
    moved_surfaces={index:surface_for(translated_geometry(geometry[index],offsets[index])) for index in chosen}
    gaps=[]
    for part in keep:
        index=part['index']
        if part['label']=='stem':
            if index==root:continue
            parent=parents[index];offset=offsets[index];boundary=True
        else:
            parent=part['attachment'];offset=dependent_offsets[index];boundary=False
        gap,_=surface_contact(translated_geometry(geometry[index],offset),moved_surfaces[parent],boundary)
        if gap>CONTACT_EPSILON_M:
            raise RuntimeError('Pineapple guava retained surface contact failed after whole-component translation.')
        gaps.append(gap)
    inverse=obj.matrix_world.inverted()
    for part in keep:
        index=part['index'];offset=offsets[index] if part['label']=='stem' else dependent_offsets[index]
        for vertex in part['verts']:vertex.co=inverse@(obj.matrix_world@vertex.co+offset)
    kept={part['index'] for part in keep};discard=[part for part in parts if part['index'] not in kept]
    architecture = lower_juvenile_crown(keep, by_id[root], obj, anchor, key) if season=='vegetative' else None
    # Recheck actual BMesh coordinates, not just predicted translated arrays.
    actual_surfaces={index:surface_for(part_geometry(obj,by_id[index])) for index in chosen}
    actual_gaps=[]
    for part in keep:
        index=part['index']
        if index==root:continue
        parent=parents[index] if part['label']=='stem' else part['attachment']
        gap,_=surface_contact(part_geometry(obj,part),actual_surfaces[parent],part['label']=='stem')
        if gap>CONTACT_EPSILON_M:raise RuntimeError('Pineapple guava actual BMesh contact failed.')
        actual_gaps.append(gap)
    counts_for=lambda group:dict(collections.Counter(part['label'] for part in group))
    def order(index):
        value=0
        while parents[index] is not None:
            index=parents[index];value+=1
        return value
    order_counts = dict(sorted(collections.Counter(order(index) for index in chosen).items()))
    return keep,discard,{
        'kind':'pineapple-guava','variant':'independent-vegetative-scaffold','estimate':True,
        'sourceStemSegments':len(stems),'sourceRootGroups':1,'inferredRootedStemSegments':len(parents),
        'retainedStemSegments':len(chosen),'retainedInferredFlowerGroups':0,
        'retainedOrphanStemSegments':sum(parents[index] not in chosen for index in chosen if index!=root),
        'developingScaffoldCounts':counts,'retainedDependentLeafGroups':len(dependent_offsets),
        'retainedBranchOrderCounts':order_counts,'clearStemArchitecture':architecture,
        'sourceBoundaryRingP95M':ring_cap,'maxObservedInferredParentGapM':max(source_gaps.values(),default=0.),
        'maxObservedRetainedDependentDistanceM':max(dependent_gaps,default=0.),
        'configuredAttachmentDistanceCapM':max(dependent_caps,default=0.),
        'maxActualBranchBaseContactGapPreResizeM':max(actual_gaps,default=0.),
        'maxActualRetainedSurfaceContactGapPreResizeM':max(actual_gaps,default=0.),
        'retainedSurfaceContactsMeasured':len(actual_gaps),'newWoodCuts':0,
        'sourceComponents':counts_for(parts),'retainedComponents':counts_for(keep),'removedComponents':counts_for(discard),
        'growthScenario':'Matched foliage-season trained-form architecture illustration; omitted blooms do not predict flowering at this age.',
        'scienceHold':'Exact catalog age/size trajectory remains unverified; envelope matching is not growth-rate validation.',
        'organIdentity':'Source mesh components and inferred support; botanical branch identity and age unverified.',
        'attachmentHeuristic':'Actual boundary and adjacent triangle surface contacts; per-component median ring cap bounded by source p95; whole rooted translations and individually verified leaf surface contacts.'}


def world_triangles(objects):
    result=[]
    for obj in objects:
        obj.data.calc_loop_triangles()
        points=[tuple(obj.matrix_world@v.co) for v in obj.data.vertices]
        result.extend(tuple(points[i] for i in face.vertices) for face in obj.data.loop_triangles)
    return result


def generate_stage(source, growth, key, out, profile, include_usdz, include_preview, seed_grown=False, season="source"):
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
        if kind=='douglas-iris':
            season = 'vegetative'
            keep, discard, detail = iris_clonal_stage(parts,obj,anchor,original['heightM'],key,seed_grown)
        elif kind=='pineapple-guava' and key!='mature':
            keep,discard,detail=guava_rooted_stage(parts,obj,anchor,original['heightM'],key,season=season)
        else:
            keep, discard, detail = select_parts(parts, kind, key, anchor, original['heightM'], seed_grown=seed_grown, season=season)
        if kind == 'pineapple-guava':
            detail['visualHold'] = 'Owner identified the trained single-stem source, implausible age/size jump and age-linked flowering as unacceptable for species-accurate growth. Documented planting-age and natural or trained habit evidence is required.'
        if not keep:
            raise RuntimeError('Connected morphology selected no source geometry.')
        if discard:
            bmesh.ops.delete(bm, geom=[vertex for part in discard for vertex in part['verts']],
                             context='VERTS')
            bm.to_mesh(obj.data)
            obj.data.update()
    finally:
        bm.free()
    milestone = growth[key]
    preserve_contacts = kind == 'douglas-iris' or (kind == 'pineapple-guava' and key != 'mature')
    transformation = transform_stage(objects, milestone, milestone if preserve_contacts else growth['mature'], anchor, original)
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
    if kind == 'douglas-iris':
        scale=max(transformation['spreadScale'],transformation['heightScale'])
        gap=max(detail['maxActualBasalGapPreResizeM'],detail['maxActualDependentContactGapPreResizeM'])
        bound=gap*scale+2*detail['maxSerializedTriangleCornerErrorM']
        limit=CONTACT_EPSILON_M*max(1.,scale)
        if bound>limit:
            raise RuntimeError('Douglas iris serialized basal-contact bound exceeds tolerance.')
        detail.update({'maxSerializedBasalContactBoundM':bound,'serializedBasalContactToleranceM':limit})
    if kind=='pineapple-guava' and key!='mature':
        scale=max(transformation['spreadScale'],transformation['heightScale'])
        bound=detail['maxActualBranchBaseContactGapPreResizeM']*scale+2*detail['maxSerializedTriangleCornerErrorM']
        limit=CONTACT_EPSILON_M*max(1.,scale)
        if bound>limit:
            raise RuntimeError('Guava serialized base-contact bound exceeds tolerance.')
        detail.update({'maxSerializedBranchBaseContactBoundM':bound,'serializedBranchBaseContactToleranceM':limit,
                       'maxSerializedRetainedSurfaceContactBoundM':bound})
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
    if season == 'vegetative':
        flower_changes = 'Matched foliage season for every stage. The original flowering source is a separate appearance reference.'
        detail['seasonProfile'] = season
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
