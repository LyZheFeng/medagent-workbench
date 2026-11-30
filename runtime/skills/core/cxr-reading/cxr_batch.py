#!/usr/bin/env python3
"""Batch-score a folder of chest films against the medical imaging service.

This exists because "ask the model to call the tool 20 times" is the wrong shape
for a batch: it spends a model round-trip per image, fills the context with 20
tool results, and the model can quietly merge or skip rows. Here the loop is
deterministic, the model only explains the CSV afterwards.

    python cxr_batch.py <folder> [--out result.csv] [--top-k 16]

Environment (injected into the sidecar by the workbench):
    MEDAGENT_MEDICAL_API_URL   e.g. http://10.14.6.11:8000
    MEDAGENT_MEDICAL_API_KEY   bearer token

Exit codes: 0 = at least one file scored, 1 = every file failed, 2 = not
configured. Stdlib only — this runs on a target machine with no packages.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

SUFFIXES = {".png", ".jpg", ".jpeg", ".dcm", ".dicom", ".tif", ".tiff"}
RECORD_DIR = ".openscience"
RECORD_FILE = "cxr-analyses.jsonl"
COLUMNS = [
    "file",
    "status",
    "quality",
    "positives",
    "near_threshold",
    "unreliable",
    "request_id",
    "model",
    "thresholds_view",
    "thresholds_note",
    "error",
]


def sniff(path: Path) -> tuple[str, str] | None:
    """(mime, extension) by magic bytes — extensions are not trusted."""
    try:
        head = path.open("rb").read(160)
    except OSError:
        return None
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png", "png"
    if head[:3] == b"\xff\xd8\xff":
        return "image/jpeg", "jpg"
    if len(head) > 132 and head[128:132] == b"DICM":
        return "application/dicom", "dcm"
    if head[:4] in (b"II*\x00", b"MM\x00*"):
        return "image/tiff", "tif"
    return None


def upload(base: str, key: str, path: Path, mime: str, top_k: int, timeout: float) -> dict:
    boundary = "----cxr" + uuid.uuid4().hex
    body = bytearray()

    def field(name: str, value: str) -> None:
        body.extend(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
        )

    field("top_k", str(top_k))
    field("with_report", "false")
    body.extend(
        (
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{path.name}"\r\n'
            f"Content-Type: {mime}\r\n\r\n"
        ).encode()
    )
    body.extend(path.read_bytes())
    body.extend(b"\r\n")
    body.extend(f"--{boundary}--\r\n".encode())

    req = urllib.request.Request(
        f"{base}/api/v1/analyze?format=compact",
        data=bytes(body),
        method="POST",
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(detail)
            code = parsed.get("code") or f"HTTP_{exc.code}"
            msg = parsed.get("message") or detail
        except Exception:  # noqa: BLE001
            code, msg = f"HTTP_{exc.code}", detail
        raise RuntimeError(f"{code}: {msg}") from None


def fmt_items(items: list[dict]) -> str:
    return "; ".join(f"{i.get('zh', '?')}:{i.get('p')}/{i.get('thr')}" for i in items or [])


def main() -> int:
    # The summary is UTF-8 JSON with Chinese text; on Windows a redirected
    # stdout defaults to the console code page (GBK), and the caller decodes
    # UTF-8 — which raises. Pin the stream instead of escaping the message.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):  # pragma: no cover - old/odd streams
            pass

    ap = argparse.ArgumentParser(description="Batch chest-film scoring")
    ap.add_argument("folder")
    ap.add_argument("--out", default=None, help="CSV path (default: <folder>/cxr-results.csv)")
    ap.add_argument("--top-k", type=int, default=16)
    ap.add_argument("--timeout", type=float, default=30.0)
    ap.add_argument("--recursive", action="store_true")
    args = ap.parse_args()

    base = (os.environ.get("MEDAGENT_MEDICAL_API_URL") or "").strip().rstrip("/")
    key = (os.environ.get("MEDAGENT_MEDICAL_API_KEY") or "").strip()
    if not base or not key:
        print(
            json.dumps(
                {
                    "status": "not_configured",
                    "message": "医学影像模型未配置：请在 设置 → 智能体 → 医学影像模型 中填写地址与 API Key",
                },
                ensure_ascii=False,
            ),
            file=sys.stderr,
        )
        return 2

    folder = Path(args.folder)
    if not folder.is_dir():
        print(json.dumps({"status": "error", "message": f"不是目录: {folder}"}, ensure_ascii=False))
        return 2

    pattern = "**/*" if args.recursive else "*"
    files = sorted(p for p in folder.glob(pattern) if p.is_file() and p.suffix.lower() in SUFFIXES)
    if not files:
        print(json.dumps({"status": "error", "message": f"目录里没有可识别的影像: {folder}"}, ensure_ascii=False))
        return 2

    out = Path(args.out) if args.out else folder / "cxr-results.csv"
    record_dir = Path(RECORD_DIR)
    record_dir.mkdir(parents=True, exist_ok=True)

    started = time.time()
    rows: list[dict] = []
    ok = 0
    for path in files:
        kind = sniff(path)
        row = {c: "" for c in COLUMNS}
        row["file"] = str(path.relative_to(folder)).replace("\\", "/")
        if kind is None:
            row["status"] = "error"
            row["error"] = "不是受支持的影像格式（PNG / JPEG / DICOM / TIFF）"
            rows.append(row)
            continue
        try:
            data = upload(base, key, path, kind[0], args.top_k, args.timeout)
        except Exception as exc:  # noqa: BLE001
            row["status"] = "error"
            row["error"] = str(exc)[:300]
            rows.append(row)
            continue

        ok += 1
        row["status"] = data.get("status", "")
        row["quality"] = (data.get("quality") or {}).get("score", "")
        row["positives"] = fmt_items(data.get("positives"))
        row["near_threshold"] = fmt_items(data.get("near_threshold"))
        row["unreliable"] = "; ".join(data.get("unreliable_classes") or [])
        row["request_id"] = data.get("request_id", "")
        row["model"] = (data.get("model") or {}).get("classifier", "")
        row["thresholds_view"] = data.get("thresholds_view") or ""
        row["thresholds_note"] = data.get("thresholds_note") or ""
        rows.append(row)

        # Same record the single-image tool writes, so a batch is traceable too.
        try:
            with (record_dir / RECORD_FILE).open("a", encoding="utf-8") as f:
                f.write(
                    json.dumps(
                        {
                            "ts": datetime.now(timezone.utc).isoformat(),
                            "image": str(path.resolve()),
                            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                            "bytes": path.stat().st_size,
                            "service": base,
                            "request_id": row["request_id"],
                            "model": row["model"],
                            "service_version": data.get("service_version"),
                            "thresholds_sha256": data.get("thresholds_sha256"),
                            "weights": data.get("weights"),
                            "thresholds_view": row["thresholds_view"],
                            "quality": row["quality"],
                            "positives": data.get("positives"),
                            "near_threshold": data.get("near_threshold"),
                            "unreliable_classes": data.get("unreliable_classes"),
                            "batch": True,
                        },
                        ensure_ascii=False,
                    )
                    + "\n"
                )
        except OSError:
            pass  # a read-only workspace must not fail the batch

    with out.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(rows)

    elapsed = round(time.time() - started, 1)
    print(
        json.dumps(
            {
                "status": "ok" if ok else "failed",
                "files": len(rows),
                "scored": ok,
                "failed": len(rows) - ok,
                "seconds": elapsed,
                "csv": str(out),
                "record": str(record_dir / RECORD_FILE),
            },
            ensure_ascii=False,
        )
    )
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())