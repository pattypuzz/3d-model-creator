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
from native_material_audit import audit_materials
from native_normal_repair import repair_zero_normals


def bounds(points):
    if not points:
        raise RuntimeError('Model has no source geometry.')
    lo = [min(point[i] for point in points) for i in range(3)]
    hi = [max(point[i] for point in points) for i in range(3)]
    return {'minimumM': lo, 'maximumM': hi}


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
    drift = verify_geometry(actual_objects, points, triangles, tolerance)
    if any(abs(a - b) > tolerance for key in original_bounds for a, b in zip(original_bounds[key], actual_bounds[key])):
        raise RuntimeError('Native conversion changed model bounds or placement.')
    if sum(triangles.values()) != sum(actual_triangles.values()):
        raise RuntimeError('Native conversion changed triangle count.')
    if not set(original_alpha).issubset(alpha_inventory(actual_objects)):
        raise RuntimeError('Native conversion lost decoded source alpha.')
    actual_shader = alpha_shader_inventory(actual_objects)
    if actual_shader[0] < original_shader[0] or not set(original_shader[1]).issubset(actual_shader[1]):
        raise RuntimeError('Native conversion lost source transparency connections.')
    receipt.write_text(json.dumps({'verified': True, 'sourceSHA256': sha(source), 'usdzSHA256': sha(output),
                                   'sourceBounds': original_bounds, 'actualBounds': actual_bounds,
                                   'triangles': sum(triangles.values()), 'maximumWorldVertexDriftM': drift,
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
