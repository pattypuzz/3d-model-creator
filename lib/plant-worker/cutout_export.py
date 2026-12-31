"""Resize and encode a derived cutout without changing the reviewed master."""
import hashlib
import io
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageCms
from upscale_cutout import immediate_alpha_range, linear_to_srgb, resize_channel, srgb_to_linear

Image.MAX_IMAGE_PIXELS = 64_000_000
MAX_PIXELS = 32_000_000


def fit(source_size, options):
    width, height = source_size
    preset = options['size']
    if preset == 'original':
        return source_size, source_size
    if preset == 'custom':
        canvas = (options['width'], options['height'])
        if not all(isinstance(x, int) and 16 <= x <= 8192 for x in canvas) or canvas[0]*canvas[1] > MAX_PIXELS:
            raise ValueError('Invalid custom export size')
        scale = min(canvas[0]/width, canvas[1]/height)
    else:
        if preset not in ('512','1024','2048','4096'):
            raise ValueError('Invalid export preset')
        scale=int(preset)/max(source_size)
        canvas=None
    size=(max(1,round(width*scale)),max(1,round(height*scale)))
    return size, canvas or size


def resample(image, size):
    if image.size == size:
        return image.copy()
    pixels=np.asarray(image,dtype=np.uint8)
    alpha=pixels[...,3].astype(np.float32)/255
    raw=resize_channel(alpha,size,Image.Resampling.LANCZOS)
    if size[0]>=image.width and size[1]>=image.height:
        low,high=immediate_alpha_range(alpha,size)
        opacity=np.clip(raw,low,high)
    else:
        # A downsample combines an area of source pixels. Box coverage is
        # monotone and preserves sparse thin branches without negative ringing.
        opacity=np.clip(resize_channel(alpha,size,Image.Resampling.BOX),0,1)
    result=np.empty((size[1],size[0],4),dtype=np.uint8)
    result[...,3]=np.rint(opacity*255).astype(np.uint8)
    fallback_alpha=resize_channel(alpha,size,Image.Resampling.BOX if size[0]<image.width or size[1]<image.height else Image.Resampling.BILINEAR)
    for c in range(3):
        premultiplied=srgb_to_linear(pixels[...,c].astype(np.float32)/255)*alpha
        filtered=resize_channel(premultiplied,size,Image.Resampling.LANCZOS)
        fallback=resize_channel(premultiplied,size,Image.Resampling.BOX if size[0]<image.width or size[1]<image.height else Image.Resampling.BILINEAR)
        np.divide(fallback,fallback_alpha,out=fallback,where=fallback_alpha>1e-6)
        np.divide(filtered,raw,out=fallback,where=raw>1e-5)
        result[...,c]=np.rint(linear_to_srgb(fallback)*255).astype(np.uint8)
    result[result[...,3]==0,:3]=0
    return Image.fromarray(result,'RGBA')


def export(source, destination, options):
    with Image.open(source) as raw:
        if raw.width*raw.height>Image.MAX_IMAGE_PIXELS: raise ValueError('Source exceeds 64 megapixels')
        image=raw.convert('RGBA')
        source_profile=raw.info.get('icc_profile')
        if source_profile:
            rgb=ImageCms.profileToProfile(image.convert('RGB'),ImageCms.getOpenProfile(io.BytesIO(source_profile)),ImageCms.createProfile('sRGB'),outputMode='RGB')
            rgb.putalpha(image.getchannel('A')); image=rgb
    size,canvas_size=fit(image.size,options)
    if canvas_size[0]*canvas_size[1]>MAX_PIXELS: raise ValueError('Export exceeds 32 megapixels')
    resized=resample(image,size)
    if canvas_size!=size:
        canvas=Image.new('RGBA',canvas_size,(0,0,0,0))
        canvas.paste(resized,((canvas_size[0]-size[0])//2,(canvas_size[1]-size[1])//2))
    else: canvas=resized
    profile=ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
    fmt=options['format']
    settings={'fast':0,'standard':6,'maximum':9}
    if options['compression'] not in settings or fmt not in ('png','webp-lossless','webp-lossy'):raise ValueError('Unsupported output encoding')
    if fmt=='png':
        canvas.save(destination,format='PNG',compress_level=settings[options['compression']],icc_profile=profile)
    else:
        quality=options['quality']
        if not isinstance(quality,int) or not 50<=quality<=100:raise ValueError('Invalid WebP quality')
        canvas.save(destination,format='WEBP',lossless=fmt=='webp-lossless',quality=quality,method=6 if options['compression']=='maximum' else 4 if options['compression']=='standard' else 0,exact=True,icc_profile=profile)
    with Image.open(destination) as decoded:
        a=np.asarray(decoded.convert('RGBA')); expected=np.asarray(canvas)
        if decoded.size!=canvas_size or not np.array_equal(a[...,3],expected[...,3]):raise ValueError('Output opacity or size changed in encoding')
        if fmt!='webp-lossy' and not np.array_equal(a[expected[...,3]>0,:3],expected[expected[...,3]>0,:3]):raise ValueError('Lossless export changed visible RGB')
    data=Path(destination).read_bytes()
    return {'width':canvas.width,'height':canvas.height,'hasAlpha':True,'transparentPixels':int(np.count_nonzero(expected[...,3]==0)), 'sha256':hashlib.sha256(data).hexdigest(),'bytes':len(data),'sourceDimensions':list(image.size),'contentDimensions':list(size),'exportSettings':options,'decodedAlphaVerified':True,'losslessVisibleRGB':fmt!='webp-lossy','fit':'contain (no crop or stretch)','masterUnchanged':True}


if __name__=='__main__':
    print(json.dumps(export(Path(sys.argv[1]),Path(sys.argv[2]),json.loads(sys.argv[3]))))
