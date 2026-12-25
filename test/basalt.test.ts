// Behavior tests for basalt runtime support (https://github.com/jesdga95/basalt):
// server-kind detection (`owned_by: "basalt"` in /v1/models and
// `build_info: "basalt <version>"` / `props.basalt` in /props), the router
// shape (every row carries `status`), per-model metadata (context from
// `meta.n_ctx` / `context_length`, vision from `architecture.input_modalities`,
// KV type from the `basalt.kv` card), the llama-family thinking contract
// (`thinking_budget_tokens` + `chat_template_kwargs.enable_thinking`), the
// `basalt_*` Prometheus namespace (and the JSON /metrics totals fallback),
// provider registration, and the absence of LM Studio catalog probes.
// Uses throwaway localhost HTTP servers, no external network.
// Run: node --experimental-strip-types test/basalt.test.ts

import * as http from "node:http";
import {
	DEFAULT_SETTINGS,
	THINKING_BUDGET_FIELD,
	makeCompat,
	setActiveConfig,
	supportsThinkingBudget,
	thinkingBudgetField,
} from "../src/core.ts";
import { createMetrics } from "../src/metrics.ts";
import { buildAndRegisterProvider } from "../src/registration.ts";
import { buildModelMetadata, detectServerKind, fetchModelsFromEndpoint } from "../src/scan.ts";
import type { InfraConfig, LlamaCppModel, ScanResult, ServerMetricsState } from "../src/types.ts";

let failures = 0;
function check(label: string, cond: boolean, detail?: string): void {
	if (cond) console.log(`  ✓ ${label}`);
	else {
		failures++;
		console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

// ── Throwaway basalt-ish HTTP server ───────────────────────────────────────
// Shapes copied from basalt's serve/ (service_core.model_entry, handler_pages
// /props, prometheus.py): neutral placeholder ids, no fleet-specific data.
const VISION_ID = "example-flash-next";
const TEXT_ID = "example-text-only";

const visionRow = (): LlamaCppModel => ({
	id: VISION_ID,
	object: "model",
	created: 1790000000,
	owned_by: "basalt",
	source: "preset",
	status: { value: "loaded" },
	asleep: false,
	meta: { n_ctx: 262144 },
	context_length: 262144,
	architecture: { input_modalities: ["text", "image", "video"], output_modalities: ["text"] },
	reasoning: { supported_efforts: ["none", "low", "medium", "high", "xhigh"], default_effort: "high" },
	kv: { formats: ["int8", "fp8"], default: "int8" },
	basalt: { gpus: 1, gpu_ids: [0], kv: "int8", slots: 1, video: true },
});

const textRow = (): LlamaCppModel => ({
	id: TEXT_ID,
	object: "model",
	created: 1790000000,
	owned_by: "basalt",
	source: "preset",
	status: { value: "unloaded" },
	meta: { n_ctx: 524288 },
	context_length: 524288,
	architecture: { input_modalities: ["text"], output_modalities: ["text"] },
	reasoning: { supported_efforts: ["none", "low", "high"], default_effort: "low" },
});

const propsBody = {
	default_generation_settings: { n_ctx: 262144, params: { temperature: 0.7 } },
	total_slots: 1,
	model_alias: VISION_ID,
	chat_template: "{{ messages }}",
	modalities: { vision: true, video: true },
	models_autoload: true,
	is_sleeping: false,
	chat_template_caps: {},
	model_path: `/models/${VISION_ID}.basalt`,
	build_info: "basalt 0.10.0",
	basalt: { version: "0.10.0", capabilities: ["chat", "vision", "video"] },
};

const hits: string[] = [];
const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	hits.push(url.pathname);
	const send = (code: number, body: unknown): void => {
		res.writeHead(code, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};
	if (url.pathname === "/v1/models") return send(200, { object: "list", data: [visionRow(), textRow()] });
	if (url.pathname === "/props") return send(200, propsBody);
	if (url.pathname === "/health") return send(200, { status: "ok", loaded: true, model: VISION_ID });
	return send(404, { error: { message: "no route for this path", type: "invalid_request_error", code: "not_found" } });
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const addr = server.address();
const port = typeof addr === "object" && addr ? addr.port : 0;
const baseUrl = `http://127.0.0.1:${port}/v1`;

// ── 1) kind detection ──────────────────────────────────────────────────────
console.log("basalt: detectServerKind");

check("owned_by basalt → basalt", (await detectServerKind(baseUrl, [visionRow()], undefined)) === "basalt");
check(
	"owned_by is matched case-insensitively",
	(await detectServerKind(baseUrl, [{ id: "x", owned_by: "Basalt" }], undefined)) === "basalt",
);
check(
	"/props build_info 'basalt <version>' → basalt (even with a bare model list)",
	(await detectServerKind(baseUrl, [{ id: "m", owned_by: "local" }], { build_info: "basalt 0.10.0" })) === "basalt",
);
check(
	"/props basalt block → basalt",
	(await detectServerKind(baseUrl, [{ id: "m" }], { basalt: { version: "0.10.0", capabilities: ["chat"] } })) ===
		"basalt",
);
check(
	"a mixed list with a basalt row is basalt",
	(await detectServerKind(baseUrl, [{ id: "m", owned_by: "llamacpp" }, visionRow()], undefined)) === "basalt",
);
check(
	"plain llama.cpp list stays llama.cpp",
	(await detectServerKind(baseUrl, [{ id: "m", owned_by: "llamacpp" }], { build_info: "b1" })) === "llamacpp",
);
check(
	"vLLM / gufo / halogen detection is unchanged",
	(await detectServerKind(baseUrl, [{ id: "v", owned_by: "vllm" }], undefined)) === "vllm" &&
		(await detectServerKind(baseUrl, [{ id: "g", owned_by: "gufo" }], undefined)) === "gufo" &&
		(await detectServerKind(baseUrl, [{ id: "h", owned_by: "halogen" }], undefined)) === "llamacpp",
);

// ── 2) endpoint scan: router mode, metadata, no LM Studio probes ───────────
console.log("basalt: fetchModelsFromEndpoint");

hits.length = 0;
setActiveConfig({ servers: [], settings: { ...DEFAULT_SETTINGS }, modelOptions: {} } as InfraConfig);
const ep = await fetchModelsFromEndpoint(
	{ id: "basalt-local", host: "127.0.0.1", ports: [port], enabled: true },
	port,
	DEFAULT_SETTINGS,
	new Map(),
);
check("scan succeeds", ep.ok === true, ep.error);
check("kind recorded as basalt", ep.server === "basalt", String(ep.server));
check("router shape (rows carry status) → mode router", ep.mode === "router", String(ep.mode));
check("both rows discovered", ep.models.length === 2, String(ep.models.map((m) => m.id).join(",")));
check(
	"no LM Studio catalog probes",
	!hits.includes("/api/v1/models") && !hits.includes("/api/v0/models"),
	hits.join(","),
);

const visionMeta = ep.meta.get(VISION_ID);
const textMeta = ep.meta.get(TEXT_ID);
check("vision model: vision true (architecture.input_modalities)", visionMeta?.vision === true, JSON.stringify(visionMeta));
check("text-only model: vision undefined", textMeta?.vision === undefined, JSON.stringify(textMeta));
check(
	"KV type read from the basalt card (kv int8)",
	visionMeta?.cacheK === "int8" && visionMeta?.cacheV === "int8",
	JSON.stringify(visionMeta),
);
check("no KV type when the card omits kv", textMeta?.cacheK === undefined && textMeta?.cacheV === undefined);
check("router status kept from /v1/models status.value", visionMeta?.routerStatus === "loaded" && textMeta?.routerStatus === "unloaded");
check(
	"context comes from meta.n_ctx / context_length",
	ep.models.find((m) => m.id === VISION_ID)?.meta?.n_ctx === 262144 &&
		ep.models.find((m) => m.id === TEXT_ID)?.context_length === 524288,
);

// ── 3) thinking contract (llama.cpp family) ────────────────────────────────
console.log("basalt: thinking contract");

check("supportsThinkingBudget('basalt') → true", supportsThinkingBudget("basalt") === true);
check(
	"thinkingBudgetField('basalt') → thinking_budget_tokens",
	thinkingBudgetField("basalt") === THINKING_BUDGET_FIELD,
	String(thinkingBudgetField("basalt")),
);
const compat = makeCompat("basalt");
check("compat thinkingFormat is qwen-chat-template", compat.thinkingFormat === "qwen-chat-template", String(compat.thinkingFormat));
check(
	"compat thinkingTokenBudgetField is thinking_budget_tokens",
	compat.thinkingTokenBudgetField === THINKING_BUDGET_FIELD,
	String(compat.thinkingTokenBudgetField),
);
check("usage in streaming supported", compat.supportsUsageInStreaming === true);
const optOut = makeCompat("basalt", false);
check(
	"per-model opt-out disables the budget field",
	optOut.thinkingTokenBudgetField === false && optOut.supportsThinkingTokenBudget === false,
	JSON.stringify(optOut),
);

// ── 4) provider registration ───────────────────────────────────────────────
console.log("basalt: provider registration");

let registeredProvider: any;
const pi: any = {
	unregisterProvider: () => undefined,
	registerProvider: (_name: string, config: any) => {
		registeredProvider = config;
	},
};
const config: InfraConfig = {
	servers: [{ id: "basalt-local", host: "127.0.0.1", ports: [port], enabled: true }],
	settings: { ...DEFAULT_SETTINGS },
	modelOptions: {},
};
const scan: ScanResult = { totalModels: ep.models.length, serversUp: 1, serversTotal: 1, endpoints: [ep] };
const models = buildAndRegisterProvider(pi, scan, config, { persistCache: false });
const visionModel = models.find((m) => m.serverModelId === VISION_ID);

check("loaded model registered with the (host:port) tag", !!visionModel && visionModel.id.includes("(127.0.0.1:"), String(visionModel?.id));
check("serverModelId stays the raw served id", visionModel?.serverModelId === VISION_ID, String(visionModel?.serverModelId));
check("contextWindow from meta.n_ctx", visionModel?.contextWindow === 262144, String(visionModel?.contextWindow));
check(
	"maxTokens capped by the generation policy",
	visionModel?.maxTokens === DEFAULT_SETTINGS.maxOutputTokens,
	String(visionModel?.maxTokens),
);
check("input includes image", visionModel?.input.includes("image") === true, JSON.stringify(visionModel?.input));
check("reasoning enabled", visionModel?.reasoning === true);
check("endpoint kind recorded as basalt", visionModel?.endpoint?.kind === "basalt", String(visionModel?.endpoint?.kind));
check(
	"compat carried into the registered model",
	visionModel?.compat?.thinkingFormat === "qwen-chat-template" &&
		visionModel?.compat?.thinkingTokenBudgetField === THINKING_BUDGET_FIELD,
	JSON.stringify(visionModel?.compat),
);
check("provider streamSimple still wired", typeof registeredProvider?.streamSimple === "function");
check(
	"unloaded router rows stay hidden by default",
	models.every((m) => m.serverModelId !== TEXT_ID),
	models.map((m) => m.serverModelId).join(","),
);

const configAll: InfraConfig = {
	...config,
	settings: { ...DEFAULT_SETTINGS, includeUnloadedRouterModels: true },
};
const allModels = buildAndRegisterProvider(pi, scan, configAll, { persistCache: false });
const textModel = allModels.find((m) => m.serverModelId === TEXT_ID);
check("unloaded row registers when includeUnloadedRouterModels is on", !!textModel, String(allModels.length));
check(
	"unloaded row keeps its own context and a text-only input",
	textModel?.contextWindow === 524288 && textModel?.input.join(",") === "text",
	`${textModel?.contextWindow} / ${textModel?.input.join(",")}`,
);

// ── 5) /metrics: basalt_* Prometheus namespace ─────────────────────────────
console.log("basalt: /metrics basalt_* namespace");

async function collectStates(
	srv: http.Server,
	count: number,
	intervalMs: number,
): Promise<ServerMetricsState[]> {
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
	const p = (srv.address() as { port: number }).port;
	const url = `http://127.0.0.1:${p}/v1`;
	const states: ServerMetricsState[] = [];
	const ctx: any = { model: { provider: "llama-infra", id: "basalt-metrics-test", baseUrl: url } };
	const poller = createMetrics({
		isActive: () => true,
		pollIntervalMs: () => intervalMs,
		enabled: () => true,
		onServerState: (_ctx, st) => {
			if (st) states.push(st);
		},
	});
	poller.start(ctx);
	const deadline = Date.now() + 6000;
	while (states.length < count && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
	poller.stop(ctx);
	await new Promise<void>((r) => srv.close(() => r()));
	return states;
}

const promBody = [
	"# HELP basalt_requests_running Number of requests currently running.",
	"# TYPE basalt_requests_running gauge",
	`basalt_requests_running{model_name="${VISION_ID}"} 2`,
	"# TYPE basalt_requests_waiting gauge",
	`basalt_requests_waiting{model_name="${VISION_ID}"} 0`,
	"# TYPE basalt_decode_tokens_per_second gauge",
	`basalt_decode_tokens_per_second{model_name="${VISION_ID}"} 42.5`,
	"# TYPE basalt_prefill_tokens_per_second gauge",
	`basalt_prefill_tokens_per_second{model_name="${VISION_ID}"} 900`,
	"# TYPE basalt_draft_tokens_total counter",
	`basalt_draft_tokens_total{model_name="${VISION_ID}"} 100`,
	"# TYPE basalt_draft_tokens_accepted_total counter",
	`basalt_draft_tokens_accepted_total{model_name="${VISION_ID}"} 75`,
	"# TYPE basalt_prefix_cache_hit_tokens_total counter",
	`basalt_prefix_cache_hit_tokens_total{model_name="${VISION_ID}"} 300`,
	"# TYPE basalt_prefix_cache_query_tokens_total counter",
	`basalt_prefix_cache_query_tokens_total{model_name="${VISION_ID}"} 1000`,
	"# TYPE basalt_time_to_first_token_seconds histogram",
	`basalt_time_to_first_token_seconds_bucket{model_name="${VISION_ID}",le="1.0"} 1`,
	`basalt_time_to_first_token_seconds_count{model_name="${VISION_ID}"} 1`,
].join("\n");

const promServer = http.createServer((req, res) => {
	if (req.url === "/metrics") {
		res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
		res.end(promBody);
		return;
	}
	res.writeHead(404, { "Content-Type": "text/plain" });
	res.end("not found");
});
const promStates = await collectStates(promServer, 1, 150);
const st = promStates[0];
check("basalt_requests_running → processing 2", st?.processing === 2, String(st?.processing));
check(
	"decode/prefill gauges map onto gen/prompt rates",
	Math.abs((st?.genTps ?? 0) - 42.5) < 0.01 && Math.abs((st?.promptTps ?? 0) - 900) < 0.01,
	JSON.stringify(st),
);
check(
	"draft acceptance → specAcceptRate 0.75",
	Math.abs((st?.specAcceptRate ?? 0) - 0.75) < 0.001,
	String(st?.specAcceptRate),
);
check(
	"prefix-cache token counters → hit rate 0.3",
	Math.abs((st?.prefixCacheHitRate ?? 0) - 0.3) < 0.001,
	String(st?.prefixCacheHitRate),
);

// JSON /metrics fallback (a client that asks basalt for JSON): parseJsonMetrics
// flattens to dotted keys (totals.prompt / totals.written / live.*).
console.log("basalt: JSON /metrics fallback");
const jsonServer = http.createServer((req, res) => {
	if (req.url === "/metrics") {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				engine: { model: VISION_ID, max_context: 262144 },
				live: { state: "generating", tok_s: 18.5, slots: { total: 1, active: 1, queue_depth: 0 } },
				totals: { requests: 4, prompt: 1200, reused: 0, written: 300 },
			}),
		);
		return;
	}
	res.writeHead(404, { "Content-Type": "text/plain" });
	res.end("not found");
});
const jsonStates = await collectStates(jsonServer, 1, 150);
const js = jsonStates[0];
check("JSON live.slots.active → processing 1", js?.processing === 1, String(js?.processing));
check("JSON live.tok_s → gen rate", Math.abs((js?.genTps ?? 0) - 18.5) < 0.01, JSON.stringify(js));

// ── 6) buildModelMetadata unit check (props shape + manual override) ───────
console.log("basalt: buildModelMetadata");
setActiveConfig({
	servers: [],
	settings: { ...DEFAULT_SETTINGS },
	modelOptions: { [VISION_ID]: { vision: false } },
} as InfraConfig);
const overridden = buildModelMetadata(VISION_ID, visionRow(), undefined, undefined, "basalt");
check("modelOptions.vision override wins over architecture", overridden.vision === false, String(overridden.vision));
check("KV type still read from the basalt card with an override", overridden.cacheK === "int8", String(overridden.cacheK));
setActiveConfig(undefined);
server.close();

if (failures > 0) {
	console.error(`\n${failures} check(s) FAILED`);
	process.exit(1);
}
console.log("\nbasalt: all checks passed ✅");
