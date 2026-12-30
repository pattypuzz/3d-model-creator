"""Verify a reviewed growth master and convert it to a separate AR derivative."""
import array
import collections
import hashlib
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import bpy
from mathutils.kdtree import KDTree
from growth_stages import matches, meshes, reset_and_import, run_converter, snapshot


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def alpha_inventory(objects):
    """Fingerprint decoded 8-bit alpha of referenced transparent images."""
    images = {node.image for obj in objects for material in obj.data.materials
              if material and material.node_tree for node in material.node_tree.nodes
              if node.type == 'TEX_IMAGE' and node.image}
    inventory = set()
    for image in images:
        width, height = image.size
        if not width or not height or not image.pixels:
            continue
        count = len(image.pixels)
        if count != width * height * 4:
            raise RuntimeError('Unsupported texture pixel layout for alpha verification.')
        pixels = array.array('f', [0]) * count
        image.pixels.foreach_get(pixels)
        alpha = bytes(max(0, min(255, round(value * 255))) for value in pixels[3::4])
        if any(value != 255 for value in alpha):
            inventory.add((width, height, hashlib.sha256(alpha).hexdigest()))
    return sorted(inventory)


def geometry_inventory(objects):
    """Represent surface triangles by canonical world-space points."""
    points = []
    point_ids = {}
    triangles = collections.Counter()
    for obj in objects:
        mesh = obj.data
        mesh.calc_loop_triangles()
        ids = []
        for vertex in mesh.vertices:
            point = obj.matrix_world @ vertex.co
            key = tuple(float(value) for value in point)
            if key not in point_ids:
                point_ids[key] = len(points)
                points.append(point)
            ids.append(point_ids[key])
        for triangle in mesh.loop_triangles:
            triangles[tuple(sorted(ids[index] for index in triangle.vertices))] += 1
    return points, triangles


def verify_geometry(objects, source_points, source_triangles, tolerance):
    tree = KDTree(len(source_points))
    for index, point in enumerate(source_points):
        tree.insert(point, index)
    tree.balance()
    triangles = collections.Counter()
    maximum = 0.
    for obj in objects:
        mesh = obj.data
        mesh.calc_loop_triangles()
        ids = []
        for vertex in mesh.vertices:
            point = obj.matrix_world @ vertex.co
            _, index, distance = tree.find(point)
            if distance > tolerance:
                raise RuntimeError('AR derivative moved a source mesh vertex beyond geometric tolerance.')
            maximum = max(maximum, distance)
            ids.append(index)
        for triangle in mesh.loop_triangles:
            triangles[tuple(sorted(ids[index] for index in triangle.vertices))] += 1
    if triangles != source_triangles:
        raise RuntimeError('AR derivative triangle geometry differs from the approved master.')
    return maximum


def alpha_shader_inventory(objects):
    """Track active source transparency connections and scalar opacity values."""
    materials = {material for obj in objects for material in obj.data.materials if material and material.node_tree}
    linked_count = 0
    scalar_opacity = set()
    for material in materials:
        shader = next((node for node in material.node_tree.nodes if node.type == 'BSDF_PRINCIPLED'), None)
        if shader is None:
            continue
        alpha = shader.inputs['Alpha']
        if alpha.is_linked:
            linked_count += 1
        elif alpha.default_value < .99999:
            scalar_opacity.add(round(float(alpha.default_value), 5))
    return linked_count, sorted(scalar_opacity)


def main(source, config_path, usd, preview, receipt_path):
    config = json.loads(config_path.read_text())
    target = config['target']
    source_objects = reset_and_import(source)
    original = snapshot(source_objects)
    source_alpha = alpha_inventory(source_objects)
    source_alpha_shader = alpha_shader_inventory(source_objects)
    source_points, source_triangles = geometry_inventory(source_objects)
    if not matches(original, target):
        raise RuntimeError('Approved master is not at the selected stage dimensions and grounding.')
    run_converter(source, usd, preview, preserve_textures=True)
    from native_vertex_colors import verify_native_vertex_colors
    vertex_color_verification = verify_native_vertex_colors(source, usd)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    result = bpy.ops.wm.usd_import(filepath=str(usd))
    if 'FINISHED' not in result:
        raise RuntimeError('AR derivative import failed.')
    bpy.context.view_layer.update()
    candidate_objects = meshes()
    actual = snapshot(candidate_objects)
    candidate_alpha = alpha_inventory(candidate_objects)
    candidate_alpha_shader = alpha_shader_inventory(candidate_objects)
    if not matches(actual, target) or actual['triangles'] != original['triangles']:
        raise RuntimeError('AR derivative changed master triangle count, grounding or stage dimensions.')
    if not set(source_alpha).issubset(candidate_alpha):
        raise RuntimeError('AR derivative did not preserve every decoded source alpha texture at original size.')
    if candidate_alpha_shader[0] < source_alpha_shader[0] or not set(source_alpha_shader[1]).issubset(candidate_alpha_shader[1]):
        raise RuntimeError('AR derivative lost source transparency connections or scalar opacity.')
    tolerance = max(1e-5, original['heightM'] * 1e-5)
    position_drift = verify_geometry(candidate_objects, source_points, source_triangles, tolerance)
    receipt = {'verified': True, 'sourceSha256': sha(source), 'usdzSha256': sha(usd),
               'previewSha256': sha(preview), 'source': original, 'actual': actual,
               'target': target, 'sourceAlpha8BitInventory': source_alpha,
               'candidateAlpha8BitInventory': candidate_alpha,
               'alphaTextureChannelsVerified': True, 'usdzPlacementVerified': True,
               'sourceAlphaShaderInventory': source_alpha_shader, 'candidateAlphaShaderInventory': candidate_alpha_shader,
               'triangleGeometryVerified': True, 'maximumWorldVertexDriftM': position_drift, 'worldVertexToleranceM': tolerance,
               'usdzVertexColorVerification': vertex_color_verification,
               'workerSha256': sha(Path(__file__)),
               'converterSha256': sha(Path(__file__).with_name('growth_ar_converter.py')),
               'nativeVertexColorVerifierSha256': sha(Path(__file__).with_name('native_vertex_colors.py')),
               'growthHelperSha256': sha(Path(__file__).with_name('growth_stages.py'))}
    receipt_path.write_text(json.dumps(receipt, indent=2))


if __name__ == '__main__':
    args = list(map(Path, sys.argv[sys.argv.index('--')+1:]))
    try:
        main(*args)
    except Exception as error:
        args[-1].write_text(json.dumps({'verified': False, 'reason': str(error)}))
        raise
