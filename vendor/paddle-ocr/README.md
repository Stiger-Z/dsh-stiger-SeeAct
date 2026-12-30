# vendor\paddle-ocr —— 随包认字件（PP-OCRv6_small + ONNX Runtime）

`see ocr` 的**第二条**认字路（0.51.0）。第一条是 Windows 自带的 `Windows.Media.Ocr`
（`vendor\scripts\windows-uia.ps1` 的 `Invoke-Ocr`），它还在，`ocrEngine: "system"` 就走它。

为什么换：见行自己的窗口同一批界面词，系统 OCR 认对 **35/47**，这套认对 **47/47**
（两帧、逐词核，数字与复跑脚本见 `00、DSH助手\reports\OCR中文乱码-放大2倍-2026-11-16.md` §10–§13）。

## 目录

| 路径 | 大小 | 是什么 |
| --- | --- | --- |
| `models\PP-OCRv6_det_small.onnx` | 9.47 MB | 文本检测（找行） |
| `models\PP-OCRv6_rec_small.onnx` | 20.25 MB | 文本识别（认字） |
| `models\ppocrv6_dict.txt` | 0.07 MB | 字典（18708 行，UTF-8 无 BOM，LF） |
| `runtime\node_modules\onnxruntime-node\` | 30.67 MB | ONNX Runtime 的 Node 绑定（**只留 win32-x64**，DirectML/dxcompiler 已删） |
| `runtime\node_modules\onnxruntime-common\` | 0.59 MB | ORT 的 JS 公共层 |
| `runtime\node_modules\adm-zip\` | 0.14 MB | ORT 的依赖 |
| `runtime\node_modules\global-agent\` | 0.10 MB | ORT 的依赖 |
| `LICENSES\` | 0.02 MB | Apache-2.0 / MIT / BSD-3 全文 |

合计 ≈ **61.3 MB**（模型 29.7 + 运行时 31.5）。**二进制不进 git**（`.gitignore` 里那两行），
只在分发包里随包走 —— 与 `vendor\ffmpeg\ffmpeg.exe` 同一条口径：断网开箱可用、不做首跑下载
（用户 2026-11-16 拍板）。

## 从哪来的（可复核）

| 件 | 来源 | 版本 / 校验 |
| --- | --- | --- |
| 两个 `.onnx` + 字典 | PyPI 包 **`rapidocr==3.10.0`** 轮子内的 `rapidocr\models\`（`pip download rapidocr==3.10.0` 后解包即可拿到） | det `sha256 090f04ab…ff94f`（9 929 594 B）；rec `sha256 6f327246…14884`（21 234 383 B）；dict `sha256 f7aa897c…a5507e`（74 946 B） |
| `onnxruntime-node` | npm `onnxruntime-node`（本轮实测版本 1.23.x，随 `onnxruntime-common`） | 装完只删了 `bin\napi-v6\**` 里 **非 win32-x64** 的绑定与 DirectML 那两份 DLL（删掉不影响 CPU 推理，已实测字节级一致的结果） |

模型名 `multi_PP-OCRv6_det_small` / `multi_PP-OCRv6_rec_small`：multi = 中英混排。要换成
tiny（更小更快、准确率低一档）或 medium（更准更慢）只换这两个文件即可，代码里常量不用动
（`src\engine\ocr-paddle.mjs` 的 `MODEL_FILES`）。

## 装回（新机器 / 清过目录）

```powershell
# 1) 体检：缺什么会说
powershell -ExecutionPolicy Bypass -File tools\install-paddle-ocr.ps1 -Check

# 2) 从另一台机器上的 vendor\paddle-ocr 拷过来（源目录也可以给上层目录，脚本自己找）
powershell -ExecutionPolicy Bypass -File tools\install-paddle-ocr.ps1 -From D:\somewhere\paddle-ocr

# 3) 自查（真跑一遍识别，47/47 是基线）
node tools\test-ocr-paddle.mjs
```

本脚本**没有联网那条路**（离线模型一律随包）。要重新造一份：`pip download rapidocr==3.10.0 -d x`，
解包取 `rapidocr/models/` 三个文件；ORT 用 `npm pack onnxruntime-node` 后按上表裁剪。

## 许可与分发义务

- **PaddleOCR / PP-OCR 模型**：Apache-2.0（含本仓库改用的字典）→ `LICENSES\Apache-2.0.txt`。
- **ONNX Runtime**：MIT（Microsoft）→ `LICENSES\ONNX-Runtime-MIT.txt`；其二进制里还链了 abseil 等
  third-party，完整清单在上游 `THIRD_PARTY_NOTICES`，我们原样不改地分发 DLL。
- **adm-zip** MIT、**global-agent** BSD-3 → `LICENSES\` 下两份。
- 这三份全文**必须跟着分发包走**（本目录不进封条哈希，但 `build-sealed` 会把 `vendor\` 整份拷进去）。

## 改这里之前先知道

1. **JS 进封条、原生件落盘**：封条（Node SEA）打包不了原生 addon，所以 `ocr-paddle.mjs` 用
   `createRequire(<绝对路径>)` 从本目录取 `onnxruntime-node`。别改成按包名 `require`（blob 里没有 `node_modules`）。
2. **不要为解一张 PNG 装 `@napi-rs/canvas`**（26 MB 原生件）：PNG 是 `src\engine\ocr-paddle.mjs` 自己解的
   （`zlib.inflateSync` + 反滤波），只认 8/16 位、非隔行 —— 截图正好都是。
3. **前处理/后处理参数照 rapidocr 的站点配置抄**（常量旁边都注了出处）。改之前跑
   `node tools\test-ocr-paddle.mjs`：两帧 47/47 是基线，动了参数先看它。
4. 这里是**飞桨导出的 ONNX 模型 + ONNX Runtime**，不是 paddlepaddle 引擎本体（本机没有 cp314 轮子）。
