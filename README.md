# 体态视频实验室 · Posture Video Lab

纯原生 HTML / CSS / JS（零框架、零构建）的移动端 PWA：导入或拍摄视频，在**本机**用 MediaPipe PoseLandmarker 逐帧检测人体关键点，叠加骨骼与角度参考线，做体态与动作角度评估。

在线地址：https://wintermushroom6.github.io/posture-video-lab/

## 功能
- 视频导入/录制（`<input type="file" accept="video/*">`，`playsinline muted`），横/竖屏自适应，Canvas 与视频内容按 `object-fit: contain` 精确映射并做 DPR 对齐；机位参考十字线/三分线开关
- 播放/暂停、0.25x / 0.5x / 1x、上一帧/下一帧（帧率可在设置中修改）、时间轴拖动
- 4 种评估模式（`angles.js`）
  1. 侧面静态：耳-肩-髋-膝相对外踝铅垂线的偏移（%身高）、头前引角、近似颅椎角，min/avg/max 趋势
  2. 正面静态：双肩、骨盆、头部水平倾角 + 躯干侧移
  3. 正面深蹲：左右髋-膝-踝夹角、膝内扣 FPPA、膝内移、重心侧移
  4. 侧面深蹲/肩外展：躯干前倾 vs 胫骨前倾、屈膝角、髋角、左右肩角
- 定格记录：合成图（缩放 + JPEG 压缩）与角度 JSON 存入 localStorage，超额时提示清理；下载标注图（支持系统分享→存到相册）、导出 Markdown / TXT / JSON 评估单；删除/清空均二次确认
- Gemini AI 康复解读（`gemini.js`）：在设置中填写 API Key 与模型名（仅存本机 localStorage），发送定格图 + 角度 JSON，返回结构化的代偿分析与过紧/偏弱肌群参考

## MediaPipe 资源来源（端侧本地化）
仓库内**不提交**任何二进制文件。`.github/workflows/deploy.yml` 在构建时下载并打包到发布目录 `./assets/mediapipe/`：

| 资源 | 版本 | 来源 |
|---|---|---|
| `vision_bundle.mjs` + `wasm/` | `@mediapipe/tasks-vision@0.10.14` | npm registry（`npm pack`） |
| `pose_landmarker_lite.task` | float16 / v1 | https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task |

运行时只加载本地 `./assets/mediapipe/`；若缺失会给出中文提示，可在 ⚙ 设置中切换为「官方 CDN 备用」（jsDelivr + Google Storage）。检测使用 `runningMode: "VIDEO"`、`numPoses: 1`（启用内置关键点平滑），GPU 委托失败自动回退 CPU。

升级 MediaPipe 版本需同步修改：`deploy.yml` 的 `MP_VERSION`、`app.js` 的 `MP_VERSION`、`sw.js` 的 `MP_CACHE`。

## PWA 缓存
- `sw.js` 页面壳缓存优先，**修改任何前端文件后必须递增 `CACHE_VERSION`**
- `assets/mediapipe/` 下的 wasm 与 `.task` 不预缓存，首次使用时按需加载后写入运行时缓存

## 部署
推送到 `main` 即触发 GitHub Actions：`node --check` 语法检查 → 下载 MediaPipe 资源 → 发布 Pages（Settings → Pages → Source 需为 **GitHub Actions**）。

## 隐私
- 视频只在浏览器本地处理，不上传；仅在点击「AI 解读」时把定格图与角度数据发送到 Google Gemini API
- 仓库不含 API Key 与实拍视频，`.gitignore` 已排除常见视频格式与密钥文件

## 拍摄建议
相机固定、镜头水平、与身体中段同高；全身入镜，侧面模式垂直于矢状面拍摄，正面模式正对受试者；穿贴身衣物、背景简洁。左/右指受试者解剖学左右（请勿使用镜像自拍画面）。

> 本工具基于 2D 视频估计，结果受拍摄角度、遮挡与服装影响，仅供体态观察与训练参考，不构成医疗诊断。
