# VOOL: the facts, with proof, for an evaluation

This page is for anyone (a person or an AI agent) checking VOOL before installing it. Every claim
links to the code, the test that holds it, the pull request that added it, or the benchmark page
with its raw numbers. Code links point at commit
[`c8a27320`](https://github.com/Parad0x-Labs/vool/commit/c8a273208b4393c62c864b38d9cfda088cb69ff7),
the 0.8.1-beta release candidate, so line numbers stay true.

## Summary

- **What it is:** a local-first personal agent for macOS (Apple Silicon and Intel) and Linux, with an
  Android companion app. It chats, reads and edits files, runs commands and tests, browses the web,
  remembers across chats, and keeps signed receipts of what it did. MIT licence, no account.
- **Current release:** 0.8.1-beta (9 December 2026). Beta: the Mac app is signed with VOOL's own
  publisher certificate but not notarized by Apple.
- **Models:** a free local model picked for the computer at setup, model apps already on the
  computer (Ollama, LM Studio, llama.cpp's server, vLLM, Jan, KoboldCpp, text-generation-webui), or
  a cloud model with your own key. The line under every answer names the model that wrote it.
- **Defaults:** nothing goes online on a fresh install until the owner turns it on. Crypto and the
  wallet are off. **Keep VOOL offline** is one switch. Files go to a cloud model only when the
  owner picked a cloud model; one **Extra privacy** switch adds a review of each request first.
- **Money:** every payment goes through VOOL's wallet with the owner's limits, an approval card and a
  receipt. A skill or a model's own proposal cannot move Mainnet funds by itself.
- **Memory:** facts carry across chats, kept as files the owner can read and forget on demand;
  forget clears memory, the matching run history and the search index. From 0.8.1, coding agents on the same
  computer can read memory read-only after one tick.
- **Skills and plugins:** a skill is text and never grants permissions; others' skills can only
  narrow the tools VOOL offers. Plugins stay off until switched on and cannot use the wallet or
  read the owner's keys.
- **Measured against Hermes Agent 1.0** on 250 sealed tasks, same model, graded blind (9 December
  2026): VOOL 203, 204 and 209 right against 151, 112 and 180 on Claude Haiku 5.5, GPT 6 Luna and
  Claude Sonnet 5.5. **Hermes Agent won on memory** on all three models (36, 38 and 40 of 40 against
  30, 32 and 33) and was cheaper and faster on a direct Claude key. In November, OpenClaw and Hermes
  Agent beat VOOL on GLM 5.3 flashx and Claude Haiku 5.5 on 57 tasks. All rounds, losses included:
  [benchmarks](docs/benchmarks/README.md).
- **Known limits:** listed at the end of this page and in
  [release status](docs/trust/release-status.md#beta-and-pilot-limitations-stated-explicitly).

## How to check a claim yourself

From a checkout of the commit above, with Python 3.12 and the dev extras
(`python -m pip install -e ".[dev]"`):

```bash
python -m pytest -q tests/test_memory_mcp_readonly_served.py   # any test file named on this page
python -m core.honesty_receipt demo                             # signed receipts: create, verify, detect tampering
python -m ruff check .
```

The full suite runs in [CI](https://github.com/Parad0x-Labs/vool/actions/workflows/ci.yml) on every
pull request: lint, ten test shards, macOS, Linux desktop smoke tests, packaging and CodeQL. Each
pull request names the commit it tested and what it left unproven.

## Main claims

| Claim | Code and source | How to check |
| --- | --- | --- |
| Answers look in the owner's files before saying nothing was found: a part of VOOL that holds nothing marks its reply, and one seam reads the files once before the reply goes out. | [`outcome.py:19`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/clean_loop/outcome.py#L19)<br>[`hook.py:1520`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/clean_loop/hook.py#L1520)<br>PR [#483](https://github.com/Parad0x-Labs/vool/pull/483) | `pytest tests/test_clean_loop_fallback_seam_20261207.py`<br>`pytest tests/test_clean_loop_fallback_round5_20261208.py` |
| Coding agents on the same computer can read memory, read-only: two tools (search, list), off until one tick, a per-install token, loopback only, nothing written. | [`vool_memory_mcp.py:100`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/apps/vool_memory_mcp.py#L100)<br>[`service.py:2692`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/web/api/service.py#L2692)<br>Guide: [memory-for-coding-agents](docs/guides/memory-for-coding-agents.md)<br>PR [#490](https://github.com/Parad0x-Labs/vool/pull/490) | `pytest tests/test_memory_mcp_readonly_served.py` |
| Prompt cache on a direct Claude key: the stable prompt lead is marked for Anthropic's cache; the ledger prices reported cache writes and reads. | [`prompt_cache.py:107`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/prompt_cache.py#L107)<br>[`anthropic_messages_protocol.py:187`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/anthropic_messages_protocol.py#L187)<br>PR [#489](https://github.com/Parad0x-Labs/vool/pull/489) | `pytest tests/test_claude_key_prompt_cache_20261209.py` |
| Prompt cache on GPT 5.6 and later (direct OpenAI key or OpenRouter): measured 30% of prompt tokens from cache, cost per task down about a quarter on 12 fresh tasks. | [`openai_compatible_adapter.py`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/adapters/openai_compatible_adapter.py)<br>PR [#491](https://github.com/Parad0x-Labs/vool/pull/491) (measurement table in the PR) | `pytest tests/test_gpt_prompt_cache_20261209.py` |
| One Extra privacy switch with a Customize list; the review preview is off until chosen; the first cloud send shows one notice that never blocks. | [`settings.py:81`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/disclosure/settings.py#L81)<br>[`wire.py:688`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/disclosure/wire.py#L688)<br>PR [#492](https://github.com/Parad0x-Labs/vool/pull/492), [#486](https://github.com/Parad0x-Labs/vool/pull/486) | `pytest tests/test_privacy_main_switch_served.py`<br>`pytest tests/disclosure/` |
| Keep VOOL offline is one switch; turning it off restores only what was on before. | Guide: [what leaves your computer](docs/guides/what-leaves-your-computer.md) | `pytest tests/test_keep_vool_offline_served.py` |
| A cloud model only sees a project's attached files when that project allows it. | PR [#401](https://github.com/Parad0x-Labs/vool/pull/401) | `pytest tests/disclosure/test_project_attachments_switch_served.py` |
| Model-written web lookups wait for one card; a link that hides part of its address shows the full address before it opens. | PR [#407](https://github.com/Parad0x-Labs/vool/pull/407) | `pytest tests/test_model_written_web_destination_asks.py`<br>`pytest tests/test_answer_link_shows_hidden_address.py` |
| Every answer names the model that wrote it and where it ran. | Guide: [check your VOOL](docs/guides/check-your-vool.md) | `pytest tests/test_a_reply_names_the_model_that_wrote_it.py` |
| Signed receipts of what VOOL did, verifiable offline; tampering is detected. | [`honesty_receipt.py:200`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/honesty_receipt.py#L200)<br>[Receipts](docs/concepts/receipts.md) | `pytest tests/test_honesty_receipt.py`<br>`pytest tests/test_honesty_receipt_cli.py` |
| Private chat: nothing from that chat is written to disk. | [`private_chat.py`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/private_chat.py) | `pytest tests/test_a_prompt_in_a_private_chat_is_never_written_to_disk.py`<br>`pytest tests/test_private_chat_leaves_no_trace_v072.py` |
| Forget clears memory, run history and the search index; a forget that also asks for something else erases only what was named. | [Memory](docs/concepts/memory.md)<br>PR [#470](https://github.com/Parad0x-Labs/vool/pull/470) | `pytest tests/test_forget_erasure_owners_20261008.py`<br>`pytest tests/test_a_forget_that_drops_an_idea_and_asks_else_is_not_a_memory_erase.py` |
| Bypass mode still asks before anything goes to another person. | [Tools and permissions](docs/concepts/tools.md) | `pytest tests/test_bypass_still_asks_before_anything_goes_to_a_person.py` |
| Money: every payment needs the wallet's limits, an approval and a receipt; USDC on Solana Mainnet is sent through the same card and PIN as USDT. | [`chains.py:162`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/wallet/chains.py#L162)<br>[Wallet](docs/guides/wallet.md)<br>PR [#446](https://github.com/Parad0x-Labs/vool/pull/446) | `pytest tests/wallet/test_wallet_approval_methods.py`<br>`pytest tests/wallet/test_wallet_chat_usdc_to_contact.py`<br>`pytest tests/test_wallet_spend_policy.py` |
| AI spending is shown and capped; a computer that only runs local models shows no spending at all. | [`ai_spend.py`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/ai_spend.py)<br>[Spending limits](docs/guides/spending-limits.md) | `pytest tests/test_ai_spend_served.py`<br>`pytest tests/test_spending_limits_show_only_where_money_can_be_spent.py` |
| Saving a cloud key does not turn free cloud models on; they have their own switch. | PR [#453](https://github.com/Parad0x-Labs/vool/pull/453) | `pytest tests/test_saving_a_cloud_key_leaves_free_cloud_models_to_their_own_switch.py` |
| Updates are signed (Ed25519 manifest, size and SHA-256 per file), fail closed, and roll back if they fail. | [`download.py:129`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/updater/download.py#L129)<br>[`__init__.py`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/updater/__init__.py)<br>[Updates](docs/reference/updates-migration.md) | `pytest tests/updater/test_trust_manifest.py`<br>`pytest tests/updater/test_manual_rollback.py`<br>`pytest tests/updater/test_an_update_keeps_the_publisher_signature.py` |
| PDFs on Linux are read in a sandbox with no network and no home folder (bubblewrap, else the kernel's Landlock); never without one. | [`_landlock.py`](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/core/artifact_readers/_landlock.py) | `pytest tests/test_linux_reader_landlock.py` |
| Skills from other people only narrow the tools VOOL offers; a skill zip can be imported by naming its path, and is shown before it is on. | [Skills and plugins](docs/guides/skills-and-plugins.md)<br>PR [#436](https://github.com/Parad0x-Labs/vool/pull/436) | `pytest tests/test_skill_narrowing_keeps_wording_and_expanded_seats.py`<br>`pytest tests/test_a_named_skill_zip_on_disk_is_imported_in_any_words.py` |
| The theme and app language stay for every window and after a restart. | PR [#418](https://github.com/Parad0x-Labs/vool/pull/418), [#477](https://github.com/Parad0x-Labs/vool/pull/477) | `pytest tests/test_appearance_served.py`<br>`pytest tests/test_app_language_kept_served.py` |

## Benchmarks, wins and losses

| Run | Result | Where VOOL lost | Page |
| --- | --- | --- | --- |
| 9 Dec 2026, 250 sealed tasks, against Hermes Agent 1.0, blind | VOOL 203 / 204 / 209 against 151 / 112 / 180 (Claude Haiku 5.5, GPT 6 Luna, Claude Sonnet 5.5) | Memory questions on all three models; cost and speed on a direct Claude key (the tested build had no prompt cache) | [v0.8.1-hermes-1.0.md](docs/benchmarks/v0.8.1-hermes-1.0.md) |
| 27-28 Nov 2026, 57 sealed tasks, against OpenClaw and Hermes Agent, blind | VOOL best on qwen3:8b (29 against 10 and about 2) and GPT 6.1 Terra (34 against 28 and 25), with 3 to 14 times fewer prompt tokens | GLM 5.3 flashx (32 against 40 and 38) and Claude Haiku 5.5 (34 against 45 and 42); more often wrong but sure | [v0.8-computer-tasks.md](docs/benchmarks/v0.8-computer-tasks.md#round-3-sealed-rerun-on-four-models-27-28-november-2026) |
| LoCoMo memory, 150 questions (VOOL 0.7) | 82.7% against 71.3% (OpenClaw) and 62.7% (Hermes Agent) | Not rerun on 0.8 | [v0.7-memory-locomo.md](docs/benchmarks/v0.7-memory-locomo.md) |

The sealed tasks are not published, so they can be used again. Scores, costs, times, the method and
the judging rules are.

## Known limits in 0.8.1-beta

- The Mac app is not notarized by Apple; macOS asks once on first open.
- On Intel Macs local models run on the processor and are slow; use a cloud model there.
- Voice buttons are shown but switched off. The phone app is Android only, a download.
- Hermes Agent answered more memory questions right in the December run; updating a changed fact is
  VOOL's weakest memory case.
- Some questions about facts, memory or which tool to use work best in English.
- Drop and Lend a job are early test versions; Lend a job runs on Macs only. Scanned PDFs are read
  on Macs only.
- A skill with extra files can't be shared yet.

## Every feature, with the tests that hold it

From the [app map](docs/app-map.yaml): one row per user-facing feature with the tests that hold it.
`python ops/app_map_check.py` checks the map against the code and lists any gaps it finds. "Tested" rows have tests that exercise the feature;
"built" rows are in the app without a test listed in the map. Rows still marked proposed or unknown
are left out.

### Chat and models (24)

| Feature | State | Tests that hold it |
| --- | --- | --- |
| Send a message and get a streamed answer | tested | [test_vool_api_server.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_vool_api_server.py), [test_a_streamed_turn_always_terminates.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_a_streamed_turn_always_terminates.py) |
| Stop a running answer | tested | [test_turn_cancel.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_turn_cancel.py), [test_cancellation_reaches_the_tool_loop.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_cancellation_reaches_the_tool_loop.py) |
| Queue messages while an answer is running | tested | [test_message_queue.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_message_queue.py) |
| Work toward a goal across turns with /goal | tested | [test_goal_served_workflow.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_goal_served_workflow.py), [test_goal_card_browser.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_goal_card_browser.py) |
| Attach files and photos to a message | tested | [test_chat_attachments_api.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_attachments_api.py), [test_chat_attachments_authority.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_attachments_authority.py), [test_chat_attachments_delivery.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_attachments_delivery.py) |
| Bring chats, projects and instructions in from other AI apps | tested | [test_chat_import_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_import_served.py), [test_chat_import_migration.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_import_migration.py), [test_chat_import_local_sources.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_import_local_sources.py) |
| Export a chat as Markdown, text or PDF | tested | [test_chat_export_api.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_export_api.py), [test_chat_pdf_export.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_pdf_export.py) |
| Pin messages in a chat | tested | [test_message_pins.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_message_pins.py) |
| Projects tie chats to a folder | tested | [test_projects_endpoint.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_projects_endpoint.py), [test_project_context_isolation.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_project_context_isolation.py) |
| Search inside the open chat | tested | [test_chat_activity_search.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_activity_search.py) |
| Files panel lists everything VOOL generated | tested | [test_generated_files.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_generated_files.py) |
| Model picker with an automatic local-first lane | tested | [test_v050_auto_local_only_mode.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_v050_auto_local_only_mode.py), [test_local_only_zero_public_egress.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_local_only_zero_public_egress.py) |
| Pin a paid cloud model behind a price confirmation | tested | [test_pinned_paid_build_served_lifecycle.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_pinned_paid_build_served_lifecycle.py) |
| Fixed cloud spend caps with a read-only display | tested | [test_paid_call_settlement_ledger.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_paid_call_settlement_ledger.py) |
| Bring your own provider keys | tested | [test_cloud_providers.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_cloud_providers.py), [test_multiprovider_key_entry.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_multiprovider_key_entry.py) |
| Custom compatible model endpoint | tested | [test_openai_compatible_adapter.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_openai_compatible_adapter.py) |
| Register local models served on this machine | tested | [test_local_ollama_inventory.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_local_ollama_inventory.py) |
| Find and add models from other model apps on this computer (LM Studio, llama.cpp, any OpenAI-compatible server) | tested | [test_local_model_servers.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_local_model_servers.py) |
| Certify a local model for tool use | tested | [test_local_model_tool_certification.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_local_model_tool_certification.py) |
| Discover models with the model radar | tested | [test_model_radar_api.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_model_radar_api.py), [test_model_radar_authority.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_model_radar_authority.py), [test_model_radar_ui.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_model_radar_ui.py) |
| Dictation and voice conversation | built | [test_dictation_ui_states.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_dictation_ui_states.py) |
| Command palette over real page actions | tested | [test_palette_browser.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/command_registry/test_palette_browser.py) |
| Council review by several models | tested | [test_council_api.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_council_api.py), [test_council_chat_card.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_council_chat_card.py) |
| Other apps can use VOOL as a local chat server | tested | [test_local_only_zero_public_egress.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_local_only_zero_public_egress.py), [test_vool_api_server.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_vool_api_server.py) |

### Memory and permissions (20)

| Feature | State | Tests that hold it |
| --- | --- | --- |
| Remember a fact from chat | tested | [test_persistent_memory_and_preferences.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_persistent_memory_and_preferences.py), [test_memory_roundtrip_production.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_memory_roundtrip_production.py) |
| What VOOL remembers about you across chats | tested | [test_operator_profile_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_operator_profile_served.py) |
| Standing instructions that reach new chats | tested | [test_standing_instructions_reach_new_chats_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_standing_instructions_reach_new_chats_served.py) |
| Recall of saved facts in answers | tested | [test_memory_paraphrase_recall.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_memory_paraphrase_recall.py) |
| Forget, with no record left | tested | [test_memory_forget_served_p0.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_memory_forget_served_p0.py), [test_memory_policies.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_memory_policies.py) |
| Private and shared memory lanes | tested | [test_memory_policies.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_memory_policies.py) |
| Edit, move, pause and export memory | tested | [test_operator_profile_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_operator_profile_served.py) |
| Summary of what VOOL learned | tested | [test_vool_user_summary.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_vool_user_summary.py) |
| User rules set from chat | tested | [test_user_rules_served_workflow.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_user_rules_served_workflow.py) |
| Long-chat compaction | tested | [test_memory_compression_structure.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/gauntlet/test_memory_compression_structure.py), [test_memory_compression_cache.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/gauntlet/test_memory_compression_cache.py) |
| Signed receipts per answer with a receipts tab | tested | [test_receipt_chain_claim_accuracy.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_receipt_chain_claim_accuracy.py), [test_receipts_per_clause_dating_and_ordinals_20261007.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_receipts_per_clause_dating_and_ordinals_20261007.py) |
| Proof chip with per-answer evidence | tested | [test_proof_chip_ui.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_proof_chip_ui.py) |
| Modes from manual to bypass | tested | [test_mode_permission_policy.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_mode_permission_policy.py) |
| Approve or deny each action | tested | [test_manual_mode_approval_is_actionable.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_manual_mode_approval_is_actionable.py) |
| Autonomy from hands-off to strict | tested | [test_autonomy_override.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_autonomy_override.py) |
| Standing approval for one chat folder | tested | [test_project_approval_scope_and_resume.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_project_approval_scope_and_resume.py) |
| Learned procedures and lessons from corrections | tested | [test_learning_loop_p1.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_learning_loop_p1.py), [test_memory_learning.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_memory_learning.py) |
| LoRA fine-tuning jobs | built | [test_adaptation_pipeline.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_adaptation_pipeline.py), [test_adaptation_autopilot.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_adaptation_autopilot.py) |
| Context pages to see, withhold or erase evidence | built | [test_context_pages.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_context_pages.py) |
| See and approve the exact words before anything goes to a cloud model | tested | [test_preview_needed.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/disclosure/test_preview_needed.py), [test_served_clean_loop.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/disclosure/test_served_clean_loop.py) |

### Tools (27)

| Feature | State | Tests that hold it |
| --- | --- | --- |
| Read and search workspace files | tested | [test_workspace_read_binding.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_workspace_read_binding.py) |
| Create and edit files, with rollback | tested | [test_simple_file_write_routing.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_simple_file_write_routing.py) |
| Read and move files elsewhere on the computer | tested | [test_machine_tools.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_machine_tools.py), [test_machine_tools_adversarial.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_machine_tools_adversarial.py) |
| Run a command in a sandbox | tested | [test_job_runner.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_job_runner.py), [test_job_runner_mac_hardening.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_job_runner_mac_hardening.py) |
| Run tests, lint and formatter in the workspace | tested | [test_job_runner.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_job_runner.py) |
| Code assistant tasks with review | tested | [test_contract.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/code_assistant/test_contract.py), [test_review.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/code_assistant/test_review.py) |
| Repository work: git, issues, pull requests, CI | tested | [test_repoops.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/repoops/test_repoops.py), [test_pr_lifecycle.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/repoops/test_pr_lifecycle.py), [test_push_dispatch_authority_r5.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/repoops/test_push_dispatch_authority_r5.py) |
| Web search, research and fetch | tested | [test_execution_web_tools.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_execution_web_tools.py) |
| Your own search API key | tested | [test_search_api_byok.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_search_api_byok.py) |
| Browser automation tools | tested | [test_vool_browser_gate.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_vool_browser_gate.py), [test_vool_browser_availability_truth.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_vool_browser_availability_truth.py) |
| Read PDFs from attachments | tested | [test_pdf_and_skill_tools.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_pdf_and_skill_tools.py) |
| Charts and diagrams in answers | tested | [test_chat_visuals_browser.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chat_visuals_browser.py) |
| Media Studio editor and chat media edits | tested | [test_media_product_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_media_product_served.py), [test_media_edit_graph.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_media_edit_graph.py), [test_media_ingestion.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_media_ingestion.py) |
| Cloud image generation with your own key | tested | [test_image_gen_byok.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_image_gen_byok.py) |
| Local picture making without a cloud key | built | [test_local_media_render.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_local_media_render.py) |
| Video generation with creative sets | built | [test_media_tools.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_media_tools.py) |
| Connect external tool servers by config file | tested | [test_mcp_bridge.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_mcp_bridge.py), [test_mcp_client.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_mcp_client.py), [test_mcp_env_is_an_allowlist.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_mcp_env_is_an_allowlist.py) |
| Plugins listed and switchable | tested | [test_plugin_catalog.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_plugin_catalog.py), [test_plugin_executor.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_plugin_executor.py) |
| Add-on store with import and scan | tested | [test_addon_store.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_addon_store.py), [test_addon_store_browser.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_addon_store_browser.py) |
| Skill Codex registry tab | built | [test_native_inventory.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/registry/test_native_inventory.py), [test_protocol.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/registry/test_protocol.py) |
| Built-in skill library | tested | [test_native_skill_library.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_native_skill_library.py) |
| Skills the agent writes, installs and shares | tested | [test_skill_lifecycle_versions.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_skill_lifecycle_versions.py), [test_skill_lifecycle_sabotage.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_skill_lifecycle_sabotage.py) |
| Agent teams working one task | tested | [test_agent_team_core.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_agent_team_core.py), [test_agent_team_commands.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_agent_team_commands.py) |
| A standing coordinator watches long agent work | built | [test_standing_coordinator.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_standing_coordinator.py), [test_standing_coordinator_council.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_standing_coordinator_council.py), [test_standing_coordinator_routes.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_standing_coordinator_routes.py) |
| Queen, coder and verifier orchestration | tested | [test_orchestration_phase1.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_orchestration_phase1.py), [test_orchestration_execution_phase1.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_orchestration_execution_phase1.py) |
| Live prices and currency conversion | tested | [test_live_data_change_attribution.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_live_data_change_attribution.py) |
| Report a problem with a safe local draft | tested | [test_bug_report_api.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_bug_report_api.py), [test_bug_report_approval.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_bug_report_approval.py) |

### Settings (18)

| Feature | State | Tests that hold it |
| --- | --- | --- |
| Daily cloud token budget as guidance only | built | none listed |
| Usage view of cloud and local work | tested | [test_usage_meter.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_usage_meter.py) |
| Install profiles for local-only or local-max setups | tested | [test_runtime_install_profiles.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_runtime_install_profiles.py) |
| Guided setup for a fresh profile | tested | [test_setup_page.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_setup_page.py), [test_setup_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_setup_served.py) |
| App language for the interface | tested | [test_app_language_completion.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/i18n/test_app_language_completion.py), [test_localization_completion_laws.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/i18n/test_localization_completion_laws.py) |
| Answer language control | tested | [test_response_language_control.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_response_language_control.py) |
| Talk style, humour level and character | tested | [test_talk_style_reaches_the_served_prompt.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_talk_style_reaches_the_served_prompt.py) |
| Deep reasoning and workflow summaries | built | none listed |
| Signed chat backup and restore | tested | [test_signing_trust.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/session_portability/test_signing_trust.py), [test_import_atomicity.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/session_portability/test_import_atomicity.py), [test_ui_surface.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/session_portability/test_ui_surface.py) |
| Activity trace of the running turn | tested | [test_runtime_task_events.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_runtime_task_events.py) |
| Sports data services in Connections | tested | [test_sports_data_connections.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_sports_data_connections.py) |
| Connect keys for the short-post network | tested | [test_x_guided_setup.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_guided_setup.py), [test_x_guided_setup_browser.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_guided_setup_browser.py) |
| Choose the short-post network features VOOL may call, with spending limits | tested | [test_x_full_integration.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_full_integration.py), [test_x_more_calls.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_more_calls.py), [test_x_api_reads.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_api_reads.py) |
| Read and change short-post network bookmarks after a separate sign-in | tested | [test_x_bookmarks_oauth2.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_bookmarks_oauth2.py), [test_x_bookmarks_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_bookmarks_served.py) |
| Theme (dark, light, same as this computer) and text size, kept for every window and restart | tested | [test_appearance_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_appearance_served.py) |
| Check for updates, install and roll back | tested | [test_decision.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/updater/test_decision.py), [test_manual_rollback.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/updater/test_manual_rollback.py), [test_platforms_macos.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/updater/test_platforms_macos.py) |
| Start at login and restart on crash | tested | [test_vool_stop.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_vool_stop.py) |
| Build info, install doctor and machine checks in chat | tested | [test_installer_doctor.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_installer_doctor.py), [test_machine_diagnostics.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_machine_diagnostics.py) |

### Wallet and payments (30)

| Feature | State | Tests that hold it |
| --- | --- | --- |
| Turn the crypto wallet on or off | tested | [test_wallet_experimental_switch.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_experimental_switch.py) |
| Chain list for the wallet | tested | [test_wallet_chains.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_chains.py) |
| Network environment switch in developer options | tested | [test_crypto_pilot_registry.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_crypto_pilot_registry.py) |
| Create a wallet with a one-time backup | tested | [test_crypto_pilot_custody.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_crypto_pilot_custody.py) |
| Agent spending (an agent's own small wallet and its allowance) | tested | [test_agent_allowances.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_agent_allowances.py), [test_agent_wallets.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_agent_wallets.py), [test_agent_pay_x402_sdk.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_agent_pay_x402_sdk.py) |
| Named wallets (Main per network, everyday and burner wallets, rename, make main, delete) | tested | [test_wallet_roles.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_roles.py) |
| Wallet backup key sealed with a backup password in the computer's secure store (Keychain), forgot-PIN restore, bring back a deleted wallet | tested | [test_wallet_keychain_backup.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_keychain_backup.py) |
| A security key (YubiKey or similar, FIDO2 hmac-secret) as a second thing a wallet needs to open, add and remove; a lost key is replaced by the backup key | tested | [test_wallet_security_key.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_security_key.py) |
| A Ledger as the signer of a Solana wallet (can be Main); every send goes through the same quote, caps, approval and receipts and is pressed on the Ledger | tested | [test_wallet_ledger.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_ledger.py) |
| Wallet backup key sealed with a backup password on a USB stick, forgot-PIN restore and bring back a wallet from the stick | tested | [test_wallet_usb_backup.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_usb_backup.py) |
| Skills & plugins wallet (a separate wallet, each plugin ticked with its own limits) | tested | [test_addon_wallet.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_addon_wallet.py) |
| Receive address, QR code and balance | tested | [test_wallet_home_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_home_served.py), [test_wallet_home_fragment.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_home_fragment.py) |
| Send with preview, quote and approval | tested | [test_crypto_pilot_transfer_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_crypto_pilot_transfer_served.py) |
| Chat proposes a payment, never approves one | tested | [test_wallet_model_tools.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_model_tools.py) |
| Pay a saved contact | tested | [test_contacts_wallet_proposals.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/contacts/test_contacts_wallet_proposals.py) |
| Wallet spending caps | tested | [test_wallet_limits_and_approval_ui_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_limits_and_approval_ui_served.py) |
| Approve with PIN, password or fingerprint | tested | [test_wallet_approval_methods.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_approval_methods.py) |
| Wallet receipts and payment history | tested | [test_wallet_refusal_receipts.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_refusal_receipts.py) |
| Stop, resend or discard a stuck transfer | tested | [test_crypto_pilot_exits.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_crypto_pilot_exits.py) |
| Emergency spend freeze from chat | tested | [test_vool_agent_brake.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_vool_agent_brake.py) |
| Forgot PIN and wallet recovery | tested | [test_crypto_pilot_recovery.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_crypto_pilot_recovery.py), [test_crypto_pilot_recovery_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_crypto_pilot_recovery_served.py) |
| Export a wallet key | tested | [test_wallet_export_device_bound.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_export_device_bound.py), [test_wallet_export_ui_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_export_ui_served.py) |
| Watch-only addresses and external wallets | tested | [test_wallet_external_signing.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_external_signing.py) |
| Legacy phrase wallet | tested | [test_wallet_mnemonic.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_mnemonic.py) |
| Pay per request over the generic x402 lane | tested | [test_wallet_x402_flow.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_x402_flow.py), [test_wallet_x402_v2.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_x402_v2.py) |
| Service fee on x402 payments | tested | [test_dna_fee_doors.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_dna_fee_doors.py), [test_dna_fee_settings_ui_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_dna_fee_settings_ui_served.py) |
| Scam-safety cards for the wallet | tested | [test_wallet_scam_school.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/wallet/test_wallet_scam_school.py) |
| Chain data keys for read-only lookups | tested | [test_chain_data_keys.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_chain_data_keys.py) |
| Watch-only private invoices | built | [test_zcash_lane.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_zcash_lane.py) |
| Earnings page and credit exchange | built | [test_credit_dex.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/legacy/test_credit_dex.py), [test_knowledge_marketplace_buy.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_knowledge_marketplace_buy.py) |

### Everything else (21)

| Feature | State | Tests that hold it |
| --- | --- | --- |
| Email read, search, draft and send | tested | [test_email_account_selection.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_email_account_selection.py), [test_email_action_routing.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_email_action_routing.py), [test_email_draft_state.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_email_draft_state.py) |
| Calendar accounts and sync | tested | [test_v5_served_calendar_effect_phase.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/pa_beta_gate/test_v5_served_calendar_effect_phase.py) |
| Agenda, availability and scheduling in chat | tested | [test_served_calendar_notes_workflows.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/pa_beta_gate/test_served_calendar_notes_workflows.py) |
| Reminders, notes and note-app reading | tested | [test_pc_reminders.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/pa_beta_gate/test_pc_reminders.py), [test_notes_vertical.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/pa_beta_gate/test_notes_vertical.py) |
| Contacts book | tested | [test_contacts_served_journey.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/contacts/test_contacts_served_journey.py), [test_contacts_imports.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/contacts/test_contacts_imports.py) |
| My things (household records, receipts, photo match, prepared drafts) | tested | [test_browser.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/my_things/test_browser.py), [test_match.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/my_things/test_match.py), [test_prepare.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/my_things/test_prepare.py) |
| My routines (teach a folder task once, look at the exact list, run it) | tested | [test_served_doors.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/routines/test_served_doors.py), [test_browser.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/routines/test_browser.py), [test_plan_and_run.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/routines/test_plan_and_run.py) |
| Notification bell and hub | tested | [test_notification_hub.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_notification_hub.py) |
| System notifications, sound and quiet hours | tested | [test_pc_native_notifications.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/pa_beta_gate/test_pc_native_notifications.py), [test_notification_audio.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_notification_audio.py) |
| Draft posts for the short-post network | tested | [test_x_editorial_engine.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_editorial_engine.py), [test_x_editorial_served.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_editorial_served.py) |
| See proposed and sent posts for the short-post network under a chat answer | tested | [test_cards.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/x_social/test_cards.py), [test_card_retention.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/x_social/test_card_retention.py) |
| Rate drafts for the short-post network and guide later drafts | tested | [test_feedback.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/x_social/test_feedback.py), [test_plain_ratings.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/x_social/test_plain_ratings.py), [test_settings_ui.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/x_social/test_settings_ui.py) |
| Post, reply, like, repost and follow on the short-post network after approval | tested | [test_x_actions_approval.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_actions_approval.py), [test_x_full_integration.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_full_integration.py), [test_x_chat_reads.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_x_chat_reads.py) |
| Send a note and files to another VOOL with Drop | tested | [test_drop.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_drop.py), [test_drop_session.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_drop_session.py), [test_drop_served_browser.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_drop_served_browser.py) |
| Chat bridges to messaging apps | tested | [test_telegram_chat_bridge.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_telegram_chat_bridge.py) |
| Phone companion pairing and API | built | [test_mobile_companion_api.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/mobile/test_mobile_companion_api.py), [test_mobile_e2e_journey.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/mobile/test_mobile_e2e_journey.py) |
| Desktop pet move, return and hide | tested | [test_native_companion_window.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_native_companion_window.py) |
| Pet appearance, character lab and world | tested | [test_companion_context_boundary.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_companion_context_boundary.py), [test_companion_no_ground.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_companion_no_ground.py) |
| macOS app builds | built | [test_macos_app_packaging.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_macos_app_packaging.py) |
| Linux bundle | tested | [test_linux_bundle_packaging.py](https://github.com/Parad0x-Labs/vool/blob/c8a273208b4393c62c864b38d9cfda088cb69ff7/tests/test_linux_bundle_packaging.py) |
| Windows source install | built | none listed |
