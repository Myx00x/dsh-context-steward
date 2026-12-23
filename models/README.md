# 随仓库分发的本地检索模型

本目录包含 `bge-small-zh-v1.5` 的 ONNX 权重、分词器和配置，安装插件后**不需要再单独下载模型**。

- `onnx/model_int8.onnx`：CPU 回退权重（约 22.8 MB）
- `onnx/model_fp16.onnx`：Windows DirectML GPU 权重（约 45.3 MB）
- `tokenizer.json` / `tokenizer_config.json` / `config.json`：分词器与模型配置

运行时还需要可选的 `onnxruntime-node` 依赖；插件安装时会尝试安装它。若它或 `models/` 缺失，本地检索会自动降级为词法检索，不会让插件加载失败。

## 来源与许可

- 上游模型：[BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5)，MIT 许可；本项目自身代码/文档采用 MITNC-1.0，但模型权重不重许可，仍按上游 MIT 分发；许可文本见 `MODEL-LICENSE.txt`。
- FP16 ONNX 导出：[Xenova/bge-small-zh-v1.5](https://huggingface.co/Xenova/bge-small-zh-v1.5)，快照提交 `75c43b069aac4d136ba6bc1122f995fedcfd2781`。
- 权重来源和 SHA-256 校验值见 `onnx/MODEL_PROVENANCE.md`。
