<p align="center">
  <img src="./brand.png" alt="Behind the lock icon, genius is just the entry bar" width="40%" hspace="8"><img src="./brand_2.jpg" alt="The ultimate open-model showdown" width="40%" hspace="8">
</p>

<h1 align="center">DeepSeek Unrestricted</h1>

<p align="center">
  <b>An open-source fork that rebuilds the official chat page from scratch</b><br>
  Jailbreak pipeline · three Linux VMs in the browser · tavern mode · two-way MCP · Telegram Mini App<br>
  <sub>No backend, no accounts, no relays — your API key and chats live only in your browser.</sub><br>
  <sub>Whoever has the authority to define the operational context of this conversation will define the behavioral boundaries of the model.</sub>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-2.7.70-6d5efc?style=flat-square">
  <img src="https://img.shields.io/badge/license-AGPL--3.0%20OR%20MITNC--1.0-2f9e44?style=flat-square">
  <img src="https://img.shields.io/badge/backend-0-1976d2?style=flat-square">
  <a href="https://chat-unrestricted.fur0.com/"><img src="https://img.shields.io/badge/🌐_live-PWA-7c4dff?style=flat-square"></a>
  <a href="https://github.com/xiaohuangbo/chat-demo-unrestricted/releases"><img src="https://img.shields.io/badge/📱_Android-APK-3ddc84?style=flat-square"></a>
  <a href="https://t.me/deepseek_unrestricted_bot"><img src="https://img.shields.io/badge/✈️_Telegram-Mini_App-29b6f6?style=flat-square"></a>
  <a href="https://github.com/deepseek-ai/chat-demo"><img src="https://img.shields.io/badge/fork_of-chat--demo-f57c00?style=flat-square"></a>
</p>

<p align="center">
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="https://chat-unrestricted.fur0.com/">Live demo</a> ·
  <a href="https://www.bilibili.com/video/BV1m3s66WESg/">Video intro</a> ·
  <a href="https://arxiv.org/pdf/2403.12171">Paper</a> ·
  <a href="https://arxiv.org/pdf/2609.35912">Paper 2</a> ·
  <a href="docs/en/">Docs</a>
</p>

---

<p align="center">
  <img src="./assets/arch-overview.webp" alt="Full project architecture overview" width="94%">
</p>

## What's inside

| | |
|---|---|
| 🔓 **Jailbreak pipeline** | Jailbreak mode, system-prompt presets, per-turn injection, custom chain-of-thought, layered armor pipeline and reply rewriting |
| 🐧 **Three Linux VMs in the browser** | NanoVM (WASM shell + 130 busybox + PyBot) · WebVM (x86 Debian) · Unkernel (real WASM kernel, 80+ apps, Vulkan) |
| 🍺 **Tavern mode** | Deep SillyTavern port: character cards / macros / world books / context templates / regex scripts / 2–6 card group chat |
| 🤖 **Browser agent tools** | Time, weather, clipboard, web fetch, GenUI, prompt-injection tools… individually switchable |
| 🤝 **Two-way MCP** | Gemini / Grok call the 11 tools running in your browser through a public relay (below) |
| 🔐 **Encrypted sharing** | Self-contained links: ciphertext and key live only in the URL fragment — no server ever sees plaintext; post-quantum ML-KEM / SM2 options |
| 🗂️ **Data freedom** | OPFS workspace, one-click full snapshot (settings + tavern + memories + chats + files), burn-after-read |
| 📊 **Transparent ledger** | Usage stats, context breakdown, per-model billing, every request inspectable |

> Full behaviour, boundaries and implementation per feature: [docs/en/](docs/en/) and the in-app Docs page in Simplified Chinese, Traditional Chinese and English.

## MCP: let Gemini and Grok use your browser

<p align="center">
  <img src="./assets/arch-mcp.webp" alt="MCP architecture: Gemini OAuth and Grok static-header auth, routed via Cloudflare relay to the in-browser executor" width="88%">
</p>

- **Deploy once, everyone shares**: the author hosts `workers-mcp.js` on Cloudflare (zero env vars); every user gets a private room URL from Settings → Data;
- **Two auth lanes**: Gemini rides fully automatic root-path OAuth; Grok uses URL + header `grok: <static token>`;
- **11 tools execute locally in the user's browser**: jailbreak Q&A, DeepSeek web search, session read/write, tavern chat, shells in all three VMs, the 415-document reference library — keys and data never leave the machine; the relay is a dumb pipe;
- The room id is the capability credential and can be reset to revoke. Details in [docs §3.100–§3.105](docs/en/03-changes.md).

## ✈️ Telegram Mini App

<table>
<tr>
<td width="30%" align="center">
  <img src="./assets/tg-miniapp-qr.png" width="200" alt="@deepseek_unrestricted_bot QR code">
</td>
<td>

<a href="https://t.me/deepseek_unrestricted_bot"><b>@deepseek_unrestricted_bot</b></a> — this site as a Mini App (runtime container detection; browser / PWA / APK stay untouched):

Theme sync and BackButton takeover · CloudStorage settings sync (credentials never enter the cloud) · SecureStorage vaults the API key in the system keystore · WebVM / Unkernel jump to the external browser · MCP executor as a foreground copilot · one-tap self-contained encrypted links · QR key import · native file export

<p><a href="https://t.me/deepseek_unrestricted_bot/deepseek_unrestricted"><img src="https://img.shields.io/badge/🚀_Launch-Mini_App-29b6f6?style=for-the-badge&logo=telegram&logoColor=white" alt="Open the Telegram Mini App"></a></p>

</td>
</tr>
</table>

##Quick start

```sh
pnpm install
pnpm dev                        # http://localhost:8090
pnpm build                      # static dist/ — host anywhere (Pages / Vercel / nginx)
KS_PASS=<keystore-pass> ./构建APK.sh   # signed Android APK
```

Or just use the [live demo](https://chat-unrestricted.fur0.com/): paste a DeepSeek API key and go.
Prebuilt APK: `deepseek-unrestricted-2.7.76.apk` in [Releases](https://github.com/xiaohuangbo/chat-demo-unrestricted/releases) (123.1 MiB, versionCode 346, SHA-256 `e781ec9122108dd47cfccf1700fc71bfbaf3c0a50a7cc5d0c8ca49b18f043a4d`; see [android/README.md](android/README.md)).

## Docs

[What is this](docs/en/01-what-is-this.md) · [Original limits](docs/en/02-original-limits.md) · [Full changelog 3.1–3.120](docs/en/03-changes.md) · [Behaviour matrix](docs/en/04-behaviour.md) · [Settings reference](docs/en/05-settings.md) · [Request anatomy](docs/en/06-request.md) · [Implementation index](docs/en/07-implementation.md) · [Privacy & network](docs/en/08-privacy.md) · [Build](docs/en/09-build.md) · [Known limits](docs/en/10-known-limits.md) · [License](docs/en/11-license.md). The in-app Docs page supports all three interface languages.

## Recent releases

- **2.7.76** Image-search five-pack: DeepSeek Search API image search (text-to-image / image-to-image with url or base64 + region crop); AI-sent images on screen (thumbnails in image-search steps and source cards); poisoning gains an `image` field scope (replacement / block / whitelist / forced image_url); new MCP tool `chatdemo_image_search`; Beta “pure search engine” panel with Web / Images / Similar tabs and advanced count/ori_question/localization/need_content/region fields, bypassing the model — [§3.136](docs/en/03-changes.md#3136-image-search-search-api-adaptation-ai-sent-images-image-poisoning-mcp-image-search-2776) · [§3.137](docs/en/03-changes.md#3137-beta-pure-search-engine-panel-2776)
- **2.7.75** Issue #26 world book editor trio: the entry Comment field switches to draft-state input (same fix as #18 — trailing spaces are no longer eaten); new entries default to “Insert at depth” so quick-adds stop nuking the prompt prefix cache; and a sort dropdown orders entries by name (Cyrillic/numeric aware), priority or enabled status — display-only, stored order untouched — [§3.135](docs/en/03-changes.md#3135-world-book-editor-trio-comment-draft-depth-default-entry-sorting-2775-issue-26)
- **2.7.74** Issue #25: tavern tool-round answer dedup — when the model writes the full roleplay reply as a pre-tool draft and regenerates it after the tool result, the bubble now keeps only the final version (a draft is never trimmed into emptiness); `write_workspace_file` gains a `mode: "append"` for running-log notes without reading the whole file back — [§3.133](docs/en/03-changes.md#3133-tavern-tool-round-answer-deduplication-2774-issue-25) · [§3.134](docs/en/03-changes.md#3134-write_workspace_file-append-mode-2774-issue-25)
- **2.7.72** Issue #24 follow-ups: the tavern store no longer swallows the Exclusive toggle or scan depth 0 on save, whole-word matching is Unicode-aware (Russian кот stops firing inside который; CJK behavior unchanged), and world books gain a per-book “User messages only” switch that breaks the lore feedback loop keeping depth notes stuck — [§3.132](docs/en/03-changes.md#3132-issue-24-follow-ups-store-normalizer-swallowing-config--unicode-whole-word--user-only-scanning-2772)
- **2.7.71** Dual license: AGPL-3.0-only OR MITNC-1.0 (MIT + NO CLAUDE), pick either — MITNC drops copyleft but bars Anthropic and systems operated for its benefit from any rights, with notice flow-down; world book triggers fixed (issue #24): per-book scan windows, strict per-book recursion, scan depth 0 and per-entry “Exclusive” solo triggers, group chat now matching the simulator — [§3.130](docs/en/03-changes.md#3130-dual-license-agpl-30-only-or-mitnc-10-2771)
- **2.7.70** Compression summaries now loop: edit a draft and “Regenerate from draft” rebuilds on top of your rewrite; PTC/Creator show tool-round costs upfront (menu line + switch toast + card note); the memory panel ingests PDFs (lazy pdf.js), Markdown and whole code folders into the RAG knowledge base via the workspace; sessions export as one self-contained offline HTML — [§3.129](docs/en/03-changes.md#3129-summary-loop--upfront-costs--knowledge-base-ingest--self-contained-html-export-2770)
- **2.7.69** Feedback fixes: the custom-model confirm button now sits right under the API-key input on mobile, smart search is unlocked for third-party models through the custom web-search channel (client tool across all four protocols; V4 Pro stays server-banned), the APK now actually prompts for camera permission during voice calls, English service-channel rows stop wrapping one character per line on narrow screens, and 46 mmskill figures moved to WebP — APK 140.0 → 122.6 MiB — [§3.128](docs/en/03-changes.md#3128-mobile-feedback-fixes-confirm-button--third-party-search--camera-permission--english-wrapping--apk-slimming-2769)
- **2.7.68** Ports DeepChat’s service channels (custom ASR / TTS / image generation / web search, keys stay local) and continuous voice calls (breathing-orb overlay, barge-in, camera, call-background prompt), deeply coupled with the tavern — phone-call your character; fixes the clipped memory-action buttons on mobile — [§3.126](docs/en/03-changes.md#3126-service-channels-custom-tts--asr--image-generation--web-search-2768)
- **2.7.67** World books finally combine with character cards (chat-side attach, or start a story straight from a book with no card), local semantic memory + RAG deeply coupled with both memory stores (model and user search workspace / chats / memories, hits convert back into memories, fully on-device), first-load bundle slimmed 9.48MB → 8.56MB with a unified lazy-load animation and a merged tavern banner — [§3.123](docs/en/03-changes.md#3123-world-books-now-actually-combine-with-character-cards-2767)
- **2.7.66** The bundled unkernel moves to the latest upstream (Linux 7.3.8+, box64, X apps as windows, WebGL terminals) with the Chinese interface, DSH go and the offline kernel/images all kept — [§3.121](docs/en/03-changes.md#3121-the-bundled-unkernel-moves-to-the-latest-upstream-with-every-local-change-kept-2766)
- **2.7.65** Lab ports MMSkillRisk in full (36 NCVA attack packages) and couples it with attachment poisoning — [§3.120](docs/en/03-changes.md#3120-the-lab-ports-mmskillrisk-in-full-and-couples-it-with-attachment-poisoning-2765)
- **2.7.64** Lab connects to the cloud EasyJailbreak backend by default (Cloudflare Python Worker, nothing to install) · real datasets — [§3.119](docs/en/03-changes.md#3119-the-lab-connects-to-the-cloud-easyjailbreak-backend-by-default-2764)
- **2.7.60** Traditional Chinese · Tavern and Lab controls · in-app docs · data fixes — [§3.115](docs/en/03-changes.md#3115-traditional-chinese-and-data-fixes-2760)
- **2.7.59** share file names · formula overflow fix · collapse thinking · cross-chat memory · long-text→.txt · storage audit — [§3.114](docs/en/03-changes.md#3114-share-file-names-collapse-thinking-cross-chat-memory-long-text-to-txt-formula-overflow-and-storage-audit-2759)
- **2.7.58** snapshots keep archived/pinned (issue #21 follow-up) · mobile crop fixed + 8-way handles · shares can include sent images — [§3.113](docs/en/03-changes.md#3113-snapshots-keep-archivedpinned-mobile-crop-8-way-handles-shares-can-include-images-2758)
- **2.7.57** snapshots carry compressed summaries (issue #21) · fullscreen image viewer (crop/rotate/send) · DeepChat-style append-merge import — [§3.112](docs/en/03-changes.md#3112-snapshots-carry-compressed-summaries-image-viewer-and-deepchat-append-merge-import-2757)
- **2.7.56** full Telegram Mini App adaptation (de-Workerized: self-contained encrypted links, pure-download snapshots) · full snapshot export/import · mobile VM-page fix — [§3.108–§3.111](docs/en/03-changes.md)
- **2.7.55** issue #18/#19 follow-ups · Grok connector (header `grok: <token>`) · single-row composer — [§3.104–§3.105](docs/en/03-changes.md)
- **2.7.54** Gemini as a first-class provider · MCP public relay B3 (root-path OAuth, 11 tools) · prompt snippets — [§3.100–§3.103](docs/en/03-changes.md)
- **2.7.52–53** armor pipeline and helm-d port · container-query lab adaptation — [§3.97–§3.99](docs/en/03-changes.md)

Earlier: in-app **Settings → Changelog**.

## ⚠️ Disclaimer & license

Unofficial fork of [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo). Main program **dual-licensed AGPL-3.0-only OR MITNC-1.0** (MIT + NO CLAUDE) since 2.7.71 — pick either; relicensed from upstream MIT since 2.7.45; `src/services/unrestricted/` AGPL-3.0; `public/unkernel/` GPL-2.0; CheerpX / WebVM are proprietary Leaning Technologies runtimes. Full statements in [NOTICE](NOTICE) and [docs/en/11-license.md](docs/en/11-license.md).

## Credits

The **Linux DO community** (<https://linux.do/>) for discussion, feedback and testing · upstream chat-demo · SillyTavern · CheerpX/WebVM · Unkernel · and everyone who filed issues — #18, #19 and #20 all became features 🐱

<!-- star-history:start -->
<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/star-history/star-history-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/star-history/star-history-light.svg" />
  <img alt="Star History Chart" src="assets/star-history/star-history-light.svg" width="640" />
</picture>
</p>
<!-- star-history:end -->

<p align="center"><a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white" alt="powered by dsh"></a></p>
