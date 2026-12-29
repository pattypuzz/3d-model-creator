"""Measured bounded MLX silhouette-profile fitting against the actual Vision matte."""
import argparse, json, time, hashlib, sys
sys.dont_write_bytecode = True
from inputs import prepare_inputs, ASSET_ID, SOURCE_NAME
from pathlib import Path
import mlx.core as mx
import mlx.optimizers as optim

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--source-glb', required=True, type=Path)
parser.add_argument('--source-render', required=True, type=Path)
parser.add_argument('--profile', required=True, type=Path)
parser.add_argument('--reference-mask', required=True, type=Path)
parser.add_argument('--reference-sha256', required=True)
parser.add_argument('--out', required=True, type=Path, help='New, nonexistent proposal directory')
args = parser.parse_args()
ROOT = args.out.resolve()
data = prepare_inputs(args.source_glb, args.source_render, args.profile, args.reference_mask,
                      args.reference_sha256, ROOT)
# The captured image profile traverses top to bottom. Reverse to physical
# ground-to-crown normalized heights. The lower 5% is fixed at unit scale.
ys=[1-i['yNormalized'] for i in reversed(data['source']['profile'])]
source=mx.array([i['meanWidthPerHeight'] for i in reversed(data['source']['profile'])])
target=mx.array([i['meanWidthPerHeight'] for i in reversed(data['photo']['profile'])])
weights=mx.array([.15,.7,1,1,1,1,1,1,1,.4])
mx.set_default_device(mx.gpu)
free=mx.zeros((9,),dtype=mx.float32)
optimizer=optim.Adam(learning_rate=.055)
def loss(theta):
    # One pinned lower-trunk node, smoothly bounded radial envelope.
    scales=mx.concatenate([mx.ones((1,)),1+.80*mx.tanh(theta)])
    err=source*scales-target
    smooth=mx.mean((scales[2:]-2*scales[1:-1]+scales[:-2])**2)
    regularize=mx.mean((scales-1)**2)
    return mx.mean(weights*err**2)+.0025*smooth+.0008*regularize
def objective(theta):
    # optimizers operate on a tree-shaped parameter dictionary.
    return loss(theta['free'])
grad=mx.value_and_grad(objective)
params={'free':free}
start=time.monotonic();trajectory=[]
for step in range(301):
    value,derivative=grad(params);params=optimizer.apply_gradients(derivative,params)
    mx.eval(params,optimizer.state,value)
    if step%50==0:trajectory.append((step,float(value)))
scale=mx.concatenate([mx.ones((1,)),1+.80*mx.tanh(params['free'])])
pred=source*scale
mx.eval(scale,pred)
report=dict(catalogAssetId=ASSET_ID,sourceName=SOURCE_NAME,codeSHA256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),device=str(mx.default_device()),mlxVersion=getattr(mx,'__version__','see environment'),seconds=time.monotonic()-start,
            sourceProfileSHA256=hashlib.sha256((ROOT/'maple-mask-profile.json').read_bytes()).hexdigest(),
            actualVisionMaskSHA256=hashlib.sha256((ROOT/'vision-mask.png').read_bytes()).hexdigest(),
            sourceGLBSHA256=hashlib.sha256((ROOT/'source.glb').read_bytes()).hexdigest(),
            iterations=301,lossTrajectory=trajectory,heights=ys,scales=scale.tolist(),source=source.tolist(),target=target.tolist(),predicted=pred.tolist(),
            originalMAE=float(mx.mean(mx.abs(source-target))),surrogateFitMAE=float(mx.mean(mx.abs(pred-target))),
            deviceInfo=mx.metal.device_info())
(ROOT/'fit.json').write_text(json.dumps(report,indent=2,default=str))
print(json.dumps(report,indent=2,default=str))
