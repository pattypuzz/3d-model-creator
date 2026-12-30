#!/usr/bin/env python3
"""Offline, source-bound evaluation of saved real-specimen reconstructions.

Manifest schema 1: specimen {id, source, license, sameSpecimen, context,
scaleEvidence}; views [{id, photo, sha256, optional mask, maskSha256}];
candidates [{id, artifact, sha256, trainingViewIds, splitEvidence,
renders:{viewId:{path, sha256, optional mask, maskSha256}}}].
Paths are relative to the manifest unless absolute. All camera matches must
be declared by the experimenter. Pillow and NumPy are required.
"""
import argparse
import hashlib
import json
import math
import struct
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageOps


def digest(path):
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def verified_path(root, name, expected):
    path = root / name
    if digest(path) != expected:
        raise ValueError(f"SHA256 mismatch: {path}")
    return path


def load_mask(root, record, size):
    path = verified_path(root, record["mask"], record["maskSha256"])
    with Image.open(path) as image:
        if image.size != size:
            raise ValueError(f"Mask must use the corresponding image grid: {path}")
        return np.asarray(image.convert("L")) >= 128


def asset_inventory(path):
    result = {"bytes": path.stat().st_size, "format": path.suffix.lower()}
    if path.suffix.lower() == ".glb":
        with path.open("rb") as stream:
            magic, version, file_length, chunk_length, chunk_type = struct.unpack(
                "<4sIIII", stream.read(20))
            if (magic, version, file_length, chunk_type) != (
                    b"glTF", 2, result["bytes"], 0x4E4F534A):
                raise ValueError(f"Invalid GLB header: {path}")
            doc = json.loads(stream.read(chunk_length))
        triangles = 0
        for mesh in doc.get("meshes", []):
            for primitive in mesh["primitives"]:
                if primitive.get("mode", 4) != 4:
                    raise ValueError("Triangle inventory requires TRIANGLES primitives")
                accessor = primitive.get("indices", primitive["attributes"]["POSITION"])
                count = doc["accessors"][accessor]["count"]
                if count % 3:
                    raise ValueError("Triangle accessor count is not divisible by 3")
                triangles += count // 3
        result.update(trianglesUninstanced=triangles, textures=len(doc.get("textures", [])),
                      materials=len(doc.get("materials", [])),
                      alphaModes=[m.get("alphaMode", "OPAQUE") for m in doc.get("materials", [])],
                      normalMapMaterials=sum("normalTexture" in m for m in doc.get("materials", [])),
                      metallicRoughnessMapMaterials=sum(
                          "metallicRoughnessTexture" in m.get("pbrMetallicRoughness", {})
                          for m in doc.get("materials", [])))
    elif path.suffix.lower() == ".ply":
        with path.open("rb") as stream:
            if stream.readline().strip() != b"ply":
                raise ValueError(f"Invalid PLY: {path}")
            for line in stream:
                if line.startswith(b"element vertex "):
                    result["vertexRecords"] = int(line.split()[2])
                if line.strip() == b"end_header":
                    break
    return result


def compare(root, view, render, evaluation_long_edge):
    photo_path = verified_path(root, view["photo"], view["sha256"])
    render_path = verified_path(root, render["path"], render["sha256"])
    with Image.open(photo_path) as source, Image.open(render_path) as prediction:
        source = ImageOps.exif_transpose(source).convert("RGB")
        prediction = prediction.convert("RGB")
        if abs(source.width / source.height - prediction.width / prediction.height) > .005:
            raise ValueError(f"Camera aspect ratio mismatch: {view['id']}")
        render_size = prediction.size
        factor = evaluation_long_edge / max(render_size)
        size = tuple(round(dimension * factor) for dimension in render_size)
        prediction = prediction.resize(size, Image.Resampling.LANCZOS)
        photo = source.resize(size, Image.Resampling.LANCZOS)
        reference = np.asarray(photo, dtype=np.float32) / 255
        candidate = np.asarray(prediction, dtype=np.float32) / 255
        error = reference - candidate
        mse = float(np.mean(error ** 2))
        metrics = {"resolution": list(photo.size), "sceneMAE": float(np.mean(abs(error))),
                   "scenePSNRdB": -10 * math.log10(mse) if mse else None,
                   "sceneExact": mse == 0}
        if "mask" in view:
            mask = load_mask(root, view, source.size)
            mask_image = Image.fromarray(mask.astype(np.uint8) * 255)
            foreground = np.asarray(mask_image.resize(photo.size, Image.Resampling.NEAREST)) >= 128
            if not foreground.any():
                raise ValueError("Empty independent foreground mask")
            metrics["referenceForegroundMAE"] = float(np.mean(abs(error[foreground])))
            if "mask" in render:
                prediction_mask = load_mask(root, render, render_size)
                mask_image = Image.fromarray(prediction_mask.astype(np.uint8) * 255)
                predicted = np.asarray(mask_image.resize(size, Image.Resampling.NEAREST)) >= 128
                intersection = np.count_nonzero(foreground & predicted)
                union = np.count_nonzero(foreground | predicted)
                metrics["silhouetteIoU"] = intersection / union
                metrics["foregroundRecall"] = intersection / np.count_nonzero(foreground)
                metrics["foregroundPrecision"] = (
                    intersection / np.count_nonzero(predicted) if predicted.any() else 0)
        return metrics, photo, prediction


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    data = json.loads(args.manifest.read_text())
    specimen = data["specimen"]
    if data["schema"] != 1 or specimen["sameSpecimen"] is not True:
        raise ValueError("Versioned manifest and same-specimen observations required")
    for field in ("id", "source", "license", "context", "scaleEvidence"):
        if not specimen[field]:
            raise ValueError(f"Missing specimen {field}")
    views = data["views"]
    ids = {v["id"] for v in views}
    if not ids or len(ids) != len(views):
        raise ValueError("Reference view IDs must be unique and nonempty")
    if len({c["id"] for c in data["candidates"]}) != len(data["candidates"]):
        raise ValueError("Candidate IDs must be unique")
    candidates = data["candidates"]
    if not candidates:
        raise ValueError("At least one candidate required")
    evaluation_long_edge = data.get("evaluationLongEdge", 900)
    if not isinstance(evaluation_long_edge, int) or not 1 <= evaluation_long_edge <= 4096:
        raise ValueError("Evaluation long edge must be an integer from 1 through 4096")
    root = args.manifest.parent
    width, height = 320, 214
    sheet = Image.new("RGB", ((len(candidates) + 1) * width, 50 + len(views) * (height + 24)), "white")
    draw = ImageDraw.Draw(sheet)
    draw.text((12, 8), "Real held-out photo | " + specimen["id"], fill="black")
    for index, candidate in enumerate(candidates):
        draw.text(((index + 1) * width + 8, 27), candidate["id"], fill="black")
    output = {"schema": 1, "specimen": specimen, "manifestSHA256": digest(args.manifest), "evaluationLongEdge": evaluation_long_edge,
              "scope": "Matching-camera saved renders; RGB error includes scene/lighting. "
                       "Silhouette only with independent masks. Scale, organ morphology, "
                       "native material fidelity and phone QA require separate observations.",
              "candidates": []}
    for column, candidate in enumerate(candidates, 1):
        if set(candidate["trainingViewIds"]) & ids:
            raise ValueError(f"Train/holdout overlap: {candidate['id']}")
        if not candidate["splitEvidence"] or set(candidate["renders"]) != ids:
            raise ValueError(f"Missing split evidence or camera-matched renders: {candidate['id']}")
        artifact = verified_path(root, candidate["artifact"], candidate["sha256"])
        row_result = {"id": candidate["id"], "artifactSHA256": candidate["sha256"],
                      "splitEvidence": candidate["splitEvidence"],
                      "inventory": asset_inventory(artifact), "views": []}
        for row, view in enumerate(views):
            render = candidate["renders"][view["id"]]
            metrics, photo, prediction = compare(root, view, render, evaluation_long_edge)
            metrics.update(viewId=view["id"], photoSHA256=view["sha256"], renderSHA256=render["sha256"])
            row_result["views"].append(metrics)
            y = 50 + row * (height + 24)
            if column == 1:
                sheet.paste(ImageOps.contain(photo, (width, height)), (0, y))
                draw.text((8, y + height + 4), view["id"], fill="black")
            sheet.paste(ImageOps.contain(prediction, (width, height)), (column * width, y))
            label = "Exact" if metrics["sceneExact"] else f"PSNR {metrics['scenePSNRdB']:.2f} dB"
            draw.text((column * width + 8, y + height + 4), label, fill="black")
        row_result["meanSceneMAE"] = float(np.mean([v["sceneMAE"] for v in row_result["views"]]))
        output["candidates"].append(row_result)
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / "benchmark.json").write_text(json.dumps(output, indent=2) + "\n")
    sheet.save(args.output / "heldout-comparison.jpg", quality=94)


if __name__ == "__main__":
    main()
