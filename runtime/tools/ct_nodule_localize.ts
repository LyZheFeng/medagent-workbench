import { tool } from "@opencode-ai/plugin";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Send one chest CT study to the configured nodule service and return a compact
 * summary. The volume itself never enters the LLM context: this tool reads the
 * file, uploads it, writes the annotated slices into the workspace, and hands
 * the model a short list of findings.
 */

const BASE = (process.env.MEDAGENT_CT_API_URL ?? "").replace(/\/+$/, "");
const KEY = (process.env.MEDAGENT_CT_API_KEY ?? "").trim();

const TIMEOUT_MS = 300_000;
const MAX_BYTES = 512 * 1024 * 1024;
const OUT_DIR = "ct-nodules";
const RECORD_DIR = ".openscience";
const RECORD_FILE = "ct-nodule-analyses.jsonl";

const NOT_CONFIGURED =
  "CT 肺结节服务未配置：请在 设置 → 智能体 → CT 肺结节模型 中填写服务地址与 API Key";

function resolveInWorkspace(input: string): string {
  if (input.split(/[\\/]+/).some((seg) => seg === "..")) {
    throw new Error(`拒绝路径穿越：${input}`);
  }
  if (isAbsolute(input)) return input;
  const cwd = process.cwd();
  const abs = resolve(cwd, input);
  const rel = relative(cwd, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`路径不在工作区内：${input}`);
  }
  return abs;
}

function sniff(b: Uint8Array): "zip" | "nii" | null {
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    return "zip";
  }
  // gzip magic: .nii.gz
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return "nii";
  // uncompressed NIfTI: sizeof_hdr = 348, little endian
  if (b.length >= 4 && b[0] === 0x5c && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) {
    return "nii";
  }
  return null;
}

type CompactFinding = {
  id: number;
  score: number;
  diameter_mm: number;
  slice_index: number;
};

type ArtifactMeta = { slice_index: number; png: string };

function toCompact(raw: any, artifacts: string[]): Record<string, unknown> {
  const findings: CompactFinding[] = (Array.isArray(raw?.findings) ? raw.findings : []).map(
    (f: any) => ({
      id: Number(f.id),
      score: Number(f.score),
      diameter_mm: Number(f.diameter_mm),
      slice_index: Number(f.slice_index),
    }),
  );
  return {
    request_id: raw?.request_id ?? null,
    status: raw?.status ?? "success",
    study: {
      n_slices: raw?.study?.n_slices ?? null,
      slice_thickness_mm: raw?.study?.slice_thickness_mm ?? null,
      rows: raw?.study?.rows ?? null,
      columns: raw?.study?.columns ?? null,
    },
    findings,
    summary: raw?.summary ?? {
      n_findings: findings.length,
      largest_mm: findings.length ? Math.max(...findings.map((f) => f.diameter_mm)) : null,
      highest_score: findings.length ? Math.max(...findings.map((f) => f.score)) : null,
    },
    artifacts,
    model: raw?.model?.name ?? "lung_nodule_ct_detection",
    bundle_version: raw?.model?.bundle_version ?? null,
    threshold: raw?.model?.threshold ?? null,
    service_version: raw?.service_version ?? null,
    analyzed_at: raw?.analyzed_at ?? null,
    disclaimer:
      raw?.disclaimer ??
      "本结果由人工智能模型生成，仅供科研参考，不作为诊断依据。",
    must_relay: true,
  };
}

async function writeArtifacts(raw: any): Promise<string[]> {
  const dir = resolve(process.cwd(), OUT_DIR);
  await mkdir(dir, { recursive: true });

  const meta: ArtifactMeta[] = Array.isArray(raw?.artifacts)
    ? raw.artifacts.map((a: any) => ({
        slice_index: Number(a.slice_index),
        png: String(a.png_base64 ?? ""),
      }))
    : [];

  const publicRaw = {
    ...raw,
    artifacts: meta.map((a) => ({ slice_index: a.slice_index })),
  };
  await writeFile(join(dir, "findings.json"), JSON.stringify(publicRaw, null, 2), "utf8");

  const rows = [
    ["id", "slice_index", "diameter_mm", "score", "bbox_x1", "bbox_y1", "bbox_x2", "bbox_y2"],
    ...(Array.isArray(raw?.findings) ? raw.findings : []).map((f: any) => [
      f.id,
      f.slice_index,
      f.diameter_mm,
      f.score,
      ...(Array.isArray(f.bbox_2d) ? f.bbox_2d : ["", "", "", ""]),
    ]),
  ];
  const csv = rows
    .map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(","))
    .join("\n");
  await writeFile(join(dir, "findings.csv"), "\uFEFF" + csv + "\n", "utf8");

  const written: string[] = [relative(process.cwd(), join(dir, "findings.json")).split("\\").join("/")];
  written.push(relative(process.cwd(), join(dir, "findings.csv")).split("\\").join("/"));
  for (const a of meta) {
    if (!a.png) continue;
    const file = join(dir, `annotated-${a.slice_index}.png`);
    await writeFile(file, Buffer.from(a.png, "base64"));
    written.push(relative(process.cwd(), file).split("\\").join("/"));
  }
  return written;
}

async function appendRecord(entry: Record<string, unknown>): Promise<string | null> {
  try {
    const dir = resolve(process.cwd(), RECORD_DIR);
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, RECORD_FILE), JSON.stringify(entry) + "\n", "utf8");
    return `${RECORD_DIR}/${RECORD_FILE}`;
  } catch {
    return null;
  }
}

export default tool({
  description:
    "分析一组胸部 CT（DICOM 序列 zip 或 .nii/.nii.gz），返回模型检出的肺结节候选：切片位置、直径、分数。" +
    "仅适用于胸部 CT；输出是结节候选，不是肺癌诊断，也不判断良恶性。" +
    "必须按 ct-nodule-reading 技能转述结果、限制与免责声明；位置只能来自本工具返回，不得自行推断。",
  args: {
    study_path: tool.schema
      .string()
      .min(1)
      .describe("工作区内的 CT 路径：DICOM 序列 zip，或 .nii/.nii.gz 文件"),
    threshold: tool.schema
      .number()
      .min(0)
      .max(1)
      .default(0.5)
      .describe("结节分数阈值，默认 0.5；越低越敏感、假阳性越多"),
    max_findings: tool.schema
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20)
      .describe("最多返回多少个结节候选"),
  },
  async execute(args) {
    if (!BASE || !KEY) throw new Error(NOT_CONFIGURED);

    const path = resolveInWorkspace(args.study_path.trim());
    let info;
    try {
      info = await stat(path);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ENOENT") throw new Error(`找不到 CT 文件：${args.study_path}`);
      throw new Error(`读取 CT 失败：${(err as Error).message}`);
    }
    if (!info.isFile()) {
      throw new Error(
        `这是一个目录，不是单个文件：${args.study_path}。请先把 DICOM 序列打包成 zip，或提供 .nii/.nii.gz`,
      );
    }
    if (info.size > MAX_BYTES) {
      throw new Error(
        `CT 文件超过 512 MB（${(info.size / 1024 / 1024).toFixed(1)} MB），请裁剪或压缩后重试`,
      );
    }

    const bytes = await readFile(path);
    const kind = sniff(bytes);
    if (!kind) {
      throw new Error(
        `不是受支持的 CT 格式（按文件头判断）：${args.study_path}。支持 DICOM zip / .nii / .nii.gz`,
      );
    }

    const form = new FormData();
    form.append(
      "file",
      new Blob([bytes], { type: kind === "zip" ? "application/zip" : "application/gzip" }),
      basename(path),
    );
    form.append("threshold", String(args.threshold ?? 0.5));
    form.append("max_findings", String(args.max_findings ?? 20));

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${BASE}/api/v1/localize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}` },
        body: form,
        signal: ctrl.signal,
      });
    } catch (err) {
      const name = (err as Error).name;
      if (name === "AbortError") {
        throw new Error(
          `CT 肺结节服务 300 秒内未返回（${BASE}），请稍后重试；不要凭猜测描述 CT`,
        );
      }
      throw new Error(
        `无法连接 CT 肺结节服务 ${BASE}：${(err as Error).message}。` +
          "请确认服务已启动、地址与网络可达；不要凭自身知识描述 CT",
      );
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const body: any = await res.json().catch(() => ({}));
      const detail = body?.detail ?? body?.message ?? res.statusText;
      if (res.status === 401 || res.status === 403) {
        throw new Error(`CT 肺结节服务鉴权失败（${res.status}）：请检查 API Key 是否正确`);
      }
      if (res.status === 413) {
        throw new Error(`CT 文件过大：${detail}`);
      }
      if (res.status === 503) {
        throw new Error(`CT 肺结节模型未就绪（503）：${detail}，请稍后重试`);
      }
      throw new Error(`CT 肺结节服务返回 ${res.status}：${detail}`.trim());
    }

    const raw = await res.json();
    const artifacts = await writeArtifacts(raw);
    const compact = toCompact(raw, artifacts);
    const rel = isAbsolute(args.study_path)
      ? args.study_path
      : relative(process.cwd(), path).split("\\").join("/");
    const record = await appendRecord({
      ts: new Date().toISOString(),
      study: rel,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
      service: BASE,
      request_id: raw?.request_id ?? null,
      model: compact.model,
      bundle_version: compact.bundle_version,
      service_version: compact.service_version,
      threshold: compact.threshold,
      n_findings: (compact.findings as CompactFinding[]).length,
      findings: compact.findings,
      artifacts,
    });
    return JSON.stringify(record ? { ...compact, record } : compact);
  },
});