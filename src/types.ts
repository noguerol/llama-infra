// Shared type definitions for llama-infra (type-only; erased at runtime).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Currency = "usd" | "eur" | "gbp" | "cny";

/**
 * Energy-cost profile for one machine: power draw during inference (kW) and
 * electricity tariff (per kWh, in the configured currency). Cost of a request
 * = (ms / 3_600_000) × kW × ratePerKwh. `host`/`pattern` refine matching when
 * needed (they are optional; the serverId association is the primary key).
 */
export interface CostProfile {
	label?: string;
	/** Power draw during inference, in kilowatts. 0/absent = estimation off. */
	kW: number;
	/** Electricity tariff per kWh (in the configured currency). */
	ratePerKwh: number;
	host?: string;
	pattern?: string;
}

/** One machine that may serve llama.cpp-family models on one or more ports. */
export interface ServerConfig {
	id: string;
	host: string;
	label?: string;
	ports: number[];
	enabled: boolean;
	probeDs4?: boolean;
	apiKey?: string;
	/** URL scheme used to probe and request this machine (default: "http").
	 *  "https" for servers proxied behind TLS (e.g. Tailscale serve, Caddy). */
	protocol?: "http" | "https";
	/** Optional mount prefix before the server's native API root (e.g. "/openwebui"
	 *  for an Open-WebUI sub-path deployment). Not the API version segment:
	 *  generic engines use /v1, Open-WebUI uses its discovered /api/v1 or /v1. */
	basePath?: string;
	/** Open-WebUI only: opt-in N+1 detail crawl for `params.num_ctx` on models
	 *  whose list payload carries no context. Default: false. */
	probeOpenWebUIContext?: boolean;
	/** Open-WebUI only: fallback context window for models that report none
	 *  (e.g. no `num_ctx` configured). Absent = built-in 32,768. */
	contextWindow?: number;
	/** Accept an unverifiable TLS certificate (self-signed / private CA). Only
	 *  applies with `protocol: "https"`; keep it off for hosts you do not own. */
	tlsInsecure?: boolean;
	/** Preference order among the servers that are online, lower first
	 *  (`0` = the default). Absent = `DEFAULT_SERVER_PRIORITY`; equal values
	 *  keep the order of the configuration file. Used to pick the model pi
	 *  starts on when the current one is not reachable. */
	priority?: number;
	/** Energy-cost profile for this machine (kW + tariff). */
	costProfile?: CostProfile;
}

/** Thinking budget (tokens) per pi thinking level, llama.cpp-style. */
export interface ThinkingBudgets {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
}

/** Per-model options keyed by the registered model id. */
export interface ModelOptions {
	thinkingBudgets?: ThinkingBudgets;
	/** Override the top-level request field that carries the thinking budget for
	 *  THIS model (e.g. `"thinking_token_budget"` on vLLM when the server kind is
	 *  not detected). Wins over the per-kind default; see core.thinkingBudgetField.
	 *  Set it to `false` to send **no** budget field at all: some engines (strict
	 *  Python workers, vLLM forks with a custom native worker) answer HTTP 400
	 *  "not supported …": the field must then never be sent. llama-infra also
	 *  sets this to `false` on its own when a server rejects the field. */
	thinkingBudgetField?: string | false;
	/** Manual override to force vision detection (vLLM does not publish modalities in /v1/models). */
	vision?: boolean;
	/** Informative drafter/spec-decode label (vLLM does not publish it). */
	drafter?: string;
	/** Per-model output cap; wins over the server-reported max_tokens and over settings.maxOutputTokens; clamped to the model contextWindow. */
	maxTokens?: number;
	/** Open-WebUI only: manual context-window override (tokens). Wins over
	 *  server-reported `num_ctx`, the server fallback and 32,768. */
	contextWindow?: number;
}

export interface SettingsConfig {
	discoveryTimeoutMs: number;
	/**
	 * Background re-scan of every enabled endpoint (0 = off). Needed because a model
	 * swapped on a server that stayed up changes nothing the poller watches: without
	 * it, discovery only runs at boot, on session_start and on an explicit scan.
	 */
	rescanIntervalMs: number;
	pollIntervalMs: number;
	pollMaxMs: number;
	startupGraceMs: number;
	maxOutputTokens: number;
	requestTimeoutMs: number;
	knownGoodFailLimit: number;
	detectVision: boolean;
	prefixModelIds: boolean;
	warmup: boolean;
	metricsEnabled: boolean;
	metricsPollMs: number;
	includeUnloadedRouterModels: boolean;
	showBadgesInNames: boolean;
	/** Whether llama-infra writes anything to pi's footer status line (model-count
	 *  badge, speed metrics, energy cost, warmup indicator, testing status).
	 *  When false all footer output is suppressed and footer-only work (speed
	 *  tracker and /metrics polling) is skipped; long-lived accounting such as
	 *  usage.cost/energy and prompt warmup still runs. Default: true. */
	showFooter: boolean;
	/** Display currency for energy costs (default: eur). */
	currency: Currency;
	/** Whether the footer shows accumulated energy cost (default: true). */
	costTracking: boolean;
	/** At session start, switch to a reachable model when the active one is a
	 *  llama-infra model whose server is offline (default: true). The target is
	 *  the highest-priority online server (see `ServerConfig.priority`); models
	 *  from other providers are never touched. */
	autoSelectModel: boolean;
	/** Share of the context window shaved off before advertising it to pi
	 *  (default: 0 = the engine's number verbatim). pi accounts for the trailing
	 *  messages with `chars/4`, so it can believe a session fits while the real
	 *  prompt is already over the window; advertising `ctx * (1 - ratio)` moves
	 *  pi's compaction threshold earlier and absorbs that error. 0.04 is a
	 *  reasonable value (10.5k tokens on a 262144 window). Capped at 0.5 and at
	 *  least 1024 tokens when non-zero (see `advertisedContextWindow()`). */
	contextMarginRatio: number;
}

export interface InfraConfig {
	servers: ServerConfig[];
	settings: SettingsConfig;
	modelOptions: Record<string, ModelOptions>;
}

export interface LlamaCppMeta {
	n_ctx?: number;
	n_ctx_train?: number;
}

export interface LmStudioModelInfo {
	key?: string;
	id?: string;
	display_name?: string;
	type?: string;
	publisher?: string;
	architecture?: string | null;
	arch?: string | null;
	format?: string | null;
	compatibility_type?: string | null;
	quantization?: string | { name?: string | null; bits_per_weight?: number | null } | null;
	state?: string;
	max_context_length?: number;
	loaded_instances?: Array<{ id?: string; config?: { context_length?: number; parallel?: number } }>;
	capabilities?: {
		vision?: boolean;
		trained_for_tool_use?: boolean;
		reasoning?: boolean | { allowed_options?: string[]; default?: string };
	};
	selected_variant?: string;
	variants?: string[];
}

export interface LmStudioModelsResponse {
	models?: LmStudioModelInfo[];
	data?: LmStudioModelInfo[];
	object?: string;
}

/** Tolerant view of Open-WebUI's model metadata card (`info`). */
export interface OpenWebUIModelInfo {
	id?: string;
	name?: string;
	version_id?: string;
	updated_at?: number;
	params?: { num_ctx?: number; model_controls?: Record<string, unknown>; [key: string]: unknown };
	meta?: { capabilities?: { vision?: boolean; [key: string]: unknown }; [key: string]: unknown };
	[key: string]: unknown;
}

export interface LlamaCppModel {
	id: string;
	name?: string;
	object?: string;
	owned_by?: string;
	/** Open-WebUI model metadata card (info.version_id/access_grants/meta...). */
	info?: OpenWebUIModelInfo;
	/** Optional top-level Open-WebUI params (`num_ctx`) and legacy num_ctx. */
	params?: { num_ctx?: number; [key: string]: unknown };
	num_ctx?: number;
	display_name?: string;
	path?: string;
	/** vLLM: absolute checkpoint path (equivalent to `path` for extracting the quant tag). */
	root?: string;
	/** vLLM: maximum served context length. */
	max_model_len?: number;
	status?: {
		value?: string;
		args?: string[];
		preset?: string;
		failed?: boolean;
		exit_code?: number;
	};
	architecture?: {
		input_modalities?: string[];
		output_modalities?: string[];
	};
	lmStudio?: LmStudioModelInfo;
	/** basalt router: `{ gpus, gpu_ids, kv, slots, video }` card facts. */
	basalt?: {
		gpus?: number;
		gpu_ids?: number[];
		/** The engine's `--kv` type (e.g. "int8"), when set. */
		kv?: string | null;
		slots?: number | null;
		video?: boolean;
	};
	/** basalt: `{ supported_efforts, default_effort }` on /v1/models. */
	reasoning?: { supported_efforts?: string[]; default_effort?: string } | boolean;
	/** basalt: the model is asleep (wake it with POST /wake). */
	asleep?: boolean;
	meta?: LlamaCppMeta;
	context_window?: number;
	context_length?: number;
	max_tokens?: number;
}

export interface LlamaCppModelsResponse {
	models?: Array<{ name?: string; model?: string }>;
	data: LlamaCppModel[];
	object?: string;
}

/** Tolerant view of GET /props across llama.cpp builds and forks. */
export interface ServerProps {
	model_path?: string | null;
	model_alias?: string | null;
	build_info?: string;
	server?: { name?: string; version?: string };
	role?: string;
	max_instances?: number;
	total_slots?: number;
	is_sleeping?: boolean;
	modalities?: { vision?: boolean; audio?: boolean };
	default_generation_settings?: {
		n_ctx?: number;
		speculative?: boolean;
		params?: Record<string, unknown>;
	};
	capabilities?: { reasoning_supported?: boolean; tools_supported?: boolean };
	model?: { arch?: string | null; draft_path?: string | null };
	draft_path?: string | null;
	cache_type_k?: string;
	cache_type_v?: string;
	/** basalt: `{ version, capabilities }` on /props. */
	basalt?: { version?: string | null; capabilities?: string[] };
}

/**
 * `gufo` is a llama.cpp fork (https://github.com/gufo-org) that identifies itself
 * per model (`owned_by: "gufo"`), publishes its configured context as
 * `context_length` on /v1/models and answers /props with a placeholder, so it
 * needs its own kind instead of falling into the llama.cpp branch (no /props,
 * no GGUF cache types, no LM Studio catalog probes).
 */
/**
 * `basalt` is a Blackwell inference engine (https://github.com/jesdga95/basalt)
 * that speaks the OpenAI and Anthropic APIs. It identifies itself per model
 * (`owned_by: "basalt"`) and in /props (`build_info: "basalt <version>"`), is
 * a router over configured presets (every row carries `status`), publishes its
 * context as `meta.n_ctx` + `context_length`, its modalities as
 * `architecture.input_modalities` and its KV type in the `basalt.kv` card.
 */
export type ServerKind = "llamacpp" | "gufo" | "basalt" | "openwebui" | "zinc" | "lucebox" | "dwarfstar" | "lmstudio" | "vllm";
export type ServerMode = "single" | "router" | "unknown";

export interface ModelMetadata {
	quant?: string;
	vision?: boolean;
	drafter?: string;
	cacheK?: string;
	cacheV?: string;
	routerStatus?: string;
}

export interface EndpointResult {
	serverId: string;
	host: string;
	label: string;
	port: number;
	baseUrl: string;
	server: ServerKind | "auto" | "unknown";
	mode: ServerMode;
	models: LlamaCppModel[];
	meta: Map<string, ModelMetadata>;
	ok: boolean;
	error?: string;
	loading?: boolean;
	latencyMs?: number;
	nameMap?: Map<string, string>;
	props?: ServerProps;
}

export interface ScanResult {
	endpoints: EndpointResult[];
	totalModels: number;
	serversUp: number;
	serversTotal: number;
}

export interface ParsedServerArgs {
	cacheK?: string;
	cacheV?: string;
	draft?: string;
	hasDraft?: boolean;
	hasMmproj?: boolean;
	mmprojPath?: string;
	/** OpenAI-compatible engines (vLLM & co): does the served model accept images?
	 *  false = --language-model-only or an image limit of 0; undefined = unknown. */
	acceptsImages?: boolean;
}

export interface LocalServerInfo extends ParsedServerArgs {
	port: number;
}

export interface HttpResult {
	status: number;
	body: string;
	contentType?: string;
}

export interface PiModel {
	id: string;
	name: string;
	baseUrl: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	compat?: CompatProfile;
	headers?: Record<string, string>;
	thinkingBudgets?: ThinkingBudgets;
	serverModelId: string;
	endpoint: { serverId: string; host: string; port: number; kind: ServerKind | "unknown" | "auto"; mode: ServerMode };
	quant?: string;
	cacheK?: string;
	cacheV?: string;
	drafter?: string;
	routerStatus?: string;
}

export interface MetricsEndpointDiscovered {
	url: string;
	format: "prometheus" | "json";
}

/** Server-side snapshot from the /metrics endpoint (see metrics.ts). */
export interface ServerMetricsState {
	/** In-flight requests reported by the server. */
	processing: number;
	/** Prompt (prefill) rate in tokens/s over the last poll, if measurable. */
	promptTps?: number;
	/** Generation rate in tokens/s over the last poll, if measurable. */
	genTps?: number;
	/** Speculative-decoding acceptance ratio (vLLM `spec_decode_*`), 0..1. */
	specAcceptRate?: number;
	/** Prefix-cache hit ratio (vLLM `prefix_cache_*`), 0..1. */
	prefixCacheHitRate?: number;
}

export type ThemeFg = (color: any, text: string) => string;

export interface CompatProfile {
	supportsDeveloperRole: boolean;
	supportsReasoningEffort: boolean;
	maxTokensField: "max_tokens";
	supportsUsageInStreaming: boolean;
	supportsStrictMode: boolean;
	/** Top-level thinking-budget request field, or `false` when the server must
	 *  not receive one at all (pi treats a falsy value as "disabled"). */
	thinkingTokenBudgetField?: string | false;
	/** Set to `false` alongside `thinkingTokenBudgetField: false` so pi's own
	 *  alias (`supportsThinkingTokenBudget` → vLLM field) cannot re-enable it. */
	supportsThinkingTokenBudget?: boolean;
	/** pi's per-engine thinking control. `qwen-chat-template` makes pi send
	 *  `chat_template_kwargs:{enable_thinking,preserve_thinking}` — what halogen
	 *  (and llama.cpp Qwen templates) read to turn thinking off/on. */
	thinkingFormat?:
		| "openai"
		| "openrouter"
		| "deepseek"
		| "together"
		| "baseten"
		| "zai"
		| "qwen"
		| "chat-template"
		| "qwen-chat-template"
		| "string-thinking"
		| "ant-ling";
}

// Re-exports for convenience to keep call-sites stable.
export type { ExtensionAPI, ExtensionContext };