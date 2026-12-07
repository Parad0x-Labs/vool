---
description: How to run AI models locally on your own computer with VOOL — a free model picked for your computer, Ollama, LM Studio, llama.cpp and other model apps, choosing a model size, and working fully offline.
---

# Run a local model

## Install a runtime

A local model answers on your computer: no internet, no account and no cost per message.

VOOL runs local models through Ollama. The Mac app includes it, so on a Mac you can skip this
step. On Linux and source installs, install Ollama from [ollama.com](https://ollama.com) and
start it. Models you already run in LM Studio, llama.cpp or a similar app can be used too; see
[Use LM Studio, llama.cpp or another model app](#use-lm-studio-llamacpp-or-another-model-app).

## Get a free private model

The first setup step shows **Get a free private model**: the free models that fit this computer's
memory, chip and free disk, each with its download size. VOOL ticks the best one for speed and
quality, and a small helper for quick checks, so everyday answers stay fast. Bigger models are
listed unticked under **Other models**, with a plain warning when one may make the computer lag,
for example **Bigger than this computer runs smoothly. It may make the whole computer lag.**

Nothing downloads until you press **Download**. VOOL then downloads each model, checks it on this
computer and says **Your private model is ready** when it can answer.

Skipped setup? **Find local models** in the chat's model menu, and in **Settings → Models &
Providers**, opens the same list.

## Point VOOL at it

Open **Settings → Models & Providers** and choose **This Mac** (or **This computer**). VOOL
lists the models it finds in Ollama, each with its state: **Ready**, **Not set up yet**,
**Needs a quick check**, **Not a good fit** or **Check didn't finish**.

If you have no model yet, VOOL suggests one sized to this computer's memory or graphics card
and the free disk, for example **Download** *model* **(4.0 GB)**. Once that one is on the
computer, a bigger model (smarter, but slower) can be offered too. Downloading needs an
internet connection.

## Make it ready once

A local model writes answers only after VOOL has checked it. Open
**Settings → Models & Providers → This Mac** (or **This computer**) and press **Use this model**
next to the model.
VOOL quietly checks, on your computer, that the model can use VOOL's tools well enough to answer
for you. The check can take a minute or two; nothing is downloaded and nobody is contacted. When it
passes, the model shows **Ready** and VOOL answers with it. Until then, VOOL does not let it write
final answers.

* **Not a good fit:** the model can't use VOOL's tools well enough. VOOL lists what you can do
  instead: use or download the model it picked for this computer, or use a cloud model.
  **Check again** runs the check once more. **Use anyway** lets VOOL answer with the model, tools
  included, under a one-line warning that answers and tool use may go wrong; your spending limits,
  approvals and receipts still apply, and **Stop using it** turns this off. (**Check again** and
  **Use anyway** are not in the 0.8.0-beta downloads; they ship in the next release.)
* **Check didn't finish:** make sure Ollama is open, then press **Try again**. A slow computer may
  need a second try.

If no local model is ready when VOOL starts, it checks up to three of the models on this computer,
the one you picked first, and uses the first that passes. It skips a model too big for this
computer. A ready model always goes before one that is not ready.

## Use LM Studio, llama.cpp or another model app

If you already run models in another app on this computer, VOOL can answer with them.

1. In the other app, load a chat model and turn its server on. (In LM Studio this is the
   Developer tab; llama.cpp's `llama-server` serves as soon as it starts.)
2. In VOOL, open **Settings → Models & Providers** and go to **Other model apps on this
   computer**.
3. Press **Find local servers**. VOOL lists each app it finds with its models. If your app uses
   another port, type its address under **Or type its address** (for example `127.0.0.1:1234`)
   and press **Check this address**.
4. Press **Add** next to the model. VOOL adds it and checks it, as it does for every local model.
   This can take a minute or two.
5. Pick the model in the chat's model menu. It is listed under the app's name.

VOOL finds LM Studio, llama.cpp's server, vLLM, Jan, KoboldCpp and text-generation-webui on their
usual ports. It looks only on this computer and only when you press the button. A chat answered
by one of these models is also checked by that same model, in that same app, so VOOL does not
load a second copy of a model beside it. VOOL Auto never sends a message to an added model
on its own: you choose it.

Good to know:

* Only apps on this computer are looked for, and VOOL won't contact an app on another computer
  from here. A service you reach over `https://` can be added as a
  [custom endpoint](provider-keys.md#a-custom-endpoint) instead.
* An app that asks for a key (for example LM Studio with **Require API key**, or `llama-server
  --api-key`): VOOL says the app asks for a key. Type the key you set in that app and press
  **Connect**. VOOL keeps a key only after the app accepts it. In the 0.8.0-beta downloads such an
  app can't be added yet; this ships in the next release.
* If VOOL says no model is loaded, load one in the app, then try again.

## Which model is answering

The model button in the chat names the model, for example **AUTO qwen3:8b**: the local model VOOL
Auto will answer your next message with. In the model list, the model in memory is marked
**running now** and the one that answered last **wrote the last reply**. The line under each
answer names the model that wrote it.

## Sizing

| Model size | Memory needed | Suited to |
| --- | ---: | --- |
| 3B | ~4 GB | Short edits, quick questions |
| 7–8B | ~8 GB | General use, most coding |
| 14B | ~16 GB | Longer reasoning |
| 32B+ | 32 GB or more | Heavier work, slower |

{% hint style="info" %}
Quantised builds cut memory substantially. A 7B model at 4-bit runs comfortably in about
5 GB.
{% endhint %}

## If it is slow

* Choose a smaller or more heavily quantised model.
* Close other memory-heavy applications.
* Shorten the context — fewer files in the request means less to process.
