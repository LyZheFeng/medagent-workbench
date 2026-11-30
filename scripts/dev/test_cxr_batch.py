"""Tests for the batch scorer (runtime/skills/core/cxr-reading/cxr_batch.py).

Runs the real script against a local HTTP server that speaks the compact
contract, so the multipart body, the CSV and the exit codes are all exercised
without a GPU or the actual model.
"""

from __future__ import annotations

import csv
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "runtime/skills/core/cxr-reading/cxr_batch.py"

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64  # magic bytes are all sniff() reads


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):  # quiet
        pass

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("content-length", "0"))
        body = self.rfile.read(length)
        auth = self.headers.get("authorization")
        if auth != "Bearer test-token":
            self.send_response(401)
            self.end_headers()
            self.wfile.write(b'{"code":"UNAUTHORIZED","message":"bad token"}')
            return
        if b'name="file"; filename="low.png"' in body:
            self.send_response(422)
            self.end_headers()
            self.wfile.write(
                '{"code":"LOW_QUALITY","message":"影像质量分 0.08，低于阈值 0.3"}'.encode()
            )
            return
        payload = {
            "status": "success",
            "quality": {"score": 0.88, "level": "good"},
            "positives": [{"zh": "心脏增大", "p": 0.339, "thr": 0.05}],
            "near_threshold": [{"zh": "胸腔积液", "p": 0.2135, "thr": 0.214}],
            "unreliable_classes": ["肺炎"],
            "coverage": {
                "n_classes": 16,
                "note": "模型共 18 个输出通道，其中 2 个无训练权重、不参与判定；实际覆盖 16 类征象。",
            },
            "model": {"classifier": "resnet50-res512-all"},
            "thresholds_view": "unknown",
            "thresholds_note": "影像未带体位信息（PNG/JPEG/TIFF 无 DICOM 头），已按 PA 与 AP 两套阈值中较严的一个判定",
            "request_id": "req_test_1",
            "disclaimer": "仅供科研参考",
        }
        raw = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class BatchTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def run_script(self, folder: Path, env: dict) -> subprocess.CompletedProcess:
        # encoding="utf-8" on purpose: the summary carries Chinese text and the
        # caller must be able to decode it regardless of the console code page.
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(folder)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            cwd=str(folder),
            env={**os.environ, **env},
        )

    def test_csv_has_a_row_per_file_including_failures(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "ok.png").write_bytes(PNG)
            (folder / "low.png").write_bytes(PNG)
            (folder / "broken.png").write_bytes(b"not an image")
            (folder / "notes.txt").write_text("ignored by suffix")

            res = self.run_script(
                folder,
                {
                    "MEDAGENT_MEDICAL_API_URL": self.base,
                    "MEDAGENT_MEDICAL_API_KEY": "test-token",
                },
            )
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            summary = json.loads(res.stdout.strip().splitlines()[-1])
            self.assertEqual(summary["files"], 3, "the .txt must not be counted")
            self.assertEqual(summary["scored"], 1)
            self.assertEqual(summary["failed"], 2)

            with (folder / "cxr-results.csv").open(encoding="utf-8-sig") as fh:
                rows = list(csv.DictReader(fh))
            self.assertEqual(len(rows), 3)
            by_file = {r["file"]: r for r in rows}
            self.assertEqual(by_file["ok.png"]["positives"], "心脏增大:0.339/0.05")
            self.assertEqual(by_file["ok.png"]["near_threshold"], "胸腔积液:0.2135/0.214")
            self.assertEqual(by_file["ok.png"]["request_id"], "req_test_1")
            self.assertEqual(by_file["ok.png"]["thresholds_view"], "unknown")
            self.assertIn("未带体位信息", by_file["ok.png"]["thresholds_note"])
            self.assertIn("LOW_QUALITY", by_file["low.png"]["error"])
            self.assertIn("不是受支持的影像格式", by_file["broken.png"]["error"])

            record = folder / ".openscience" / "cxr-analyses.jsonl"
            self.assertTrue(record.exists(), "a successful row must leave a record")
            entry = json.loads(record.read_text(encoding="utf-8").splitlines()[0])
            self.assertEqual(entry["request_id"], "req_test_1")
            self.assertTrue(entry["batch"])

    def test_unconfigured_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "ok.png").write_bytes(PNG)
            env = {
                "MEDAGENT_MEDICAL_API_URL": "",
                "MEDAGENT_MEDICAL_API_KEY": "",
            }
            res = self.run_script(folder, env)
            self.assertEqual(res.returncode, 2)
            self.assertIn("未配置", res.stderr)

    def test_empty_folder_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            res = self.run_script(
                folder,
                {
                    "MEDAGENT_MEDICAL_API_URL": self.base,
                    "MEDAGENT_MEDICAL_API_KEY": "test-token",
                },
            )
            self.assertEqual(res.returncode, 2)
            self.assertIn("没有可识别的影像", res.stdout)


if __name__ == "__main__":
    unittest.main()