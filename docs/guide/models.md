# Models & Providers

Deapth uses **OpenAI-compatible** model endpoints. You can configure OpenAI, DeepSeek, Groq, local vLLM/Ollama, intranet gateways, etc., and switch between multiple providers in one profile.

## Wire protocols (`api_mode`)

`model.api_mode` selects the wire protocol: `auto` (default) | `openai` | `anthropic` | `gemini`. With `auto`, Deapth picks the protocol from the provider label and the `base_url` host:

| Endpoint | Protocol |
| --- | --- |
| `api.anthropic.com`, or provider `anthropic` / `claude` | Anthropic Messages API (`x-api-key` + `anthropic-version`) |
| `generativelanguage.googleapis.com` / `aiplatform.googleapis.com`, or provider `gemini` | Google Gemini API (`x-goog-api-key`) |
| anything else — OpenAI, DeepSeek, Groq, OpenRouter, vLLM, Ollama, and LiteLLM-style gateways that translate to OpenAI format (Claude/Gemini models behind such a gateway included) | OpenAI-compatible chat completions |

Direct Anthropic / Gemini API keys therefore work without a gateway, while gateways keep working on the OpenAI wire. **Detect models** / **Test** follow the same protocol (Anthropic `/v1/models` is paginated; Gemini ids are returned without the `models/` prefix).

## Primary provider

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

Credential priority: `api_keys` > `api_key` > `key_env` env/.env > `DEAPTH_MODEL_API_KEY`. Prefer `key_env` referencing Secrets & Env.

## Multiple providers

The Models & Providers page supports add/edit/delete provider, Base URL, key env, default model, model list, temperature/top_p/max_tokens/context_length, **Detect models** (`GET {base_url}/models`) and **Test** connection.

In chat, the model menu switches provider/model; `model.select` applies that model's capability config at the same time.

## Capability detection & persistence

A successful Test or `model.detect` persists:

```yaml
model_capabilities:
  <model>:
    vision: true
    context_length: 1000000
    max_tokens: 8192
    detected_at: 1798...
```

Priority: explicit config → provider metadata → persisted detection → model-name heuristics. These are actively used:

- `context_length` → compaction threshold, usage/status context, token budgets;
- `vision` → `vision_analyze` / `video_analyze` select a vision-capable model (with configured fallback);
- `max_tokens` → adapter output limit (read at gateway start).

## Reasoning effort

Allowed: `off | minimal | low | medium | high | xhigh | max`. Set in Models, the composer menu, TUI, or CLI `--reasoning`. `off` maps to wire value `none`.

## Multimodal

- Vision/video analysis tools use the configured vision model;
- Voice STT/TTS configured in Voice settings (local whisper/say/espeak or OpenAI/Groq/SiliconFlow/DashScope-compatible endpoints);
- `text_to_speech` tool uses `DEAPTH_TTS_*` env exported from Voice settings.

## Troubleshooting

- Connection test fails: check Base URL (`/v1`), key env exists in Secrets, network reachability;
- Multiple models not shown: click Detect models or open the composer model menu to trigger detection;
- Context window not applied: ensure `context_length` persisted or Test ran; `model.select` applies it.
