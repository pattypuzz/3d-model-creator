"""Conservative topology cleanup for a static botanical GLB, with roundtrip verification.

Only zero-area faces and exact duplicate vertices with identical UV, normal and
material signatures are eligible. A second GLB import must retain every
nondegenerate world-space triangle, texture, shader and object origin.
"""
import array
import collections
import hashlib
import json
import math
import sys
from pathlib import Path

import bmesh
import bpy


def import_glb(file_path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    result = bpy.ops.import_scene.gltf(filepath=str(file_path), merge_vertices=False)
    if 'FINISHED' not in result:
        raise RuntimeError('GLB import did not complete.')
    bpy.context.view_layer.update()
    return sorted((obj for obj in bpy.context.scene.objects if obj.type == 'MESH'), key=lambda obj: obj.name)


def rounded(values, precision=6):
    return tuple(round(float(value), precision) for value in values)


def shader_signature(material):
    if not material:
        return None
    nodes = []
    if material.node_tree:
        for node in material.node_tree.nodes:
            inputs = []
            for socket in node.inputs:
                if socket.is_linked or not hasattr(socket, 'default_value'):
                    continue
                value = socket.default_value
                if isinstance(value, (int, float)):
                    value = round(float(value), 6)
                elif hasattr(value, '__iter__'):
                    value = rounded(value)
                else:
                    continue
                inputs.append((socket.name, value))
            image_signature = None
            if node.type == 'TEX_IMAGE' and node.image:
                image = node.image
                if not image.size[0] or not image.size[1] or len(image.pixels) > 128_000_000:
                    raise RuntimeError('Texture cannot be verified safely.')
                pixels = array.array('f', [0]) * len(image.pixels)
                image.pixels.foreach_get(pixels)
                image_signature = (tuple(image.size), image.colorspace_settings.name, hashlib.sha256(pixels.tobytes()).hexdigest())
            nodes.append((node.name, node.type, sorted(inputs), image_signature))
        links = sorted((link.from_node.name, link.from_socket.name, link.to_node.name, link.to_socket.name) for link in material.node_tree.links)
    else:
        links = []
    transparency = (str(getattr(material, 'surface_render_method', '')), bool(getattr(material, 'use_backface_culling', False)))
    return repr((material.name, transparency, sorted(nodes), links))


def geometry_snapshot(objects, tolerance):
    triangles = collections.Counter()
    bounds_min = [math.inf] * 3
    bounds_max = [-math.inf] * 3
    total_vertices = 0
    total_faces = 0
    degenerates = 0
    origins = []
    transforms = sorted((obj.name, obj.parent.name if obj.parent else None, tuple(rounded(row,6) for row in obj.matrix_world)) for obj in bpy.context.scene.objects)
    shaders = {}
    for obj in objects:
        mesh = obj.data
        if mesh.shape_keys or mesh.color_attributes:
            raise RuntimeError('Shape keys and vertex colors are not supported for conservative repair.')
        uv_layers = list(mesh.uv_layers)
        mesh.calc_loop_triangles()
        total_vertices += len(mesh.vertices)
        origins.append((obj.name, rounded(tuple(obj.matrix_world.translation), 6)))
        world = [obj.matrix_world @ vertex.co for vertex in mesh.vertices]
        for point in world:
            for axis in range(3):
                bounds_min[axis] = min(bounds_min[axis], point[axis])
                bounds_max[axis] = max(bounds_max[axis], point[axis])
        for material in mesh.materials:
            if material and material.name not in shaders:
                shaders[material.name] = shader_signature(material)
        for triangle in mesh.loop_triangles:
            total_faces += 1
            a,b,c = (world[index] for index in triangle.vertices)
            if (b-a).cross(c-a).length <= tolerance * tolerance:
                degenerates += 1
                continue
            polygon = mesh.polygons[triangle.polygon_index]
            material = mesh.materials[polygon.material_index] if polygon.material_index < len(mesh.materials) else None
            corners = []
            for loop_index in triangle.loops:
                loop = mesh.loops[loop_index]
                normal = mesh.corner_normals[loop_index].vector
                corners.append((rounded(world[loop.vertex_index]), rounded(normal,5), tuple(rounded(layer.data[loop_index].uv,6) for layer in uv_layers)))
            winding = min(tuple(corners[i:] + corners[:i]) for i in range(3))
            triangles[(obj.name, material.name if material else '', winding)] += 1
    if not total_faces or not total_vertices or not triangles:
        raise RuntimeError('The model contains no nondegenerate triangle geometry.')
    return {
        'public': {'vertices':total_vertices,'triangles':total_faces,'degenerateTriangles':degenerates,'minimumM':bounds_min,'maximumM':bounds_max,'meshInstances':len(objects),'origins':origins,'worldTransforms':transforms},
        'triangles':triangles, 'shaders':shaders,
    }


def clean_mesh(obj, tolerance):
    mesh = obj.data
    if mesh.users != 1 or mesh.shape_keys or mesh.color_attributes:
        raise RuntimeError('Shared or attributed meshes are not supported by this repair.')
    if any(len(face.vertices) != 3 for face in mesh.polygons):
        raise RuntimeError('The imported mesh contains nontriangular faces.')
    bm = bmesh.new()
    try:
        bm.from_mesh(mesh)
        bm.verts.ensure_lookup_table()
        bm.faces.ensure_lookup_table()
        degenerate_faces = []
        for face in bm.faces:
            a,b,c = (obj.matrix_world @ vertex.co for vertex in face.verts)
            if (b-a).cross(c-a).length <= tolerance * tolerance:
                degenerate_faces.append(face)
        if degenerate_faces:
            bmesh.ops.delete(bm, geom=degenerate_faces, context='FACES_ONLY')
        duplicates = {}
        # BMesh does not preserve authored split normals during arbitrary welds.
        # Only exact duplicate positions and matching loop signatures are safe.
        if not mesh.has_custom_normals:
            layers = list(bm.loops.layers.uv.values())
            for vertex in bm.verts:
                if not vertex.link_loops:
                    continue
                loop_signatures = set()
                for loop in vertex.link_loops:
                    uv = tuple(tuple(loop[layer].uv) for layer in layers)
                    loop_signatures.add((loop.face.material_index, loop.face.smooth, uv))
                if len(loop_signatures) != 1:
                    continue
                signature = (tuple(vertex.co), rounded(vertex.normal,7), next(iter(loop_signatures)))
                target = duplicates.get(signature)
                if target is None:
                    duplicates[signature] = vertex
                else:
                    duplicates[vertex] = target
            weld_map = {key:value for key,value in duplicates.items() if isinstance(key,bmesh.types.BMVert)}
        else:
            weld_map = {}
        if weld_map:
            bmesh.ops.weld_verts(bm, targetmap=weld_map)
        if degenerate_faces or weld_map:
            bm.to_mesh(mesh)
            mesh.update()
        return len(degenerate_faces), len(weld_map)
    finally:
        bm.free()


def verify(before, after, tolerance):
    if before['triangles'] != after['triangles']:
        raise RuntimeError('Nondegenerate geometry, winding, UV, normal, or material assignment changed.')
    if before['shaders'] != after['shaders']:
        raise RuntimeError('Material graphs or texture pixels changed during roundtrip.')
    a,b = before['public'],after['public']
    if a['origins'] != b['origins'] or a['worldTransforms'] != b['worldTransforms'] or a['meshInstances'] != b['meshInstances']:
        raise RuntimeError('Object count or world-space pivot changed.')
    if max(abs(x-y) for key in ('minimumM','maximumM') for x,y in zip(a[key],b[key])) > tolerance:
        raise RuntimeError('Geometry bounds or world scale changed.')


def main():
    source, candidate, receipt = map(Path,sys.argv[sys.argv.index('--')+1:])
    try:
        objects = import_glb(source)
        if not objects:
            raise RuntimeError('Source has no mesh objects.')
        # Zero-area tolerance is sub-micron in world units, never a simplification pass.
        tolerance = 1e-7
        before = geometry_snapshot(objects,tolerance)
        removed = [clean_mesh(obj,tolerance) for obj in objects]
        faces = sum(item[0] for item in removed)
        vertices = sum(item[1] for item in removed)
        if not faces and not vertices:
            raise RuntimeError('No safe improvement found: no eligible degenerate faces or exact duplicate vertices.')
        intermediate = geometry_snapshot(objects,tolerance)
        verify(before,intermediate,1e-6)
        result = bpy.ops.export_scene.gltf(filepath=str(candidate),export_format='GLB',export_texcoords=True,export_normals=True,export_extras=True)
        if 'FINISHED' not in result or not candidate.is_file():
            raise RuntimeError('Blender did not export the repaired model.')
        after = geometry_snapshot(import_glb(candidate),tolerance)
        verify(before,after,1e-6)
        a,b=before['public'],after['public']
        if b['triangles'] > a['triangles'] or b['vertices'] > a['vertices'] or not (b['triangles'] < a['triangles'] or b['vertices'] < a['vertices']):
            raise RuntimeError('The exported model has no measurable triangle or vertex improvement.')
        receipt.write_text(json.dumps({'verified':True,'method':'Blender exact duplicate vertices and zero-area triangle repair','before':a,'after':b,'removedDegenerateFaces':faces,'weldedDuplicateVertices':vertices,'attributeVerification':'All nondegenerate triangle world positions, oriented winding, corner normals, UVs and material assignments matched; shaders, original texture pixels and object pivots matched.','compression':'Blender GLB export; geometry may be uncompressed.'},indent=2))
    except Exception as error:
        receipt.write_text(json.dumps({'verified':False,'reason':str(error)},indent=2))
        raise


if __name__=='__main__':
    main()
