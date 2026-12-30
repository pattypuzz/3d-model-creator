"""Generate an additive glTF morph-weight animation from a static plant master.

Wind is an elastic geometric approximation. Growth interpolates a shared
topology between envelope estimates; independent stage meshes cannot be fused.
Only untransformed static GLB meshes are supported by this direct exporter.
"""
import hashlib
import json
import math
import struct
import sys

MAX_VERTICES = 500_000
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load_glb(path):
    data = Path(path).read_bytes()
    magic, version, total = struct.unpack_from('<4sII', data)
    require(magic == b'glTF' and version == 2 and total == len(data), 'Expected GLB 2.0.')
    size, kind = struct.unpack_from('<I4s', data, 12)
    require(kind == b'JSON', 'Missing GLB JSON.')
    doc = json.loads(data[20:20+size])
    length, kind = struct.unpack_from('<I4s', data, 20+size)
    binary = data[28+size:]
    require(kind == b'BIN\0' and length == len(binary), 'Expected embedded GLB buffer.')
    require(len(doc['buffers']) == 1 and 'uri' not in doc['buffers'][0], 'External buffers unsupported.')
    require(not doc.get('animations') and not doc.get('skins'), 'Source must be static and unskinned.')
    for node in doc['nodes']:
        require(not any(key in node for key in ('matrix', 'translation', 'rotation', 'scale', 'children', 'skin', 'weights')),
                'Bake node hierarchy/transforms and existing deformation before animating.')
    return data, doc, binary


class Builder:
    def __init__(self, doc, binary):
        self.doc = doc
        self.binary = bytearray(binary)

    def read_vectors(self, index):
        a = self.doc['accessors'][index]
        require(a['type'] == 'VEC3' and a['componentType'] == 5126 and not a.get('sparse'), 'Expected dense float VEC3 accessor.')
        v = self.doc['bufferViews'][a['bufferView']]
        require(v.get('buffer', 0) == 0 and not v.get('extensions'), 'Compressed vertex buffers unsupported.')
        stride = v.get('byteStride', 12)
        start = v.get('byteOffset', 0) + a.get('byteOffset', 0)
        end = start + (a['count'] - 1) * stride + 12
        require(type(a['count']) is int and 0 < a['count'] <= MAX_VERTICES and stride >= 12 and start >= 0 and end <= min(len(self.binary), v.get('byteOffset', 0) + v['byteLength']),
                'Invalid vertex buffer range.')
        points = [struct.unpack_from('<3f', self.binary, start+i*stride) for i in range(a['count'])]
        require(all(math.isfinite(x) for point in points for x in point), 'Nonfinite geometry.')
        return points

    def append(self, rows, kind):
        # Accessor bounds must describe the actual float32 values written.
        width = 3 if kind == 'VEC3' else 1
        while len(self.binary) % 4:
            self.binary.append(0)
        offset = len(self.binary)
        fmt = '<'+'f'*width
        stored = []
        for row in rows:
            encoded = struct.pack(fmt, *row)
            self.binary.extend(encoded)
            stored.append(struct.unpack(fmt, encoded))
        rows = stored
        view = {'buffer': 0, 'byteOffset': offset, 'byteLength': len(self.binary)-offset}
        if width == 3:
            view['target'] = 34962
        views = self.doc['bufferViews']
        accessors = self.doc['accessors']
        accessors.append({'bufferView':len(views), 'componentType':5126, 'count':len(rows),
                          'type':kind, 'min':[min(row[i] for row in rows) for i in range(width)],
                          'max':[max(row[i] for row in rows) for i in range(width)]})
        views.append(view)
        return len(accessors)-1

    def pack(self):
        self.binary.extend(b'\0' * ((-len(self.binary)) % 4))
        self.doc['buffers'][0]['byteLength'] = len(self.binary)
        data = json.dumps(self.doc, separators=(',', ':')).encode()
        data += b' ' * ((-len(data)) % 4)
        return (struct.pack('<4sII', b'glTF', 2, 28+len(data)+len(self.binary)) +
                struct.pack('<I4s', len(data), b'JSON') + data +
                struct.pack('<I4s', len(self.binary), b'BIN\0') + self.binary)


def clip(x):
    return min(1.0, max(0.0, x))


def unit(v):
    length = math.sqrt(sum(x*x for x in v))
    require(length > 0, 'Degenerate normal.')
    return tuple(x/length for x in v)


def wind(point, normal, angle, bounds, intensity):
    base_x, ground, base_z, height, spread = bounds
    x, y, z = point
    h = clip((y-ground)/height)
    s = clip((h-.16)/.84)
    if s == 0:
        return (0.,0.,0.), (0.,0.,0.)
    smooth = s*s*(3-2*s)
    radial = clip(2*math.hypot(x-base_x,z-base_z)/spread)
    phase = h*1.3+(x-base_x)/height*.5+angle
    magnitude = height*.015*intensity*smooth*(.45+.55*radial)
    d = (magnitude*math.sin(phase),0.,magnitude*.5*math.cos(phase))
    dm = .015*intensity*6*s*(1-s)/.84*(.45+.55*radial)
    dy_x = dm*math.sin(phase)+magnitude*1.3/height*math.cos(phase)
    dy_z = .5*(dm*math.cos(phase)-magnitude*1.3/height*math.sin(phase))
    dx_x = .5/height*magnitude*math.cos(phase)
    dx_z = -.25/height*magnitude*math.sin(phase)
    nx,ny,nz = normal
    bent = unit((nx-dx_x*nx-dx_z*nz,ny-dy_x*nx-dy_z*nz,nz))
    return d, tuple(bent[i]-normal[i] for i in range(3))


def growth(point, normal, stage, bounds):
    base_x,ground,base_z,height,_ = bounds
    x,y,z = point
    vertical, horizontal, taper = stage
    h = clip((y-ground)/height)
    horizontal_scale = horizontal*(1-taper+taper*h)
    d = ((x-base_x)*(horizontal_scale-1),(y-ground)*(vertical-1),(z-base_z)*(horizontal_scale-1))
    # Inverse-transpose for the envelope's height-varying radial scale.
    shear = horizontal*taper/height
    nx,ny,nz = normal
    bent = unit((nx/horizontal_scale,
                 (ny-shear*((x-base_x)*nx+(z-base_z)*nz)/horizontal_scale)/vertical,
                 nz/horizontal_scale))
    return d, tuple(bent[i]-normal[i] for i in range(3))


def stage_for_dimensions(points, bounds, target_height, target_spread, intensity):
    base_x, ground, base_z, height, spread = bounds
    vertical = target_height/height
    # The crown is proportionally broader than the lower trunk for a juvenile
    # estimate; intensity changes the taper, never the requested dimensions.
    taper = .35*min(intensity,1)*max(0.,1-target_spread/spread)
    radii = [(p[0]-base_x,p[2]-base_z,1-taper+taper*clip((p[1]-ground)/height)) for p in points]
    width = max(max(p[i]*p[2] for p in radii)-min(p[i]*p[2] for p in radii) for i in (0,1))
    require(width > 0, 'Degenerate stage width.')
    return (vertical,target_spread/width,taper)


def measured_dimensions(points, stage, bounds):
    base_x,ground,base_z,height,_ = bounds
    vertical,horizontal,taper = stage
    # Match the actual float32 target deltas used by glTF.
    def f32(value):
        return struct.unpack('<f',struct.pack('<f',value))[0]
    minimum = [math.inf]*3
    maximum = [-math.inf]*3
    for x,y,z in points:
        h = clip((y-ground)/height)
        scale = horizontal*(1-taper+taper*h)
        coordinates = (x+f32((x-base_x)*(scale-1)),
                       y+f32((y-ground)*(vertical-1)),
                       z+f32((z-base_z)*(scale-1)))
        for i,value in enumerate(coordinates):
            minimum[i] = min(minimum[i],value)
            maximum[i] = max(maximum[i],value)
    return {'heightM':maximum[1]-minimum[1],'spreadM':max(maximum[i]-minimum[i] for i in (0,2)),
            'groundM':minimum[1]}

def generate(source, config, output, receipt):
    source,output,receipt = (Path(p).resolve() for p in (source,output,receipt))
    require(len({source,output,receipt}) == 3 and not output.exists() and not receipt.exists(),
            'Source and derivative paths must be distinct and outputs new.')
    raw, doc, original = load_glb(source)
    builder = Builder(doc, original)
    mode = config['mode']
    duration = float(config.get('duration',6))
    intensity = float(config.get('intensity',1))
    require(mode in ('wind','growth') and .25 <= duration <= 60 and 0 <= intensity <= 3, 'Unsupported mode, duration or intensity.')
    if mode == 'growth':
        require(intensity > 0, 'Growth intensity must be positive.')
        g = config.get('growth') or {}
        names_m = ('startHeightM','startSpreadM','endHeightM','endSpreadM')
        has_absolute = any(name in g for name in names_m)
        if has_absolute:
            require(all(name in g for name in names_m),'All four growth dimensions are required.')
            dimensions = tuple(float(g[name]) for name in names_m)
            require(all(math.isfinite(v) and 0 < v <= 1000 for v in dimensions),'Invalid catalog dimensions in meters.')
        else:
            dimensions = (float(g.get('startHeightRatio',.35)),float(g.get('startSpreadRatio',.45)),
                          float(g.get('endHeightRatio',1)),float(g.get('endSpreadRatio',1)))
            require(all(math.isfinite(v) and 0 < v <= 100 for v in dimensions),'Invalid growth ratios.')
        require(all(a <= b for a,b in zip(dimensions[:2],dimensions[2:])) and dimensions[:2]!=dimensions[2:],
                'Growth requires increasing distinct envelope dimensions.')
        names = ['growth-start','growth-end']
    else:
        require(intensity > 0,'Wind intensity must be positive.')
        stages = [i*math.pi/2 for i in range(4)]
        names = ['wind-east','wind-north','wind-west','wind-south']

    primitives = []
    total_vertices = 0
    for mesh in doc['meshes']:
        require(not mesh.get('weights'), 'Pre-existing morphs unsupported.')
        for primitive in mesh['primitives']:
            require(not primitive.get('targets') and not primitive.get('extensions') and primitive.get('mode',4)==4,
                    'Expected uncompressed static triangular primitives.')
            attrs = primitive['attributes']
            count = doc['accessors'][attrs['POSITION']]['count']
            require(type(count) is int and 0 < count and total_vertices+count <= MAX_VERTICES, 'Animation exceeds the 500,000 vertex budget.')
            total_vertices += count
            points = builder.read_vectors(attrs['POSITION'])
            normals = builder.read_vectors(attrs['NORMAL']) if 'NORMAL' in attrs else None
            require(normals is None or len(normals)==len(points), 'Normals and positions must align.')
            primitives.append((primitive,points,normals))
    require(primitives, 'No geometry.')
    all_points = [p for _,points,_ in primitives for p in points]
    ground = min(p[1] for p in all_points)
    height = max(p[1] for p in all_points)-ground
    spread = max(max(p[i] for p in all_points)-min(p[i] for p in all_points) for i in (0,2))
    require(height>0 and spread>0,'Empty plant envelope.')
    low = [p for p in all_points if p[1] <= ground+height*.03]
    bounds = (sum(p[0] for p in low)/len(low),ground,sum(p[2] for p in low)/len(low),height,spread)
    endpoints = None
    if mode == 'growth':
        if not has_absolute:
            dimensions = tuple(value*(height if i%2==0 else spread) for i,value in enumerate(dimensions))
        stages = [stage_for_dimensions(all_points,bounds,dimensions[i],dimensions[i+1],intensity) for i in (0,2)]
        endpoints = [measured_dimensions(all_points,stage,bounds) for stage in stages]
        for endpoint, requested_height, requested_spread in zip(endpoints,dimensions[::2],dimensions[1::2]):
            require(abs(endpoint['heightM']-requested_height) <= max(.00001,requested_height*1e-5)
                    and abs(endpoint['spreadM']-requested_spread) <= max(.00001,requested_spread*1e-5),
                    'Float32 deformation cannot represent the requested dimensions.')
    peak = 0.
    ground_error = 0.
    moving = 0
    for primitive,points,normals in primitives:
        targets = []
        for stage in stages:
            position_deltas = []
            normal_deltas = []
            for i,p in enumerate(points):
                n = normals[i] if normals else (0.,1.,0.)
                delta,nd = wind(p,n,stage,bounds,intensity) if mode=='wind' else growth(p,n,stage,bounds)
                position_deltas.append(delta)
                normal_deltas.append(nd)
                distance = math.sqrt(sum(d*d for d in delta))
                peak = max(peak,distance)
                moving += distance>1e-8
                if p[1] <= ground + height*.16 and mode=='wind':
                    ground_error = max(ground_error,distance)
                if p[1] == ground and mode=='growth':
                    ground_error = max(ground_error,abs(delta[1]))
            target = {'POSITION':builder.append(position_deltas,'VEC3')}
            if normals:
                target['NORMAL'] = builder.append(normal_deltas,'VEC3')
            targets.append(target)
        primitive['targets'] = targets
    require(peak>0 and ground_error==0,'Invalid motion or unstable ground.')
    size = len(stages)
    for mesh in doc['meshes']:
        mesh['weights'] = [1]+[0]*(size-1)
        mesh.setdefault('extras',{})['targetNames'] = names
    key_count = 65
    weights = []
    for i in range(key_count):
        phase = i/(key_count-1)
        row = [0.]*size
        if mode=='wind':
            position = (phase*4)%4
            q = int(position)
            f = .5-.5*math.cos(math.pi*(position-q))
            row[q],row[(q+1)%size] = 1-f,f
        else:
            f = .5-.5*math.cos(math.pi*phase)
            row[0],row[1] = 1-f,f
        weights.append(row)
    time_accessor = builder.append([(duration*i/(key_count-1),) for i in range(key_count)],'SCALAR')
    weight_accessor = builder.append([(w,) for row in weights for w in row],'SCALAR')
    channels = [{'sampler':0,'target':{'node':i,'path':'weights'}} for i,node in enumerate(doc['nodes']) if 'mesh' in node]
    require(channels,'No mesh nodes to animate.')
    doc['animations'] = [{'name':'Gentle wind' if mode=='wind' else 'Estimated growth',
                          'samplers':[{'input':time_accessor,'output':weight_accessor,'interpolation':'LINEAR'}],
                          'channels':channels}]
    require(bytes(builder.binary[:len(original)])==original,'Source buffers changed.')
    encoded = builder.pack()
    output.write_bytes(encoded)
    result = {'mode':mode,'sourceSHA256':hashlib.sha256(raw).hexdigest(),
              'outputSHA256':hashlib.sha256(encoded).hexdigest(),'sourceBufferExact':True,
              'sourceMaterialsAttributesIndicesPreserved':True,'durationSeconds':duration,
              'keyframes':key_count,'morphTargets':size,'loopEndpointsExact':weights[0]==weights[-1],
              'sourceHeightNativeUnits':height,'maxVertexDisplacementNativeUnits':peak,
              'maxVertexDisplacementRelativeHeight':peak/height,'groundErrorNativeUnits':ground_error,
              'nonzeroTargetVertexDeltas':moving,'bytes':len(encoded),
              'motionEvidence':{'mode':mode,'anchor':'lower 16% fixed' if mode=='wind' else 'ground plane and planting pivot fixed',
                                'requestedEndpointDimensionsM': [{'heightM':dimensions[i], 'spreadM':dimensions[i+1]} for i in (0,2)] if mode=='growth' else None,
                                'measuredEndpointDimensionsM':endpoints},
              'limitations':'Shared-topology visual estimate; no age-specific morphology or native viewer validation.' if mode=='growth'
              else 'Elastic approximation; viewer loop and native export require separate validation.'}
    receipt.write_text(json.dumps(result,indent=2)+'\n')
    return result


if __name__=='__main__':
    if len(sys.argv)!=5:
        sys.exit('Usage: animation_geometry.py source.glb config.json output.glb receipt.json')
    generate(sys.argv[1],json.loads(Path(sys.argv[2]).read_text()),sys.argv[3],sys.argv[4])
