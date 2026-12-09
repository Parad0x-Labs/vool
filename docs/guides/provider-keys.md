---
description: Add, test and remove the keys VOOL uses for cloud models, web search, chain data and crypto prices.
---

# Provider keys

Cloud models, web search APIs, blockchain data and crypto prices each need a key from the
company that provides them. VOOL keeps those keys on this computer and uses each one only for
the service you added it for. Local models need no key at all.

Everything here lives in **Settings → Connections**. (Before 0.8.1-beta this group is
called **API Keys**, with **Find a provider** and **Your keys** in place of the parts below.)

## Connected

The **Connected** card at the top lists every service you connected, with how many work and how
many need fixing. Each one shows a light: **Working**, **Needs attention** (with what to do, such as
adding credit or making a new key) or **Connected** when it has not been checked yet. Each has
**Test**, **Change key** (**Change address** for Polymarket) and **Disconnect**, which asks first
and deletes the key from this computer. With two or more that can be tested, **Test all** checks
them together. Nothing connected yet? VOOL still works on this computer without any of these.

## Find a service

Below the card, type in **Find a service…** or pick a kind (**All** or one category). Each
category shows its first three services, and **Show more** opens the rest:

| Category | Services |
| --- | --- |
| AI models | OpenRouter (recommended: many models with one key), Anthropic (Claude), OpenAI (GPT), Google (Gemini), Groq, DeepSeek, Kimi / Moonshot, or a custom server at any OpenAI-compatible address |
| Search and browsing | Built-in search (on, no key needed), Brave Search, Tavily, Exa, Serper, Firecrawl, Jina, You.com |
| Prediction markets | Kalshi and Polymarket, and Kalshi bets under your limits; see [Prediction markets](prediction-markets.md) |
| Crypto | CoinGecko and CoinGecko Pro for live prices; Helius, Alchemy, Solscan, Etherscan and Moralis for read-only chain data. These keys never sign or pay |
| Accounts | X (Twitter) and Email. GitHub is listed as **Coming later** |
| Chat apps | A Telegram or Discord bot, so you can talk to your VOOL from there |

Each service says what it gives and how you get in (**Free key**, **Paid**, **Account**,
**Address**, **Sign in**, **Bot key** or **Built in**), and has **Connect** (**Set up** where it
opens its own page). A service you already connected shows its light instead.

Every entry also has **Help to connect**. It opens a short guide in four parts:

1. **Get it**: where to sign in and how to make the key. Blockchain data providers also say which
   chains the key covers.
2. **Paste it**: where in VOOL the key goes.
3. **Check it works**: what VOOL checks, and how to check it again later with **Test**.
4. **If it doesn't work**: the common problems, each with what to do. Wrong key, a key that
   stopped working, a key without permission, no credit left, too many requests, VOOL could not
   reach the service, and the service being down. Some entries add their own, like Kalshi's clock
   check.

**Help to connect** is also next to the provider list in the form below, once a provider with a
guide is chosen.

Plans, prices and quotas are set by each provider. Check its official site before adding credit.

## Paste a key

To add a key straight away, use **Paste a key** below the services.

1. Leave the provider on **Auto-detect from the key**, or choose it in the list. VOOL recognises
   most keys by how they start, on this computer, and asks you to choose when it cannot tell.
2. Paste the key. **Show** reveals what you typed; the stored key is never shown again.
3. Press **Save key**. VOOL asks that one service once whether it accepts the key. Only an
   accepted key is stored, sealed on this machine, and the field is emptied.

What a saved key does:

* **A model provider key** makes that provider's models available to choose in the model menu.
  It never turns on paid use by itself: VOOL Auto never picks a paid model, and a paid model you
  pick still goes through your spending limits.
* **A web search key** is used for live lookups while **Web lookups** is on in **Settings →
  Privacy & Permissions**. That switch is off on a fresh install.
* **A blockchain data key** is used for read-only chain lookups in any chat.
* **A market data key** is used for crypto prices. If the provider later refuses it, VOOL
  answers prices without it.

If the provider accepts the key but says its credit limit is used up, the key is stored and VOOL
tells you that requests will fail until credit is added.

**Save for later (unverified)** stores a key you cannot check right now, for example while
offline. It is sealed on this machine and listed under **Saved for later (unverified)**, and
nothing uses it until you press **Retry** and the provider accepts it. **Delete** removes it.

### A custom endpoint

Choose **Custom (OpenAI-compatible)** to use your own server or another compatible service:

* Enter its base URL, ending in `/v1`. It must be `https://`, so a key never travels in clear.
* For a model app on this computer, use **Other model apps on this computer** under
  **Settings → Models & Providers** instead ([how](local-models.md)). VOOL checks a model there
  before it answers. A custom endpoint at an address on this computer (such as `127.0.0.1`) is
  listed there too, checked with the key you saved, and can answer once it passes. (In
  0.8.0-beta such an endpoint is saved but never checked, so it can't answer.)
* Choose where the key goes: as a Bearer token (most APIs), in a header you name, or no key for
  an open server.
* If the endpoint answers but cannot confirm the key, VOOL offers **Use this endpoint anyway**.
  Use it only for a server you trust; your first message shows whether the key works.

To change the address, save the custom key again with the new base URL.

## X (Twitter)

X needs several keys, so it has its own guided setup: under **Accounts**, press **Connect** next
to **X (Twitter)**. It checks the keys with one read and, for your account keys, shows which X
account they belong to before anything is saved. A connected X account shows on the **Connected**
card. VOOL posts or acts on X only after you approve each action. See
[X integration](x-integration.md) for the features, limits and approvals.

## Saved keys

Every key you saved appears on the **Connected** card (see [Connected](#connected)), where you test,
change and disconnect it.

* **Test** sends one check to that service. A key it accepts shows **Working**, and a key it
  refuses shows **Needs attention**. A timeout, an outage or a rate limit leaves the light as it
  was, because the key was not judged.
* **Disconnect** asks first, then deletes the key from this computer. Nothing is sent anywhere, and
  VOOL carries on without it.

A key saved for a service this version of VOOL no longer has is listed under **Paste a key** with
**Remove**, so it can be deleted.

**Managed keys**, folded at the bottom, are keys VOOL made for itself (for example the keys that
protect stored data) and connection keys saved by plugins. They are listed so nothing is hidden,
but they have no **Remove**: deleting a storage key would make protected data unreadable. Plugin
connections are managed in **Skills & Plugins**; see [Skills and plugins](skills-and-plugins.md).

## Prompt cache

From 0.8.1-beta, VOOL marks the part of its prompt that repeats from one request to the next so
the provider can read it from its cache, which costs less. This is on by itself for a direct
Claude key. For GPT 5.6 and later models (on a direct OpenAI key or through OpenRouter) it is on
when the price list VOOL has read gives the model a cache price. Other models get the same
requests as before. Your spending record prices cached tokens from what the
provider reports; when the provider reports nothing usable, the full price is charged.

Short requests below the provider's minimum size are not cached. VOOL's prompt also changes with
the kind of turn, so the cache helps most within one task and between turns of the same kind.

## What permission or connection it needs

Saving or testing a key contacts that one provider. Nothing else does:

* Opening or reloading Settings contacts no provider and never shows a stored key.
* A key is a connection, not a permission. Spending, sending and changing files still ask
  according to your mode and limits; see [Permissions](../concepts/permissions.md).
* Keys are kept in an encrypted file on this computer. Keys that VOOL already kept in the macOS
  Keychain stay readable there. See [Security model](../trust/security.md#keys).

## What can go wrong

When a key is not stored, the message says why and *Nothing was stored*:

| Message says | What it means |
| --- | --- |
| The provider rejected this key | Check that you copied all of it and that it is a key for that provider |
| No credit or quota left | Add credit with the provider, then save again |
| Could not reach the provider, did not answer in time, or reported an outage | The key was not judged. Try again later |
| The provider is limiting requests | The key was not judged. Try again shortly |
| The address answered with a web page | Often a network sign-in page. The key was not judged |
| The endpoint redirected to another site | VOOL did not send the key there |
| The address answers without any key | It cannot confirm a key, so VOOL did not send it. Choose the service's own entry if it has one |
| VOOL cannot tell which service this key is for | Choose the service in the list and save again. Nothing was sent anywhere |

Some web search providers charge for the check itself, because it is one small real search.

## What to do next

* Choose a model — see [Connect a model](../getting-started/connect-a-model.md).
* Use one key for many cloud models — see [Connect OpenRouter](openrouter.md).
* Set what paid models may cost — see [Spending limits and price guards](spending-limits.md).
