---
description: Which AI models work with VOOL — local models on your own hardware and cloud models through your provider account.
---

# Supported models

VOOL connects to local models on your computer and to cloud providers you choose. VOOL
suggests a local model sized to your computer and downloads it when you ask.

## Local models

VOOL runs local models through Ollama; the Mac app includes it. VOOL lists the models in
Ollama under **Settings → Models & Providers → This Mac** (or **This computer**) and checks each
one once before it answers with it. Its suggestions are Qwen models picked for this computer's
memory or graphics card and its free disk. See [Run a local model](../guides/local-models.md).

Models served by LM Studio, llama.cpp's server, vLLM, Jan, KoboldCpp, text-generation-webui or
another app with an OpenAI-compatible server on this computer can be added with **Find local
servers** under **Other model apps on this computer**; VOOL checks each one before it answers with
it. See [Use LM Studio, llama.cpp or another model app](../guides/local-models.md#use-lm-studio-llamacpp-or-another-model-app).

## Cloud providers

Cloud models are reached with your key, from your machine. **Settings → Connections** lists
OpenRouter, OpenAI, Anthropic, Groq, Google, DeepSeek, Kimi / Moonshot and a custom
OpenAI-compatible endpoint. See [Provider keys](../guides/provider-keys.md).

[OpenRouter](../guides/openrouter.md) is the broadest single connection: one key, many
providers, including free models.

Selecting a cloud model makes the tag on the model button read **CLOUD** — see
[Local and cloud](../concepts/local-and-cloud.md). To find models that became free or cheaper,
use **Discover models** in the model menu; see
[Notifications and model offers](../guides/notifications.md#model-offers).

## Choosing

| Work | Reasonable choice |
| --- | --- |
| Private files, no network | A local model, with the chat set to **Offline** |
| Everyday questions and coding | The local model VOOL suggests for this computer |
| Long reasoning | A larger cloud model |
| Cost control | VOOL Auto with **Local first**: free cloud only if needed |
