# bge-small-zh-v1.5 ONNX 权重来源

- 上游模型：`BAAI/bge-small-zh-v1.5`（4 层 BERT，隐藏维度 512）；具体许可与再分发条件以上游仓库为准。
- `model_int8.onnx`：本项目原有 CPU 回退权重，未改动。
- `model_fp16.onnx`：2026-12-19 为 DirectML GPU 路径取得，来自 `Xenova/bge-small-zh-v1.5` 的 ONNX FP16 导出，镜像仓库快照提交 `75c43b069aac4d136ba6bc1122f995fedcfd2781`，文件大小 47,497,427 字节，SHA-256 `60D0FE5EB8D4E251D4B24DFF010A2625C10A013503F0D09F625E8A9B0311315F`。它沿用本目录的 `tokenizer.json` 与 `config.json`，用于和 CPU INT8 相同的检索接口。
- 两种精度/后端生成的是不同向量空间：缓存 `vec.json.modelStamp` 带 `gpu-fp16:` / `cpu-int8:` 前缀，切换时只复用同一 stamp 的块；不作跨后端混用。
- 自 v0.1.5 起，本目录随开源仓库分发，并列入 `package.json` 的 `files` 与 `tools/package-zip.mjs` 的打包清单；上游 MIT 许可文本见 `models/bge-small-zh-v1.5/MODEL-LICENSE.txt`。
