"""Exact-source hydrangea inflorescence opening, preserving source atlas and mesh.

The available GLB uses crossed textured floret cards. We animate each card as a
small bloom element within one of eleven empirically identified flower heads.
Attachment and opening order are illustrative geometric inferences.
"""
import math

from mathutils import Quaternion, Vector
from mathutils.kdtree import KDTree

EXPECTED_HEADS = 11
ELEMENTS_PER_HEAD = 138
HEAD_RADIUS_M = .015
COHORTS = 4


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def flower_heads(obj, cards):
    """Verify the previously audited source topology and locate head supports."""
    require(len(cards) == EXPECTED_HEADS * ELEMENTS_PER_HEAD,
            'Unexpected hydrangea floret inventory.')
    mesh = obj.data
    uv_data = mesh.uv_layers.active.data
    wood_indices = {
        mesh.loops[loop].vertex_index
        for triangle in mesh.loop_triangles
        if all(uv_data[loop].uv.x < .397 for loop in triangle.loops)
        for loop in triangle.loops
    }
    require(len(wood_indices) > 0, 'Hydrangea source lacks calibrated wood triangles.')
    centers = [center for _, center in cards]
    # Radius in world meters, because Blender may retain the glTF import matrix.
    world = obj.matrix_world
    inverse = world.inverted()
    points = KDTree(len(cards))
    for index, center in enumerate(centers):
        points.insert(world @ center, index)
    points.balance()
    wood = KDTree(len(wood_indices))
    for index in sorted(wood_indices):
        wood.insert(world @ mesh.vertices[index].co, index)
    wood.balance()
    height = max((world @ vertex.co).z for vertex in mesh.vertices) - min(
        (world @ vertex.co).z for vertex in mesh.vertices)
    pending = set(range(len(cards)))
    heads = []
    while pending:
        ids = [min(pending)]
        pending.remove(ids[0])
        for index in ids:
            neighbors = sorted(points.find_range(world @ centers[index], HEAD_RADIUS_M),
                               key=lambda entry: entry[1])
            for _, neighbor, _ in neighbors:
                if neighbor in pending:
                    pending.remove(neighbor)
                    ids.append(neighbor)
        require(len(ids) == ELEMENTS_PER_HEAD, 'Unexpected hydrangea bloom grouping.')
        center = sum((centers[index] for index in ids), Vector()) / len(ids)
        support, _, distance = wood.find(world @ center)
        require(distance < .075 * height, 'Ambiguous hydrangea head support.')
        heads.append((center, inverse @ support, ids, distance))
    require(len(heads) == EXPECTED_HEADS, 'Expected eleven source bloom groups.')
    return sorted(heads, key=lambda head: tuple(round(float(x), 6) for x in head[0]))


def folded_position(vertex, center, head_offset, support, axis, angle, scale, cluster_scale, intensity):
    """Move one floret toward its head's inferred stem and softly fold its card."""
    target_center = support + head_offset * cluster_scale
    offset = vertex - center
    if axis.length_squared > 1e-12:
        offset = Quaternion(axis.normalized(), angle) @ offset
    return vertex.lerp(target_center + offset * scale, intensity)


def animate_flowering(obj, cards, frames, intensity):
    """Create two morph poses per staggered cohort; return verified geometry evidence."""
    require(obj.data.shape_keys is None, 'Source has authored shape keys.')
    heads = flower_heads(obj, cards)
    obj.shape_key_add(name='Basis', from_mix=False)
    groups = [[] for _ in range(COHORTS)]
    for head_index, (head, support, ids, _) in enumerate(heads):
        stem_axis = head - support
        if stem_axis.length_squared <= 1e-12:
            stem_axis = Vector((0, 0, 1))
        # Outer elements are relatively advanced; rotate start cohorts per head
        # so entire neighboring clusters never open in strict lockstep.
        ranked = sorted(ids, key=lambda index: (-(cards[index][1] - head).length_squared, index))
        for rank, index in enumerate(ranked):
            vertices, center = cards[index]
            cohort = (rank * COHORTS // len(ranked) + head_index % 2) % COHORTS
            radial = center - head
            axis = stem_axis.cross(radial)
            groups[cohort].append((vertices, center, center - support, support, axis))

    changed = set()
    pose_specs = (
        ('bud', .15, .20, math.radians(43)),
        ('opening', .58, .62, math.radians(18)),
    )
    for cohort, elements in enumerate(groups):
        keys = []
        for name, scale, cluster_scale, angle in pose_specs:
            key = obj.shape_key_add(name=f'flower-{cohort + 1}-{name}', from_mix=False)
            for indices, center, head_offset, support, axis in elements:
                for index in indices:
                    original = obj.data.vertices[index].co
                    key.data[index].co = folded_position(
                        original, center, head_offset, support, axis,
                        angle, scale, cluster_scale, intensity)
                    changed.add(index)
            keys.append(key)
        shift = cohort * .065
        # Complementary weights between adjacent poses make the source geometry
        # the exact open endpoint. Close again using the same continuous poses.
        samples = (
            (0, 1, 0), (.045 + shift, 1, 0),
            (.19 + shift, 0, 1), (.36 + shift, 0, 0),
            (.58 + shift, 0, 0), (.77 + shift * .5, 0, 1),
            (.90 + shift * .35, 1, 0), (1, 1, 0),
        )
        for progress, bud, opening in samples:
            for key, value in zip(keys, (bud, opening)):
                key.value = value
                key.keyframe_insert(data_path='value', frame=1 + frames * progress)
    action = obj.data.shape_keys.animation_data.action
    action.name = 'Staggered hydrangea inflorescence opening'
    animation_data = obj.data.shape_keys.animation_data
    fcurves = getattr(action, 'fcurves', None)
    if fcurves is None:
        fcurves = []
        for layer in action.layers:
            for strip in layer.strips:
                channelbag = strip.channelbag(animation_data.action_slot)
                if channelbag:
                    fcurves.extend(channelbag.fcurves)
    for fcurve in fcurves:
        for keyframe in fcurve.keyframe_points:
            keyframe.interpolation = 'LINEAR'
    expected_indices = {index for indices, _ in cards for index in indices}
    require(changed == expected_indices, 'Flower poses did not cover the exact bloom inventory.')
    return {
        'heads': len(heads),
        'elementsPerHead': ELEMENTS_PER_HEAD,
        'cohortElementCounts': [len(group) for group in groups],
        'animatedVertices': len(changed),
        'staticVertices': len(obj.data.vertices) - len(changed),
        'maxInferredSupportDistanceM': max(head[3] for head in heads),
        'poseCount': len(pose_specs) * COHORTS,
        'sourceLineage': 'Catalog Abetwo; vendor Annabelle filename is unverified.',
        'description': 'Eleven inflorescences with staggered bud, partial unfolding and full source bloom poses.',
        'limitations': 'Source floret-card geometry and atlas preserved. Inferred supports, opening order, and timing are illustrative; no measured organ anatomy, bloom date, or animated bloom color.',
        'references': [
            'https://www.provenwinnerscolorchoice.com/product/incrediball-smooth-hydrangea/',
            'https://www.chicagobotanic.org/plant-information/plant-finder/hydrangea-arborescens-abetwo-smooth-hydrangea',
        ],
    }
