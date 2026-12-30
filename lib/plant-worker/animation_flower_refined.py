"""Exact-source hydrangea inflorescence opening, preserving source atlas and mesh.

The source GLB uses crossed floret cards. Replace the exact white-card inventory
with low-poly curved showy sepals and animate each element around its original
position in one of eleven calibrated flower heads. Attachment and development
are illustrative geometric inferences.
"""
import math
import random

import bpy

from mathutils import Vector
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


def sepal_material(name, color):
    material = bpy.data.materials.new(name)
    material.diffuse_color = (*color, 1.0)
    material.use_nodes = True
    shader = material.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Base Color'].default_value = (*color, 1.0)
    shader.inputs['Roughness'].default_value = .78
    shader.inputs['Specular IOR Level'].default_value = .22
    material.use_backface_culling = False
    return material


def refine_florets(obj, cards, heads):
    """Preserve the atlas-bearing leaf/wood faces; construct open showy sepals."""
    old = obj.data
    old.calc_loop_triangles()
    bloom = {i for indices, _ in cards for i in indices}
    static_ids = [v.index for v in old.vertices if v.index not in bloom]
    remap = {old_id: new_id for new_id, old_id in enumerate(static_ids)}
    vertices = [old.vertices[i].co.copy() for i in static_ids]
    old_uv = old.uv_layers.active
    faces, uv_faces, materials, smooth = [], [], [], []
    original_normals = []
    for polygon in old.polygons:
        ids = list(polygon.vertices)
        if all(i in bloom for i in ids):
            continue
        require(not any(i in bloom for i in ids), 'Flower selection crosses static topology.')
        faces.append(tuple(remap[i] for i in ids))
        uv_faces.append([tuple(old_uv.data[i].uv) for i in polygon.loop_indices])
        original_normals.extend(old.corner_normals[i].vector.copy() for i in polygon.loop_indices)
        materials.append(polygon.material_index)
        smooth.append(polygon.use_smooth)
    static_faces = len(faces)
    static_loops = len(original_normals)
    palette = [
        sepal_material('Hydrangea ivory', (.84, .87, .75)),
        sepal_material('Hydrangea porcelain', (.92, .93, .86)),
        sepal_material('Hydrangea green-cream', (.68, .74, .54)),
        sepal_material('Hydrangea floret center', (.46, .55, .26)),
    ]
    def add_face(ids, material):
        faces.append(tuple(ids))
        uv_faces.append([(0., 0.)] * len(ids))
        materials.append(len(old.materials) + material)
        smooth.append(True)

    organs = {}
    variation = random.Random(13811)
    up = obj.matrix_world.inverted().to_3x3() @ Vector((0, 0, 1))
    up.normalize()
    for head, _, ids, _ in heads:
        # Exact cultivar references show prominent mophead blooms. Source heads
        # are markedly undersized; this unmeasured local envelope expands each
        # source-centered head without moving its woody support.
        head_scale = variation.uniform(1.55, 2.05)
        for card_id in ids:
            indices, source_center = cards[card_id]
            normal = source_center - head
            center = head + normal * head_scale
            if normal.length < 1e-8:
                normal = up.copy()
            normal.normalize()
            # Favor the head's upper hemisphere while allowing side florets.
            normal = (normal + up * .27).normalized()
            tangent = normal.cross(up)
            if tangent.length < 1e-6:
                tangent = normal.cross(Vector((1, 0, 0)))
            tangent.normalize()
            bitangent = normal.cross(tangent).normalized()
            span = max((old.vertices[i].co - source_center).length for i in indices)
            radius = span * head_scale * variation.uniform(.64, .88)
            rotation = variation.uniform(0, math.tau)
            start = len(vertices)
            # Four showy, weakly overlapping sepals are the dominant geometry.
            # A few three-sepal silhouettes supply shape variation without
            # claiming a measured count for the vendor's unverified specimen.
            sepal_count = 3 if variation.random() < .08 else 4
            color = variation.choices((0, 1, 2), (.46, .39, .15))[0]
            for k in range(sepal_count):
                angle = rotation + math.tau * k / sepal_count + variation.uniform(-.10, .10)
                ray = math.cos(angle) * tangent + math.sin(angle) * bitangent
                cross = normal.cross(ray)
                reach = radius * variation.uniform(.83, 1.15)
                width = reach * variation.uniform(.36, .48)
                cup = reach * variation.uniform(.09, .22)
                # Center rib with raised rounded shoulders and asymmetric tip.
                points = (
                    (0.04, 0.00, .04), (.40, -.78, .03),
                    (.80, -.80, .35), (1.0, .07, 1.0),
                    (.78, .78, .51), (.36, .78, .10), (.54, 0., -.45),
                )
                base = len(vertices)
                for distance, side, height in points:
                    vertices.append(center + ray * (reach * distance)
                                    + cross * (width * side) + normal * (cup * height))
                for corner in range(6):
                    add_face((base + corner, base + (corner + 1) % 6, base + 6), color)
            # Tiny raised central floral structures remain visible as sepals open.
            base = len(vertices)
            vertices.append(center + normal * radius * .23)
            for side in range(5):
                theta = rotation + math.tau * side / 5
                vertices.append(center + radius * .14 * (
                    math.cos(theta) * tangent + math.sin(theta) * bitangent))
            for side in range(5):
                add_face((base, base + 1 + side, base + 1 + (side + 1) % 5), 3)
            organs[card_id] = (tuple(range(start, len(vertices))), center, normal)

    mesh = bpy.data.meshes.new(old.name + '-curved-sepals')
    mesh.from_pydata(vertices, [], faces)
    for material in old.materials:
        mesh.materials.append(material)
    for material in palette:
        mesh.materials.append(material)
    uv = mesh.uv_layers.new(name=old_uv.name)
    for polygon, coords, material, is_smooth in zip(mesh.polygons, uv_faces, materials, smooth):
        polygon.material_index = material
        polygon.use_smooth = is_smooth
        for loop, coord in zip(polygon.loop_indices, coords):
            uv.data[loop].uv = coord
    mesh.update()
    mesh.normals_split_custom_set(original_normals + [
        (0., 0., 0.) for _ in range(len(mesh.loops) - static_loops)])
    obj.data = mesh
    require(all((mesh.vertices[new].co - old.vertices[old_i].co).length_squared < 1e-14
                for old_i, new in remap.items()), 'Static source vertices moved.')
    require(len(organs) == len(cards), 'Not all source florets were reconstructed.')
    return organs, static_faces, len(static_ids)


def folded_position(vertex, center, head_offset, support, normal, angle, scale, cluster_scale, intensity):
    """Cup the individual sepals upward with a separate head development curve."""
    offset = vertex - center
    height = offset.dot(normal)
    radial = offset - normal * height
    radius = radial.length
    target_center = support + head_offset * cluster_scale
    folded = radial * math.cos(angle) + normal * (height + radius * math.sin(angle))
    return vertex.lerp(target_center + folded * scale, intensity)


def animate_flowering(obj, cards, frames, intensity):
    """Create two morph poses per staggered cohort; return verified geometry evidence."""
    require(obj.data.shape_keys is None, 'Source has authored shape keys.')
    heads = flower_heads(obj, cards)
    organs, static_faces, static_vertices = refine_florets(obj, cards, heads)
    obj.shape_key_add(name='Basis', from_mix=False)
    groups = [[] for _ in range(COHORTS)]
    for head_index, (head, support, ids, _) in enumerate(heads):
        # Outer elements are relatively advanced; rotate start cohorts per head
        # so entire neighboring clusters never open in strict lockstep.
        ranked = sorted(ids, key=lambda index: (-(cards[index][1] - head).length_squared, index))
        for rank, index in enumerate(ranked):
            vertices, center, normal = organs[index]
            cohort = (rank * COHORTS // len(ranked) + head_index % 2) % COHORTS
            groups[cohort].append((vertices, center, center - support, support, normal))

    changed = set()
    pose_specs = (
        ('bud', .25, .30, math.radians(76)),
        ('opening', .72, .74, math.radians(35)),
    )
    for cohort, elements in enumerate(groups):
        keys = []
        for name, scale, cluster_scale, angle in pose_specs:
            key = obj.shape_key_add(name=f'flower-{cohort + 1}-{name}', from_mix=False)
            for indices, center, head_offset, support, normal in elements:
                for index in indices:
                    original = obj.data.vertices[index].co
                    key.data[index].co = folded_position(
                        original, center, head_offset, support, normal,
                        angle, scale, cluster_scale, intensity)
                    changed.add(index)
            keys.append(key)
        shift = cohort * .065
        # Complementary weights between adjacent poses make the source geometry
        # the reconstructed open endpoint. Close again using the same continuous poses.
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
    expected_indices = {index for indices, _, _ in organs.values() for index in indices}
    require(changed == expected_indices, 'Flower poses did not cover the exact bloom inventory.')
    return {
        'heads': len(heads),
        'elementsPerHead': ELEMENTS_PER_HEAD,
        'cohortElementCounts': [len(group) for group in groups],
        'animatedVertices': len(changed),
        'staticVertices': static_vertices,
        'staticFaces': static_faces,
        'reconstructedFlorets': len(organs),
        'candidateFaces': len(obj.data.polygons),
        'headEnvelopeScaleRange': [1.55, 2.05],
        'maxInferredSupportDistanceM': max(head[3] for head in heads),
        'poseCount': len(pose_specs) * COHORTS,
        'sourceLineage': 'Catalog Abetwo; vendor Annabelle filename is unverified.',
        'description': 'Eleven reconstructed inflorescences with curved three- or four-sepal florets, staggered buds, and partial unfolding.',
        'limitations': 'Source leaf and wood faces, normals, and atlas preserved. Showy sepals are inferred from source floret locations; their expanded head envelopes, size, opening order, attachment and timing are illustrative. No measured organ anatomy, bloom date, or animated bloom color.',
        'references': [
            'https://active.inspection.gc.ca/english/plaveg/pbrpov/cropreport/hydr/app00007422e.shtml',
            'https://www.rhs.org.uk/plants/326898/hydrangea-arborescens-abetwo/details',
            'https://www.provenwinnerscolorchoice.com/product/incrediball-smooth-hydrangea/',
            'https://www.chicagobotanic.org/plant-information/plant-finder/hydrangea-arborescens-abetwo-smooth-hydrangea',
        ],
    }
