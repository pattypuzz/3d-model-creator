"""Local BiRefNet-matting ONNX. Pinned MIT conversion; inference never uses the network."""
import argparse, hashlib, json, time
from pathlib import Path
import numpy as np
import onnxruntime as ort
from PIL import Image
p=argparse.ArgumentParser();p.add_argument('image');p.add_argument('output');p.add_argument('model');a=p.parse_args()
model=Path(a.model)
expected='f0843e38f6a4e88efc8c5fad4178ad7ed6c818346ce12f82e7b579324fe7e0c5'
with model.open('rb') as f: digest=hashlib.file_digest(f,'sha256').hexdigest()
if digest!=expected: raise ValueError('BiRefNet weights did not match the pinned SHA-256')
Image.MAX_IMAGE_PIXELS=64_000_000
im=Image.open(a.image).convert('RGB');rgb=np.asarray(im,dtype=np.float32)/255
# Upstream ONNX conversion specifies 1024 square RGB, ImageNet normalization and output logits.
x=np.asarray(im.resize((1024,1024),Image.Resampling.LANCZOS),dtype=np.float32)/255
x=(x-np.array([.485,.456,.406],dtype=np.float32))/np.array([.229,.224,.225],dtype=np.float32)
x=np.ascontiguousarray(x.transpose(2,0,1)[None]);options=ort.SessionOptions();options.intra_op_num_threads=4;options.inter_op_num_threads=1
started=time.monotonic();session=ort.InferenceSession(str(model),sess_options=options,providers=['CPUExecutionProvider']);logits=session.run([session.get_outputs()[0].name],{session.get_inputs()[0].name:x})[0].squeeze();alpha=1/(1+np.exp(-np.clip(logits,-60,60)))
alpha=np.asarray(Image.fromarray(alpha.astype(np.float32),'F').resize(im.size,Image.Resampling.BILINEAR),dtype=np.float32);alpha=np.clip(alpha,0,1)
if not np.all(np.isfinite(alpha)):raise ValueError('Invalid semantic matte')
alpha[alpha<.005]=0;alpha[alpha>.995]=1
# Resolve source pixels against white to reduce light fringes, without changing the predicted matte.
foreground=np.clip(1-(1-rgb)/np.maximum(alpha,1e-6)[:,:,None],0,1)
result=np.rint(np.dstack([foreground,alpha])*255).astype(np.uint8);Image.fromarray(result,'RGBA').save(a.output)
receipt={'model':'BiRefNet-matting ONNX','source':'https://huggingface.co/emrikol/birefnet-matting-onnx','revision':'adaeb8d928a7486b6143201180c4d9dcb1a4f48d','weightsSha256':digest,'license':'MIT','provider':'CPUExecutionProvider','durationSeconds':time.monotonic()-started,'alphaCoverage':float(np.mean(alpha>.5)),'alphaOpaque':float(np.mean(alpha==1)),'edgeCoverage':int(np.count_nonzero(alpha[0]>.5)+np.count_nonzero(alpha[-1]>.5)+np.count_nonzero(alpha[:,0]>.5)+np.count_nonzero(alpha[:,-1]>.5))}
Path(a.output).with_suffix('.matte.json').write_text(json.dumps(receipt,indent=2));print(json.dumps(receipt))
