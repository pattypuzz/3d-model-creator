"""Verify the exact single-material maple's native shader connections and decoded texture channels."""
import argparse
import hashlib
import io
import json
import re
import struct
import subprocess
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image


def glb_material(file):
    data = file.read_bytes()
    length = struct.unpack_from('<I', data, 12)[0]
    doc = json.loads(data[20:20 + length])
    binary = data[28 + length:]
    material = doc['materials'][0]
    assert len(doc['materials']) == 1

    def image(binding):
        texture = doc['textures'][binding['index']]
        view = doc['bufferViews'][doc['images'][texture['source']]['bufferView']]
        offset = view.get('byteOffset', 0)
        return Image.open(io.BytesIO(binary[offset:offset + view['byteLength']])).convert('RGBA')

    pbr = material['pbrMetallicRoughness']
    return doc, binary, {
        'albedo': image(pbr['baseColorTexture']), 'normal': image(material['normalTexture']),
        'roughness': image(pbr['metallicRoughnessTexture']),
    }


def source_albedo(file):
    data = file.read_bytes()
    length = struct.unpack_from('<I',data,12)[0]
    doc = json.loads(data[20:20+length]); binary = data[28+length:]
    material = doc['materials'][0]['pbrMetallicRoughness']
    view = doc['bufferViews'][doc['images'][doc['textures'][material['baseColorTexture']['index']]['source']]['bufferView']]
    offset = view.get('byteOffset',0)
    return doc, binary, Image.open(io.BytesIO(binary[offset:offset+view['byteLength']])).convert('RGBA')


def exact(a,b):
    return a.size == b.size and np.array_equal(np.asarray(a),np.asarray(b))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('original', type=Path)
    parser.add_argument('previous', type=Path)
    parser.add_argument('candidate', type=Path)
    parser.add_argument('native', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    original, original_bin, original_image = source_albedo(args.original)
    _, _, baseline = glb_material(args.previous)
    candidate, candidate_bin, maps = glb_material(args.candidate)
    assert candidate_bin.startswith(original_bin)
    for key in ('nodes','meshes','accessors','scenes'):
        assert candidate[key] == original[key]
    assert candidate['bufferViews'][:len(original['bufferViews'])] == original['bufferViews']
    assert exact(original_image.getchannel('A'),maps['albedo'].getchannel('A'))
    source_pixels, candidate_pixels = np.asarray(original_image), np.asarray(maps['albedo'])
    assert np.array_equal(source_pixels[source_pixels[:,:,3]<255],candidate_pixels[source_pixels[:,:,3]<255])
    assert np.any(source_pixels[:,:,:3]!=candidate_pixels[:,:,:3])

    text = subprocess.run(['/usr/bin/usdcat',str(args.native)],check=True,capture_output=True,text=True).stdout
    assert 'info:id = "UsdPreviewSurface"' in text
    assert 'material:binding = ' in text
    assert re.search(r'inputs:opacityThreshold\s*=\s*0\.5\b',text)
    blocks = dict(re.findall(r'def Shader "([^"\n]+)"\s*\{([^{}]+)\}',text,re.S))
    surface = next(block for block in blocks.values() if '"UsdPreviewSurface"' in block)
    bindings = {}
    with zipfile.ZipFile(args.native) as package:
        for role,name,channel,colorspace in [('albedo','diffuseColor','rgb','sRGB'),('normal','normal','rgb','raw'),('roughness','roughness','g','raw'),('opacity','opacity','a','sRGB')]:
            connection = re.search(r'inputs:' + name + r'\.connect\s*=\s*</[^>]+/([^/>]+)\.outputs:([^>]+)>',surface)
            assert connection and connection[2] == channel, f'Missing or wrong {name} shader connection'
            shader_name = connection[1]; shader = blocks[shader_name]
            assert '"UsdUVTexture"' in shader and f'inputs:sourceColorSpace = "{colorspace}"' in shader
            uv = re.search(r'inputs:st\.connect\s*=\s*</[^>]+/([^/>]+)\.outputs:result>',shader)
            assert uv and '"UsdPrimvarReader_float2"' in blocks[uv[1]] and 'inputs:varname = "st"' in blocks[uv[1]]
            if role=='normal':
                assert 'inputs:bias = (-1, -1, -1, -1)' in shader and 'inputs:scale = (2, 2, 2, 2)' in shader
            filename = re.search(r'inputs:file\s*=\s*@([^@]+)@',shader)[1].removeprefix('./')
            native_image=Image.open(io.BytesIO(package.read(filename))).convert('RGBA')
            source = maps['albedo'] if role=='opacity' else maps[role]
            if role=='opacity': source,native_image=source.getchannel('A'),native_image.getchannel('A')
            elif role=='roughness': source,native_image=source.getchannel('G'),native_image.getchannel('G')
            else: source,native_image=source.convert('RGB'),native_image.convert('RGB')
            assert exact(source,native_image), f'{role} pixels changed during native conversion'
            bindings[role]={'file':filename,'channel':channel,'colorSpace':colorspace,'dimensions':native_image.size,'decodedPixelsIdentical':True}
        metallic = re.search(r'inputs:metallic\.connect\s*=\s*</[^>]+/([^/>]+)\.outputs:b>',surface)
        if metallic:
            metallic_file = re.search(r'inputs:file\s*=\s*@([^@]+)@',blocks[metallic[1]])[1].removeprefix('./')
            metallic_image = Image.open(io.BytesIO(package.read(metallic_file))).convert('RGB')
            assert np.all(np.asarray(metallic_image)[:,:,2]==0)
        else:
            assert re.search(r'inputs:metallic\s*=\s*0(?:\.0+)?\b',surface)
    x = np.arange(source_pixels.shape[1])[None,:] + .5
    opaque = source_pixels[:,:,3] == 255
    measurements={}
    for region,mask in [('bark',opaque & (x < source_pixels.shape[1]*.48 - 8)),('leaf',opaque & (x > source_pixels.shape[1]*.48 + 8))]:
        measurements[region]={}
        for name,collection in [('previous',baseline),('updated',maps)]:
            normal=np.asarray(collection['normal'])[:,:,:3].astype(np.float32)/255*2-1
            slopes=np.hypot(normal[:,:,0],normal[:,:,1])/np.maximum(normal[:,:,2],1e-5)
            rough=np.asarray(collection['roughness'])[:,:,1].astype(np.float32)/255
            measurements[region][name]={'normalSlopeP95':float(np.percentile(slopes[mask],95)),'roughnessMean':float(np.mean(rough[mask])),'roughnessStdDev':float(np.std(rough[mask]))}
        assert measurements[region]['updated']['normalSlopeP95'] > measurements[region]['previous']['normalSlopeP95']
    assert np.all(np.asarray(maps['roughness'])[:,:,2]==0)
    result={'sourceGeometryAndUVsIdentical':True,'sourceAlphaAndNonopaqueRGBAIdentical':True,'usdMaterialBindings':bindings,
            'metallicZero':True,'measurements':measurements,'usdSha256':hashlib.sha256(args.native.read_bytes()).hexdigest(),
            'candidateSha256':hashlib.sha256(args.candidate.read_bytes()).hexdigest()}
    args.output.write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(result,indent=2))


if __name__=='__main__':
    main()
