// Behavior tests for Open-WebUI server-kind support:
// - discovers the API family (/api/v1 or /v1), including sub-path mounts
// - identifies Open-WebUI from its `info` metadata and /api/config
// - maps `info.meta.capabilities.vision` to text/image input
// - reads `params.num_ctx` when present, falls back to 32,768
// - opt-in per-model detail probe (default off), with 404 tolerance and concurrency
// - Open-WebUI-only per-model contextWindow overrides, server fallback and probe
// - skips /props, /slots, LM Studio catalog and warmup/metrics for Open-WebUI
// Run: node --experimental-strip-types test/openwebui.test.ts

import * as http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clearModelContextWindow,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_SETTINGS,
	loadConfig,
	normalizeContextWindow,
	normalizeBasePath,
	normalizeServer,
	serverBaseUrl,
	serverRootUrl,
	setActiveConfig,
	shared,
} from "../src/core.ts";
import { createMetrics } from "../src/metrics.ts";
import { cachePromptSupported, warmupEnabledFor } from "../src/prompt-warmup.ts";
import { fetchLmStudioCatalog } from "../src/scan.ts";
import { buildAndRegisterProvider } from "../src/registration.ts";
import {
	buildModelMetadata,
	detectServerKind,
	fetchModelsFromEndpoint,
	fillOpenWebUIContexts,
	isOpenWebUIModelList,
	openWebUIContextOf,
} from "../src/scan.ts";
import type { InfraConfig, LlamaCppModel, ScanResult } from "../src/types.ts";

let failures = 0;
function check(label: string, cond: boolean, detail?: string): void {
	if (cond) console.log(`  ✓ ${label}`);
	else {
		failures++;
		console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

const VISION_ID = "acme/vision-model";
const TEXT_ID = "acme/text-model";
const CONTEXT_ID = "acme/context-model";

const row = (id: string, opts: { vision?: boolean; numCtx?: number } = {}): LlamaCppModel => ({
	id,
	name: id,
	object: "model",
	owned_by: "openai",
	urlIdx: 0,
	info: {
		id,
		name: id,
		version_id: `v-${id}`,
		updated_at: 1790000000,
		params: opts.numCtx !== undefined ? { num_ctx: opts.numCtx } : {},
		meta: {
			capabilities: {
				...(opts.vision ? { vision: true } : {}),
				file_upload: true,
			},
		},
	},
});

interface Hit {
	path: string;
	query: string;
}

function makeServer(opts: { basePath?: string; apiFamily?: "api/v1" | "v1" } = {}): {
	server: http.Server;
	hits: Hit[];
} {
	const base = opts.basePath ?? "";
	const family = opts.apiFamily ?? "api/v1";
	const hits: Hit[] = [];
	const models = [
		row(VISION_ID, { vision: true }),
		row(TEXT_ID),
		row(CONTEXT_ID, { numCtx: 131072 }),
	];
	const apiPrefix = `${base}/${family}`;

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		hits.push({ path: url.pathname, query: url.search });
		const send = (code: number, body: unknown, type = "application/json") => {
			res.writeHead(code, { "content-type": type });
			res.end(typeof body === "string" ? body : JSON.stringify(body));
		};

		// The generic /v1 route on current Open-WebUI answers the SPA HTML page.
		if (url.pathname === `${base}/v1/models`) return send(200, "<!doctype html><html>Open WebUI</html>", "text/html");
		if (url.pathname === `${apiPrefix}/models`) return send(200, { data: models });
		if (url.pathname === `${base}/api/config`) {
			return send(200, { status: true, name: "Open WebUI", version: "0.14.3" });
		}
		if (url.pathname === `${apiPrefix}/models/model`) {
			const id = url.searchParams.get("id");
			if (id === CONTEXT_ID) return send(200, { id, params: { num_ctx: 131072 } });
			if (id === VISION_ID) return send(200, { id, params: { num_ctx: 262144 } });
			if (id === TEXT_ID) return send(200, { id, params: {} });
			return send(404, { detail: "not found" });
		}
		if (url.pathname.endsWith("/props") || url.pathname.endsWith("/slots")) {
			return send(404, { error: "not found" });
		}
		return send(404, { error: "not found" });
	});
	return { server, hits };
}

// ── 1) URL helpers / config normalization ──────────────────────────────────
console.log("openwebui: basePath and URL helpers");

check("no basePath → generic /v1", serverBaseUrl({ host: "mybox" }, 3000) === "http://mybox:3000/v1");
check(
	"basePath is a mount prefix before /v1",
	serverBaseUrl({ host: "mybox", basePath: "/api" }, 3000) === "http://mybox:3000/api/v1",
	serverBaseUrl({ host: "mybox", basePath: "/api" }, 3000),
);
check(
	"serverRootUrl supports Open-WebUI /api/v1",
	serverRootUrl({ host: "mybox", basePath: "/openwebui" }, 3000, "api/v1") ===
		"http://mybox:3000/openwebui/api/v1",
	serverRootUrl({ host: "mybox", basePath: "/openwebui" }, 3000, "api/v1"),
);
check("normalizeBasePath trims slashes", normalizeBasePath(" /openwebui/ ") === "/openwebui");
check("normalizeBasePath empty/root → undefined", normalizeBasePath("") === undefined && normalizeBasePath("/") === undefined);
check("absolute URL rejected as basePath", normalizeBasePath("https://example.test/openwebui") === undefined);
check("normalizeBasePath rejects non-string", normalizeBasePath(42) === undefined);

const normalized = normalizeServer({
	id: "owui",
	host: "mybox",
	ports: [3000],
	basePath: " /openwebui/ ",
	probeOpenWebUIContext: true,
});
check("normalizeServer keeps normalized basePath", normalized.basePath === "/openwebui", String(normalized.basePath));
check("normalizeServer keeps probeOpenWebUIContext", normalized.probeOpenWebUIContext === true);
check(
	"normalizeServer drops bogus basePath",
	normalizeServer({ id: "x", host: "h", ports: [1], basePath: "/" }).basePath === undefined,
);
check(
	"probeOpenWebUIContext defaults off",
	normalizeServer({ id: "x", host: "h", ports: [1] }).probeOpenWebUIContext === undefined,
);

// ── 2) detection / metadata ────────────────────────────────────────────────
console.log("openwebui: kind detection and metadata");

const visionRow = row(VISION_ID, { vision: true });
check("Open-WebUI row shape detected", isOpenWebUIModelList([visionRow]) === true);
check("plain llama.cpp row is not Open-WebUI", isOpenWebUIModelList([{ id: "m", owned_by: "llama.cpp" }]) === false);
check(
	"LM Studio-style row without info is not Open-WebUI",
	isOpenWebUIModelList([{ id: "m", owned_by: "lmstudio", lmStudio: { capabilities: { vision: true } } }]) === false,
);
check("detectServerKind → openwebui", (await detectServerKind("http://x/v1", [visionRow], undefined)) === "openwebui");
const visionMeta = buildModelMetadata(VISION_ID, visionRow, undefined, undefined, "openwebui");
check("capabilities.vision=true → meta.vision", visionMeta.vision === true, JSON.stringify(visionMeta));
const textMeta = buildModelMetadata(TEXT_ID, row(TEXT_ID), undefined, undefined, "openwebui");
check("file_upload alone does not mean vision", textMeta.vision === undefined, JSON.stringify(textMeta));
check("num_ctx read from list row", openWebUIContextOf(row(CONTEXT_ID, { numCtx: 131072 })) === 131072);
check("invalid/missing num_ctx ignored", openWebUIContextOf(row(TEXT_ID)) === undefined);
check("num_ctx also read from info.params", openWebUIContextOf({ id: "x", info: { params: { num_ctx: 65536 } } }) === 65536);
check("num_ctx also read from top-level params", openWebUIContextOf({ id: "x", params: { num_ctx: 8192 } }) === 8192);

// ── 3) endpoint scan at /api/v1 ────────────────────────────────────────────
console.log("openwebui: endpoint scan (native /api/v1)");
{
	const { server, hits } = makeServer();
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	setActiveConfig({ servers: [], settings: { ...DEFAULT_SETTINGS }, modelOptions: {} } as InfraConfig);
	try {
		const srv = { id: "owui", host: "127.0.0.1", ports: [port], enabled: true };
		const ep = await fetchModelsFromEndpoint(srv, port, DEFAULT_SETTINGS, new Map());
		check("scan succeeds", ep.ok === true, ep.error);
		check("kind is openwebui", ep.server === "openwebui", ep.server);
		check("baseUrl is /api/v1", ep.baseUrl === `http://127.0.0.1:${port}/api/v1`, ep.baseUrl);
		check("all rows discovered", ep.models.length === 3, String(ep.models.length));
		check("vision row gets vision meta", ep.meta.get(VISION_ID)?.vision === true, JSON.stringify(ep.meta.get(VISION_ID)));
		check("text row stays text-only", ep.meta.get(TEXT_ID)?.vision === undefined, JSON.stringify(ep.meta.get(TEXT_ID)));
		check("props/slots never probed", !hits.some((h) => h.path.endsWith("/props") || h.path.endsWith("/slots")), hits.map((h) => h.path).join(","));
		check("LM Studio catalog never probed", !hits.some((h) => h.path === "/api/v0/models"), hits.map((h) => h.path).join(","));
		check(
			"no per-model detail request by default",
			!hits.some((h) => h.path === "/api/v1/models/model"),
			hits.map((h) => h.path).join(","),
		);
	} finally {
		server.close();
	}
}

// ── 4) sub-path mount ──────────────────────────────────────────────────────
console.log("openwebui: sub-path mount (basePath)");
{
	const { server, hits } = makeServer({ basePath: "/openwebui" });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	setActiveConfig({ servers: [], settings: { ...DEFAULT_SETTINGS }, modelOptions: {} } as InfraConfig);
	try {
		const srv = { id: "owui", host: "127.0.0.1", ports: [port], enabled: true, basePath: "/openwebui" };
		const ep = await fetchModelsFromEndpoint(srv, port, DEFAULT_SETTINGS, new Map());
		check("sub-path scan succeeds", ep.ok === true, ep.error);
		check("baseUrl includes mount prefix", ep.baseUrl === `http://127.0.0.1:${port}/openwebui/api/v1`, ep.baseUrl);
		check(
			"models requested under the mount prefix",
			hits.some((h) => h.path === "/openwebui/api/v1/models"),
			hits.map((h) => h.path).join(","),
		);
		check("config read under mount prefix", hits.some((h) => h.path === "/openwebui/api/config"));
	} finally {
		server.close();
	}
}

// ── 5) opt-in detail probe ─────────────────────────────────────────────────
console.log("openwebui: opt-in context detail probe");
{
	const { server, hits } = makeServer();
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	setActiveConfig({ servers: [], settings: { ...DEFAULT_SETTINGS }, modelOptions: {} } as InfraConfig);
	try {
		const srv = { id: "owui", host: "127.0.0.1", ports: [port], enabled: true, probeOpenWebUIContext: true };
		const ep = await fetchModelsFromEndpoint(srv, port, DEFAULT_SETTINGS, new Map());
		check("probe scan succeeds", ep.ok === true, ep.error);
		const detailHits = hits.filter((h) => h.path === "/api/v1/models/model");
		check("detail requested only for models without num_ctx", detailHits.length === 2, String(detailHits.length));
		check(
			"detail request carries ?id=",
			detailHits.some((h) => h.query.includes(`id=${encodeURIComponent(VISION_ID)}`)),
			detailHits.map((h) => h.query).join(","),
		);
		check(
			"num_ctx from list is not re-fetched",
			!detailHits.some((h) => h.query.includes(encodeURIComponent(CONTEXT_ID))),
			detailHits.map((h) => h.query).join(","),
		);
		check(
			"detail num_ctx grafted onto the model",
			openWebUIContextOf(ep.models.find((m) => m.id === VISION_ID)!) === 262144,
			String(openWebUIContextOf(ep.models.find((m) => m.id === VISION_ID)!)),
		);
		check(
			"detail without num_ctx leaves the model without context",
			openWebUIContextOf(ep.models.find((m) => m.id === TEXT_ID)!) === undefined,
			String(openWebUIContextOf(ep.models.find((m) => m.id === TEXT_ID)!)),
		);
	} finally {
		server.close();
	}
}

// ── 6) fillOpenWebUIContexts directly (graft, 404 tolerance) ───────────────
console.log("openwebui: fillOpenWebUIContexts");
{
	const { server } = makeServer();
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	setActiveConfig({ servers: [], settings: { ...DEFAULT_SETTINGS }, modelOptions: {} } as InfraConfig);
	try {
		const models: LlamaCppModel[] = [
			{ id: CONTEXT_ID, info: { params: {} } },
			{ id: VISION_ID, info: { params: {} } },
			{ id: "missing-model", info: { params: {} } },
		];
		await fillOpenWebUIContexts(`http://127.0.0.1:${port}`, models, 2000);
		check("detail num_ctx grafted", openWebUIContextOf(models[0]) === 131072, String(openWebUIContextOf(models[0])));
		check("second detail num_ctx grafted", openWebUIContextOf(models[1]) === 262144, String(openWebUIContextOf(models[1])));
		check("404 model stays without context", openWebUIContextOf(models[2]) === undefined);
	} finally {
		server.close();
	}
}

// ── 7) registration: context fallback, vision, override ────────────────────
console.log("openwebui: registration");
{
	const scan: ScanResult = {
		totalModels: 3,
		serversUp: 1,
		serversTotal: 1,
		endpoints: [
			{
				ok: true,
				serverId: "owui",
				label: "Open-WebUI",
				host: "owui",
				port: 3000,
				baseUrl: "http://owui:3000/api/v1",
				server: "openwebui",
				mode: "single",
				latencyMs: 1,
				models: [
					row(VISION_ID, { vision: true }),
					row(TEXT_ID),
					row(CONTEXT_ID, { numCtx: 131072 }),
				],
				meta: new Map([
					[VISION_ID, buildModelMetadata(VISION_ID, row(VISION_ID, { vision: true }), undefined, undefined, "openwebui")],
					[TEXT_ID, buildModelMetadata(TEXT_ID, row(TEXT_ID), undefined, undefined, "openwebui")],
					[CONTEXT_ID, buildModelMetadata(CONTEXT_ID, row(CONTEXT_ID, { numCtx: 131072 }), undefined, undefined, "openwebui")],
				]),
			},
		],
	};
	const config: InfraConfig = {
		servers: [{ id: "owui", host: "owui", ports: [3000], enabled: true }],
		settings: { ...DEFAULT_SETTINGS },
		modelOptions: {
			[TEXT_ID]: { contextWindow: 65536 },
		},
	};
	setActiveConfig(config);
	shared.serverModelIds.clear();
	shared.compactModelIds.clear();
	shared.endpointKinds.clear();
	shared.modelBaseUrls.clear();
	let registered: any;
	const pi: any = {
		unregisterProvider: () => undefined,
		registerProvider: (_name: string, cfg: any) => {
			registered = cfg;
		},
	};
	const models = buildAndRegisterProvider(pi, scan, config, { persistCache: false });
	const byRaw = new Map(models.map((m) => [m.serverModelId, m]));
	const vision = byRaw.get(VISION_ID);
	const text = byRaw.get(TEXT_ID);
	const withCtx = byRaw.get(CONTEXT_ID);

	check("vision model registers image input", vision?.input.includes("image") === true, JSON.stringify(vision?.input));
	check("text model registers text input only", JSON.stringify(text?.input) === '["text"]', JSON.stringify(text?.input));
	check("missing num_ctx falls back to 32,768", vision?.contextWindow === 32768, String(vision?.contextWindow));
	check("num_ctx from list is used", withCtx?.contextWindow === 131072, String(withCtx?.contextWindow));
	check("contextWindow override wins over fallback", text?.contextWindow === 65536, String(text?.contextWindow));
	check("maxTokens capped by context when needed", (text?.maxTokens ?? 0) <= 65536, String(text?.maxTokens));
	check("registered name is cleaned", vision?.id.startsWith("vision-model (") === true, String(vision?.id));
	check("endpoint kind recorded", vision?.endpoint.kind === "openwebui", String(vision?.endpoint.kind));
	check("provider streamSimple wired", typeof registered?.streamSimple === "function");
}

// ── 7b) regression: contextWindow override/fallback stay Open-WebUI only ───
console.log("openwebui: context overrides do NOT touch other providers");
{
	const scan: ScanResult = {
		totalModels: 1,
		serversUp: 1,
		serversTotal: 1,
		endpoints: [
			{
				ok: true,
				serverId: "tower",
				label: "tower",
				host: "tower",
				port: 8080,
				baseUrl: "http://tower:8080/v1",
				server: "vllm",
				mode: "single",
				latencyMs: 1,
				models: [{ id: "raw-model", max_model_len: 131072 }],
				meta: new Map(),
			},
		],
	};
	const config: InfraConfig = {
		servers: [{ id: "tower", host: "tower", ports: [8080], enabled: true, contextWindow: 262144 }],
		settings: { ...DEFAULT_SETTINGS },
		modelOptions: { "raw-model": { contextWindow: 65536 } },
	};
	setActiveConfig(config);
	shared.serverModelIds.clear();
	shared.compactModelIds.clear();
	shared.endpointKinds.clear();
	shared.modelBaseUrls.clear();
	const pi: any = { unregisterProvider: () => undefined, registerProvider: () => undefined };
	const models = buildAndRegisterProvider(pi, scan, config, { persistCache: false });
	check(
		"vLLM keeps its server-reported max_model_len despite context overrides",
		models[0]?.contextWindow === 131072,
		String(models[0]?.contextWindow),
	);
}

// ── 8) older /v1 family (OpenAI-compatible route only) ─────────────────────
console.log("openwebui: /v1 API family fallback");
{
	const { server } = makeServer({ apiFamily: "v1", basePath: "" });
	// In this variant the server serves JSON models at /v1/models.
	server.removeAllListeners("request");
	server.on("request", (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const send = (code: number, body: unknown, type = "application/json") => {
			res.writeHead(code, { "content-type": type });
			res.end(typeof body === "string" ? body : JSON.stringify(body));
		};
		if (url.pathname === "/v1/models") return send(200, { object: "list", data: [row(VISION_ID, { vision: true })] });
		if (url.pathname === "/api/config") return send(200, { status: true, name: "Open WebUI", version: "0.9.0" });
		return send(404, { error: "not found" });
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	setActiveConfig({ servers: [], settings: { ...DEFAULT_SETTINGS }, modelOptions: {} } as InfraConfig);
	try {
		const srv = { id: "owui", host: "127.0.0.1", ports: [port], enabled: true };
		const ep = await fetchModelsFromEndpoint(srv, port, DEFAULT_SETTINGS, new Map());
		check("older /v1 scan succeeds", ep.ok === true, ep.error);
		check("older /v1 uses /v1 base", ep.baseUrl === `http://127.0.0.1:${port}/v1`, ep.baseUrl);
		check("older /v1 detected as openwebui", ep.server === "openwebui", ep.server);
	} finally {
		server.close();
	}
}

// ── 8b) registration: per-server context fallback precedence ──────────────
console.log("openwebui: per-server context fallback");
{
	const scan: ScanResult = {
		totalModels: 3,
		serversUp: 1,
		serversTotal: 1,
		endpoints: [
			{
				ok: true,
				serverId: "owui",
				label: "Open-WebUI",
				host: "owui",
				port: 3000,
				baseUrl: "http://owui:3000/api/v1",
				server: "openwebui",
				mode: "single",
				latencyMs: 1,
				models: [
					row(VISION_ID, { vision: true }),
					row(TEXT_ID),
					row(CONTEXT_ID, { numCtx: 131072 }),
				],
				meta: new Map(),
			},
		],
	};
	const config: InfraConfig = {
		servers: [{ id: "owui", host: "owui", ports: [3000], enabled: true, contextWindow: 262144 }],
		settings: { ...DEFAULT_SETTINGS },
		modelOptions: {},
	};
	setActiveConfig(config);
	shared.serverModelIds.clear();
	shared.compactModelIds.clear();
	shared.endpointKinds.clear();
	shared.modelBaseUrls.clear();
	const pi: any = { unregisterProvider: () => undefined, registerProvider: () => undefined };
	const models = buildAndRegisterProvider(pi, scan, config, { persistCache: false });
	const byRaw = new Map(models.map((m) => [m.serverModelId, m]));

	check(
		"server contextWindow fills models that report none",
		byRaw.get(VISION_ID)?.contextWindow === 262144,
		String(byRaw.get(VISION_ID)?.contextWindow),
	);
	check(
		"model-reported num_ctx wins over the server fallback",
		byRaw.get(CONTEXT_ID)?.contextWindow === 131072,
		String(byRaw.get(CONTEXT_ID)?.contextWindow),
	);
	check(
		"built-in fallback stays 32,768 without a server value",
		DEFAULT_CONTEXT_WINDOW === 32768,
		String(DEFAULT_CONTEXT_WINDOW),
	);

	// Per-model override still wins over the server fallback.
	const configOverride: InfraConfig = {
		...config,
		modelOptions: { [VISION_ID]: { contextWindow: 65536 } },
	};
	setActiveConfig(configOverride);
	const models2 = buildAndRegisterProvider(pi, scan, configOverride, { persistCache: false });
	const vision2 = models2.find((m) => m.serverModelId === VISION_ID);
	check(
		"per-model contextWindow wins over server fallback",
		vision2?.contextWindow === 65536,
		String(vision2?.contextWindow),
	);
}

// ── 10) warmup / metrics / modelOptions persistence ───────────────────────
console.log("openwebui: cross-feature isolation");
check("warmup disabled for openwebui", warmupEnabledFor("openwebui") === false);
check("cache_prompt unsupported for openwebui", cachePromptSupported("openwebui") === false);
check("warmup still enabled for llamacpp", warmupEnabledFor("llamacpp") === true);
{
	const mserver = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end("<html>Open WebUI</html>");
	});
	await new Promise<void>((r) => mserver.listen(0, "127.0.0.1", () => r()));
	const port = (mserver.address() as { port: number }).port;
	const baseUrl = `http://127.0.0.1:${port}/api/v1`;
	shared.endpointKinds.clear();
	shared.endpointKinds.set(baseUrl, "openwebui");
	const states: unknown[] = [];
	const metrics = createMetrics({
		isActive: () => true,
		pollIntervalMs: () => 10_000,
		enabled: () => true,
		onServerState: (_ctx, st) => states.push(st),
	});
	try {
		metrics.start({ model: { provider: "llama-infra", id: "m", baseUrl } } as any);
		await new Promise((r) => setTimeout(r, 80));
		check("no metrics request for openwebui (null state)", states.length === 0 || states.every((s) => s === null),
			JSON.stringify(states));
	} finally {
		metrics.stop();
		mserver.close();
	}
}
{
	const dir = mkdtempSync(join(tmpdir(), "llama-infra-owui-config-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		writeFileSync(
			join(dir, "llama-infra.json"),
			JSON.stringify({
				servers: [{ id: "owui", host: "mybox", ports: [3000], basePath: "/openwebui", probeOpenWebUIContext: true, contextWindow: "262144" }],
				modelOptions: {
					"media-model": { contextWindow: "65536" },
					"bad-model": { contextWindow: -5 },
				},
					settings: {},
			}),
		);
		const cfg = loadConfig();
		check("saved basePath loads", cfg.servers[0].basePath === "/openwebui", String(cfg.servers[0].basePath));
		check("saved probe flag loads", cfg.servers[0].probeOpenWebUIContext === true);
		check("saved server contextWindow loads", cfg.servers[0].contextWindow === 262144, String(cfg.servers[0].contextWindow));
		check("contextWindow string normalizes to number", cfg.modelOptions["media-model"].contextWindow === 65536,
			String(cfg.modelOptions["media-model"].contextWindow));
		check("invalid contextWindow dropped", cfg.modelOptions["bad-model"].contextWindow === undefined);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
}
setActiveConfig({
	servers: [],
	settings: { ...DEFAULT_SETTINGS },
	modelOptions: {
		"mixed-model": { contextWindow: 65536, maxTokens: 8192, vision: true },
		"only-ctx": { contextWindow: 131072 },
	},
}as InfraConfig);
check("clearModelContextWindow preserves siblings", clearModelContextWindow("mixed-model") === true);
{
	const cfg = shared.activeConfig!;
	check("contextWindow removed", cfg.modelOptions["mixed-model"].contextWindow === undefined);
	check("maxTokens preserved", cfg.modelOptions["mixed-model"].maxTokens === 8192);
	check("vision preserved", cfg.modelOptions["mixed-model"].vision === true);
	check("empty entry dropped", clearModelContextWindow("only-ctx") === true && cfg.modelOptions["only-ctx"] === undefined);
	check("missing entry is a no-op", clearModelContextWindow("nope") === false);
}

// ── 11) regression: per-model override keyed by the registered id ──────────
console.log("openwebui: per-model override keyed by the registered display id");
{
	const rawId = "acme/display-name";
	const rowModel: LlamaCppModel = {
		id: rawId,
		name: "My Model",
		object: "model",
		owned_by: "openai",
		info: { id: rawId, name: "My Model", version_id: "v1", params: {}, meta: { capabilities: {} } },
	};
	const scan: ScanResult = {
		totalModels: 1,
		serversUp: 1,
		serversTotal: 1,
		endpoints: [
			{
				ok: true,
				serverId: "owui",
				label: "Open-WebUI",
				host: "owui",
				port: 3000,
				baseUrl: "http://owui:3000/api/v1",
				server: "openwebui",
				mode: "single",
				latencyMs: 1,
				models: [rowModel],
				meta: new Map(),
			},
		],
	};
	const config: InfraConfig = {
		servers: [{ id: "owui", host: "owui", ports: [3000], enabled: true }],
		settings: { ...DEFAULT_SETTINGS },
		modelOptions: {},
	};
	setActiveConfig(config);
	shared.serverModelIds.clear();
	shared.compactModelIds.clear();
	const pi: any = { unregisterProvider: () => undefined, registerProvider: () => undefined };
	const first = buildAndRegisterProvider(pi, scan, config, { persistCache: false })[0];
	check("registered display id differs from the raw id", first.id !== rawId, first.id);
	// What the server menu saves: the registered model id.
	config.modelOptions[first.id] = { contextWindow: 8192 };
	setActiveConfig(config);
	const second = buildAndRegisterProvider(pi, scan, config, { persistCache: false })[0];
	check(
		"override saved under the registered id is applied",
		second.contextWindow === 8192,
		`${second.contextWindow} (key=${first.id})`,
	);
	// A raw-id key still works for hand-edited configs.
	const rawKeyConfig: InfraConfig = {
		...config,
		modelOptions: { [rawId]: { contextWindow: 16384 } },
	};
	setActiveConfig(rawKeyConfig);
	const third = buildAndRegisterProvider(pi, scan, rawKeyConfig, { persistCache: false })[0];
	check("raw-id override key still applies", third.contextWindow === 16384, String(third.contextWindow));
	// The exact registered key wins when both exist.
	const bothConfig: InfraConfig = {
		...config,
		modelOptions: { [rawId]: { contextWindow: 16384 }, [first.id]: { contextWindow: 8192 } },
	};
	setActiveConfig(bothConfig);
	const fourth = buildAndRegisterProvider(pi, scan, bothConfig, { persistCache: false })[0];
	check("registered-id override wins when both keys exist", fourth.contextWindow === 8192, String(fourth.contextWindow));
}

// ── 12) regression: server-reported max_tokens is capped by the context ────
console.log("openwebui: server-reported max_tokens respects the context cap");
{
	const rawId = "acme/reported-max";
	const scan: ScanResult = {
		totalModels: 1,
		serversUp: 1,
		serversTotal: 1,
		endpoints: [
			{
				ok: true,
				serverId: "owui",
				label: "Open-WebUI",
				host: "owui",
				port: 3000,
				baseUrl: "http://owui:3000/api/v1",
				server: "openwebui",
				mode: "single",
				latencyMs: 1,
				models: [
					{
						id: rawId,
						name: "Reported Max",
						info: { params: { num_ctx: 8192 }, meta: { capabilities: {} } },
						max_tokens: 32768,
					},
				],
				meta: new Map(),
			},
		],
	};
	const config: InfraConfig = {
		servers: [{ id: "owui", host: "owui", ports: [3000], enabled: true }],
		settings: { ...DEFAULT_SETTINGS },
		modelOptions: {},
	};
	setActiveConfig(config);
	shared.serverModelIds.clear();
	shared.compactModelIds.clear();
	const pi: any = { unregisterProvider: () => undefined, registerProvider: () => undefined };
	const m = buildAndRegisterProvider(pi, scan, config, { persistCache: false })[0];
	check("contextWindow comes from num_ctx", m.contextWindow === 8192, String(m.contextWindow));
	check("server-reported max_tokens is clamped to the context", m.maxTokens === 8192, String(m.maxTokens));
}

// ── 13) discovery regressions ──────────────────────────────────────────────
console.log("openwebui: discovery fallbacks");
{
	// (a) plain /v1 list + /api/config identity, no readable /api/v1 list.
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const send = (code: number, body: unknown, type = "application/json") => {
			res.writeHead(code, { "content-type": type });
			res.end(typeof body === "string" ? body : JSON.stringify(body));
		};
		if (url.pathname === "/v1/models") {
			return send(200, { object: "list", data: [{ id: "plain-model", object: "model", owned_by: "llama.cpp" }] });
		}
		if (url.pathname === "/api/config") return send(200, { status: true, name: "Open WebUI", version: "0.14.3" });
		if (url.pathname === "/api/v1/models") return send(404, { detail: "not found" });
		return send(404, { error: "not found" });
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	try {
		setActiveConfig({ servers: [], settings: { ...DEFAULT_SETTINGS }, modelOptions: {} } as InfraConfig);
		const ep = await fetchModelsFromEndpoint(
			{ id: "owui", host: "127.0.0.1", ports: [port], enabled: true },
			port,
			DEFAULT_SETTINGS,
			new Map(),
		);
		check("plain /v1 list is discovered", ep.ok === true, ep.error);
		check("plain /v1 list with Open-WebUI config identifies the kind", ep.server === "openwebui", ep.server);
		check("keeps the working /v1 baseUrl", ep.baseUrl === `http://127.0.0.1:${port}/v1`, ep.baseUrl);
	} finally {
		server.close();
	}
}
{
	// (b) signature changes when the API family changes, even with the same list.
	const mk = (baseUrl: string): ScanResult["endpoints"][number] => ({
		ok: true,
		serverId: "owui",
		label: "Open-WebUI",
		host: "owui",
		port: 3000,
		baseUrl,
		server: "openwebui",
		mode: "single",
		latencyMs: 1,
		models: [row(TEXT_ID)],
		meta: new Map(),
	});
	const { modelsSignature } = await import("../src/scan.ts");
	const sigV1 = modelsSignature([mk("http://owui:3000/v1")]);
	const sigApi = modelsSignature([mk("http://owui:3000/api/v1")]);
	check("signature changes when the API family changes", sigV1 !== sigApi, `${sigV1} vs ${sigApi}`);
}
{
	// (c) a 503 from /v1 is a loading state; /api/v1 is not probed.
	let apiV1Hits = 0;
	const server = http.createServer((req, res) => {
		if (req.url?.startsWith("/v1/models")) {
			res.writeHead(503, { "content-type": "application/json" });
			return res.end(JSON.stringify({ error: "model is loading" }));
		}
		if (req.url?.startsWith("/api/v1/models")) apiV1Hits++;
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "not found" }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	try {
		const ep = await fetchModelsFromEndpoint(
			{ id: "local", host: "127.0.0.1", ports: [port], enabled: true },
			port,
			DEFAULT_SETTINGS,
			new Map(),
		);
		check("503 keeps the endpoint in loading state", ep.loading === true && ep.ok === false, `${ep.loading}/${ep.ok}`);
		check("loading /v1 response does not trigger an /api/v1 fallback", apiV1Hits === 0, String(apiV1Hits));
	} finally {
		server.close();
	}
}
{
	// (d) a throwing /api/v1 fallback must not mask the original /v1 error.
	const server = http.createServer((req, res) => {
		if (req.url?.startsWith("/v1/models")) {
			res.writeHead(401, { "content-type": "application/json" });
			return res.end(JSON.stringify({ error: "unauthorized" }));
		}
		// /api/v1/models: reset the socket to simulate a network error.
		req.socket.destroy();
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	try {
		const ep = await fetchModelsFromEndpoint(
			{ id: "local", host: "127.0.0.1", ports: [port], enabled: true },
			port,
			DEFAULT_SETTINGS,
			new Map(),
		);
		check("original /v1 401 error survives a failed fallback", /401/.test(ep.error ?? ""), String(ep.error));
	} finally {
		server.close();
	}
}

if (failures > 0) {
	console.error(`openwebui tests failed: ${failures}`);
	process.exit(1);
}
console.log("openwebui: all checks passed ✅");
