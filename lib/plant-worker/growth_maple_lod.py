"""Exact-source foliage-safe LOD canary: support-sector thinning + stalk-anchored area compensation.

Derived from a verified mature stage, preserving each structural triangle and the
stage's minimum/maximum per axis. Texture atlas and source material are reused.
Only this exact source stage is authorized by the pilot; a different master
requires independently qualifying its topology and atlas region.
"""
import array
import collections
import hashlib
import json
import math
from pathlib import Path
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

import bpy
from mathutils import Vector
from mathutils.kdtree import KDTree

from growth_maple_profile import source_components
from growth_stages import ground_anchor, reset_and_import, snapshot, matches, meshes, run_converter
from growth_visual_derivative import render
from growth_ar_derivative import alpha_inventory, alpha_shader_inventory, geometry_inventory, verify_geometry

MASTER_HASH = '5bc261c3166132572d7f7dfbf71a2de50f68618095cae7d3cace812b0a9e02a4'
FRACTION = .78
SCALE_LIMIT = 1.0


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def classify(mesh, points):
    uv = mesh.uv_layers.active
    if uv is None:
        raise RuntimeError('Source atlas UVs required.')
    triangles = mesh.loop_triangles
    structure, cards = [], []
    for indices, faces in source_components(mesh):
        corners = [loop for face in faces for loop in triangles[face].loops]
        if len(faces) == 2 and all(uv.data[loop].uv.x > .48 for loop in corners):
            edge_points = {}
            for corner in sorted(corners, key=lambda i: uv.data[i].uv.y):
                point = points[mesh.loops[corner].vertex_index]
                edge_points.setdefault(tuple(round(float(v), 6) for v in point), point)
            edge = list(edge_points.values())[:2]
            if len(edge) != 2:
                raise RuntimeError('Missing distinct stalk edge.')
            cards.append((indices, sorted(faces), sum(edge, Vector()) / 2))
        else:
            structure.append((indices, sorted(faces)))
    if len(cards) != 2784 or len(structure) != 767:
        raise RuntimeError(f'Unexpected source inventory: {len(cards)} cards, {len(structure)} structure.')
    return structure, cards


def make_candidate(obj, bounds, anchor, scale_limit):
    mesh = obj.data
    world = obj.matrix_world.copy()
    inverse = world.inverted()
    points = [world @ vertex.co for vertex in mesh.vertices]
    structure, cards = classify(mesh, points)
    uv_layer = mesh.uv_layers.active
    triangles = mesh.loop_triangles
    support_ids = [index for indices, _ in structure for index in indices]
    tree = KDTree(len(support_ids))
    for i in support_ids:
        tree.insert(points[i], i)
    tree.balance()

    height = bounds['heightM']
    lo, hi = bounds['minimumM'], bounds['maximumM']
    sectors = collections.defaultdict(list)
    compulsory = set()
    for card_id, (indices, _, base) in enumerate(cards):
        nearest, _, distance = tree.find(base)
        # Preserve ambiguous source supports unchanged. Preserve the source
        # extrema unchanged so stage dimensions and origin cannot shrink.
        extent = any(abs(points[i][axis] - extreme) < 1e-6
                     for i in indices for axis in range(3)
                     for extreme in (lo[axis], hi[axis]))
        if extent or distance > .045 * height:
            compulsory.add(card_id)
            continue
        support = nearest - anchor
        angle = math.atan2(support.y, support.x)
        sector = (int((angle + math.pi) / (2 * math.pi) * 8) % 8,
                  min(3, max(0, int(support.z / height * 4))))
        signature = ','.join(str(round(float(value), 6)) for value in base)
        ranking = hashlib.sha256(signature.encode()).hexdigest()
        sectors[sector].append((ranking, card_id))

    selected = set(compulsory)
    for cohort in sectors.values():
        keep = max(1, math.ceil(len(cohort) * FRACTION))
        selected.update(card_id for _, card_id in sorted(cohort)[:keep])

    vertices, faces_out, uvs_out, smoothing, normals = [], [], [], [], []
    material = mesh.materials[0]
    corner_normals = [normal.vector.copy() for normal in mesh.corner_normals]

    def add(indices, faces, transform):
        remap = {i: len(vertices) + j for j, i in enumerate(indices)}
        vertices.extend(transform(i) for i in indices)
        for index in faces:
            tri = triangles[index]
            faces_out.append(tuple(remap[i] for i in tri.vertices))
            uvs_out.append([uv_layer.data[loop].uv.copy() for loop in tri.loops])
            smoothing.append(mesh.polygons[tri.polygon_index].use_smooth)
            normals.extend(corner_normals[loop] for loop in tri.loops)

    for indices, faces in structure:
        add(indices, faces, lambda i: mesh.vertices[i].co.copy())
    structural_count = len(faces_out)

    sizes = []
    for card_id in sorted(selected):
        indices, faces, base = cards[card_id]
        scale = 1. if card_id in compulsory else scale_limit
        # Enlarge around each card's stalk midpoint while clamping its scale
        # to the original axis-aligned stage envelope. No post-resize or
        # displacement of wood, roots, attachment midpoint, or world pivot.
        for index in indices:
            delta = points[index] - base
            for axis in range(3):
                if delta[axis] > 1e-10:
                    max_scale = (hi[axis] - base[axis]) / delta[axis]
                elif delta[axis] < -1e-10:
                    max_scale = (lo[axis] - base[axis]) / delta[axis]
                else:
                    continue
                scale = min(scale, max_scale)
        scale = max(1., scale)
        sizes.append(scale)
        add(indices, faces, lambda i: inverse @ (base + (points[i] - base) * scale))

    candidate = bpy.data.meshes.new('Moderate maple LOD')
    candidate.from_pydata(vertices, [], faces_out)
    candidate.update()
    candidate.materials.append(material)
    uv_out = candidate.uv_layers.new(name=uv_layer.name)
    for polygon, corners, smooth in zip(candidate.polygons, uvs_out, smoothing):
        polygon.use_smooth = smooth
        for loop, uv in zip(polygon.loop_indices, corners):
            uv_out.data[loop].uv = uv
    # Each retained card receives a uniform local-space enlargement. Its
    # normal directions are unchanged. Preserve original split normals.
    candidate.normals_split_custom_set(normals)
    obj.data = candidate
    return {
        'sourceCards': len(cards), 'retainedCards': len(selected),
        'sourceStructureComponents': len(structure),
        'retainedStructureComponents': len(structure),
        'preservedExtremaOrAmbiguousCards': len(compulsory),
        'retainedStructuralTriangles': structural_count,
        'candidateTrianglesExpected': structural_count + len(selected) * 2,
        'targetFraction': FRACTION,
        'maximumScaleRequested': scale_limit,
        'maxScaleActual': max(sizes), 'meanScaleActual': sum(sizes) / len(sizes),
        'meanAreaScaleActual': sum(scale ** 2 for scale in sizes) / len(sizes),
        'sectorCount': len(sectors),
        'method': 'Preserve all source wood, uncertain/extremal cards and a deterministic moderate subset by support sector; no leaf enlargement or geometry scaling.',
    }


def alpha_mask(path):
    image = bpy.data.images.load(str(path), check_existing=False)
    try:
        width,height=image.size
        pixels=array.array('f',[0])*len(image.pixels)
        image.pixels.foreach_get(pixels)
        return (width,height),bytes(value >= .5 for value in pixels[3::4])
    finally:
        bpy.data.images.remove(image)


def silhouette_metrics(master_views,candidate_views):
    results=[]
    for angle in (0,90,180,270):
        size,source=alpha_mask(master_views[angle])
        candidate_size,candidate=alpha_mask(candidate_views[angle])
        if candidate_size!=size:
            raise RuntimeError('Matched silhouette image sizes differ.')
        intersection=sum(a and b for a,b in zip(source,candidate))
        union=sum(a or b for a,b in zip(source,candidate))
        area=sum(source)
        if not area or not union:
            raise RuntimeError('Empty source or candidate silhouette.')
        iou=intersection/union
        results.append({'azimuthDegrees':angle,'iou':iou,'coverageRatio':sum(candidate)/area,
                        'masterFile':master_views[angle].name,'candidateFile':candidate_views[angle].name})
    return results


def main(source,output,configuration,receipt_path):
    if sha(source)!=MASTER_HASH:
        raise RuntimeError('Exact tested mature maple master hash mismatch.')
    target=json.loads(configuration.read_text())['target']
    objects=reset_and_import(source)
    original=snapshot(objects)
    if not matches(original,target) or len(objects)!=1 or len(objects[0].data.materials)!=1:
        raise RuntimeError('Exact source layout or recorded mature stage dimensions differ.')
    source_alpha=alpha_inventory(objects)
    source_shader=alpha_shader_inventory(objects)
    anchor=ground_anchor(objects,original)
    detail=make_candidate(objects[0],original,anchor,SCALE_LIMIT)
    candidate_points,candidate_triangles=geometry_inventory(objects)
    glb=output/'candidate.glb'
    exported=bpy.ops.export_scene.gltf(filepath=str(glb),export_format='GLB',export_texcoords=True,export_normals=True,export_extras=True)
    if 'FINISHED' not in exported or not glb.is_file():
        raise RuntimeError('Missing candidate GLB.')
    objects=reset_and_import(glb)
    actual=snapshot(objects)
    error=max(abs(a-b) for key in ('minimumM','maximumM') for a,b in zip(original[key],actual[key]))
    if error>1e-5 or actual['triangles']!=detail['candidateTrianglesExpected'] or actual['triangles']>=original['triangles']:
        raise RuntimeError('LOD geometry did not reduce triangles while preserving exact stage envelope.')
    tolerance=max(1e-5,original['heightM']*1e-5)
    glb_drift=verify_geometry(objects,candidate_points,candidate_triangles,tolerance)
    if not set(source_alpha).issubset(alpha_inventory(objects)) or source_shader!=alpha_shader_inventory(objects):
        raise RuntimeError('LOD GLB changed source transparency texture or connection.')
    master_dir=output/'master-views';master_dir.mkdir()
    candidate_dir=output/'candidate-views';candidate_dir.mkdir()
    _,_,_,master_square,master_views=render(source,master_dir)
    _,_,_,candidate_square,candidate_views=render(glb,candidate_dir)
    if abs(master_square-candidate_square)>1e-5:
        raise RuntimeError('Matched silhouette cameras differ.')
    metrics=silhouette_metrics(master_views,candidate_views)
    if min(item['iou'] for item in metrics)<.9:
        raise RuntimeError('Moderate LOD did not meet four-view silhouette IoU >= 0.90.')
    usd=output/'candidate.usdz';preview=output/'preview.png'
    run_converter(glb,usd,preview,preserve_textures=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    imported=bpy.ops.wm.usd_import(filepath=str(usd))
    if 'FINISHED' not in imported:
        raise RuntimeError('Native LOD import failed.')
    bpy.context.view_layer.update()
    objects=meshes();native=snapshot(objects)
    if not matches(native,target) or native['triangles']!=actual['triangles'] or max(abs(a-b) for key in ('minimumM','maximumM') for a,b in zip(original[key],native[key]))>1e-5:
        raise RuntimeError('Native LOD changed stage bounds or expected geometry.')
    native_drift=verify_geometry(objects,candidate_points,candidate_triangles,tolerance)
    native_alpha=alpha_inventory(objects);native_shader=alpha_shader_inventory(objects)
    if not set(source_alpha).issubset(native_alpha) or native_shader[0]<source_shader[0] or not set(source_shader[1]).issubset(native_shader[1]):
        raise RuntimeError('Native LOD lost source transparency.')
    files=[glb,usd,preview,*master_views.values(),*candidate_views.values()]
    receipt={'verified':True,'sourceSha256':sha(source),'scriptSha256':sha(Path(__file__)),'target':target,
             'source':original,'actual':actual,'native':native,'maximumBoundDriftM':error,
             'maximumGlbVertexDriftM':glb_drift,'maximumNativeVertexDriftM':native_drift,
             'alphaTextureChannelsVerified':True,'triangleGeometryVerified':True,'usdzPlacementVerified':True,
             'sourceAlpha8BitInventory':source_alpha,'nativeAlpha8BitInventory':native_alpha,
             'silhouetteThreshold':.5,'silhouetteMinimumIoURequired':.9,'silhouetteMetrics':metrics,
             'artifacts':{str(p.relative_to(output)):{'sha256':sha(p),'bytes':p.stat().st_size} for p in files},**detail}
    receipt_path.write_text(json.dumps(receipt,indent=2))

if __name__=='__main__':
    args=[Path(arg).resolve() for arg in sys.argv[sys.argv.index('--')+1:]]
    try:
        main(*args)
    except Exception as error:
        args[-1].write_text(json.dumps({'verified':False,'reason':str(error)}))
        raise
