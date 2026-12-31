"""Repair zero-length USD face-corner normals only when source corner identity is verified."""
import json
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path

import numpy as np
from pxr import Gf, Usd, UsdGeom, Vt
from native_material_audit import read_glb, split_source_inventory, split_native_inventory, accessor_values


def source_geometry(path):
    raw = path.read_bytes()
    size = struct.unpack_from('<I', raw, 12)[0]
    doc = json.loads(raw[20:20+size])
    binary = raw[28+size:]
    if len(doc['meshes']) != 1 or len(doc['meshes'][0]['primitives']) != 1:
        return None
    primitive = doc['meshes'][0]['primitives'][0]
    attributes = primitive['attributes']
    if not all(name in attributes for name in ('POSITION','NORMAL','TEXCOORD_0')) or 'indices' not in primitive:
        return None

    def accessor(index, kind):
        a = doc['accessors'][index]
        view = doc['bufferViews'][a['bufferView']]
        types = {5121:'u1',5123:'<u2',5125:'<u4',5126:'<f4'}
        width = {'SCALAR':1,'VEC2':2,'VEC3':3}[kind]
        if a['type'] != kind or a.get('sparse') or view.get('extensions') or view.get('buffer',0) != 0:
            raise ValueError('Unsupported source accessor.')
        if (kind!='SCALAR' and a['componentType']!=5126) or (kind=='SCALAR' and a['componentType'] not in (5121,5123,5125)):
            raise ValueError('Unsupported source component type.')
        dtype = np.dtype(types[a['componentType']]); offset = view.get('byteOffset',0)+a.get('byteOffset',0)
        stride = view.get('byteStride',width*dtype.itemsize)
        return np.ndarray((a['count'],width),dtype,buffer=binary,offset=offset,strides=(stride,dtype.itemsize)).copy()

    indices = accessor(primitive['indices'],'SCALAR').flatten()
    points = accessor(attributes['POSITION'],'VEC3')[:,[0,2,1]] * [1,-1,1]
    normals = accessor(attributes['NORMAL'],'VEC3')[:,[0,2,1]] * [1,-1,1]
    uv = accessor(attributes['TEXCOORD_0'],'VEC2'); uv[:,1] = 1-uv[:,1]
    return points,indices,normals[indices],uv[indices]


def one_mesh(stage):
    meshes = [UsdGeom.Mesh(prim) for prim in stage.Traverse() if prim.IsA(UsdGeom.Mesh)]
    return meshes[0] if len(meshes)==1 else None


def repair_split_zero_normals(doc, binary, usdz, stage):
    """Repair only matching oriented maple surfaces; ambiguous corner normals fail closed."""
    source = split_source_inventory(doc, binary)
    native, _, _ = split_native_inventory(stage, require_normals=False)
    expected = {role: inventory for role, (_, inventory) in source.items()}
    if native != expected:
        raise RuntimeError('Native split corner geometry/UV role correspondence could not be proven.')
    primitive = doc['meshes'][0]['primitives'][0]
    attrs = primitive['attributes']
    if any(p['attributes'] != attrs for p in doc['meshes'][0]['primitives']):
        raise RuntimeError('Native split source does not share vertex streams.')
    positions = accessor_values(doc, binary, attrs['POSITION'], 5126, 'VEC3', '<fff')
    normals = accessor_values(doc, binary, attrs['NORMAL'], 5126, 'VEC3', '<fff')
    uv = accessor_values(doc, binary, attrs['TEXCOORD_0'], 5126, 'VEC2', '<ff')
    if not len(positions) == len(normals) == len(uv):
        raise RuntimeError('Invalid source corner streams.')
    def key(point, texcoord):
        return tuple(round(float(v), 6) for v in (*point, *texcoord))
    def face_identity(corners, corner):
        return min(tuple(corners[i:] + corners[:i]) for i in range(3)), corner
    source_corners = [key((x,-z,y), (u, struct.unpack('<f', struct.pack('<f', 1-v))[0]))
                      for (x,y,z), (u,v) in zip(positions,uv)]
    source_normals = [np.array((nx,-nz,ny), dtype=np.float32) for nx,ny,nz in normals]
    lookup = {}
    ambiguous = set()
    for primitive in doc['meshes'][0]['primitives']:
        indices = [row[0] for row in accessor_values(doc, binary, primitive['indices'], 5123, 'SCALAR', '<H')]
        for offset in range(0,len(indices),3):
            face = indices[offset:offset+3]
            corners = [source_corners[i] for i in face]
            for index, corner in zip(face,corners):
                identity = face_identity(corners,corner)
                normal = source_normals[index]
                if identity in lookup and not np.allclose(lookup[identity], normal, rtol=0, atol=1e-6):
                    ambiguous.add(identity)
                lookup[identity] = normal
    repairs = {}
    total = repaired_count = 0
    for mesh in (UsdGeom.Mesh(p) for p in stage.Traverse() if p.IsA(UsdGeom.Mesh)):
        points = mesh.GetPointsAttr().Get()
        indices = mesh.GetFaceVertexIndicesAttr().Get()
        primvar = UsdGeom.PrimvarsAPI(mesh).GetPrimvar('st')
        uv = primvar.ComputeFlattened()
        if primvar.GetInterpolation() in ('vertex','varying'):
            uv = [uv[i] for i in indices]
        values = np.asarray(mesh.GetNormalsAttr().Get(), dtype=np.float32)
        if mesh.GetNormalsInterpolation() != 'faceVarying' or values.shape != (len(indices),3):
            raise RuntimeError('Native split repair requires a face-varying normal stream.')
        repaired = values.copy()
        bad = ~np.isfinite(values).all(axis=1)|(np.linalg.norm(values,axis=1)<1e-6)
        total += len(values)
        for i in np.flatnonzero(bad):
            start = int(i)//3*3
            corners = [key(points[indices[j]],uv[j]) for j in range(start,start+3)]
            identity = face_identity(corners,corners[int(i)-start])
            candidate = lookup.get(identity)
            if identity in ambiguous or candidate is None or np.linalg.norm(candidate)<1e-6:
                raise RuntimeError('Native split invalid normal has no unique source corner normal.')
            repaired[i] = candidate/np.linalg.norm(candidate)
        if bad.any():
            repairs[str(mesh.GetPath())] = repaired
            repaired_count += int(bad.sum())
    if not repairs:
        return {'status':'verified-nonzero','faceCorners':total,'repairedCorners':0}
    with tempfile.TemporaryDirectory(prefix='iscape-native-split-normals-',dir=usdz.parent) as scratch:
        folder = Path(scratch)
        with zipfile.ZipFile(usdz) as package:
            names = package.namelist()
            if not names or not names[0].endswith(('.usd','.usdc','.usda')):
                raise RuntimeError('Native USDZ root layer missing.')
            if any(Path(name).is_absolute() or '..' in Path(name).parts for name in names):
                raise RuntimeError('Invalid native USDZ member.')
            textures = {name:package.read(name) for name in names if name.startswith('textures/') and not name.endswith('/')}
            package.extractall(folder)
        root = folder/names[0]
        staged = Usd.Stage.Open(str(root))
        for mesh_path, repaired in repairs.items():
            UsdGeom.Mesh(staged.GetPrimAtPath(mesh_path)).GetNormalsAttr().Set(Vt.Vec3fArray.FromNumpy(repaired))
        staged.GetRootLayer().Save()
        staged = None
        packed = folder/'corrected.usdz'
        subprocess.run(['/usr/bin/usdzip','--arkitAsset',names[0],packed.name],cwd=folder,check=True,capture_output=True,text=True,timeout=60)
        check = Usd.Stage.Open(str(packed))
        confirmed, _, _ = split_native_inventory(check)
        if confirmed != expected:
            raise RuntimeError('Native split geometry or face material role changed during normal repair.')
        for mesh_path, repaired in repairs.items():
            mesh = UsdGeom.Mesh(check.GetPrimAtPath(mesh_path))
            if not np.array_equal(np.asarray(mesh.GetNormalsAttr().Get(),dtype=np.float32),repaired):
                raise RuntimeError('Native split repaired normals did not survive packaging.')
        check = None
        with zipfile.ZipFile(packed) as package:
            if any(package.read(name)!=original for name,original in textures.items()):
                raise RuntimeError('Native split texture bytes changed during normal repair.')
        packed.replace(usdz)
    return {'status':'verified-repaired','faceCorners':total,'repairedCorners':repaired_count,
            'sourceFaceMaterialRolesMatched':True,'sourcePositionsAndUVsMatched':True,'textureBytesPreserved':True}


def repair_zero_normals(glb, usdz):
    stage = Usd.Stage.Open(str(usdz))
    if stage:
        try:
            doc, binary = read_glb(glb)
        except (ValueError, OSError, KeyError, TypeError):
            doc = {}
        used_materials = {p.get('material') for mesh in doc.get('meshes', []) for p in mesh.get('primitives', [])}
        if len(used_materials) == 2 and {m.get('name', '').lower() for m in doc.get('materials', [])} == {'bark', 'leaf'}:
            try:
                return repair_split_zero_normals(doc, binary, usdz, stage)
            except (RuntimeError, ValueError, KeyError, IndexError, TypeError, OSError) as error:
                return {'status':'unverified','reason':str(error)}
    mesh = one_mesh(stage) if stage else None
    if not mesh or mesh.GetNormalsInterpolation() != UsdGeom.Tokens.faceVarying:
        return {'status':'not-applicable','reason':'Native mesh does not have a single face-varying normal stream.'}
    native = np.asarray(mesh.GetNormalsAttr().Get(),dtype=np.float32)
    if native.ndim != 2 or native.shape[1] != 3:
        return {'status':'not-applicable','reason':'Native normals are unavailable.'}
    bad=~np.isfinite(native).all(axis=1)|(np.linalg.norm(native,axis=1)<1e-6)
    count=int(bad.sum())
    if not count:
        return {'status':'verified-nonzero','faceCorners':len(native),'repairedCorners':0}
    try:
        geometry=source_geometry(glb)
    except (ValueError,KeyError,IndexError,TypeError):
        geometry=None
    if geometry is None:
        return {'status':'unverified','invalidCorners':count,'reason':'Source geometry cannot be matched safely.'}
    points,indices,normals,uv=geometry
    native_points=np.asarray(mesh.GetPointsAttr().Get())
    native_indices=np.asarray(mesh.GetFaceVertexIndicesAttr().Get())
    native_uv=np.asarray(UsdGeom.PrimvarsAPI(mesh).GetPrimvar('st').ComputeFlattened())
    lengths=np.linalg.norm(normals,axis=1)
    if (not np.array_equal(indices,native_indices) or points.shape!=native_points.shape
        or uv.shape!=native_uv.shape or normals.shape!=native.shape
        or not np.allclose(points,native_points,rtol=0,atol=1e-5)
        or not np.allclose(uv,native_uv,rtol=0,atol=1e-5)
        or not np.isfinite(normals[bad]).all() or np.any(lengths[bad]<1e-6)):
        return {'status':'unverified','invalidCorners':count,'reason':'Source positions, face indices or UV correspondence could not be proven.'}
    repaired=native.copy()
    repaired[bad]=normals[bad]/lengths[bad,None]
    mesh_path=str(mesh.GetPath())
    material_binding=mesh.GetPrim().GetRelationship('material:binding').GetTargets()
    stage=None
    with tempfile.TemporaryDirectory(prefix='iscape-native-normals-',dir=usdz.parent) as scratch:
        folder=Path(scratch)
        with zipfile.ZipFile(usdz) as package:
            names=package.namelist()
            if not names or not names[0].endswith(('.usd','.usdc','.usda')):
                raise RuntimeError('Native USDZ root layer missing.')
            for name in names:
                if Path(name).is_absolute() or '..' in Path(name).parts:
                    raise RuntimeError('Invalid native USDZ member.')
            textures={name:package.read(name) for name in names if name.startswith('textures/') and not name.endswith('/')}
            package.extractall(folder)
        root=folder/names[0]
        stage=Usd.Stage.Open(str(root)); mesh=UsdGeom.Mesh(stage.GetPrimAtPath(mesh_path))
        mesh.GetNormalsAttr().Set(Vt.Vec3fArray.FromNumpy(repaired))
        stage.GetRootLayer().Save();stage=None
        packed=folder/'corrected.usdz'
        subprocess.run(['/usr/bin/usdzip','--arkitAsset',names[0],packed.name],cwd=folder,check=True,capture_output=True,text=True,timeout=60)
        check=Usd.Stage.Open(str(packed)); confirmed=UsdGeom.Mesh(check.GetPrimAtPath(mesh_path))
        actual=np.asarray(confirmed.GetNormalsAttr().Get(),dtype=np.float32)
        if not np.array_equal(actual,repaired) or confirmed.GetNormalsInterpolation()!=UsdGeom.Tokens.faceVarying:
            raise RuntimeError('Native repaired normals did not survive packaging.')
        if (not np.array_equal(np.asarray(confirmed.GetFaceVertexIndicesAttr().Get()),native_indices)
            or not np.array_equal(np.asarray(confirmed.GetPointsAttr().Get()),native_points)
            or not np.array_equal(np.asarray(UsdGeom.PrimvarsAPI(confirmed).GetPrimvar('st').ComputeFlattened()),native_uv)
            or confirmed.GetPrim().GetRelationship('material:binding').GetTargets()!=material_binding):
            raise RuntimeError('Native geometry or material binding changed during normal repair.')
        check=None
        with zipfile.ZipFile(packed) as package:
            if any(package.read(name)!=original for name,original in textures.items()):
                raise RuntimeError('Native texture bytes changed during normal repair.')
        packed.replace(usdz)
    return {'status':'verified-repaired','faceCorners':len(native),'repairedCorners':count,'sourceFaceIndicesMatched':True,'sourcePositionsAndUVsMatched':True,'textureBytesPreserved':True}
