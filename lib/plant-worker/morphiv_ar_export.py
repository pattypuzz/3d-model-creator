"""Convert a static edited GLB and independently check native placement and alpha."""
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))

import bpy
from growth_ar_derivative import (alpha_inventory, alpha_shader_inventory,
                                  geometry_inventory, verify_geometry, sha)
from growth_stages import meshes, reset_and_import, run_converter
from native_vertex_colors import verify_native_vertex_colors
from native_material_audit import audit_materials, read_glb, shader_value
from native_normal_repair import repair_zero_normals
from triangle_roundtrip import match_triangles
from pxr import Usd, UsdGeom, UsdShade


def bounds(points):
    if not points:
        raise RuntimeError('Model has no source geometry.')
    lo = [min(point[i] for point in points) for i in range(3)]
    hi = [max(point[i] for point in points) for i in range(3)]
    return {'minimumM': lo, 'maximumM': hi}


def triangle_corners(points, triangles):
    return [tuple(points[index] for index in indices)
            for indices, count in triangles.items() for _ in range(count)]


def audit_scalar_material(source, output):
    """Verify a single assigned, texture-free metallic-roughness surface."""
    doc, _ = read_glb(source)
    primitives = [primitive for mesh in doc.get('meshes', []) for primitive in mesh['primitives']]
    used = {primitive.get('material') for primitive in primitives}
    if len(used) != 1 or None in used or any('COLOR_0' in primitive['attributes'] for primitive in primitives):
        return None
    material = doc['materials'][next(iter(used))]
    pbr = material.get('pbrMetallicRoughness', {})
    if material.get('extensions') or any(key.endswith('Texture') for key in material) or any(key.endswith('Texture') for key in pbr):
        return None
    stage = Usd.Stage.Open(str(output))
    if not stage:
        raise RuntimeError('Cannot open converted scalar material stage.')
    if any(prim.IsA(UsdGeom.Subset) for prim in stage.Traverse()):
        return None
    meshes = [UsdGeom.Mesh(prim) for prim in stage.Traverse() if prim.IsA(UsdGeom.Mesh)]
    bindings = [UsdShade.MaterialBindingAPI(mesh.GetPrim()).ComputeBoundMaterial()[0] for mesh in meshes]
    if not bindings or not all(bindings) or len({str(binding.GetPath()) for binding in bindings}) != 1:
        raise RuntimeError('Scalar surface lost its expected shared material binding.')
    if any(bool(mesh.GetDoubleSidedAttr().Get()) != bool(material.get('doubleSided', False)) for mesh in meshes):
        raise RuntimeError('Scalar surface double-sided state changed.')
    surface, _, _ = bindings[0].ComputeSurfaceSource()
    if not surface or surface.GetIdAttr().Get() != 'UsdPreviewSurface':
        raise RuntimeError('Scalar material lost its USD Preview Surface.')
    color = pbr.get('baseColorFactor', [1, 1, 1, 1])
    alpha_mode = material.get('alphaMode', 'OPAQUE')
    expected = {'diffuseColor': color[:3], 'metallic': pbr.get('metallicFactor', 1),
                'roughness': pbr.get('roughnessFactor', 1), 'opacity': 1 if alpha_mode == 'OPAQUE' else color[3],
                'opacityThreshold': material.get('alphaCutoff', .5) if alpha_mode == 'MASK' else 0,
                'emissiveColor': material.get('emissiveFactor', [0, 0, 0])}
    values = {}
    for name, target in expected.items():
        shader_input = surface.GetInput(name)
        if shader_input and shader_input.GetConnectedSource():
            raise RuntimeError('Unexpected texture connection on scalar ' + name)
        # Blender omits zero emissive and zero alpha cutoff inputs. Require
        # authored values for the four primary edited PBR inputs.
        defaults = {'emissiveColor': [0, 0, 0], 'opacityThreshold': 0}
        actual = shader_value(surface, name, defaults.get(name))
        if actual is None:
            raise RuntimeError('Native scalar material is missing ' + name)
        if isinstance(target, list):
            actual = list(actual)
            matches = len(actual) == len(target) and all(abs(a - b) <= 1e-6 for a, b in zip(actual, target))
        else:
            actual = float(actual)
            matches = abs(actual - target) <= 1e-6
        if not matches:
            raise RuntimeError('Native scalar material changed ' + name)
        values[name] = actual
    normal = surface.GetInput('normal')
    if normal and normal.GetConnectedSource():
        raise RuntimeError('Unexpected normal texture on scalar material.')
    if abs(float(shader_value(surface, 'clearcoat', 0))) > 1e-6 or int(shader_value(surface, 'useSpecularWorkflow', 0)) != 0:
        raise RuntimeError('Native scalar material introduced a different surface model.')
    return {'status': 'verified-scalar-bindings', 'material': str(bindings[0].GetPath()),
            'meshCount': len(meshes), 'values': values, 'alphaMode': alpha_mode,
            'opticalAppearance': 'unverified', 'devicePlayback': 'unverified'}


def main(source, output, receipt):
    original_objects = reset_and_import(source)
    points, triangles = geometry_inventory(original_objects)
    original_bounds = bounds(points)
    original_alpha = alpha_inventory(original_objects)
    original_shader = alpha_shader_inventory(original_objects)
    run_converter(source, output, None, preserve_textures=True)
    normals = repair_zero_normals(source, output)
    if normals['status'] == 'unverified':
        raise RuntimeError('Native surface normals failed verification: ' + normals['reason'])
    materials = audit_materials(source, output)
    if materials['status'] == 'unverified':
        materials = audit_scalar_material(source, output) or materials
    if materials['status'] == 'failed':
        raise RuntimeError('Native material binding failed verification: ' + materials.get('reason', 'unknown failure'))
    colors = verify_native_vertex_colors(source, output)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if 'FINISHED' not in bpy.ops.wm.usd_import(filepath=str(output)):
        raise RuntimeError('Native USDZ import failed.')
    bpy.context.view_layer.update()
    actual_objects = meshes()
    actual_points, actual_triangles = geometry_inventory(actual_objects)
    actual_bounds = bounds(actual_points)
    extent = max(hi - lo for lo, hi in zip(original_bounds['minimumM'], original_bounds['maximumM']))
    tolerance = max(1e-5, extent * 1e-5)
    if any(abs(a - b) > tolerance for key in original_bounds for a, b in zip(original_bounds[key], actual_bounds[key])):
        raise RuntimeError('Native conversion changed model bounds or placement.')
    if sum(triangles.values()) != sum(actual_triangles.values()):
        raise RuntimeError('Native conversion changed triangle count.')
    method = 'world-vertex-index-multiset'
    try:
        drift = verify_geometry(actual_objects, points, triangles, tolerance)
    except RuntimeError as error:
        # Near-coincident source vertices can acquire different nearest-point IDs
        # after floating-point USD import, even when every surface corner is
        # preserved. Match every actual triangle to a distinct source triangle
        # at the same tolerance. Count and bound checks above remain mandatory.
        if str(error) != 'AR derivative triangle geometry differs from the approved master.':
            raise
        drift = match_triangles(triangle_corners(points, triangles),
                                triangle_corners(actual_points, actual_triangles), tolerance)
        method = 'bijective-world-triangle-corner-multiset'
    if not set(original_alpha).issubset(alpha_inventory(actual_objects)):
        raise RuntimeError('Native conversion lost decoded source alpha.')
    actual_shader = alpha_shader_inventory(actual_objects)
    if actual_shader[0] < original_shader[0] or not set(original_shader[1]).issubset(actual_shader[1]):
        raise RuntimeError('Native conversion lost source transparency connections.')
    receipt.write_text(json.dumps({'verified': True, 'sourceSHA256': sha(source), 'usdzSHA256': sha(output),
                                   'sourceBounds': original_bounds, 'actualBounds': actual_bounds,
                                   'triangles': sum(triangles.values()), 'maximumWorldVertexDriftM': drift,
                                   'geometryVerificationMethod': method,
                                   'toleranceM': tolerance, 'alphaVerified': True,
                                   'nativeVertexColorVerification': colors, 'nativeMaterialAudit': materials,
                                   'nativeNormalRepair': normals}, indent=2))


if __name__ == '__main__':
    args = list(map(Path, sys.argv[sys.argv.index('--') + 1:]))
    try:
        main(*args)
    except Exception as error:
        args[-1].write_text(json.dumps({'verified': False, 'reason': str(error)}))
        raise
