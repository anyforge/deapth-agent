# 模型与提供商

Deapth 使用 **OpenAI 兼容**的模型接口。你可以配置任意兼容端点（OpenAI、DeepSeek、Groq、本地 vLLM/Ollama、企业内网网关等），也可以在同一个 Profile 中配置多个提供商并随时切换。

## 协议模式（`api_mode`）

`model.api_mode` 选择通信协议：`auto`（默认）| `openai` | `anthropic` | `gemini`。`auto` 会根据 provider 名称与 `base_url` 主机自动判断：

| 端点 | 协议 |
| --- | --- |
| `api.anthropic.com`，或 provider 为 `anthropic` / `claude` | Anthropic Messages API（`x-api-key` + `anthropic-version`） |
| `generativelanguage.googleapis.com` / `aiplatform.googleapis.com`，或 provider 为 `gemini` | Google Gemini API（`x-goog-api-key`） |
| 其它——OpenAI、DeepSeek、Groq、OpenRouter、vLLM、Ollama，以及 LiteLLM 等转成 OpenAI 格式的网关（包括经这类网关调用的 Claude / Gemini 模型） | OpenAI 兼容 chat completions |

因此直连 Anthropic / Gemini 官方 Key 无需网关，而网关仍走 OpenAI 协议。**Detect models** / **Test** 同样按协议处理（Anthropic `/v1/models` 自动翻页；Gemini 返回的 id 会去掉 `models/` 前缀）。

## 主提供商

```yaml
model:
  provider: deepseek
  model: deepseek-chat
  base_url: https://api.deepseek.com/v1
  key_env: DEEPSEEK_API_KEY
  temperature: 0.2
  top_p: 0.95
  max_tokens: 8192
  context_length: 128000
```

- **凭证优先级**：`api_keys` > `api_key` > `key_env` 指向的环境变量 / `.env` > `DEAPTH_MODEL_API_KEY`；
- `key_env` 推荐指向 `Secrets & Env` 中的变量名，不把明文 Key 写进 `config.yaml`。

## 多提供商

```yaml
model_providers:
  deepseek:
    base_url: https://api.deepseek.com/v1
    key_env: DEEPSEEK_API_KEY
    model: deepseek-chat
    models: [deepseek-chat, deepseek-reasoner]
  openai:
    base_url: https://api.openai.com/v1
    key_env: OPENAI_API_KEY
    model: gpt-4.1
```

- **Models & Providers** 设置页支持新增/编辑/删除 provider、设置 Base URL、Key env、默认模型、模型列表、temperature/top_p/max_tokens/context_length；
- **Detect models** 调用 `{base_url}/models` 自动检测模型并保存；
- 聊天输入框上的模型菜单可切换提供商/模型；`model.select` 会同时应用该模型的能力配置。

## 模型能力检测与持久化

测试连接（Test）成功后会检测并写入：

```yaml
model_capabilities:
  <model>:
    vision: true
    context_length: 1000000
    max_tokens: 8192
    detected_at: 1798...
```

检测结果优先级：**显式配置 → provider `/models` 元数据 → 已持久化检测值 → 模型名启发式**。

这些值会被真实使用：

- `context_length` → 上下文压缩阈值、状态栏 token 进度、会话 usage；
- `vision` → `vision_analyze` / `video_analyze` 选择视觉模型；当前模型不支持视觉时会寻找已配置的视觉模型兜底；
- `max_tokens` → LLM 适配器输出上限（启动时读取）。

## 推理强度（Reasoning Effort）

支持的值：

```
off | minimal | low | medium | high | xhigh | max
```

可在 Models 设置、TUI/桌面输入框模型菜单或 CLI `--reasoning` 中设置。`off` 对应关闭思考（wire 值 `none`）。

## 多模态

- **图片/视觉**：`vision_analyze` 读取图片并调用当前视觉模型或配置的视觉兜底模型；
- **视频**：`video_analyze` 支持本地视频帧/URL 分析（依赖 `DEAPTH_VIDEO_MODEL` 或当前视觉模型）；
- **语音（Voice）**：见 [Voice 配置](/zh/gui/#voice-语音配置) —— 支持本地 whisper/say/espeak 与 OpenAI/Groq/SiliconFlow/DashScope 兼容端点；
- **TTS 工具**：`text_to_speech` 使用 Voice 设置写入的 `DEAPTH_TTS_*` 环境变量。

## 常见问题

- **连接测试失败**：检查 Base URL 是否包含 `/v1`、Key env 是否存在于 Secrets、网络是否可达；
- **多模型没出现**：点击 `Detect models` 或打开聊天模型菜单触发自动检测；也可在 provider 编辑中手动填写逗号分隔模型列表；
- **上下文窗口不生效**：确认 `context_length` 已写入或 Test 已持久化；切换模型时使用 `model.select` 会自动应用。
