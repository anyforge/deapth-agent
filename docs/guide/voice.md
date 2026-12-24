# Voice (STT / TTS)

Voice covers **speech-to-text (STT)** and **text-to-speech (TTS)**. The Desktop microphone button, `voice.transcribe` / `voice.tts` gateway RPCs and the `text_to_speech` tool all read this configuration.

## Fields (`config.yaml` → `voice.*`)

| Field | Description |
| --- | --- |
| `voice.mode` | Default voice mode: `off` / `on` / `all` / `voice_only` (when session has no override) |
| `voice.stt_provider` | `local` / `openai` / `groq` / `siliconflow` / `dashscope` / `custom` |
| `voice.stt_model` | Local whisper model (`tiny`/`base`) or cloud STT model |
| `voice.stt_base_url` | OpenAI-compatible STT endpoint |
| `voice.stt_key_env` | Env var name holding STT API key (references Secrets & Env) |
| `voice.stt_language` | `auto` / `zh` / `en` etc. |
| `voice.tts_provider` | Same provider choices |
| `voice.tts_model` | TTS model, e.g. `gpt-4o-mini-tts` / `playai-tts` / `qwen-tts` |
| `voice.tts_voice` | Voice ID, e.g. `alloy` / `Cherry` / `Fritz-PlayAI` |
| `voice.tts_base_url` | OpenAI-compatible `/audio/speech` endpoint |
| `voice.tts_key_env` | Env var name holding TTS API key |

## Quick presets

| Preset | STT model | TTS model / voice | Key env |
| --- | --- | --- | --- |
| Local speech | `whisper` CLI (default `tiny`) | system `say` (macOS) / `espeak` (Linux) | — |
| OpenAI | `whisper-1` | `gpt-4o-mini-tts` / `alloy` | `OPENAI_API_KEY` |
| Groq | `whisper-large-v3-turbo` | `playai-tts` / `Fritz-PlayAI` | `GROQ_API_KEY` |
| SiliconFlow | `FunAudioLLM/SenseVoiceSmall` | `FunAudioLLM/CosyVoice2-0.5B` | `SILICONFLOW_API_KEY` |
| DashScope | `qwen3-asr-flash` | `qwen-tts` / `Cherry` | `DASHSCOPE_API_KEY` |

`custom` allows arbitrary base URL/model/key env for any OpenAI-compatible speech endpoint.

## Local dependencies

- **Local STT** requires `whisper` CLI on PATH (e.g. `pip install openai-whisper` or conda). Models are downloaded by whisper on first run (usually `~/.cache/whisper/`). Desktop installers currently do not bundle whisper/models.
- **Local TTS** uses system `/usr/bin/say` on macOS (built in) or `espeak`/`espeak-ng` on Linux.
- **Current status** checks `whisper`, `say`, `espeak` availability and cloud provider key presence.
- If you prefer not to install local tools, pick a cloud preset and add its key in **Secrets & Env**.

## Usage

- Desktop composer microphone: record → stop → transcribing → auto-fill input (clear errors on failure);
- Voice → Test TTS: synthesize sample text, show provider/bytes/MIME/path;
- `text_to_speech` tool uses `DEAPTH_TTS_BASE_URL / DEAPTH_TTS_MODEL / DEAPTH_TTS_VOICE / DEAPTH_TTS_API_KEY` exported by the gateway on config changes;
- Gateway RPCs `voice.status`, `voice.transcribe`/`voice.stt` (`path` or `audio_base64`), `voice.tts`/`voice.speak` (`text`) read config live (hot).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `whisper CLI ✗` | Install whisper / add to PATH, or switch to cloud STT |
| HTTP 401/403 | Ensure the `key_env` secret exists and is valid |
| `requires say or espeak` | Install espeak-ng on Linux; check `/usr/bin/say` on macOS |
| Empty transcript | Audio format, language, Microphone OS permission (About & Diagnostics → System permissions) |
