# 语音配置（STT / TTS）

Voice 负责两件事：**语音转文字（STT）** 与 **文字转语音（TTS）**。桌面端输入框的麦克风按钮、`voice.transcribe` / `voice.tts` 网关 RPC 以及 `text_to_speech` 工具都读取这套配置。

## 配置字段（`config.yaml` → `voice.*`）

| 字段 | 说明 |
| --- | --- |
| `voice.mode` | 默认语音模式：`off` / `on` / `all` / `voice_only`（session 未覆盖时使用） |
| `voice.stt_provider` | `local` / `openai` / `groq` / `siliconflow` / `dashscope` / `custom` |
| `voice.stt_model` | 本地 whisper 模型（如 `tiny`/`base`）或云端 STT 模型名 |
| `voice.stt_base_url` | OpenAI 兼容 STT 端点（默认按 provider 预设） |
| `voice.stt_key_env` | 存放 STT API Key 的环境变量名（引用 Secrets & Env） |
| `voice.stt_language` | `auto` / `zh` / `en` 等 |
| `voice.tts_provider` | 同 STT provider 选项 |
| `voice.tts_model` | TTS 模型，如 `gpt-4o-mini-tts` / `playai-tts` / `qwen-tts` |
| `voice.tts_voice` | 音色 ID，如 `alloy` / `Cherry` / `Fritz-PlayAI` |
| `voice.tts_base_url` | OpenAI 兼容 `/audio/speech` 端点 |
| `voice.tts_key_env` | 存放 TTS API Key 的环境变量名 |

## 快捷预设

桌面端 **Workbench → Voice → Quick presets** 一键填充：

| 预设 | STT 模型 | TTS 模型 / 音色 | Key 环境变量 |
| --- | --- | --- | --- |
| Local speech | `whisper` CLI（默认 `tiny`） | 系统 `say`（macOS）/ `espeak`（Linux） | — |
| OpenAI | `whisper-1` | `gpt-4o-mini-tts` / `alloy` | `OPENAI_API_KEY` |
| Groq | `whisper-large-v3-turbo` | `playai-tts` / `Fritz-PlayAI` | `GROQ_API_KEY` |
| SiliconFlow | `FunAudioLLM/SenseVoiceSmall` | `FunAudioLLM/CosyVoice2-0.5B` | `SILICONFLOW_API_KEY` |
| DashScope | `qwen3-asr-flash` | `qwen-tts` / `Cherry` | `DASHSCOPE_API_KEY` |

`custom` 可完全自定义 base URL / model / key env（任何 OpenAI 兼容语音端点）。

## 本地语音依赖说明

- **本地 STT**：需要 PATH 中存在 `whisper` CLI（例如 `pip install openai-whisper` 或 `conda install`）。模型文件由 whisper CLI 首次运行时自行下载（通常缓存到 `~/.cache/whisper/`）。**桌面安装包当前未内置 whisper 与模型**；
- **本地 TTS**：macOS 使用系统自带的 `/usr/bin/say`（无需额外安装）；Linux 需要安装 `espeak` 或 `espeak-ng`；
- Voice 页面 **Current status** 会检查 `whisper`、`say`、`espeak` 是否可用，以及云端 provider 的 key 是否已在 Secrets 配置；
- 如果不想安装本地依赖，直接选择 OpenAI / Groq / SiliconFlow / DashScope 预设并在 **Secrets & Env** 添加对应 key 即可。

## 用法

- **桌面端**：输入框左侧麦克风 → 录音样式（显示时间与停止按钮）→ 点击停止 → 转写中 → 成功自动填入输入框；失败显示明确提示；
- **TTS 测试**：Voice → Test TTS 输入文本并合成，显示 provider、字节数、MIME 与输出路径；
- **Agent 工具**：`text_to_speech` 会使用 `text_to_speech` 的环境变量（`DEAPTH_TTS_BASE_URL / DEAPTH_TTS_MODEL / DEAPTH_TTS_VOICE / DEAPTH_TTS_API_KEY`），这些由网关在配置变更时自动同步；`vision_analyze` / `video_analyze` 使用视觉模型配置，与 Voice 相互独立；
- **网关 RPC**：`voice.status`、`voice.transcribe` / `voice.stt`（`path` 或 `audio_base64`）、`voice.tts` / `voice.speak`（`text`）每次调用实时读取 `voice.*` 配置，修改后无需重启。

## 故障排查

| 现象 | 排查 |
| --- | --- |
| `whisper CLI ✗` | 本地未安装 whisper 或不在 PATH；改用云 STT 或安装后重启终端/桌面 |
| `voice STT HTTP 401/403` | 对应 `key_env` 未在 Secrets 配置或值无效 |
| `voice TTS requires say or espeak` | Linux 安装 espeak-ng；macOS 检查 `/usr/bin/say` |
| 模型不支持音频 | 更换 provider/model，或检查 base URL 是否包含正确版本路径 |
| 转写为空 | 检查录音格式、语言设置、Mic 权限（About & Diagnostics → System permissions） |
