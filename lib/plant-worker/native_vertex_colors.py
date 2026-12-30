"""Verify the local Blender/USDZ color export against the indexed GLB surface.

The native USD Preview Surface has no varying color/texture multiply node.
For textured glTF materials, primary COLOR_0 modulation therefore requires a
separately verified bake. This verifier only claims authored corner data parity.
"""
import collections
import json
import math
import re
import struct
import subprocess
from pathlib import Path


def glb_surface(path):
    raw = Path(path).read_bytes()
    size = struct.unpack_from('<I', raw, 12)[0]
    document = json.loads(raw[20:20+size])
    binary = raw[28+size:]
    if not any(name.startswith('COLOR_') for mesh in document['meshes'] for primitive in mesh['primitives'] for name in primitive['attributes']):
        return [], [], {}, []
    primitive = document['meshes'][0]['primitives'][0]
    attrs = primitive['attributes']

    def accessor(index):
        a = document['accessors'][index]
        v = document['bufferViews'][a['bufferView']]
        layout = {5121:'B', 5123:'H', 5125:'I', 5126:'f'}[a['componentType']]
        count = {'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}[a['type']]
        fmt = '<' + layout * count
        stride = v.get('byteStride',struct.calcsize(fmt))
        offset = v.get('byteOffset',0) + a.get('byteOffset',0)
        row = struct.calcsize(fmt)
        start = v.get('byteOffset',0)
        length = v['byteLength']
        if not 0<a['count']<=3_000_000 or stride<row or start<0 or offset<start or offset+(a['count']-1)*stride+row>start+length or start+length>len(binary):
            raise RuntimeError('Invalid native verification GLB accessor span.')
        values = [struct.unpack_from(fmt,binary,offset+i*stride) for i in range(a['count'])]
        if any(not math.isfinite(x) for item in values for x in item):
            raise RuntimeError('Nonfinite native verification GLB accessor.')
        if a.get('normalized'):
            denominator = {5121:255,5123:65535}[a['componentType']]
            values = [tuple(float32(x/denominator) for x in row) for row in values]
        return values

    positions = accessor(attrs['POSITION'])
    positions = [(x,-z,y) for x,y,z in positions]
    indices = ([row[0] for row in accessor(primitive['indices'])]
               if 'indices' in primitive else list(range(len(positions))))
    colors = {}
    for name in ('COLOR_0','COLOR_1'):
        if name in attrs:
            values = accessor(attrs[name])
            colors[name] = [tuple(row)+(1.0,) if len(row)==3 else tuple(row) for row in values]
    if 'COLOR_1' in colors and 'COLOR_0' not in colors:
        raise RuntimeError('COLOR_1 requires COLOR_0.')
    if not colors:
        return positions, indices, colors, []
    if len(indices)>3_000_000 or len(indices)%3 or any(i<0 or i>=len(positions) for i in indices):
        raise RuntimeError('Invalid GLB triangle indices for native color verification.')
    if any(not math.isfinite(x) or x<0 or x>1 for rows in colors.values() for row in rows for x in row):
        raise RuntimeError('Source vertex color values must be finite in [0,1].')
    uv = [(float32(u),float32(1-v)) for u,v in accessor(attrs['TEXCOORD_0'])] if 'TEXCOORD_0' in attrs else []
    return positions, indices, colors, uv


def float32(number):
    return struct.unpack('<f',struct.pack('<f',number))[0]


def tuples(text):
    return [tuple(float32(float(x)) for x in match.split(','))
            for match in re.findall(r'\(([^()]*)\)',text)]


def extract_array(text, authored_name, parser, interpolation=False):
    match = re.search(r'^\s*\w+\[\]\s+'+re.escape(authored_name)+r'\s*=\s*\[([^\]]*)\](?:\s*\(([^)]*)\))?',text,re.MULTILINE)
    if not match:
        raise RuntimeError('USDZ lost authored array '+authored_name)
    if interpolation and not re.search(r'interpolation\s*=\s*"faceVarying"',match.group(2) or ''):
        raise RuntimeError('USDZ color interpolation must be faceVarying.')
    return parser(match.group(1))


def integers(text):
    return [int(x) for x in text.split(',') if x.strip()]


def triangle_inventory(points, indices, colors, uv, source=True):
    # Blender's USD export writes point3f in mesh-local Z-up coordinates. USDA
    # decimal formatting roundtrips these values to float32. Color values are
    # normalized GLB components with 1.0 appended for VEC3 channels.
    corners = []
    for offset,index in enumerate(indices):
        point = tuple(float32(x) for x in points[index])
        rgba = tuple(round(x,6) for rows in colors.values()
                     for x in rows[index if source else offset])
        texcoord = tuple(round(value,6) for value in uv[index if source else offset]) if uv else ()
        corners.append((point,texcoord,rgba))
    def canonical(face):
        return min(tuple(face[i:]+face[:i]) for i in range(3))
    return collections.Counter(canonical(corners[i:i+3]) for i in range(0,len(corners),3))


def verify_native_vertex_colors(source, usd):
    positions, source_indices, source_colors, source_uv = glb_surface(source)
    if not source_colors:
        return None
    text = subprocess.run(['/usr/bin/usdcat',str(usd)],check=True,capture_output=True,text=True,timeout=60).stdout
    if len(re.findall(r'^\s*def Mesh\s',text,re.MULTILINE)) != 1:
        raise RuntimeError('USDZ vertex color verification requires exactly one Mesh.')
    if re.search(r'orientation\s*=\s*"leftHanded"',text):
        raise RuntimeError('USDZ left-handed orientation is unsupported.')
    points = extract_array(text,'points',tuples)
    face_counts = extract_array(text,'faceVertexCounts',integers)
    indices = extract_array(text,'faceVertexIndices',integers)
    if not face_counts or any(count!=3 for count in face_counts) or len(indices)!=3*len(face_counts) or any(i<0 or i>=len(points) for i in indices):
        raise RuntimeError('USDZ vertex color verification requires indexed triangle geometry.')
    native_colors = {}
    channel_names = {}
    for ordinal,name in enumerate(source_colors):
        # Blender names the first imported color layer Color and the second
        # Color.001, sanitized to Color_001 by the USD exporter.
        attr = 'primvars:Color' if ordinal==0 else 'primvars:Color_001'
        values = extract_array(text,attr,tuples,interpolation=True)
        if len(values)!=len(indices) or any(len(row)!=4 or not all(math.isfinite(x) for x in row) for row in values):
            raise RuntimeError('USDZ color data does not cover every indexed face corner.')
        if re.search(r'^\s*int\[\]\s+'+re.escape(attr)+r':indices\s*=',text,re.MULTILINE):
            raise RuntimeError('Unexpected indexed USD color primvar representation.')
        native_colors[name] = values
        channel_names[name] = attr
    native_uv = extract_array(text,'primvars:st',tuples,interpolation=True) if source_uv else []
    if source_uv and (len(native_uv)!=len(indices) or re.search(r'primvars:st:indices\s*=',text)):
        raise RuntimeError('USDZ texture coordinates do not map to every face corner.')
    if triangle_inventory(positions,source_indices,source_colors,source_uv) != triangle_inventory(points,indices,native_colors,native_uv,source=False):
        raise RuntimeError('USDZ vertex color parity failed: indexed triangle/corner data changed.')
    return {'channels':channel_names,'faceCorners':len(indices),'triangleCount':len(face_counts),
            'tolerance':1e-6,'verification':'normalized RGBA associated with original local triangle corners and primary UV',
            'shaderAppearance':'unverified'}


def restore_native_vertex_colors(source, usd):
    """Restore Blender's lossy color layers, without changing shader/texture data."""
    import tempfile
    import zipfile
    from pathlib import PurePosixPath

    try:
        return verify_native_vertex_colors(source,usd)
    except RuntimeError:
        pass
    positions, source_indices, colors, uv = glb_surface(source)
    if not colors:
        return None
    text = subprocess.run(['/usr/bin/usdcat',str(usd)],check=True,capture_output=True,text=True,timeout=60).stdout
    points = extract_array(text,'points',tuples)
    indices = extract_array(text,'faceVertexIndices',integers)
    native_uv = extract_array(text,'primvars:st',tuples,interpolation=True) if uv else []
    if len(indices)!=len(source_indices) or (uv and len(native_uv)!=len(indices)) or any(i<0 or i>=len(points) for i in indices):
        raise RuntimeError('Native vertex color restoration requires equivalent indexed geometry and UV.')
    if re.search(r'orientation\s*=\s*"leftHanded"|primvars:st:indices\s*=',text):
        raise RuntimeError('Unsupported native vertex color restoration orientation or UV representation.')

    def key(point, coord):
        return tuple(float32(v) for v in point),tuple(round(v,6) for v in coord)

    lookup = {}
    for i in source_indices:
        identity = key(positions[i],uv[i] if uv else ())
        data = tuple(tuple(float32(x) for x in rows[i]) for rows in colors.values())
        if identity in lookup and lookup[identity]!=data:
            raise RuntimeError('Ambiguous source position/UV color identity; restoration held.')
        lookup[identity] = data
    try:
        restored = [lookup[key(points[i],native_uv[c] if uv else ())] for c,i in enumerate(indices)]
    except KeyError as error:
        raise RuntimeError('Native color restoration could not map a face corner.') from error
    for ordinal,name in enumerate(colors):
        attr = 'primvars:Color' if ordinal==0 else 'primvars:Color_001'
        values = extract_array(text,attr,tuples,interpolation=True)
        if len(values)!=len(indices) or re.search(re.escape(attr)+r':indices\s*=',text):
            raise RuntimeError('Unsupported native color primvar for restoration.')
        replacement = ', '.join('('+', '.join(format(value,'.9g') for value in row[ordinal])+')' for row in restored)
        pattern = r'(^\s*color4f\[\]\s+'+re.escape(attr)+r'\s*=\s*\[)[^\]]*(\])'
        text,count = re.subn(pattern,lambda match:match[1]+replacement+match[2],text,flags=re.MULTILINE)
        if count!=1:
            raise RuntimeError('Native color restoration could not identify one authored array.')
    usd = Path(usd)
    with tempfile.TemporaryDirectory(dir=usd.parent,prefix='native-colors-') as temporary:
        folder=Path(temporary)
        with zipfile.ZipFile(usd) as original:
            names=original.namelist()
            if not names or len(names)!=len(set(names)) or not names[0].endswith(('.usd','.usdc','.usda')):
                raise RuntimeError('Unsupported native package root.')
            if any(PurePosixPath(name).is_absolute() or '..' in PurePosixPath(name).parts or name.endswith('/') for name in names):
                raise RuntimeError('Unsafe or unsupported native package dependency path.')
            # The resize/conversion path has only a single root layer and image dependencies.
            if any(not name.lower().endswith(('.png','.jpg','.jpeg','.exr','.avif')) for name in names[1:]):
                raise RuntimeError('Unsupported native package composition dependency.')
            root=folder/names[0]
            root.parent.mkdir(parents=True,exist_ok=True)
            source_layer=folder/'edited.usda'
            source_layer.write_text(text)
            if root.suffix=='.usda':
                root.write_text(text)
            else:
                subprocess.run(['/usr/bin/usdcat',str(source_layer),'-o',str(root)],check=True,capture_output=True,timeout=60)
            for name in names[1:]:
                path=folder/name
                path.parent.mkdir(parents=True,exist_ok=True)
                path.write_bytes(original.read(name))
            candidate=folder/'repaired.usdz'
            subprocess.run(['/usr/bin/usdzip',str(candidate),*names],cwd=folder,check=True,capture_output=True,timeout=60)
            with zipfile.ZipFile(candidate) as packed:
                if packed.namelist()!=names or any(packed.read(name)!=original.read(name) for name in names[1:]):
                    raise RuntimeError('Native color restoration changed package dependencies.')
            result=verify_native_vertex_colors(source,candidate)
            if not result:
                raise RuntimeError('Native color restoration did not verify.')
        candidate.replace(usd)
    return {**result,'restoredFromGlb':True,'textureDependencyBytesVerified':True}
