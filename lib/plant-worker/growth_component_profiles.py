"""Opt-in, exact-source visual morphology estimates for four benchmarked assets.

Components are inferred from source topology and atlas colors. They are not
measured botanical organs, validated calendar ages, or flowering predictions.
"""
import array
import collections
import hashlib
import math
import statistics
from pathlib import Path

import bmesh
import bpy
from mathutils import Vector
from mathutils.kdtree import KDTree
from mathutils.bvhtree import BVHTree
from triangle_roundtrip import match_triangles
from rooted_component_selection import productive_closure, anchored_cohort, exact_atlas_organ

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
# Matched-season profiles recruit additional source cohorts across the stages;
# source-season flowering uses all proven supports and vegetative season uses none.
# These fractions are illustration parameters. Established foliage examples
# can vary terminal shoot occupancy while the catalog size remains constant.
PROFILES = {
    'hydrangea': ((.16, 1), (.34, 1), (.62, 1), (.78, 1), (1, 1), (1, 1), (1, 1)),
    'lavender': ((.20, 1), (.36, 1), (.55, 1), (.70, 1), (.83, 1), (.93, 1), (1, 1)),
    'pineapple-sage': ((.25, .10), (.60, .50), (.85, .80), (.96, .96), (1, 1), (1, 1), (1, 1)),
    'silver-bush-lupine': ((.25, 1), (.48, 1), (.78, 1), (.94, 1), (1, 1), (1, 1), (1, 1)),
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
        corners=[loop[uv_layer].uv for face in faces for loop in face.loops]
        u=sum(point.x for point in corners)/len(corners)
        v=1.-sum(point.y for point in corners)/len(corners)
        atlas_organ=exact_atlas_organ(kind,u,v,len(faces))
        if atlas_organ is not None:
            label=atlas_organ
        elif len(faces) <= 8 and strength > .55:
            label = 'flower'
        elif len(faces) > 8 and (kind in BRANCHED or high.z - low.z > .15 * height):
            label = 'stem'
        elif len(faces) <= 8:
            label = 'foliage'
        else:
            label = 'other'
        parts.append({'index': index, 'verts': group, 'points': points,
                      'center': center, 'lo': low, 'label': label, 'faces': tuple(faces)})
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


def select_parts(parts, stems, parents, kind, key, anchor, height, full_source=False):
    fraction, bloom_fraction = (1., 1.) if full_source else PROFILES[kind][STAGES.index(key)]
    variant = 'source-flowering-reference' if full_source else 'stage-profile'
    if kind == 'hydrangea' and key == 'atPlanting':
        bloom_fraction = 0.
        variant = 'pre-flowering'
    elif kind == 'lavender' and not full_source and key in ('atPlanting', 'year1'):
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


# Measured source-specific welded stem boundary scales (hydrangea/lavender p95,
# lupine median, because the upper quartile includes broad ambiguous geometry).
SOURCE_RING_CAP = {'hydrangea': .00482, 'lavender': .00273, 'silver-bush-lupine': .00640}
SOURCE_BASAL_LIMIT = {'hydrangea': .04, 'lavender': .10, 'silver-bush-lupine': .04}
CONTACT_EPSILON = .000003


def part_geometry(obj, part):
    vertices = list(part['verts'])
    lookup = {vertex:index for index,vertex in enumerate(vertices)}
    polygons = [tuple(lookup[vertex] for vertex in face.verts) for face in part['faces']]
    points = [obj.matrix_world @ vertex.co for vertex in vertices]
    edges = {tuple(sorted((lookup[edge.verts[0]],lookup[edge.verts[1]])))
             for vertex in vertices for edge in vertex.link_edges if edge.is_boundary}
    base = {index for edge in edges for index in edge}
    adjacent = {tuple(sorted((a,b))) for polygon in polygons if any(index in base for index in polygon)
                for a,b in zip(polygon,polygon[1:]+polygon[:1])}
    return points, polygons, sorted(edges), sorted(adjacent)


def surface_for(geometry):
    return BVHTree.FromPolygons(geometry[0],geometry[1],all_triangles=True)


def surface_contact(geometry, surface, boundary_only=False):
    points, _, boundary, adjacent = geometry
    edges = boundary if boundary_only and boundary else adjacent
    if not edges:
        edges = [(a,b) for face in geometry[1] for a,b in zip(face,face[1:]+face[:1])]
    best = None
    for a,b in edges:
        start,end = points[a],points[b]
        vector = end-start
        if vector.length:
            hit,_,_,_=surface.ray_cast(start,vector.normalized(),vector.length)
            if hit is not None:
                return 0.,Vector()
        for point in (start,(start+end)*.5,end):
            nearest,_,_,distance=surface.find_nearest(point)
            if nearest is not None and (best is None or distance<best[0]):
                best=(distance,nearest-point)
    if boundary_only:
        # A buried basal ring may contact the parent on a neighboring side face.
        for a,b in adjacent:
            start,end=points[a],points[b]
            vector=end-start
            if vector.length and surface.ray_cast(start,vector.normalized(),vector.length)[0] is not None:
                return 0.,Vector()
    if best is None:
        raise RuntimeError('Unable to measure source component surface attachment.')
    return best


def lowest_contact_height(geometry, surface):
    """Witness a retained organ or child contact on the original stem surface."""
    points, polygons, boundary, adjacent = geometry
    edges = adjacent or [(a, b) for face in polygons for a, b in zip(face, face[1:] + face[:1])]
    contacts = []
    for a, b in edges:
        start, end = points[a], points[b]
        vector = end - start
        if vector.length:
            hit, _, _, _ = surface.ray_cast(start, vector.normalized(), vector.length)
            if hit is not None:
                contacts.append(hit.z)
        for point in (start, (start + end) * .5, end):
            nearest, _, _, distance = surface.find_nearest(point)
            if nearest is not None and distance <= CONTACT_EPSILON:
                contacts.append(nearest.z)
    if not contacts:
        raise RuntimeError('Unable to locate a retained dependent contact before stem trimming.')
    return min(contacts)


def trim_stem_tip(obj, bm, part, cutoff):
    """Omit source geometry beyond a witnessed support plane, retaining source UVs."""
    verts = list(part['verts'])
    faces = list(part['faces'])
    if max((obj.matrix_world @ vertex.co).z for vertex in verts) <= cutoff + CONTACT_EPSILON:
        return False
    edges = {edge for vertex in verts for edge in vertex.link_edges}
    inverse = obj.matrix_world.inverted()
    result = bmesh.ops.bisect_plane(
        bm, geom=verts + list(edges) + faces,
        dist=CONTACT_EPSILON * .1,
        plane_co=inverse @ Vector((0., 0., cutoff)),
        plane_no=(obj.matrix_world.to_3x3().transposed() @ Vector((0., 0., 1.))).normalized(),
        clear_outer=True, clear_inner=False,
    )
    remaining = {vertex for vertex in verts if vertex.is_valid}
    remaining.update(item for item in result['geom_cut'] if isinstance(item, bmesh.types.BMVert) and item.is_valid)
    if not remaining:
        raise RuntimeError('Stem trimming removed an entire supported source component.')
    remaining_faces = {face for vertex in remaining for face in vertex.link_faces}
    bmesh.ops.triangulate(bm, faces=list(remaining_faces))
    part['verts'] = list(remaining)
    part['faces'] = tuple({face for vertex in remaining for face in vertex.link_faces})
    if not part['faces']:
        raise RuntimeError('Stem trimming removed all supported source faces.')
    return True


def translated_geometry(geometry, offset):
    return ([point+offset for point in geometry[0]],*geometry[1:])


def rooted_stage_parts(obj, bm, parts, kind, key, anchor, height, season='source'):
    fraction,bloom_fraction=PROFILES[kind][STAGES.index(key)]
    if season == 'vegetative':
        bloom_fraction = 0.
    stems=[part for part in parts if part['label']=='stem']
    by_id={part['index']:part for part in stems}
    geometry={part['index']:part_geometry(obj,part) for part in parts}
    surfaces={index:surface_for(geometry[index]) for index in by_id}
    cap=SOURCE_RING_CAP[kind]
    roots={part['index'] for part in stems if part['lo'].z-anchor.z<SOURCE_BASAL_LIMIT[kind]*height}
    if kind=='lavender':
        # The calibrated source contains independent shoot meshes whose lower
        # ends are distributed throughout the adult clump. Replant whole
        # selected shoots as ground-level cohorts for the early illustration.
        roots=set(by_id)
    if not roots:
        raise RuntimeError('No source basal stems eligible for rooted morphology.')
    parents={index:None for index in sorted(roots)}
    offsets={index:Vector((0.,0.,anchor.z-by_id[index]['lo'].z)) for index in roots}
    if kind=='lavender':
        compactness={'atPlanting':.79,'year1':.67,'year3':.55,'year5':.46,'year10':.40,'year20':.35,'mature':.30}[key]
        for index in roots:
            low=by_id[index]['lo']
            offsets[index].x=(anchor.x-low.x)*compactness
            offsets[index].y=(anchor.y-low.y)*compactness
    parent_gaps={}
    tree=KDTree(sum(len(part['points']) for part in stems))
    owner=[]
    for part in stems:
        for point in part['points']:
            tree.insert(point,len(owner));owner.append(part['index'])
    tree.balance()
    if kind in BRANCHED:
        remaining=sorted((part for part in stems if part['index'] not in roots),key=lambda part:(part['lo'].z,part['index']))
        for _ in range(8):
            deferred=[]
            for part in remaining:
                index=part['index'];geom=geometry[index]
                # Narrow ring-scale limit and source surface evidence, not an age/height proxy.
                ring_lengths=[(geom[0][a]-geom[0][b]).length for a,b in geom[2]]
                limit=min(cap,statistics.median(ring_lengths)) if ring_lengths else cap
                candidates={owner[hit[1]] for hit in tree.find_n(part['lo'],64)} & parents.keys()
                matches=[]
                for parent in candidates:
                    distance,delta=surface_contact(geom,surfaces[parent],True)
                    if distance<=limit:
                        matches.append((distance,parent,delta))
                if not matches:
                    deferred.append(part);continue
                distance,parent,delta=min(matches,key=lambda row:row[:2])
                parents[index]=parent;parent_gaps[index]=distance
                offsets[index]=offsets[parent]+delta
            if len(deferred)==len(remaining):break
            remaining=deferred
    # Select a smaller source-grounded scaffold, then retain the full ancestry.
    ranked=sorted((by_id[index] for index in parents),key=lambda part:(rank_key(part,anchor,height),part['index']))
    chosen={part['index'] for part in ranked[:max(2,round(fraction*len(ranked)))]}
    for index in tuple(chosen):
        while parents[index] is not None:
            index=parents[index];chosen.add(index)
    cohorts=collections.defaultdict(list)
    for part in parts:
        index=part['index']
        if part['label']=='stem':
            part['attachment']=index;part['distance']=0.;continue
        geom=geometry[index]
        samples=part['points'][::max(1,len(part['points'])//8)] + [part['lo'],part['center']]
        candidates={owner[hit[1]] for point in samples for hit in tree.find_n(point,4)}
        if not candidates:
            continue
        best=min(((surface_contact(geom,surfaces[parent]),parent) for parent in candidates),key=lambda row:(row[0][0],row[1]))
        (distance,delta),parent=best
        part['attachment']=parent;part['distance']=distance;part['snap']=delta
        cohorts[parent].append(part)
    if kind=='lavender':
        # Prefer the source's short, densely leaf-bearing cohorts and their
        # low crown foliage. Reproductive axes with only a stray upper leaf
        # do not represent a compact vegetative shoot.
        def leafy_shoot_order(index):
            stem=by_id[index]
            span=max(point.z for point in stem['points'])-stem['lo'].z
            supported=[part for part in cohorts[index] if part['label']=='foliage' and
                       part['distance']<=2*cap and part['lo'].z+part['snap'].z>=stem['lo'].z-3e-6]
            lower=sum(part['center'].z-stem['lo'].z<.35*span for part in supported)
            return (-lower,-len(supported)/max(span,.01*height),-len(supported),rank_key(stem,anchor,height),index)
        leaf_rich=sorted(roots,key=leafy_shoot_order)
        chosen=set(leaf_rich[:max(2,round(fraction*len(leaf_rich)))])
    if kind=='hydrangea':
        # Favor actual lower-crown leaf-bearing source branches. This fills the
        # exposed basal area using existing connected foliage, without changing
        # the adult source's angular woody scaffold or inventing organs.
        def lower_crown_order(index):
            leaves=[part for part in cohorts[index] if part['label']=='foliage' and part['distance']<=2*cap]
            low=sum(part['center'].z-anchor.z<=.55*height for part in leaves)
            return (-low,-len(leaves),rank_key(by_id[index],anchor,height),index)
        lower_crown=sorted(parents,key=lower_crown_order)
        chosen=set(lower_crown[:max(2,round(fraction*len(lower_crown)))])
        for index in tuple(chosen):
            while parents[index] is not None:
                index=parents[index];chosen.add(index)
    omitted_terminal_cohorts = []
    established_scenario = None
    if season == 'vegetative' and kind in ('hydrangea', 'silver-bush-lupine') and key in ('year10', 'year20', 'mature'):
        # Keep the established root and parent scaffold, and vary only whole
        # productive terminal shoots. Different canopy occupancy at the same
        # projected size illustrates possible shoot renewal (hydrangea) or
        # conditional branch retention (lupine). It is not a survival timeline.
        established_scenario = 'Full supported established crown'
        if key != 'mature':
            parent_ids = {parent for index, parent in parents.items() if index in chosen and parent is not None}
            terminal = [index for index in chosen-parent_ids-roots if any(
                part['label']=='foliage' and part['distance']<=2*cap for part in cohorts[index])]
            if len(terminal) >= 3:
                # Two competing crown orientations leave different actual
                # branch tips occupied. Whole connected shoots are omitted;
                # retained foliage never loses its supporting branch.
                axis = math.pi/8 if key == 'year10' else 5*math.pi/8
                direction = Vector((math.cos(axis), math.sin(axis), 0.))
                def terminal_order(index):
                    crown = by_id[index]['center'] - anchor
                    crown.z = 0.
                    return (-abs(crown.dot(direction)), index)
                ordered = sorted(terminal, key=terminal_order)
                omit_count = max(1, round(.23 * len(ordered)))
                omitted_terminal_cohorts = ordered[:omit_count]
                chosen.difference_update(omitted_terminal_cohorts)
                established_scenario = ('Alternative established shoot occupancy A' if key == 'year10'
                                        else 'Alternative established shoot occupancy B')
            else:
                established_scenario = 'Source lacks enough supported terminal shoots for an alternate established crown'
    supported_flower={index for index in chosen if any(part['label']=='flower' and part['distance']<=2*cap for part in cohorts[index])}
    variant='rooted-source-cohorts'
    if season=='vegetative':
        bloom_fraction=0.;variant='vegetative-season'
    flowers=sorted(supported_flower,key=lambda index:(rank_key(by_id[index],anchor,height),index))
    keep_bloom=set(flowers[:round(bloom_fraction*len(flowers))])
    keep_by_stem=collections.defaultdict(list)
    flower_offsets={}
    flower_links={}
    flower_omissions=0
    subgrade_foliage_omissions=0
    for index in chosen:
        for part in cohorts[index]:
            if part['label']!='flower' and part['distance']<=2*cap:
                if kind=='lavender':
                    # A dependent below the replanted shoot foot would move
                    # the final planting plane and expose the actual roots.
                    below_base=by_id[index]['lo'].z-(part['lo'].z+part['snap'].z)
                    if below_base>3e-6:
                        subgrade_foliage_omissions+=1
                        continue
                keep_by_stem[index].append(part)
        candidates={part['index']:part for part in cohorts[index] if part['label']=='flower'}
        if index not in keep_bloom or not candidates:
            continue
        anchor_card=min(candidates.values(),key=lambda part:(part['distance'],part['index']))
        offset=anchor_card['snap']
        parent_surface=surfaces[index]
        # Every retained flower either directly contacts its supporting stem or
        # connects to another proven card by actual source surface contact.
        seeds={card_id for card_id,part in candidates.items() if part['distance']<=2*cap and
               surface_contact(translated_geometry(geometry[card_id],offset),parent_surface)[0]<=CONTACT_EPSILON}
        if not seeds:
            flower_omissions+=len(candidates)
            continue
        bounds={card_id:tuple((min(point[axis] for point in geometry[card_id][0]),max(point[axis] for point in geometry[card_id][0])) for axis in range(3)) for card_id in candidates}
        card_surfaces={}
        def linked(a,b):
            if any(bounds[a][axis][1]+CONTACT_EPSILON<bounds[b][axis][0] or bounds[b][axis][1]+CONTACT_EPSILON<bounds[a][axis][0] for axis in range(3)):
                return False
            if a not in card_surfaces:card_surfaces[a]=surface_for(geometry[a])
            return surface_contact(geometry[b],card_surfaces[a])[0]<=CONTACT_EPSILON
        links=anchored_cohort(candidates,seeds,linked)
        flower_offsets[index]=offset
        flower_links.update(links)
        keep_by_stem[index].extend(candidates[card_id] for card_id in sorted(links))
        flower_omissions+=len(candidates)-len(links)
    keep_bloom={index for index in keep_bloom if index in flower_offsets}
    if kind=='silver-bush-lupine':
        for index in chosen-keep_bloom:
            keep_by_stem[index]=[part for part in keep_by_stem[index] if part['label']!='support-detail']
    # Eliminate unsupported naked terminal stems; preserve any stem needed to
    # support a retained descendant, independently of its own foliage.
    initial_chosen=set(chosen)
    productive=productive_closure(parents,chosen,{index:sum(part['label'] in ('foliage','flower') for part in items) for index,items in keep_by_stem.items()})
    if not productive:
        raise RuntimeError('No rooted source cohorts with supported foliage or blooms.')
    chosen=productive
    keep=[by_id[index] for index in sorted(chosen)]
    keep.extend(part for index in sorted(chosen) for part in keep_by_stem[index])
    kept={part['index'] for part in keep}
    discard=[part for part in parts if part['index'] not in kept]
    # Each connected bloom cohort receives one common anchor offset. All links
    # are remeasured after the inherited support movement and that translation.
    translated_surfaces={index:surface_for(translated_geometry(geometry[index],offsets[index])) for index in chosen}
    stem_gaps=[]
    organ_gaps=[]
    for index in chosen:
        parent=parents[index]
        if parent is not None:
            gap,_=surface_contact(translated_geometry(geometry[index],offsets[index]),translated_surfaces[parent],True)
            stem_gaps.append(gap)
        flower_surfaces={}
        for part in keep_by_stem[index]:
            adjustment=flower_offsets[index] if part['label']=='flower' else part['snap']
            support=translated_surfaces[index]
            if part['label']=='flower' and flower_links[part['index']] is not None:
                link=flower_links[part['index']]
                if link not in flower_surfaces:
                    flower_surfaces[link]=surface_for(translated_geometry(geometry[link],offsets[index]+adjustment))
                support=flower_surfaces[link]
            gap,_=surface_contact(translated_geometry(geometry[part['index']],offsets[index]+adjustment),support)
            organ_gaps.append(gap)
    if any(gap>CONTACT_EPSILON for gap in stem_gaps+organ_gaps):
        raise RuntimeError('Rooted source cohort failed its post-translation surface contact check.')
    inverse=obj.matrix_world.inverted()
    for part in keep:
        index=part['attachment'];offset=offsets[index]
        if part['label']=='flower':offset=offset+flower_offsets[index]
        elif part['label']!='stem':offset=offset+part['snap']
        for vertex in part['verts']:
            vertex.co=inverse @ (obj.matrix_world @ vertex.co+offset)
    stem_tips_trimmed=0
    if kind in ('lavender','silver-bush-lupine'):
        # Preserve the native dimensions of leaves and supporting axes. A
        # leafless reproductive extension must be removed, not compressed into
        # a broad green spike. Every retained descendant contributes a support
        # witness, including directly attached child stems.
        actual_geometry={part['index']:part_geometry(obj,part) for part in keep}
        actual_surfaces={index:surface_for(actual_geometry[index]) for index in chosen}
        children=collections.defaultdict(list)
        for index in chosen:
            if parents[index] is not None:
                children[parents[index]].append(index)
        for index in sorted(chosen-keep_bloom):
            support=actual_surfaces[index]
            dependent_ids=[part['index'] for part in keep_by_stem[index]] + children[index]
            if not dependent_ids:
                raise RuntimeError('Selected stem lacks a retained dependent organ or branch.')
            last_contact=max(lowest_contact_height(actual_geometry[dependent],support) for dependent in dependent_ids)
            cutoff=max(last_contact,by_id[index]['lo'].z+offsets[index].z)+cap
            stem_tips_trimmed+=trim_stem_tip(obj,bm,by_id[index],cutoff)
        if kind=='lavender':
            # All vertices of one retained shoot and its dependent leaves or
            # flowers share the same ground-anchored affine map, preserving
            # proven surface contacts. Variable shoot heights, more outward
            # tilt around the crown perimeter and no extension beyond the
            # final supporting leaf produce a layered vegetative mound.
            for index in sorted(chosen):
                root=by_id[index]['lo']+offsets[index]
                relative=root-anchor
                relative.z=0.
                radius=relative.length
                direction=relative.normalized() if radius>1e-6 else Vector((math.cos(index),math.sin(index),0.))
                spread=min(1.,radius/(.38*height))
                variation=(math.sin(index*2.3999632297)*.5+.5)
                compression=.62+.22*variation+.10*(1.-spread)
                tilt=(.10+.18*spread)*(.6+.4*variation)
                if index in keep_bloom:
                    compression=.86+.12*variation
                    tilt*=.35
                for part in [by_id[index],*keep_by_stem[index]]:
                    for vertex in part['verts']:
                        point=obj.matrix_world @ vertex.co
                        z=point.z-root.z
                        point+=direction*(tilt*z)
                        point.z=root.z+compression*z
                        vertex.co=inverse @ point
        # Recompute against the actual cut BMesh triangles. Any loss of a
        # retained native contact rejects this stage rather than hiding drift.
        actual_geometry={part['index']:part_geometry(obj,part) for part in keep}
        actual_surfaces={index:surface_for(actual_geometry[index]) for index in chosen}
        stem_gaps=[]
        organ_gaps=[]
        for index in chosen:
            if parents[index] is not None:
                gap,_=surface_contact(actual_geometry[index],actual_surfaces[parents[index]],True)
                stem_gaps.append(gap)
            for part in keep_by_stem[index]:
                support=actual_surfaces[index]
                if part['label']=='flower' and flower_links[part['index']] is not None:
                    support=surface_for(actual_geometry[flower_links[part['index']]])
                gap,_=surface_contact(actual_geometry[part['index']],support)
                organ_gaps.append(gap)
        if any(gap>CONTACT_EPSILON for gap in stem_gaps+organ_gaps):
            raise RuntimeError('Terminal source trimming failed final native surface contact verification.')
    return keep,discard,{
        'kind':kind,'variant':variant,'stemFraction':fraction,'bloomGroupFraction':bloom_fraction,
        'sourceStemSegments':len(stems),'sourceRootGroups':len(roots),'retainedStemSegments':len(chosen),
        'sourceInferredRootedStemSegments':len(parents),'retainedRootGroups':sum(index in roots for index in chosen),
        'retainedOrphanStemSegments':sum(parents[index] is not None and parents[index] not in chosen for index in chosen),
        'maxRetainedSourceParentGapM':max((parent_gaps.get(index,0.) for index in chosen),default=0.),
        'maxPostTranslationStemContactGapM':max(stem_gaps,default=0.),
        'retainedParentContactsMeasured':len(stem_gaps),
        'maxPostTranslationOrganAnchorGapM':max(organ_gaps,default=0.),
        'retainedOrganAnchorsMeasured':len(organ_gaps),
        'preResizeContactToleranceM':CONTACT_EPSILON,
        'sourceInferredFlowerGroups':sum(any(part['label']=='flower' for part in items) for items in cohorts.values()),
        'retainedInferredFlowerGroups':len(chosen & keep_bloom),
        'retainedConnectedFlowerCards':sum(part['label']=='flower' for part in keep),
        'unsupportedFlowerCardOmissions':flower_omissions,
        'sourceAttachmentRingCapM':cap,'maxDependentSourceSnapM':max((part['distance'] for part in keep if part['label']!='stem' and part['label']!='flower'),default=0.),
        'unsupportedTerminalStemOmissions':len(initial_chosen-chosen),
        **({'establishedArchitectureScenario': established_scenario,
            'establishedArchitectureBasis': ('Smooth hydrangea can replace or renew current-season shoots from a persistent crown; this is an illustrative occupancy alternative, not measured renewal at the labeled year.' if kind=='hydrangea' else 'A rounded woody shrub may have different supported branch occupancy under site and management differences. Each example is conditional on suitable establishment; individual survival and age are unknown.'),
            'omittedEstablishedTerminalCohortIDs': sorted(omitted_terminal_cohorts),
            'retainedSourceStemIDs': sorted(chosen)} if established_scenario is not None else {}),
        'estimate':True,'organIdentity':'Inferred source component groups; age, cultivar and anatomical identity unverified',
        **({'visualHold':'Revised layered rooted source crown requires independent actual visual review; cultivar, age and survival remain unverified.'} if kind=='lavender' else {}),
        **({'visualReviewNote':'Independent visual review of corrected source terminal trimming found the young vegetative shrub illustration acceptable; biological age and survival remain unverified.'} if kind=='silver-bush-lupine' and season=='vegetative' and key in ('atPlanting','year1') else {}),
        'juvenileShootCompression':kind=='lavender',
        **({'vegetativeStemTipsShortened':stem_tips_trimmed,'vegetativeTipMethod':'Cut nonflowering terminal stem geometry above measured retained dependent contacts with one source ring allowance; remeasure all contacts.'} if kind in ('lavender','silver-bush-lupine') else {}),
        **({'subgradeFoliageOmissions':subgrade_foliage_omissions,'subgradeFoliageMethod':'Omit whole dependents extending below the replanted stem foot by more than the contact tolerance.','juvenileShootTransform':'Whole leafy source cohorts distributed at ground level within a radial crown; each connected cohort receives one height and outward-tilt affine map after unsupported terminal extensions are trimmed. All retained contacts are remeasured.'} if kind=='lavender' else {}),
        **({'sourceReproductiveAtlasBound':True,'reproductiveScenario':'Source gray bud tiles and purple petals both classified as reproductive; stem-strip details alone do not justify retaining unsupported terminal stems.'} if kind=='silver-bush-lupine' else {}),
        **({'visualReviewNote':'Source has angular lower wood; actual lower-crown leaf-bearing rooted branches are prioritized while preserving the intact woody scaffold. Exact cultivar and juvenile naturalism require visual review.'} if kind=='hydrangea' and key in ('atPlanting','year1') else {}),
        'seasonScenario': ('Illustrative vegetative season; independent of landscape age' if season=='vegetative' else
                           'Illustrative source season; only proven attached reproductive groups retained; absence or abundance is not a calendar-age prediction'),
        'attachmentHeuristic':'Source boundary and neighboring face-surface contacts, root-cohort ground translations and inherited offsets; flowers retained in supported source cohorts',
    }


def world_triangles(objects):
    triangles=[]
    for obj in objects:
        obj.data.calc_loop_triangles()
        points=[tuple(obj.matrix_world @ vertex.co) for vertex in obj.data.vertices]
        triangles.extend(tuple(points[index] for index in triangle.vertices) for triangle in obj.data.loop_triangles)
    return triangles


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


def generate_stage(source, growth, key, out, profile, include_usdz, include_preview, season="source"):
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
        fraction,bloom_fraction=PROFILES[kind][STAGES.index(key)]
        if season == 'vegetative':
            bloom_fraction = 0.
        # Previous lavender flower-cohort edits failed contact verification.
        # Source season for this asset remains an intact conditional reference;
        # its vegetative series is the rooted morphology comparison.
        full_source = season=='source' and (kind=='lavender' or (kind in SOURCE_RING_CAP and fraction == 1.))
        rooted=kind in SOURCE_RING_CAP and not full_source and (fraction<1 or bloom_fraction<1)
        if rooted:
            keep,discard,detail=rooted_stage_parts(obj,bm,parts,kind,key,anchor,height,season=season)
            compact=True
        else:
            stems, parents = assign_attachments(parts, kind, height)
            keep, discard, stem_map, retained_bloom, detail = select_parts(parts, stems, parents, kind, key, anchor, height, full_source=full_source)
            compact = detail['variant'] == 'connected-juvenile'
            if compact:
                compact_lavender(obj, keep, stem_map, retained_bloom, key, anchor, height)
        if full_source:
            detail['visualHold']='Source flowering appearance and exact cultivar remain unverified independently of landscape age.'
            detail['seasonScenario']='Full original flowering geometry as a conditional source reference; no age-specific appearance or abundance implied.'
        if kind=='silver-bush-lupine':
            detail['visualHold']='Source geometry illustrates this shrub; the calendar age of maturity, 20-year survival of the same plant, and renewal morphology remain unverified.'
        if kind=='hydrangea':
            detail['visualHold']='Owner rejected age-linked late flower appearance and generic Annabelle source; cultivar identity and visual morphology require independent review.'
            detail['seasonScenario']='Matched foliage-season architecture; inspect the original flowering asset separately.' if season=='vegetative' else 'Conditional source flowering illustration independent of calendar age; no flower abundance timeline is inferred.'
        for label, subset in (('sourceComponents', parts), ('retainedComponents', keep),
                              ('removedComponents', discard)):
            detail[label] = dict(collections.Counter(part['label'] for part in subset))
        if discard:
            bmesh.ops.delete(bm, geom=[vertex for part in discard for vertex in part['verts']],
                             context='VERTS')
        if discard or compact:
            bm.to_mesh(obj.data)
            obj.data.update()
    finally:
        bm.free()
    milestone = growth[key]
    transformation = transform_stage(objects, milestone, milestone if rooted else growth['mature'], anchor, original)
    before_geometry = world_triangles(objects)
    expected_triangles = len(before_geometry)
    for scene_object in list(bpy.context.scene.objects):
        if scene_object not in objects:
            bpy.data.objects.remove(scene_object, do_unlink=True)
    glb = out / (key + '.glb')
    exported = bpy.ops.export_scene.gltf(filepath=str(glb), export_format='GLB',
                                        export_texcoords=True, export_normals=True, export_extras=True)
    if 'FINISHED' not in exported or not glb.is_file():
        raise RuntimeError('Failed to export morphology growth stage ' + key)
    actual_objects=reset_and_import(glb)
    actual = snapshot(actual_objects)
    geometry_tolerance=max(3e-7,max(milestone['heightFt'],milestone['spreadFt'])*.3048*5e-7)
    detail['maxLiveToSerializedTriangleCornerErrorM']=match_triangles(before_geometry,world_triangles(actual_objects),geometry_tolerance)
    detail['serializedGeometryTrianglesVerified']=expected_triangles
    detail['serializedGeometryToleranceM']=geometry_tolerance
    if rooted:
        # Crown fit is affine for these cohorts. Bound contact drift from the
        # measured pre-resize contact, worst axis scaling and measured GLB error.
        scale=max(transformation['heightScale'],transformation['spreadScale'])
        source_gap=max(detail['maxPostTranslationStemContactGapM'],detail['maxPostTranslationOrganAnchorGapM'])
        bound=source_gap*scale+2*detail['maxLiveToSerializedTriangleCornerErrorM']+2*geometry_tolerance
        detail['serializedContactUpperBoundEstimateM']=bound
        detail['serializedContactBoundMethod']='Pre-resize contact × affine scale, plus measured triangle roundtrip and floating-point allowance; not independently remeasured export contact.'
    if not matches(actual, milestone):
        raise RuntimeError('Roundtrip morphology stage dimensions or grounding differ from target.')
    if actual['triangles'] > original['triangles']:
        raise RuntimeError('Morphology stage exceeded original triangle budget.')
    detail['sourceSha256'] = file_hash(source)
    detail['scriptSha256'] = file_hash(__file__)
    detail['candidateSha256'] = file_hash(glb)
    detail['candidateBytes'] = glb.stat().st_size
    if season == 'vegetative':
        flower_changes = 'All stages compare the same foliage-season scenario. The original flowering appearance is an independent reference.'
    elif full_source:
        flower_changes = 'Original flowering geometry as a conditional appearance reference; landscape age does not establish flower timing or abundance.'
    else:
        flower_changes = 'Source-season illustration; flowering is conditional on available source cohorts, and landscape age does not establish flower timing or abundance.'
    detail['seasonProfile'] = season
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
