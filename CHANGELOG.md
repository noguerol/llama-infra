# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **A strict engine's context-overflow 400 is recognised in basalt's wording too.** `parseContextOverflow()` only understood vLLM/SGLang phrasing (`your prompt contains at least N input tokens`), so a `request exceeds the context window: prompt (231858 tokens) + max tokens (30541) exceeds the context (262144)` refusal was surfaced to the user instead of being retried: the prompt count sits in parentheses and the window is given as `exceeds the context (N)`. Both shapes are parsed now (basalt never truncates, so its count is exact and not treated as a lower bound), and an end-to-end case with a fake server answering that body pins the retry: prompt 231858 + `max_tokens` 30541 becomes `max_tokens` 26190 and the turn completes. Covered by `test/context-overflow.test.ts`.
- **The clamp's safety reserve clears the worst measured estimator bias (10% → 12%).** A second real turn counted 231858 prompt tokens where `estimatePromptTokens()` said 210548 (+10.1%): tab-separated tool output tokenizes at ~2.2 chars/token, so the old 10% reserve was consumed whole and the request missed the window by 255 tokens. `PROMPT_SAFETY_RATIO` is now `0.12` (the request asks for 26190 instead of 30541 in that same turn). When the estimated prompt plus the reserve no longer fits at all, the clamp returns the 1-token floor and leaves recovery to pi's length-stop handling or to the overflow retry, instead of pretending a `max_tokens` fits. Covered by `test/request-clamp.test.ts`.

### Added

- **`settings.showFooter` (default `true`) — hide all llama-infra footer output and skip its footer-only work.** Set it to `false` from `/llama-infra config` → **⚙️ Discovery settings** → **Footer line** or in `llama-infra.json`. It suppresses the status badge, ⚡/🔥 speed line, 💰 cost line, ☕ warmup indicator and testing marks, clears any existing ones immediately, and skips the speed tracker and server `/metrics` polling (the per-token speed computation no longer runs). Long-lived accounting continues: energy cost is still computed and injected into `usage.cost.total`, and prompt warmup still pre-caches the system prompt. Covered by `test/footer-status.test.ts`.
- **Open-WebUI server support.** Probes `/v1/models` and falls back to `/api/v1/models` only when `/v1` yields no JSON model list (rejecting SPA HTML and never masking an original `503`/error with a failed fallback), identifies Open-WebUI from its `info` metadata card and `/api/config` (also consulted for plain `/v1/models` lists that carry no other engine identity), maps `info.meta.capabilities.vision` to text/image input, and skips `/props`, `/slots`, LM Studio catalog, warmup and `/metrics` for the kind. The scan signature includes `baseUrl`, so switching API families triggers re-registration. Context for Open-WebUI models resolves as `modelOptions[id].contextWindow` (the menu saves the registered id, which registration checks first; raw-id keys still work) → list `num_ctx` → opt-in per-model detail probe (`probeOpenWebUIContext`, default off, N+1 crawl) → `servers[].contextWindow` → 32,768; these overrides are scoped to Open-WebUI and do not touch other providers, and server-reported `max_tokens` is clamped to the resolved context. `basePath` adds an optional mount prefix for sub-path deployments. Configured under the server menu (context probe, context fallback, per-model context) and covered by `test/openwebui.test.ts`.
- **`settings.contextMarginRatio` (default `0`, off) — a context margin for pi's own compaction threshold.** pi estimates the messages appended after the last response at `chars/4`; a 24794-char tab-separated tool result was counted as 6199 tokens when the engine tokenized it as 11545 (2.15 chars/token), so pi believed 225442 of a 262144 window were in use (below its 229376 compaction threshold) while the next request really carried 230788 prompt tokens — the turn died on a 400 and the session never compacted. A non-zero ratio shaves the window advertised to pi (`advertisedContextWindow()` in `src/runtime.ts`: 4% of 262144 = 10486 tokens, never less than 1024 when enabled, capped at half the window), which moves pi's threshold earlier by exactly the amount of that mis-estimate; the output cap is bounded by the advertised window. `0` keeps the engine's number verbatim, so nothing changes until it is set. Covered by `test/context-margin.test.ts`.

## [1.10.0] - 2026-12-26

### Added

- **IPv6-only hosts and IPv6 literals are reachable again.** Both HTTP clients (discovery in `src/scan.ts` and the prompt warmup) pinned the DNS family to `4`, so a host with only an AAAA record — an IPv6-addressed tailnet, an IPv6-only container — failed with `getaddrinfo ENOTFOUND`, and an IPv6 literal in `host` produced an invalid URL (`http://fd00::1:8080/v1`). Requests are now dual-stack (`family: 0`, which also falls back between stacks) and `serverBaseUrl()` brackets IPv6 literals (`http://[fd00::1]:8080/v1`), with the reverse `http.request` strips ([#4](https://github.com/noguerol/llama-infra/issues/4)). Reported by @khumarahn; covered by `test/transport.test.ts`, which binds a real server to `::1` and scans it end to end. The deployment shape that surfaced it — a model on an AAAA-only machine whose `/props` answers with an error body, seen by the local scan but missing from pi's `/model` list — is pinned by a new case in `test/registration.test.ts`: scan plus registration over `::1`, context from `context_length`, vision from `architecture.input_modalities`.
- **Self-signed TLS opt-in per server (`tlsInsecure`).** Following [#2](https://github.com/noguerol/llama-infra/issues/2), an HTTPS server is verified normally; a local reverse proxy with a private CA can accept its certificate per server (`"tlsInsecure": true`, offered as 🛡️ in the server menu and in the add-server flow, only for `protocol: "https"`). Verification stays on everywhere else, and the option is dropped when the server goes back to HTTP. Covered by `test/transport.test.ts` against a live self-signed `node:https` server.
- **`priority` + `autoSelectModel`: the session starts on a server that is actually up.** Issue [#1](https://github.com/noguerol/llama-infra/issues/1): pi restores its configured default model, which may name a machine that is down, and nothing pointed at the online alternative. Each server now has a `priority` (lower wins, absent = `100`, `0` flags "the default", ties keep the config order) and `settings.autoSelectModel` (default on) switches the session at startup when the current **llama-infra** model is offline, using the same `pi.setModel()` path as `/llama-infra use` and announcing why. Models from other providers are never touched, an online selection is respected, and with nothing online nothing happens. Pure policy in `choosePreferredModel()` / `preferredModelOverride()`; covered by `test/preferred-model.test.ts` and an end-to-end case in `test/activate.test.ts`.
- **basalt server support** ([jesdga95/basalt](https://github.com/jesdga95/basalt)): a Blackwell inference engine speaking the OpenAI and Anthropic APIs, detected by `owned_by: "basalt"` on `GET /v1/models` or `build_info: "basalt <version>"` (and the `basalt` block) in `/props`, and registered as a new `basalt` kind. Every model row carries a `status`, so the endpoint is scanned in router mode: the context window comes from `meta.n_ctx` / `context_length` per model (no `/health` probe, no 32,768 fallback), vision from `architecture.input_modalities` (`"image"`), and the KV type from the row's `basalt.kv` card (basalt's `/props` has no `cache_type_k`/`cache_type_v`), surfaced as the 🧠 KV badge; the LM Studio catalog probes are skipped. basalt accepts llama.cpp's `thinking_budget_tokens` (beside its own `reasoning_budget_tokens`) and turns thinking off from `chat_template_kwargs.enable_thinking: false`, `reasoning_effort: "none"` or `reasoning_budget: 0`, so its models register with the `qwen-chat-template` thinking format and `thinking_budget_tokens` like llama.cpp/gufo (`modelOptions[id].thinkingBudgetField` still overrides). Metrics: basalt names every Prometheus series `basalt_*`, so the namespace is stripped for `prompt_tokens_total`, `generation_tokens_total`, `requests_running`, `decode_tokens_per_second` / `prefill_tokens_per_second` and `draft_tokens_(accepted_)total` → 🎯 spec-accept; `prefix_cache_hit_tokens_total` / `prefix_cache_query_tokens_total` → ♻️ hit rate, and the JSON `/metrics` totals (`totals.prompt`, `totals.written`, `live.slots.active`, `live.tok_s`) are recognized as a fallback. The drafter (MTP / DSpark / DFlash) is not published over HTTP, so it stays a `modelOptions[id].drafter` override. Covered by `test/basalt.test.ts`.
- **gufo server support** ([gufo-org](https://github.com/gufo-org), a llama.cpp fork): detected by `owned_by: "gufo"` in `GET /v1/models` and registered as a new `gufo` kind. The context window comes from `context_length` (gufo's `/props` is a placeholder: **400** without `?model=`, `{template:"",model_info:{}}` with it), vision from `architecture.input_modalities`, and the speed footer reads gufo's `llamacpp:`-namespace metrics. gufo keeps llama.cpp's thinking contract, so models register with the `qwen-chat-template` thinking format and `thinking_budget_tokens`; `chat_template_kwargs.enable_thinking:false`, `reasoning_effort:"none"` and `thinking:{type:"disabled"}` were all verified to stop reasoning on a live endpoint (per-token budgets are accepted but not enforced by that build). The LM Studio catalog probes are skipped for gufo, and GGUF KV-cache badges stay hidden because gufo cannot report them. gufo publishes no max output length, so `maxTokens` remains the client cap (`min(context_length, settings.maxOutputTokens)`) and any future `max_tokens` on `/v1/models` wins automatically. Speculative decoding is read from `GET /slots` (`speculative: true` → the 🚀 drafter badge), because that is the only route that reports it: the `/props` placeholder cannot express it, gufo's `--speculative mtp --mtp-model` flags are unknown to the llama.cpp arg parser, and a containerized gufo is invisible to the local process scan. Prompt warmup stays enabled: gufo honours `cache_prompt` (`usage.prompt_tokens_details.cached_tokens` 62 on a repeat request vs 0 when disabled or omitted). Every gufo claim here is behavioural rather than status-code based, since gufo answers 200 to unknown request fields — including that per-token thinking budgets are ignored in both `thinking_budget_tokens` and gufo's own `reasoning_budget_tokens` spelling, so the budget field is kept for forward-compatibility only. `🎯` spec-accept renders from `llamacpp:spec_decode_*` (70.8% observed); `♻️` does not, because gufo exports no `prefix_cache_hits/queries_total`. Covered by `test/gufo.test.ts`.

- **`/llama-infra use <model>` — activate a discovered model from the command.** Discovery only ever registered models; switching was left entirely to pi's `/model` picker, so after starting a different model the session stayed on the previous id until you found it by hand. `use` resolves a fragment of the registered id, the display name or the raw served id (case- and separator-insensitive), rescans first when nothing matches, and activates through `pi.setModel()` with the model taken from `ctx.modelRegistry` — the same path `/model` uses, so the footer, the picker and the session log agree. Argument completion offers discovered ids as you type. Nothing is guessed: an ambiguous fragment lists its candidates and asks, an unknown one lists the closest ids.
- **The session follows a model swap.** If the model in use disappears from a server during a discovery pass and exactly one model replaced it on that endpoint, llama-infra switches the session onto the replacement and announces it (`🦙 using <id> → served as <raw id>`); with several candidates it names the endpoint and tells you to run `/llama-infra use`, and it never touches a selection belonging to another provider. Previously pi kept the vanished id, `shared.serverModelIds` no longer mapped it, and every request died with the server's own `404 model_not_found` naming an id you never typed.
- **`settings.rescanIntervalMs` (default `30000`, `0` = off)** — a background re-scan of every enabled endpoint. The poller only watches endpoints that are loading or failing, so swapping a model on a server that never went down was invisible until a manual scan or a new session; the served id is what changes, not the endpoint state. Discovery is idempotent (one cheap `GET /v1/models` per tick, nothing re-registered unless the signature changed), and the tick is skipped while the poll loop is busy. Configurable from `/llama-infra config` → ⚙️ Settings → **Background rescan**.
- **`/llama-infra list` marks the model this session is talking to** (`← in use`), so a swap that changed the server but not the selection is visible instead of implicit.
- Covered by `test/activate.test.ts` (a fake gufo endpoint plus a stubbed `ExtensionAPI`: discovery → swap → adoption, `use` activation, stale-id reporting, background rescan) and `test/model-switch.test.ts` (resolution, ambiguity, endpoint-scoped candidates). `test/naming.test.ts` pins the name-cleaning rules.

### Changed

- **An id this extension issued is never sent to a server it cannot map.** `before_provider_request` now recovers the raw served id when only the registered spelling changed on the same `host:port`, and otherwise reports `"<id>" is not served on <host:port> — /llama-infra use <model>` (once per id) instead of forwarding the decorated id and letting the server answer `model_not_found`. Ids are never rewritten across hosts and never by name similarity: an ambiguous guess about which model a request meant is worse than an explicit failure. Ids with no `(host:port)` tag are left exactly as pi sent them, so other providers are never touched.
- **Model flavor words are kept in registered names.** `cleanModelName()` stripped `-Uncensored`, `-Instruct`, `-Alpaca`, `-Chat`, `-Turbo`, `-Base`, `-MoE` and `-UD` as packaging suffixes, so `orcarouter/Example-Uncensored` registered as `Example` — indistinguishable from the base model it was tuned from, both in `/model` and as a `modelOptions` key. Only quantization tags (`-Q4_K_M`, `-F16`, …), file suffixes (`.gguf`, bare `-GGUF`) and version suffixes are stripped now. **Note:** if you pinned a `modelOptions` key to a display name that has now gained its flavor word, re-key it to the raw served id (`/v1/models` → `id`), which is stable and always resolves.
- **Artwork is generated, and carries only the current name and generic labels.** `docs/banner.jpeg` and `docs/preview.jpeg` still said `pi-llamacpp-infra` and labelled a model icon with a specific model family, and being binaries they could not be reviewed or audited by the private-data guard. Both are now produced by `docs/generate-artwork.py` (Pillow, offline, deterministic, system fonts) in the same dark/neon style, with the current `llama-infra` name and generic `model-a.gguf` / `model-b.gguf` / `model-c.gguf` labels; `preview.jpeg` keeps the banner's aspect ratio so the npm card has no empty band. The diagram copy now lives in the diff, so a future change is reviewable and the guard's blind spot shrinks to "whatever the generator prints".
- `speed.ts` rewritten around per-request state (`requestStart`, `firstTokenAt`, `deltaChars`, live `usage.output`) instead of an arrival-sample window; `⚡` shows a smoothed t/s or a TTFT, `🔥` shows the whole-request average. Measurements (and the learned chars→tokens ratio) are now reset when the active model changes instead of being inherited by the next model.

### Fixed

- **Compaction failed with a context-overflow 400: `Compaction failed: Turn prefix summarization failed: … requested 215045 output tokens and your prompt contains at least 47100 input tokens … please reduce …`.** Two independent mistakes on the summarization path, both client-side (the server still announced its 262144-token window):
  - *The checkpoint was allowed to grow into the whole window.* `clampMaxTokensToFit` sized a summarization request to `contextWindow − estimate − reserve` with no ceiling, so pi's request for a ~42800-token transcript became **215045** output tokens, leaving 47100 for a prompt the estimator had under-counted — one token more and the request is rejected. `summarizationOutputCeiling()` now bounds a checkpoint at `max(generation policy, estimated transcript)`: a summary is a distillation of the transcript it summarizes, so asking for more output tokens than the transcript itself is never useful. The 2026-11 incident shape now asks for ~42817 instead of 215045 and keeps half the window unused; normal turns and the generation-policy cap are unchanged.
  - *The overflow retry treated a lower bound as an exact count.* vLLM reports `your prompt contains at least N input tokens`, but `overflowRetryMaxTokens()` fitted the retry to `contextWindow − N − 4096` as if the prompt were exactly N tokens, so a retry could overflow again and the single attempt was already spent. The report now carries `lowerBound`, and a lower-bound retry keeps `OVERFLOW_LOWER_BOUND_SHARE` (25%) of the remaining room free; retries are a bounded loop (`OVERFLOW_MAX_RETRIES`, 2) where every attempt re-reads the fresh report and grows its flat reserve, so the request converges on a size that fits. A prompt that already exceeds the window by itself is no longer retried (asking for less output cannot fix it — the error surfaces immediately instead of spending a request with `max_tokens=1`).
- **Compaction could never finish on a local model: `Summarization failed: generation hit the token cap and the summary is incomplete`.** pi sizes a compaction checkpoint with `model.maxTokens`, and for a server that does not announce its own limit that is llama-infra's generation policy (`min(contextWindow, settings.maxOutputTokens)`, 32768). pi's cumulative summary grows on every compaction (it preserves all previous information), so once it needed more than 32768 output tokens the response stopped on `length`, pi rejected the partial checkpoint and the session was stuck. Measured on a real session with a 98304-token window: summaries of 12510 → 22044 → 29800 → 31557 → 32396 output tokens, then the failure. `clampMaxTokensToFit` now recognises pi's summarization request (its own summarization system prompt, no tools) and sizes `max_tokens` to the room the window actually has — `contextWindow − estimate − reserve`, which can be **above** the configured cap (59630 in that turn) — instead of truncating at the generation policy. Normal turns keep the policy ceiling untouched, and the summarization request is still clamped down when the transcript plus the reserve no longer fit, so the strict-engine 400 protection is unchanged.
- **The request clamp's flat 4096-token reserve was consumed whole by the estimator's own bias, so the turn still ended at `prompt + max_tokens = context + 1`.** Reported against a 98304-token vLLM model: the clamp lowered `max_tokens` to 22987 from a 71221-token estimate, the server counted 75318 prompt tokens (+5.8% — the estimate is a `chars/N` heuristic, not a tokenizer), and 75318 + 22987 = 98305 was rejected with `you requested 22987 output tokens and your prompt contains at least 75318 input tokens, for a total of at least 98305`. The reserve is now `max(REQUEST_SAFETY_TOKENS, 10% of the estimate)` (`requestReserveTokens()` in `src/runtime.ts`), so the headroom grows with the prompt that is being mis-measured instead of being a fixed budget one long tool-heavy prompt can eat whole; on the reported turn the clamp now sends ~19960 and the real token count fits with ~3000 tokens to spare. The `4096` retry reserve after a server-reported overflow is unchanged (that count is exact).
- **HTTP 400 context overflow on strict engines (vLLM/SGLang) right at the window ceiling.** A tool-heavy turn could send `max_tokens=32768` with a 167233-token prompt against a 200000-token model: the server rejected it with `your prompt contains at least 167233 input tokens, for a total of at least 200001 tokens` and the turn was lost. The tools-aware clamp uses a heuristic estimate (`chars/3.5` text, `chars/3` tool JSON), and no heuristic is tokenizer-exact for web-search/tool JSON — the estimate said the request fit while the real prompt was 1 token over. The provider stream now parses the prompt size out of the server's overflow body (vLLM `input tokens` / `parameter=input_tokens`, SGLang `prompt is too long`, `max_model_len`, thousands separators), and retries **once** with `max_tokens = contextWindow - reported prompt - 4096`, which fits by construction. The retry only fires when it actually shrinks `max_tokens`; unrelated 400s (budget field, bad tools, auth) are still surfaced untouched. The estimator also uses more conservative divisors to make the pre-emptive clamp fire earlier.
- **Speed footer reported impossible numbers** (e.g. `⚡ 97964 t/s`, `🔥 67.3 t/s`) that did not match trimegisto's `↑prefill ↓decode` telemetry for the same agents. Two independent bugs:
  - *Prefill* divided the full `prompt_tokens` by a tiny time-to-first-token, so a **prefix-cache hit** exploded the rate: an 80k-token prompt answered in 0.56 s was reported as `142489 t/s` (measured: 142489 vs a real 9029 t/s for the uncached call). It now uses the *uncached* prompt tokens (`usage.input + usage.cacheWrite`) and only reports a throughput when the sample is dominated by prompt processing (TTFT ≥ 1 s and ≥ 500 tokens, the same thresholds as trimegisto); otherwise the footer shows the TTFT itself (`⚡ 561ms`). Trusted samples are EMA-smoothed (α = 0.35).
  - *Generation* counted stream **chunks** as tokens and took a 1.5 s moving window over their arrival times. It now counts generated tokens over the whole request (`usage.output ÷ time since first token`), estimates live samples from streamed characters with a tokens-per-character ratio learned from real usage, requires a ≥ 400 ms span, and smooths with the same EMA.

### Tests

- `test/transport.test.ts` — new: IPv6 URL bracketing and `http.request` hostname handling, dual-stack family, port defaults per scheme, a live `::1` endpoint discovered end to end, and a self-signed `https` endpoint accepted with `tlsInsecure` / rejected without it.
- `test/preferred-model.test.ts` — new: `priority` ordering (offline, disabled and model-less endpoints skipped, ties by config order) and every `preferredModelOverride()` rule, including "never touch another provider".
- `test/context-overflow.test.ts` — extended for the lower-bound recovery: the report flags vLLM's "at least" wording (and not an exact SGLang count), a lower-bound retry keeps a share of the room free, a second retry shrinks further, the retry budget is finite, a prompt already over the window is never retried, and a new end-to-end case reproduces the compaction incident (window 262144, reports "at least 47100" then "at least 60000") where the turn now completes after two retries with strictly decreasing `max_tokens` instead of surfacing the 400.
- `test/request-clamp.test.ts` — new checkpoint-ceiling cases: the 2026-11 incident shape (262144-token window, ~42800-token transcript) never asks for more output than the transcript estimate, keeps most of the window free and is idempotent on a second pass; a short transcript keeps the generation policy cap; `summarizationOutputCeiling` never drops below the policy and tolerates invalid input.
- `test/context-overflow.test.ts` — new: parses the real vLLM body (200000 ctx, 167233 prompt), computes the retry cap and asserts `reported prompt + cap + safety <= ctx`, covers SGLang phrasing/thousands separators/fallback window, verifies unrelated 400s and body-less errors are never retried, and checks the `composeOnPayload` hard ceiling applies even when the estimate says the request fits.
- `test/no-private-data.test.ts` — new guard for this public repo, wired into CI (`.github/workflows/guard.yml`, runs on every push to `main` and before publishing): fails when a tracked file carries an absolute home path, a Tailscale hostname, an API-key literal, a personal e-mail address, or any name listed in the optional **git-ignored** `sanitize-denylist.local.json` (the developer's own hostnames/model names, which therefore never enter the tree). Verified by probe: appending a private hostname, a private model name and an absolute home path to `README.md` fails the guard with all three reasons.
- `test/request-clamp.test.ts` — new summarization cases: `isSummarizationPayload` detects pi's checkpoint request (and not a normal turn, not a tool-carrying request, not a user message that merely mentions summarization), the checkpoint gets more room than the generation cap while still satisfying `est + next + reserve <= ctx`, an already-fitting checkpoint is left untouched, and an oversized transcript is still clamped down.
- `test/request-clamp.test.ts` — updated for the conservative divisors (`chars/3.5` text, `chars/3` tools) and the hard-ceiling path, and extended with the proportional reserve: the reported 98304/75318/22987 turn is reproduced and must now fit, plus a sweep asserting that a tokenizer counting 6% more than the estimate still fits across window sizes.
- `test/speed.test.ts` — new cases for the cache-hit prefill (80k tokens in 500 ms → `⚡ 500ms`, never a six-figure rate), a real prefill sample (18k tokens in 2 s → 9000 t/s), cache-write accounting (only uncached tokens count), the whole-request decode average, chunk→token calibration and tool-call fragments.
- Verified end-to-end against a live OpenAI-compatible engine: cold 80k prompt → `⚡ 9047 t/s` (independently measured 9029 t/s); the same prompt again (prefix cache) → `⚡ 560ms`; decode `🔥 157 t/s` matching the measured 157 t/s.
## [1.8.2] - 2026-10-30

### Added

- **Self-healing for servers that reject the thinking-budget field.** Strict engines (e.g. a vLLM fork served by a custom *native worker*) answer HTTP 400 `not supported by the … native worker: thinking_token_budget` instead of ignoring the field. The provider stream now detects that error — pi-ai emits `start` before it, so the stream is buffered until the error or the first real content event — or a body-less `400 status code` while a budget field was actually sent, retries the request **once** without any budget field, and — only when the retry succeeds — persists `modelOptions[id].thinkingBudgetField: false` so neither the running session nor later scans send it again. Unrelated 4xx errors (context overflow, bad tools) are surfaced untouched and never persisted; dropping the field on such a retry is harmless because a 400 generates nothing.
- **Manual opt-out: `modelOptions[id].thinkingBudgetField: false`** (also `none` / `off` / `disabled` typed in **🧠 Thinking budgets → 🔤 Budget field**). The model is registered with `compat.thinkingTokenBudgetField: false` + `supportsThinkingTokenBudget: false`, so pi never sends a level budget, llama-infra stops renaming `thinking_budget_tokens` into the engine field, and the `before_provider_request` hook strips any leftover budget field from foreign clients.

### Changed

- `CompatProfile` accepts `thinkingTokenBudgetField: string | false` and the new `supportsThinkingTokenBudget: boolean` alias; `ModelOptions.thinkingBudgetField` is `string | false`.
- `makeCompat()`, `resolveThinkingBudgetField()` and the persisted-config loader understand the opt-out (`false`, `none`, `off`, `disabled`, `-`), and blank values still mean “auto per engine”.
- `modelOptionsKeyFor()` extracted from `modelOptionsFor()` so the self-healing opt-out is written to the key that already matches the model (raw id, compact id, display id or legacy `host:port/<id>`).

### Tests

- `test/thinking-heal.test.ts` — end-to-end against a local HTTP server: the 400 is healed by one retry, the answer streams, the opt-out reaches the model `compat`, the config file and the next turn (single request, no field); an unrelated 400 still surfaces and persists nothing.
- `test/vllm-thinking.test.ts` — opt-out parsing/resolution, `makeCompat(kind, false)`, registration, payload stripping and config persistence.

## [1.8.1] - 2026-10-14

### Changed

- Removed a hardcoded wrapper process name from the vLLM/OpenAI-compatible engine detection heuristic. Renamed launchers are still detected by their flag surface (`--served-model-name` together with `--max-model-len`, `--tensor-parallel-size`, `--gpu-memory-utilization`, `--kv-cache-dtype`, `--limit-mm-per-prompt` or `--language-model-only`).
- Cleaned setup-specific names out of the tests and documentation examples (neutral placeholders only).

No behavior change.

## [1.8.0] - 2026-10-14

### Added

- **halogen vision detection** — the extension already read `GET /health` for the context window; it now also reads `vision.enabled`, so a halogen model that serves images registers as image-capable (👁️ badge, `input: ["text", "image"]`) with no `modelOptions[id].vision` override.
- **Thinking on/off on llama.cpp-family servers (halogen included)** — `makeCompat()` now exposes `thinkingFormat: "qwen-chat-template"`, so pi sends `chat_template_kwargs: { enable_thinking, preserve_thinking }`. This is what lets halogen's default `reasoning_effort="xhigh"` be turned **off** at the `off` level (answers were otherwise all reasoning with empty content); thinking levels still send the per-level `thinking_budget_tokens`.

### Changed

- `fetchEngineHealth()` extracted from the halogen `/health` probe and now returns `{ context, vision }`; `applyHalogenHealth()` grafts the context (sticky per `host:port`) and returns the health so the vision flag reaches `buildModelMetadata()`.
- `CompatProfile` gained the `thinkingFormat` field (currently `qwen-chat-template`).

### Tests

- `test/halogen.test.ts` — `/health` parsing, sticky context, vision in metadata (and manual override), the new compat thinking format, and end-to-end halogen registration.

## [1.7.0] - 2026-09-30

### Added

- Per-model `modelOptions[id].thinkingBudgetField` to override the top-level request field that carries the thinking budget, plus a **🔤 Budget field** entry in the `🧠 Thinking budgets` config menu. Use it to force vLLM's `thinking_token_budget` on a server whose kind cannot be detected (renamed wrapper, remote SGLang/TGI).

### Fixed

- vLLM **silently ignored** llama.cpp's `thinking_budget_tokens` (the name pi puts on the payload by default), so changing the thinking level looked like a no-op. llama-infra now renames that field to the engine's field (`thinking_token_budget` on vLLM) inside the `before_provider_request` hook, and `makeCompat()` exposes the right `thinkingTokenBudgetField` per server kind — including the per-model override — so pi sends the correct field directly.
- `test/vllm.test.ts` tag regression: the fixture mixed a server host of `other-host:9000` with a model id embedding `gpu-host:8000`, so the double-tag assertions could never pass; the fixture now matches the implementation.

### Tests

- `test/vllm-thinking.test.ts`

## [1.6.3] - 2026-09-29

### Fixed

- The footer speed reading (⚡ prefill / 🔥 generation) no longer flickers — llama-infra keeps the last measured rates on the status line between requests and turns instead of resetting them and blinking through `⚡…`/`🔥…` placeholders and the idle `⏸`; the placeholders only appear before the first measurement.

### Tests

- `test/speed-footer.test.ts`

## [1.6.2] - 2026-09-29

### Fixed

- The tools-aware `max_tokens` clamp now runs on the final request body via the provider's `options.onPayload` (which includes tool schemas), not only the `before_provider_request` hook, so tool-heavy requests to strict engines (vLLM/SGLang) no longer overflow the context window (`prompt + max_tokens = max_model_len + 1`); tool-schema JSON is estimated at ~3.5 chars/token; this also covers nested `ctx.modelRegistry.streamSimple()` calls.

### Tests

- `test/request-clamp.test.ts`

## [1.6.1] - 2026-09-29

### Fixed

- pi's `estimateContextTokens()` ignores tool schemas, so tool-heavy requests could exceed the served context and strict engines (vLLM/SGLang) returned HTTP 400 right after compaction; llama-infra now recomputes `max_tokens` in a `before_provider_request` hook from a full-payload estimate (messages + tool schemas, images at a flat cost, base64 skipped) with a 4096-token reserve, lowering the requested output only when needed and never raising it above `modelOptions[id].maxTokens`.

### Tests

- `test/request-clamp.test.ts`

## [1.6.0] - 2026-09-28

### Added

- Per-model output cap via `modelOptions[id].maxTokens`. The per-model cap wins over the server-reported `max_tokens` and over `settings.maxOutputTokens`, and is clamped to the model's `contextWindow`.
- 📏 **Output caps** config menu to view and edit per-model output caps from the native config UI.

### Fixed

- vLLM vision detection now treats local engine args as ground truth: `--language-model-only` and `--limit-mm-per-prompt {"image":N}` are honored.
- OpenAI-compatible wrappers not named `vllm` are now recognized via `looksLikeOpenAiEngine`, so image-capable vLLM models register with `input: ["text", "image"]`.

### Tests

- `test/maxtokens.test.ts`
- `test/outputcaps.test.ts`
- `test/vllm-vision.test.ts`

[1.7.0]: https://github.com/noguerol/llama-infra/compare/v1.6.3...v1.7.0
[1.6.3]: https://github.com/noguerol/llama-infra/compare/v1.6.2...v1.6.3
[1.6.2]: https://github.com/noguerol/llama-infra/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/noguerol/llama-infra/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/noguerol/llama-infra/compare/v1.5.4...v1.6.0
