"""Apply radial fitted source morphology; translate source foliage components rigidly."""
import sys,json,hashlib,math,time
from pathlib import Path
if '--' not in sys.argv or len(sys.argv[sys.argv.index('--') + 1:]) != 1:
    raise RuntimeError('Usage: Blender -b --python deform.py -- <prepared proposal folder>')
ROOT = Path(sys.argv[sys.argv.index('--') + 1]).resolve()
WORKER = Path(__file__).resolve().parents[2] / 'lib' / 'plant-worker'
sys.dont_write_bytecode = True
sys.path.insert(0, str(WORKER))
from growth_stages import *
from mathutils.kdtree import KDTree

source=ROOT/'source.glb'
fit=json.loads((ROOT/'fit.json').read_text())
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
expected = '6f443cf6088c278256f117dcd87ab27b55164f27d5fcf90df10f3ae1da5316bb'
if sha(source) != expected or fit['sourceGLBSHA256'] != expected:
    raise RuntimeError('Exact tested normalized red-maple GLB required')
if fit.get('catalogAssetId') != 'eastern-red-maple:model:1':
    raise RuntimeError('Unsupported proposal identity')
for filename, digest in [('maple-mask-profile.json', fit['sourceProfileSHA256']),
                         ('vision-mask.png', fit['actualVisionMaskSHA256'])]:
    if sha(ROOT / filename) != digest:
        raise RuntimeError('Proposal input hash mismatch')
if (len(fit.get('heights', [])) != 10 or len(fit.get('scales', [])) != 10
        or abs(fit['scales'][0] - 1) > 1e-6
        or any(abs(t - (.05 + .1 * i)) > 1e-6 for i, t in enumerate(fit['heights']))
        or any(not math.isfinite(s) or not .19 <= s <= 1.81 for s in fit['scales'])):
    raise RuntimeError('Invalid fitted scale envelope')
output_names = ['fitted.glb', 'fitted.usdz', 'fitted.png', 'source-alternate.png',
                'fitted-alternate.png', 'deform-receipt.json']
if any((ROOT / name).exists() or (ROOT / name).is_symlink() for name in output_names):
    raise RuntimeError('Proposal outputs already exist')
objects=reset_and_import(source)
original=snapshot(objects);anchor=ground_anchor(objects,original);H=original['heightM'];obj=objects[0]
assert len(objects)==1
# Weld equivalent source vertex positions for component inference, but retain original
# mesh vertex indices, UV seams, normals/materials and triangles in the actual export.
mesh=obj.data; matrix=obj.matrix_world.copy();inverse=matrix.inverted()
points=[matrix@v.co for v in mesh.vertices]
parents=list(range(len(points)))
def root(i):
    while parents[i]!=i:parents[i]=parents[parents[i]];i=parents[i]
    return i
def join(a,b):
    a,b=root(a),root(b)
    if a!=b:parents[b]=a
bypos={}
for i,p in enumerate(points):
    k=tuple(round(v,6) for v in p)
    if k in bypos:join(i,bypos[k])
    else:bypos[k]=i
for e in mesh.edges:join(*e.vertices)
groups={}
for i in range(len(points)):groups.setdefault(root(i),[]).append(i)
faces={}
for p in mesh.polygons:
    k=root(p.vertices[0]);faces[k]=faces.get(k,0)+1
wood=[];cards=[]
for k,ids in groups.items():
    u=[points[i] for i in ids]
    span=max(max(p[a] for p in u)-min(p[a] for p in u) for a in range(3))
    if faces.get(k,0)>=7 and span>.017*H:wood.append((k,ids))
    else:cards.append((k,ids))
assert wood and cards
# Radial axis scales interpolated monotonically between fitted samples.
height_nodes=[0.0]+fit['heights']+[1.0]
scale_nodes=[1.0]+fit['scales']+[fit['scales'][-1]]
def scale(t):
    t=max(0,min(1,t))
    for j in range(1,len(height_nodes)):
        if t<=height_nodes[j]:
            x=(t-height_nodes[j-1])/(height_nodes[j]-height_nodes[j-1])
            return scale_nodes[j-1]*(1-x)+scale_nodes[j]*x
    return scale_nodes[-1]
def shift(p):
    t=(p.z-anchor.z)/H
    if t<=.06:return Vector((0,0,0))
    factor=scale(t)
    # Smooth ramp from planted trunk toward the crown. No vertical shift.
    ramp=min(1,max(0,(t-.06)/.07))
    return Vector(((p.x-anchor.x)*(factor-1)*ramp,(p.y-anchor.y)*(factor-1)*ramp,0))
wood_ids=[i for _,ids in wood for i in ids]
tree=KDTree(len(wood_ids))
for j,i in enumerate(wood_ids):tree.insert(points[i],j)
tree.balance()
for i in wood_ids:mesh.vertices[i].co=inverse@(points[i]+shift(points[i]))
max_pair_error=0.;max_attachment_gap=0.;max_shift=0.
for _,ids in cards:
    center=sum((points[i] for i in ids),Vector())/len(ids)
    pivot,index,distance=min((tree.find(v) for v in [center]+[points[i] for i in ids[::max(1,len(ids)//6)]]),key=lambda h:h[2])
    offset=shift(pivot)
    max_attachment_gap=max(max_attachment_gap,distance);max_shift=max(max_shift,offset.length)
    for i in ids:mesh.vertices[i].co=inverse@(points[i]+offset)
    a=ids[0]
    for i in ids:
        after=(matrix@mesh.vertices[i].co-matrix@mesh.vertices[a].co).length
        before=(points[i]-points[a]).length
        max_pair_error=max(max_pair_error,abs(after-before))
mesh.update()
transformed=snapshot(objects)
assert transformed['triangles']==original['triangles']
assert abs(transformed['heightM']-original['heightM'])<1e-4
assert abs(transformed['minimumM'][2])<1e-4
assert max_pair_error<1e-4
out=ROOT/'fitted.glb'
bpy.ops.export_scene.gltf(filepath=str(out),export_format='GLB',export_texcoords=True,export_normals=True)
actual=snapshot(reset_and_import(out))
assert actual['triangles']==original['triangles']
# Primary perspective uses same existing converter for comparable normal lighting.
run_converter(out,ROOT/'fitted.usdz',ROOT/'fitted.png')
def alt(path,label):
    objects=reset_and_import(path);sc=bpy.context.scene; bounds=snapshot(objects)
    w=bpy.data.worlds.new('neutral');sc.world=w;w.use_nodes=True
    bg=w.node_tree.nodes.get('Background');bg.inputs[0].default_value=(.62,.64,.67,1);bg.inputs[1].default_value=.55
    light=bpy.data.lights.new('Sun','SUN');light.energy=3.;light.angle=.15
    sun=bpy.data.objects.new('Sun',light);sc.collection.objects.link(sun);sun.rotation_euler=(math.radians(55),math.radians(12),math.radians(40))
    camdata=bpy.data.cameras.new('Camera');cam=bpy.data.objects.new('Camera',camdata);sc.collection.objects.link(cam);sc.camera=cam
    camdata.type='ORTHO';camdata.ortho_scale=H*1.12
    ctr=Vector((anchor.x,anchor.y,H*.5))
    cam.location=ctr+Vector((.96,.28,.10))*H*2.3
    cam.rotation_euler=(ctr-cam.location).to_track_quat('-Z','Y').to_euler()
    sc.render.engine='BLENDER_EEVEE_NEXT';sc.render.resolution_x=sc.render.resolution_y=640;sc.render.film_transparent=True
    sc.render.filepath=str(ROOT/(label+'.png'));bpy.ops.render.render(write_still=True)
alt(source,'source-alternate');alt(out,'fitted-alternate')
receipt=dict(catalogAssetId='eastern-red-maple:model:1',scenario='standalone local silhouette-fit proposal',deformationCodeSHA256=sha(Path(__file__)),sourceSHA256=sha(source),fitSHA256=sha(ROOT/'fit.json'),candidateSHA256=sha(out),original=original,actual=actual,
             sourceWoodComponents=len(wood),sourceRigidCardComponents=len(cards),maxCardPointDistanceChangeM=max_pair_error,
             maxInferredWoodAttachmentGapM=max_attachment_gap,maxCardTranslationM=max_shift,
             outputs={p.name:sha(p) for p in [out,ROOT/'fitted.usdz',ROOT/'fitted.png',ROOT/'source-alternate.png',ROOT/'fitted-alternate.png']})
(ROOT/'deform-receipt.json').write_text(json.dumps(receipt,indent=2));print(receipt,flush=True)
