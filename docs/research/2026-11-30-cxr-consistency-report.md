# 胸部 X 光能力一致性验证报告

日期：2026-11-30（V-7 增补 2026-12-01）· 数据快照：2,581 张（`e1f8cc08…`）· 应用版本：0.8.8 · 服务端：0.2.1（V-5/V-6 在 0.2.0 / `3be12be`，V-7 在 `5a84074`）

## 1. 结论

**工作台这条链路（上传 → 解码 → 预处理 → 推理 → 返回）与 TorchXRayVision 官方实现等价。**

- 逐元素概率差 ≤ 5e-3：**100%**；最大差 **3.3e-3**（约为实测噪声地板的 2.3 倍）
- 逐类 AUROC 差：**≤ 6e-5**（13 个阳性数 ≥ 20 的类别）
- 各体位阈值上的阳性/阴性判定一致率：**99.96%**
- 与官方实现的 macro AUROC 差：**+0.0000**（0.8096 vs 0.8096），配对 bootstrap CI 含 0（不显著）

**DICOM 链路（V-7）：成立，而且比"成立"更强。** 同一批 2,581 张按 9 种编码写成 DICOM
（8/16 位 × MONOCHROME1/2 × 有/无 ViewPosition，外加 12 位诊断格），23,229 次上传 0 失败：
8 个无损格的 L1 四项全过，且逐张与已验证的 PNG 结果**逐值相同**（2,581 × 16 个记录值，
最大差 0.000000）——换容器不改变答案。12 位诊断格的 L1 也过，它与 PNG 基线的那 0.24%
线性压暗如实报告、不设闸。这一轮还查出并修掉了服务端两处"DICOM 按图像自身统计量归一化"
的缺陷（§7）。

**与论文逐类数值的一致性：未成立。** 原因不在实现，在参照值：`app/evaluator.py` 的
`PAPER_REF` 是 14 个硬编码数字，没有注明论文、表格、权重与切分。因此本报告只声称
"与官方实现一致"，不声称"复现论文表格"。

## 2. 判据（含两次修订）

| 编号 | 判据 | 阈值 | 结果 |
|---|---|---|---|
| L1-a | 逐元素 \|Δp\| ≤ 5e-3 的占比 | ≥ 99.9% | 100% ✅ |
| L1-b | 最大 \|Δp\| | ≤ 1e-2 | 3.33e-3 ✅ |
| L1-c | 逐类 \|ΔAUROC\|（n_pos ≥ 20） | ≤ 0.002 | 6e-5 ✅ |
| L1-d | 阈值上判定一致率 | ≥ 99.9% | 99.96% ✅ |
| L2-a | \|macro AUROC − 论文\| | ≤ 0.01 | +0.0073 ✅ |
| L2-b | 逐类 \|Δ\| ≤ 0.02 的类别数 | ≥ 11 / 13 | 4 / 13 ❌ |
| L2-c | 论文值落在候选 95% CI 内的类别数 | ≥ 11 | 9 ❌ |

**修订 1（2026-11-30，先于复测）**：L1-a/b 原为 `1e-5` / `1e-4`。实测同一份代码只改批大小
（1 vs 16）就会产生最大 1.45e-3、平均 4.7e-5 的差异，1e-5 内仅约一半——原判据低于测量
仪器自身的分辨率，改为相对噪声地板表述。

**修订 2（2026-11-30）**：L1-c 原为"逐类 Spearman ≥ 0.9999"。实测最小 0.9995
（Cardiomegaly）、膈疝 0.982，但**同批数据逐类 AUROC 差 ≤ 6e-5**。原因是概率携带
~1e-3 数值噪声，相差小于噪声的两张图会交换排序，而秩相关对所有配对待遇相同；AUC 不受
这种近并列交换影响。改为逐类 AUC 判据，秩相关保留为诊断字段。

两次修订都记录在 `docs/research/2026-11-29-cxr-consistency-validation.md` 的变更记录里，
且均发生在对应结果产生之前/同期，未因"结果不理想"调整其余判据。

## 3. 数据快照

| 项 | 值 |
|---|---|
| 来源 | Hugging Face 镜像 `BahaaEldin0/NIH-Chest-Xray-14`（该镜像的 `test` 分片是它自己的 10% 随机切分，**不是** NIH 官方测试集） |
| 分片 | 10 个，11,212 行，4.3 GB |
| 官方清单 | `test_list.txt`，25,596 条，sha256 `38ca5ef7…` |
| **可用** | **2,581 张**（与官方清单的交集），983 位患者，AP 1,491 / PA 1,090，无重复 |
| 排除 | 8,631 行不在官方清单内，**不得评分**（很可能属于模型训练集） |
| 快照清单 | `snapshot.json`，可用文件名列表 sha256 `e1f8cc089cd61259…` |

## 4. 方法

**参考实现（独立）**：不调用服务端代码，直接 `xrv.models.ResNet(weights="resnet50-res512-all")`
+ 官方 transform（`xrv.datasets.normalize(img, 255)` → `XRayCenterCrop` → `XRayResizer(512)`）。
parquet 里的原始字节 → PIL 解码 → 上模型。

**工作台链路**：从 parquet 取出**同一批原始字节**，逐张以 multipart 上传到
`http://127.0.0.1:8000/api/v1/analyze`（就是 `cxr_analyze` / `cxr_batch.py` 调用的端点），
读取返回的 18 类概率。2,581 张，197 秒，0 失败。

**噪声地板**：同一 30 张图，两条管线各自以 batch=1 与 batch=16 各跑一遍。批大小本身
即造成最大 1.45e-3 的差异，这是 L1-a/b 阈值的依据。

## 5. L1 结果

| 检查 | 值 |
|---|---|
| 逐元素 \|Δp\| ≤ 5e-3 | 100.00% |
| 逐元素 \|Δp\| ≤ 1e-5 | 12.8%（噪声地板以下的比较） |
| 最大 \|Δp\| | 3.33e-3 |
| 最大逐类 \|ΔAUROC\| | 6e-5 |
| 判定一致率 | 99.964% |
| Spearman 最小（诊断用，非判据） | 0.9995（Cardiomegaly）；膈疝 0.982，其概率全部集中在 0.004 以下，IQR 0.0006 |

## 5.1 DICOM 链路（V-7）

判据不变：L1 的四条原样用于每个编码格，`validation/compare.py` 一行未改，每格单独调用一次。

**做法**：从同一份 `convert("L")` 得到的 uint8 像素出发，按格重编码为 DICOM（未压缩、
`ExplicitVRLittleEndian`、`BitsStored`/光度解释按格设置、ViewPosition 取自 `labels.csv`，
无体位格不写该字段）。前 8 格是精确可逆的（`257 × 255 = 65535`，8 位值 ×257 在 16 位
声明量程下与 PNG 完全等价），所以**期望答案已知**：等于 PNG 基线。参考侧是
`validation/dicom_lib.read_dicom`——按 DICOM 标准独立实现（BitsStored 量程、
MONOCHROME1 在存储空间反相、modality LUT），不 import `app.*`，否则解码这一段比的是它自己。

| 格 | ≤5e-3 | 最大 \|Δp\| | 13 类 max\|ΔAUC\| | 判定一致率 | 与 PNG 基线 max \|Δp\| |
|---|---|---|---|---|---|
| 8b-m2-view | 100% | 3.334e-3 | 6.56e-5 | 99.9637% | 0.000000 |
| 8b-m2-noview | 100% | 3.334e-3 | 6.56e-5 | 99.9734% | 0.000000 |
| 8b-m1-view | 100% | 3.334e-3 | 6.56e-5 | 99.9637% | 0.000000 |
| 8b-m1-noview | 100% | 3.334e-3 | 6.56e-5 | 99.9734% | 0.000000 |
| 16b-m2-view | 100% | 3.334e-3 | 6.56e-5 | 99.9637% | 0.000000 |
| 16b-m2-noview | 100% | 3.334e-3 | 6.56e-5 | 99.9734% | 0.000000 |
| 16b-m1-view | 100% | 3.334e-3 | 6.56e-5 | 99.9637% | 0.000000 |
| 16b-m1-noview | 100% | 3.334e-3 | 6.56e-5 | 99.9734% | 0.000000 |
| 12b-m2-view（诊断格） | 100% | 2.763e-3 | 9.08e-5 | 99.9830% | 0.022（mean 5.1e-4，98.96% ≤5e-3） |

**8 个无损格的四项数值完全相同，这不是巧合**：模型输入张量与 PNG 路径逐位相同
（40 张实测 `max|Δ| = 0.0`），所以剩下的 3.334e-3 全部来自批大小（参考侧 16 / 服务侧 1），
与 PNG 那一轮的 3.33e-3 是同一个地板。判定一致率分两档（99.9637% / 99.9734%）是因为
无体位格用的是"两套阈值取严"的 unknown 工作点，比较的是另一组阈值。

**逐值一致的含义**：`workbench_dcm_<cell>.csv` 与 `workbench.csv` 的 2,581 × 16 个记录值
全部相等。容器（PNG / 8 位 DICOM / 16 位 DICOM / MONOCHROME1）不再是变量。

**12 位诊断格**：`BitsStored=12`、值 ×16，是真实 CR/DX 文件的常见存法。`4095/16 = 255.9375`，
不等于 255，所以它**不是** 8 位数据的无损映射：模型输入整体压暗 0.37%，
与 PNG 基线最大差 0.022、mean 5.1e-4、98.96% 落在 5e-3 内；阈值上的翻转数未单独统计，
因为该格不设闸。该格自身 L1 通过（参考与服务读同一个文件），与 PNG 的差只报告——
把 12 位原生采集当作"同一张图"来比并不成立。

**不覆盖**：真 12/16 位设备采集的影像、压缩传输语法（JPEG-LS / JPEG2000）、signed 16 位、
非 1 的 RescaleSlope。前两者需要另一批数据，后两者本次没有构造。

**溯源**：9 个格的 `service_version` 全部为 `0.2.1`，`thresholds_sha256` 全部为
`855cd4e2…`（阈值文件未动）；有体位格的 `thresholds_view_source` 全部是 `dicom`，
无体位格全部是 `unknown`（各 2,581/2,581）。

## 6. L2 结果

| 类别 | n | 工作台 | 参考实现 | 论文参照 | ΔAUC（工作台−参考） |
|---|---|---|---|---|---|
| 肺浸润 | 622 | 0.7112 | 0.7112 | 0.690 | +0.00001 |
| 胸腔积液 | 470 | 0.8257 | 0.8257 | 0.860 | +0.00001 |
| 肺不张 | 324 | 0.7606 | 0.7607 | 0.780 | −0.00001 |
| 气胸 | 256 | 0.8962 | 0.8962 | 0.840 | +0.00003 |
| 实变 | 195 | 0.7671 | 0.7671 | 0.780 | −0.00000 |
| 肿块 | 175 | 0.8213 | 0.8212 | 0.820 | +0.00006 |
| 结节 | 172 | 0.7848 | 0.7848 | 0.760 | +0.00000 |
| 肺气肿 | 117 | 0.9054 | 0.9053 | 0.880 | +0.00006 |
| 胸膜增厚 | 102 | 0.7886 | 0.7885 | 0.760 | +0.00005 |
| 心脏增大 | 95 | 0.8970 | 0.8970 | 0.900 | −0.00002 |
| 肺水肿 | 91 | 0.8229 | 0.8230 | 0.890 | −0.00005 |
| 肺炎 | 66 | 0.6722 | 0.6723 | 0.710 | −0.00006 |
| 纤维化 | 39 | 0.8716 | 0.8715 | 0.760 | +0.00006 |
| 膈疝 | 4 | 0.7633 | 0.7802 | — | −0.01688 |

macro AUROC：工作台 **0.8096**，参考实现 **0.8096**，论文参照（同样 13 类）**0.8023**。
此前记录的 0.8063 / 0.8075 把只有 4 例阳性的膈疝也并入了 macro 均值；口径已改为与
`app/evaluator.py` 一致（`n_pos < 10` 不计入 macro，其 AUC 标为不可计算）。逐类数值不受影响。

逐类未达标的三个类别：纤维化 +0.112、肺水肿 −0.067、气胸 +0.056。这三者的共同点是
阳性数少（39 / 91 / 256）或标签定义差异大；同一份代码在 520 张子集上 mean\|Δ\| 只有
0.020，在 2,581 张上是 0.034，说明逐类差异对样本组成敏感。

## 7. 期间修复的问题

**服务端多了一步 1%–99% 分位拉伸，偏离了论文的输入分布。**

`xrv.datasets.normalize(img, maxval)` 是固定线性映射 `(2*x/maxval − 1) * 1024`，不是逐图
对比度拉伸。服务端在它之前多做了一步分位裁剪，导致模型看到的输入与权重训练/评估时不同：

| 管线 | macro AUROC |
|---|---|
| 官方 | 0.8096 |
| 分位拉伸 | 0.7976 |

配对 bootstrap Δ = −0.0120，95% CI −0.0161 ~ −0.0079，显著。已改为官方缩放，并按新分布
重标三套阈值（PA 平均敏感度 0.474 → 0.502）。

顺带发现口径不一致：`evaluator.py` 一直喂原始像素，所以历史记录的 0.8096 描述的是官方
管线，从未描述过线上服务实际输出。

**服务端的 DICOM 分支按图像自身的统计量归一化（V-7 查出，已修）。**

两处，同一个错误：用"这张图碰巧是什么"代替"文件声明了什么"。

| 位置 | 旧做法 | 全量 2,581 张实测 |
|---|---|---|
| `classifier._prepare` | 超过 8 位时取 `arr.max()` 当量程 | 915 张（35.5%）的 8 位最大值 <255，存成 16 位后被拉伸到满量程：810 张概率偏移 >5e-3，最大 0.847，**330 处判定翻转** |
| `preprocess._read_dicom` | MONOCHROME1 用 `arr.max() - arr` 反相 | 反相后得到 `arr - arr.min()`，丢掉黑电平；199 张（7.7%）min>0 中 164 张受影响，最大 0.212，38 处翻转 |

判据层面：若参考侧按文件声明的量程实现（本方案如此，否则参考就不再是独立实现），
旧规则的 16 位格 L1-a 只有 **89.06%**、MONOCHROME1 格 **98.66%**，都不到 99.9%。
但这不该只在判据里说——**同一张图换个容器，答案变 0.85、330 个判定翻转**，本身就是缺陷，
与被废止的 1%–99% 分位拉伸是同一类（那次的代价是 macro AUROC −0.0120）。

修复：`_read_dicom` 返回 `2**BitsStored-1`（经 rescale 折算），MONOCHROME1 在**存储空间**
反相，`_prepare` 接受这个声明量程，只在拿不到时才退回观测最大值。8 位栅格与 8 位
MONOCHROME2 DICOM 仍是 255，所以 PNG 链路没动：60 张 960 个记录值逐值复现 `workbench.csv`。
服务 0.2.0 → 0.2.1，阈值文件未改（`855cd4e2…`），不涉及重标定。修复后的数字见 §5.1。

## 8. 本报告不能推出什么

- **换医院/换设备/换人群还准不准**：未做外部验证（CheXpert / VinDr / OpenI 都未跑）
- **能否辅助医生**：无阅片者研究，无前瞻性数据
- **能否用于诊断**：模型无 NMPA 注册证，本报告不改变这一定位
- **病灶位置**：模型只做全片分类，无框、无掩膜、无热图
- **逐类与论文一致**：参照值无出处，且当前样本量下逐类 CI 宽（肺炎 66 例）
- **DICOM 链路的覆盖范围**：V-7 证明的是同一份像素换容器不改变答案（8/16 位、
  MONOCHROME1/2、有无 ViewPosition、12 位存储），**不**包括真 12/16 位设备采集、
  压缩传输语法（JPEG-LS/JPEG2000）、signed 16 位与非 1 的 RescaleSlope

## 9. 复跑

```bash
cd ~/cxr-aid
PYTHONPATH=. ./venv/bin/python validation/make_snapshot.py
CUDA_VISIBLE_DEVICES=2 PYTHONPATH=. ./venv/bin/python validation/reference_run.py
PYTHONPATH=. ./venv/bin/python validation/http_run.py
./venv/bin/python validation/compare.py \
    --reference validation/reference.csv \
    --candidate validation/workbench.csv \
    --labels validation/labels.csv \
    --metrics docs/metrics_final.json \
    --thresholds-dir models \
    --out validation/compare.json
```

V-7（DICOM 链路）：

```bash
PYTHONPATH=. ./venv/bin/python validation/dicom_selftest.py            # CPU，秒级，先过这关
CUDA_VISIBLE_DEVICES=2 PYTHONPATH=. ./venv/bin/python validation/dicom_run.py   # 9 格 × 2,581，约 45 min
PYTHONPATH=. ./venv/bin/python validation/png_regression.py --n 60      # PNG 链路未被改动
PYTHONPATH=. ./venv/bin/python validation/dicom_identity.py 8b-m2-view --tensors 40
```

`dicom_run.py` 第一次运行会建 `validation/dicom_cache.npy`（2.6 GB，parquet 只解码一次），
每格跑完删掉该格的 DICOM 目录（`--keep` 可保留），sha256 清单留在 `manifest_dcm_<cell>.csv`。
冒烟时 `--limit` 不要小于约 350 张：那样没有任何类别达到 n_pos≥20，`compare.py` 会在打印
汇总时抛 `TypeError`（判据脚本没有为此改动），用 `--limit 400` 即可。

## 10. 产物

| 文件 | 内容 |
|---|---|
| `snapshot.json` / `usable_images.txt` | 数据快照与可用清单 |
| `reference.csv` | 官方实现的逐张概率 |
| `workbench.csv` | 工作台 HTTP 链路的逐张概率 |
| `labels.csv` | 逐张标签、体位、患者号 |
| `compare.json` | L1/L2 全部数值与逐类明细 |
| `noise_floor.json` | 批大小导致的数值差异（1.45e-3） |
| `chain_probe.json` | 30 张图的链路探针 |
| `dicom_summary.json` | V-7：9 个编码格的 L1 四项、阈值/版本溯源、与 PNG 基线的差 |
| `reference_dcm_<cell>.csv` / `workbench_dcm_<cell>.csv` | V-7：每格的参考侧与服务侧概率（9 对） |
| `compare_dcm_<cell>.json` | V-7：每格调一次未改动的 `compare.py` 的原始输出 |
| `workbench_dcm_requests_<cell>.csv` | V-7：`request_id`、质量分、`thresholds_view`/`_source`、服务版本与阈值 hash |
| `manifest_dcm_<cell>.csv` | V-7：每张 DICOM 的文件名与 sha256（文件本身跑完即删） |
| `old_rule_impact.json` | V-7：两处旧规则在全量 2,581 张上的偏移与判定翻转数 |
| `snapshot.json`、`make_snapshot.py`、`reference_run.py`、`http_run.py`、`compare.py` | 生成以上全部产物的脚本 |
| `dicom_lib.py`、`dicom_run.py`、`dicom_selftest.py`、`dicom_identity.py`、`dicom_oldrule.py`、`png_regression.py` | V-7 的脚本（均在仓库 `validation/` 下，不依赖个人目录） |