import { tool } from "@opencode-ai/plugin";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Send one chest X-ray to the configured medical imaging model and return a
 * compact probability summary.
 *
 * The image never enters the model context: this tool reads the file from disk,
 * uploads the bytes to the medical service, and hands the LLM a ~300-token JSON
 * summary instead of an image. The medical model only produces probabilities;
 * the LLM only turns them into words (see the `cxr-reading` skill).
 */

const BASE = (process.env.MEDAGENT_MEDICAL_API_URL ?? "").replace(/\/+$/, "");
const KEY = process.env.MEDAGENT_MEDICAL_API_KEY ?? "";

const TIMEOUT_MS = 30_000;
const MAX_BYTES = 50 * 1024 * 1024;
// The service marks a class "near threshold" the same way; keep in sync.
const NEAR_RATIO = 0.85;
// One append-only line per analysis: the reproducibility record for a film that
// was scored. Hidden directory so it never clutters the workspace listing.
const RECORD_DIR = ".openscience";
const RECORD_FILE = "cxr-analyses.jsonl";

const NOT_CONFIGURED =
  "医学影像模型未配置：请在 设置 → 模型服务 → 医学影像模型 中填写服务地址与 API Key";

/** Identify the image by magic bytes, not by extension — DICOM files are often
 *  named `.png` and vice versa by the time they reach a workspace. */
function sniff(b: Uint8Array): { mime: string; ext: string } | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { mime: "image/png", ext: "png" };
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  // DICOM Part 10: "DICM" at offset 128.
  if (b.length > 132 && b[128] === 0x44 && b[129] === 0x49 && b[130] === 0x43 && b[131] === 0x4d) {
    return { mime: "application/dicom", ext: "dcm" };
  }
  // TIFF: "II*\0" (little endian) or "MM\0*" (big endian).
  if (b.length >= 4) {
    const little = b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00;
    const big = b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a;
    if (little || big) return { mime: "image/tiff", ext: "tif" };
  }
  return null;
}

/** Reject `..` traversal outright, and keep relative paths inside the workspace. */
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

type Item = { zh: string; p: number; thr: number };

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
/** Probabilities keep four decimals: at three, 0.2135 and a 0.214 threshold
 *  both print 0.214, which reads as "at the threshold" when it is below it.
 *  Thresholds keep the same precision — the service calibrates them to four
 *  decimals, and rounding 0.1937 down to 0.194 turns a 0.0001 gap into
 *  0.0004, which the agent then quotes as a wrong difference. */
const roundP = (n: number) => round(n, 4);
const roundThr = (n: number) => round(n, 4);

/** Normalise both the current `format=compact` response and the older full
 *  `findings` response, so the tool keeps working against an un-upgraded
 *  service. */
function toCompact(raw: any): Record<string, unknown> {
  const near: Item[] = [];
  const positives: Item[] = [];
  let unreliable: string[] = [];
  let nClasses = 0;

  if (Array.isArray(raw?.positives)) {
    for (const f of raw.positives) {
      positives.push({ zh: f.zh ?? f.label, p: roundP(f.p), thr: roundThr(f.thr) });
    }
    for (const f of raw.near_threshold ?? []) {
      near.push({ zh: f.zh ?? f.label, p: roundP(f.p), thr: roundThr(f.thr) });
    }
    unreliable = raw.unreliable_classes ?? [];
    nClasses = raw.coverage?.n_classes ?? 0;
  } else {
    const findings: any[] = Array.isArray(raw?.findings) ? raw.findings : [];
    nClasses = findings.length;
    for (const f of findings) {
      const p = Number(f.probability);
      const thr = Number(f.threshold);
      const item = { zh: f.label_zh ?? f.label, p: roundP(p), thr: roundThr(thr) };
      if (f.positive) positives.push(item);
      else if (p >= thr * NEAR_RATIO) near.push(item);
      if (f.validated === false) unreliable.push(item.zh);
    }
    unreliable = [...new Set(unreliable)].sort();
  }

  positives.sort((a, b) => b.p - a.p);
  near.sort((a, b) => b.p - a.p);

  const out: Record<string, unknown> = {
    status: raw?.status ?? "success",
    quality: round(Number(raw?.quality?.score ?? raw?.quality ?? 0)),
    quality_level: raw?.quality?.level ?? null,
    // Lossy compression is its own axis: a q50 JPEG keeps a good quality score
    // (V-8: every one of its 1,140 decision flips came back as a 200 with an
    // acceptable score), so the score cannot carry this.
    compression: raw?.compression ?? null,
    // Storage format. Signed 16-bit DICOMs are accepted on purpose (rejecting every
    // one would refuse legitimate vendor exports), so the response has to say when
    // the scale is not the unsigned one the service assumes.
    pixel_format: raw?.pixel_format ?? null,
    positives,
    near_threshold: near,
    unreliable_classes: unreliable,
    // Distinct from "unreliable": too few positives in the evaluation set to
    // estimate sensitivity at all. Kept as its own list so the agent can say
    // why a class cannot be read, rather than calling it low-sensitivity.
    insufficient_sample_classes: raw?.insufficient_sample_classes ?? [],
    coverage_note:
      raw?.coverage?.note ??
      `仅覆盖 ${nClasses || 16} 类征象；肺栓塞、早期肺癌、间质性肺病早期不在范围内；只做全片分类，不提供位置、范围或单双侧判断。`,
    disclaimer:
      raw?.disclaimer ??
      "本结果为人工智能模型输出的概率提示，仅供科研与教学参考，不构成诊断。",
    request_id: raw?.request_id ?? null,
    model: raw?.model?.classifier ?? raw?.model_versions?.classifier ?? null,
    // Provenance of the judgement: which code, which threshold files, which
    // weights. The record file keeps these so two analyses of one image can be
    // told apart when the service changed underneath them.
    service_version: raw?.service_version ?? null,
    thresholds_sha256: raw?.thresholds_sha256 ?? null,
    weights: raw?.weights ?? null,
    thresholds_view: raw?.thresholds_view ?? null,
    // Where the view came from: "dicom" (read from the file), "request" (the
    // caller passed it) or "unknown". Without it, a PA result on a PNG would
    // read as if the file had declared its view.
    thresholds_view_source: raw?.thresholds_view_source ?? null,
    // The service states which threshold set was applied (and why) in one
    // sentence; the agent relays it instead of inferring the view itself.
    thresholds_note: raw?.thresholds_note ?? null,
    analyzed_at: raw?.analyzed_at ?? null,
  };
  if (Array.isArray(raw?.warnings) && raw.warnings.length) out.warnings = raw.warnings;
  return out;
}

/** Append one analysis to the workspace's record file. Returns the path shown
 *  to the model, or null when the workspace is not writable — a read-only
 *  workspace must not turn a successful analysis into an error. */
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
    "分析一张胸部 X 光正位片，返回模型 18 个输出通道中 16 类有效征象的评分、判定阈值与能力边界。" +
    "仅适用于正位胸片；不适用于侧位片、超声、CT、MRI。" +
    "已知片子是正位（AP）还是后前位（PA）时传 view；用户不知道就用默认 unknown，不要猜。" +
    "评分是未校准的模型输出，不是患病概率，也不是诊断——必须按 cxr-reading 技能转述，并原文转达 coverage_note 与 disclaimer。",
  args: {
    image_path: tool.schema
      .string()
      .min(1)
      .describe("工作区内的胸片路径，例如 data/chest_001.png；也可给绝对路径"),
    clinical_hint: tool.schema
      .string()
      .optional()
      .describe("可选临床提示（例如用户说的症状），仅作为文本随图上传，不参与判读"),
    view: tool.schema
      .enum(["unknown", "PA", "AP"])
      .default("unknown")
      .describe(
        "体位：unknown（默认，按 PA/AP 两套阈值中较严的一个）/ PA（后前位）/ AP（正位）。" +
          "仅当用户明确告知或 DICOM 已声明时才传具体值；不确定就保持 unknown",
      ),
  },
  async execute(args) {
    if (!BASE || !KEY) throw new Error(NOT_CONFIGURED);

    const path = resolveInWorkspace(args.image_path.trim());
    let bytes: Uint8Array;
    try {
      bytes = await readFile(path);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ENOENT") throw new Error(`找不到影像文件：${args.image_path}`);
      if (code === "EISDIR") throw new Error(`这是一个目录，不是影像文件：${args.image_path}`);
      throw new Error(`读取影像失败：${(err as Error).message}`);
    }
    if (bytes.length > MAX_BYTES) {
      throw new Error(`影像超过 50 MB（${(bytes.length / 1024 / 1024).toFixed(1)} MB），请压缩后重试`);
    }
    const kind = sniff(bytes);
    if (!kind) {
      throw new Error(
        `不是受支持的影像格式（按文件头判断）：${args.image_path}。支持 PNG / JPEG / DICOM / TIFF`,
      );
    }

    const form = new FormData();
    form.append("file", new Blob([bytes], { type: kind.mime }), `${basename(path)}`);
    // Ask for every output channel; the service returns only the valid ones, so
// this never truncates a class just because its probability is low.
    form.append("top_k", "18");
    form.append("with_report", "false");
    const view = args.view ?? "unknown";
    form.append("view", view);
    if (args.clinical_hint) form.append("clinical_hint", args.clinical_hint);

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${BASE}/api/v1/analyze?format=compact`, {
        method: "POST",
        headers: { Authorization: `Bearer ${KEY}` },
        body: form,
        signal: ctrl.signal,
      });
    } catch (err) {
      const name = (err as Error).name;
      if (name === "AbortError") {
        throw new Error(`医学影像模型 30 秒内未返回（${BASE}），请稍后重试；不要凭猜测描述影像`);
      }
      throw new Error(
        `无法连接医学影像模型 ${BASE}：${(err as Error).message}。` +
          "请确认服务已启动、地址与网络可达；不要凭自身知识描述影像",
      );
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const body: any = await res.json().catch(() => ({}));
      const code = body?.code ?? "";
      const detail = body?.message ?? res.statusText;
      if (res.status === 401 || res.status === 403) {
        throw new Error(`医学影像模型鉴权失败（${res.status}）：请检查 API Key 是否正确`);
      }
      if (code === "LOW_QUALITY") {
        throw new Error(
          `影像质量不足，无法分析：${detail}。请提示用户重新拍摄或提供其他影像；` +
            "不要基于这张图推断任何病变，也不要用代码或文件信息自行检查它" +
            "（不要读像素、元数据、颜色统计或文件大小）——直接请用户重拍或换图",
        );
      }
      if (code === "MODEL_NOT_READY") {
        throw new Error(`医学影像模型未就绪（503）：${detail}，请稍后重试`);
      }
      throw new Error(`医学影像模型返回 ${res.status} ${code}：${detail}`.trim());
    }

    const compact = toCompact(await res.json());
    // Reproducibility record: what was scored, by which service/model/threshold
    // set, when. The image's own bytes are summarised by hash, never stored.
    const rel = isAbsolute(args.image_path)
      ? args.image_path
      : relative(process.cwd(), path).split("\\").join("/");
    const record = await appendRecord({
      ts: new Date().toISOString(),
      image: rel,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
      service: BASE,
      request_id: compact.request_id,
      model: compact.model,
      service_version: compact.service_version,
      thresholds_sha256: compact.thresholds_sha256,
      weights: compact.weights,
      view,
      thresholds_view: compact.thresholds_view,
      thresholds_view_source: compact.thresholds_view_source,
      thresholds_note: compact.thresholds_note,
      quality: compact.quality,
      positives: compact.positives,
      near_threshold: compact.near_threshold,
      unreliable_classes: compact.unreliable_classes,
      insufficient_sample_classes: compact.insufficient_sample_classes,
    });
    return JSON.stringify(record ? { ...compact, record } : compact);
  },
});