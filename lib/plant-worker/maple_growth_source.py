"""Independently verify direct PBR descendants of the calibrated maple GLB."""
import copy
import hashlib
import json
import struct
import zlib
from pathlib import Path

SOURCE_HASH = 'e58d81865e18fef90505ad826663382003ad481f0e4e01d174f1e6bab58aa664'
SIZE = 1024
ROW = SIZE * 4


def require(condition):
    if not condition:
        raise ValueError('Invalid calibrated maple source data.')


def parse_glb(data):
    magic, version, total, json_length, kind = struct.unpack_from('<5I', data)
    require(magic == 0x46546C67 and version == 2 and total == len(data))
    require(kind == 0x4E4F534A and json_length % 4 == 0)
    document = json.loads(data[20:20 + json_length])
    length, kind = struct.unpack_from('<2I', data, 20 + json_length)
    binary = data[28 + json_length:]
    require(kind == 0x004E4942 and length == len(binary) and length % 4 == 0)
    require(0 <= length - document['buffers'][0]['byteLength'] <= 3)
    return document, binary


def paeth(a, b, c):
    p = a + b - c
    da, db, dc = abs(p-a), abs(p-b), abs(p-c)
    return a if da <= db and da <= dc else b if db <= dc else c


def atlas_alpha(png):
    require(png[:8] == b'\x89PNG\r\n\x1a\n')
    chunks = []
    offset = 8
    ended = False
    while offset + 12 <= len(png):
        length, kind = struct.unpack_from('>I4s', png, offset)
        next_offset = offset + length + 12
        require(next_offset <= len(png))
        data = png[offset+8:next_offset-4]
        require(zlib.crc32(kind + data) == struct.unpack_from('>I', png, next_offset-4)[0])
        if offset == 8:
            require(kind == b'IHDR' and data == struct.pack('>IIBBBBB', SIZE, SIZE, 8, 6, 0, 0, 0))
        elif kind == b'IDAT':
            chunks.append(data)
        elif kind == b'IEND' and length == 0 and next_offset == len(png):
            ended = True
            break
        else:
            require(kind in (b'gAMA', b'pHYs', b'iCCP', b'cHRM', b'sRGB'))
        offset = next_offset
    require(ended and chunks)
    decoder = zlib.decompressobj()
    raw = decoder.decompress(b''.join(chunks), (ROW+1)*SIZE+1)
    require(len(raw) == (ROW+1)*SIZE and decoder.eof and not decoder.unused_data)
    previous = bytearray(ROW)
    alpha = bytearray(SIZE*SIZE)
    for y in range(SIZE):
        start = y*(ROW+1)
        mode = raw[start]
        row = bytearray(raw[start+1:start+ROW+1])
        require(mode <= 4)
        # Only alpha samples are needed. PNG's left neighbor is four channels away.
        for x in range(3, ROW, 4):
            a = row[x-4] if x >= 4 else 0
            b = previous[x]
            c = previous[x-4] if x >= 4 else 0
            predictor = (0 if mode == 0 else a if mode == 1 else b if mode == 2
                         else (a+b)//2 if mode == 3 else paeth(a,b,c))
            row[x] = (row[x]+predictor) & 255
            alpha[y*SIZE+x//4] = row[x]
        previous = row
    return alpha


def atlas(document, binary):
    slot = document['materials'][0]['pbrMetallicRoughness']['baseColorTexture']
    texture = document['textures'][slot['index']]
    image = document['images'][texture['source']]
    view = document['bufferViews'][image['bufferView']]
    start, length = view.get('byteOffset',0), view['byteLength']
    require(set(texture) == {'sampler','source'} and texture['sampler'] == 0)
    require(image['mimeType'] == 'image/png' and view['buffer'] == 0)
    require(not any(key in view for key in ('extensions','byteStride','target')))
    require(type(start) is int and start >= 0 and type(length) is int and length > 0)
    require(start+length <= min(len(binary),document['buffers'][0]['byteLength']))
    return binary[start:start+length]


def equal(a,b):
    return json.dumps(a,sort_keys=True) == json.dumps(b,sort_keys=True)


def verifies_maple_pbr_source(source_path, original_path):
    """Check original bytes, original binary prefix, geometry metadata and actual atlas opacity."""
    try:
        original = Path(original_path).read_bytes()
        if hashlib.sha256(original).hexdigest() != SOURCE_HASH:
            return False
        source, before = parse_glb(original)
        candidate, after = parse_glb(Path(source_path).read_bytes())
        if len(after) <= len(before) or not after.startswith(before):
            return False
        normalized = copy.deepcopy(candidate)
        for name in ('bufferViews','images','textures'):
            if not equal(candidate[name][:len(source[name])],source[name]):
                return False
            normalized[name] = source[name]
        normalized['buffers'][0]['byteLength'] = source['buffers'][0]['byteLength']
        material = normalized['materials'][0]
        pbr = material['pbrMetallicRoughness']
        source_pbr = source['materials'][0]['pbrMetallicRoughness']
        if (not material.get('normalTexture') and not material.get('occlusionTexture') and
                not pbr.get('metallicRoughnessTexture') and pbr['baseColorTexture']['index'] == source_pbr['baseColorTexture']['index']):
            return False
        material.pop('normalTexture',None)
        material.pop('occlusionTexture',None)
        if pbr.get('metallicRoughnessTexture'):
            if pbr.get('roughnessFactor') != 1 or pbr.get('metallicFactor') not in (0,1):
                return False
            pbr.pop('metallicRoughnessTexture')
            pbr.pop('roughnessFactor')
            pbr['metallicFactor'] = source_pbr['metallicFactor']
        pbr['baseColorTexture']['index'] = source_pbr['baseColorTexture']['index']
        if not equal(normalized,source):
            return False
        source_atlas, candidate_atlas = atlas(source,before), atlas(candidate,after)
        return source_atlas == candidate_atlas or atlas_alpha(source_atlas) == atlas_alpha(candidate_atlas)
    except (OSError, ValueError, KeyError, IndexError, TypeError, struct.error, zlib.error):
        return False
