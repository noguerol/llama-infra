// Discovery engine: probes /v1/models + /props + LM Studio REST + /proc scan,
// classifies server kind, and computes per-model metadata. All functions are
// module-level (no shared closure) — easy to lazy-load.

import * as http from "node:http";
import * as https from "node:https";
import { readFileSync, readdirSync } from "node:fs";
import { baseName, isLocalHost, modelOptionsFor, serverBaseUrl, serverLabel, serverRootUrl, shared, tlsInsecureForUrl } from "./core.ts";
import { REQUEST_FAMILY, requestHostname, requestPort, tlsRequestOptions } from "./net.ts";
import type {
	EndpointResult,
	HttpResult,
	LlamaCppModel,
	LlamaCppModelsResponse,
	LmStudioModelInfo,
	LmStudioModelsResponse,
	LocalServerInfo,
	ModelMetadata,
	ParsedServerArgs,
	ScanResult,
	ServerConfig,
	ServerKind,
	ServerProps,
	SettingsConfig,
} from "./types.ts";

// ── GGUF quant tag extraction ──────────────────────────────────────────────
const QUANT_TAG_RE =
	/[-._\s]?((?:UD-|KL1-)?(?:I?Q[1-8][._][0-9A-Z_]+|IQ[1-4]_[0-9A-Z]+|TQ[1-4]_[0-9]|F16|F32|BF16|FP16|FP32|MXFP4[0-9A-Z_]*))$/i;

export function extractQuantTag(filenameOrId: string): string | undefined {
	const colon = filenameOrId.lastIndexOf(":");
	if (colon > 0) {
		const suffix = filenameOrId.slice(colon + 1);
		if (/^(I?Q[1-8]_|TQ[1-4]_|F16|F32|BF16|FP16|MXFP4)/i.test(suffix)) return suffix.toUpperCase();
	}
	const base = baseName(filenameOrId).replace(/\.(gguf|ggml)$/i, "");
	const match = base.match(QUANT_TAG_RE);
	return match?.[1]?.toUpperCase();
}

// ── llama-server flag parsing ──────────────────────────────────────────────
export function parseServerArgs(tokens: string[]): ParsedServerArgs {
	const out: ParsedServerArgs = {};
	let textOnly = false;
	const take = (i: number): string | undefined => {
		const v = tokens[i + 1];
		return v && !v.startsWith("-") ? v : undefined;
	};
	for (let i = 0; i < tokens.length; i++) {
		let tok = tokens[i];
		if (!tok.startsWith("-")) continue;
		let inline: string | undefined;
		const eq = tok.indexOf("=");
		if (eq > 0) {
			inline = tok.slice(eq + 1);
			tok = tok.slice(0, eq);
		}
		const val = inline ?? take(i);
		const t = tok.toLowerCase();
		if (t === "--cache-type-k" || t === "-ctk") out.cacheK = (val ?? "").toLowerCase() || undefined;
		else if (t === "--cache-type-v" || t === "-ctv") out.cacheV = (val ?? "").toLowerCase() || undefined;
		else if (t === "--model-draft" || t === "-md" || t === "--hf-repo-draft" || t === "-hfrd") {
			out.hasDraft = true;
			if (val) out.draft = baseName(val);
		} else if (t === "--mmproj") {
			out.hasMmproj = true;
			if (val) out.mmprojPath = val;
		} else if (t === "--language-model-only") textOnly = true;
		else if (t === "--limit-mm-per-prompt" || t === "--limit_mm_per_prompt") {
			const limit = imageLimitFromArg(val);
			if (limit !== undefined) out.acceptsImages = limit > 0;
		}
	}
	if (textOnly) out.acceptsImages = false;
	return out;
}

/** Parse vLLM's --limit-mm-per-prompt value: JSON map ({"image":2}) or the
 *  legacy comma-separated key=value form (image=2). Returns the image limit, or
 *  undefined when there is no image entry. */
function imageLimitFromArg(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	let limit: unknown;
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object") limit = (parsed as Record<string, unknown>).image;
	} catch {
		// legacy key=value form below
	}
	if (limit === undefined) {
		for (const part of raw.split(",")) {
			const [k, v] = part.split("=").map((s) => s.trim());
			if (k === "image") {
				limit = v;
				break;
			}
		}
	}
	const n = typeof limit === "number" ? limit : parseInt(String(limit), 10);
	return Number.isFinite(n) ? n : undefined;
}

// ── Local /proc scan (loopback only) ───────────────────────────────────────
/** `--port N` / `--port=N`; undefined when absent or unparsable. */
function portFromArgs(args: string[]): number | undefined {
	const i = args.indexOf("--port");
	if (i >= 0) {
		const port = parseInt(args[i + 1] ?? "", 10);
		if (!Number.isNaN(port)) return port;
	}
	for (const arg of args) {
		if (!arg.startsWith("--port=")) continue;
		const port = parseInt(arg.slice("--port=".length), 10);
		if (!Number.isNaN(port)) return port;
	}
	return undefined;
}

/** vLLM/ROCm engines run as `python -m vllm…` or `VLLM::EngineCore`; renamed
 *  wrappers are caught by the flag surface in looksLikeOpenAiEngine(). */
function looksLikeVllmProcess(args: string[]): boolean {
	const joined = args.join("\0").toLowerCase();
	return joined.includes("vllm");
}

export function looksLikeOpenAiEngine(args: string[]): boolean {
	const joined = args.join("\0").toLowerCase();
	if (joined.includes("vllm") || joined.includes("sglang")) return true;
	const has = (f: string) => args.some((a) => a === f || a.startsWith(f + "="));
	if (!has("--served-model-name")) return false;
	return has("--max-model-len") || has("--tensor-parallel-size") || has("--gpu-memory-utilization") || has("--kv-cache-dtype") || has("--limit-mm-per-prompt") || has("--language-model-only");
}

export function scanLocalServers(): Map<number, LocalServerInfo> {
	const found = new Map<number, LocalServerInfo>();
	let pids: string[] = [];
	try {
		pids = readdirSync("/proc");
	} catch {
		return found; // not Linux
	}
	for (const pid of pids) {
		if (!/^\d+$/.test(pid)) continue;
		try {
			const args = readFileSync(`/proc/${pid}/cmdline`, "utf-8").split("\0").filter(Boolean);
			const bin = (args[0] ?? "").split("/").pop() ?? "";
			const isLlama = bin.startsWith("llama-server");
			if (!isLlama && !looksLikeVllmProcess(args) && !looksLikeOpenAiEngine(args)) continue;
			const port = portFromArgs(args);
			if (port === undefined) continue;
			// OpenAI-compatible wrappers expose no GGUF flags; only the port and the
			// vision-relevant args parsed above (acceptsImages) apply.
			const parsed = parseServerArgs(args);
			found.set(port, { port, ...parsed });
		} catch {
			// process vanished between readdir and read — ignore
		}
	}
	return found;
}

// ── HTTP client (node:http, no fetch) ──────────────────────────────────────
function httpRequest(
	method: string,
	url: string,
	body?: string,
	timeoutMs = 2000,
	apiKey?: string,
): Promise<HttpResult> {
	return new Promise((resolve, reject) => {
		const parsed = new URL(url);
		const isHttps = parsed.protocol === "https:";
		const mod = isHttps ? https : http;
		const headers: http.OutgoingHttpHeaders = {
			Accept: "application/json, text/plain",
			"User-Agent": "pi-llama-infra/1.0",
		};
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		if (body) {
			headers["Content-Type"] = "application/json";
			headers["Content-Length"] = Buffer.byteLength(body).toString();
		}
		const options: http.RequestOptions = {
			// IPv6 literals lose their URL brackets here; the port defaults by scheme.
			hostname: requestHostname(parsed),
			port: requestPort(parsed),
			path: parsed.pathname + parsed.search,
			method,
			headers,
			timeout: timeoutMs,
			// Dual-stack DNS: IPv6-only hosts (and IPv6 tailnet addresses) used to
			// fail with getaddrinfo ENOTFOUND while this was pinned to family 4.
			family: REQUEST_FAMILY,
			// Self-signed certificates are accepted only for servers that opted in.
			...tlsRequestOptions(tlsInsecureForUrl(parsed)),
			agent: new (isHttps ? https.Agent : http.Agent)({ keepAlive: false, maxSockets: 1 }),
		};

		const req = mod.request(options, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () =>
				resolve({
					status: res.statusCode ?? 0,
					body: Buffer.concat(chunks).toString("utf-8"),
					contentType: res.headers["content-type"],
				}),
			);
		});

		req.on("error", (err: Error) => reject(err));
		req.on("timeout", () => {
			req.destroy();
			reject(new Error(`Timeout after ${timeoutMs}ms`));
		});

		if (body) req.write(body);
		req.end();
	});
}

export async function httpGet(url: string, timeoutMs: number, apiKey?: string): Promise<HttpResult> {
	try {
		return await httpRequest("GET", url, undefined, timeoutMs, apiKey);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ECONNREFUSED" || code === "ENOTFOUND") throw err;
		await new Promise((r) => setTimeout(r, 250));
		return await httpRequest("GET", url, undefined, timeoutMs, apiKey);
	}
}

export function isNetworkError(msg: string): boolean {
	return /timeout|socket hang up|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPROTO|ERR_SSL|ERR_TLS|SELF_SIGNED|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY|DEPTH_ZERO|wrong version number|unable to verify|self[- ]signed|certificate/i.test(msg);
}

// ── Model display names ────────────────────────────────────────────────────
export function cleanModelName(rawId: string): string {
	// Shared suffix-stripping regexes. Applied to the base name (before the
	// tag) so they work whether or not a tag follows.
	const suffixes: RegExp[] = [
		/\.(gguf|ggml)(?:\.tar)?$/i,
		/[-_.][Ff](?:16|32)$/i,
		/[-_.][Qq]2_[Kk]$/i,
		/[-_.][Qq]3_[Kk]_[SLM]$/i,
		/[-_.][Qq]4_[01]|[-_.][Qq]4_[Kk]_[MS]$/i,
		/[-_.][Qq]5_[0K]_[MS]$/i,
		/[-_.][Qq]6_[Kk](_[A-Z])?$/i,
		/[-_.][Qq]8_[0O]$/i,
		// Packaging token without a file extension (…-Orca-v5.0-GGUF).
		/[-_.](?:gguf|ggml)$/i,
		// Flavor words (Uncensored, Instruct, Alpaca, Base, MoE, …) are NOT stripped:
		// they are the only difference between a fine-tune and the model it came
		// from, so stripping them made a swapped model register under the previous
		// model's name (…-Flash-Next-Uncensored → "…-Flash-Next") and the two
		// endpoints became indistinguishable in /model and in modelOptions keys.
		/-(?:v[0-9.]+)(?:-[a-zA-Z0-9]+)*$/i,
		/-+$/,
	];
	function stripSuffixes(name: string): string {
		let n = name;
		for (const re of suffixes) n = n.replace(re, "");
		return n.trim();
	}

	// If the id contains a (host:port) tag, handle it specially: the tag may
	// contain a "/" (e.g. "Qwen (gpu-host:8000/)") or the id may have a path
	// prefix (e.g. "/models/Qwen (gpu-host:8000)"). In both cases, extract the
	// tag, clean the base name (strip path + quant suffixes), and re-attach
	// the tag with the "/" stripped.
	const tagMatch = rawId.match(/\(([^)]*)\)$/);
	if (tagMatch) {
		const base = rawId.slice(0, tagMatch.index);
		const tagInner = tagMatch[1];
		// Clean the base name: strip path prefix, trim, then quant/format suffixes.
		let cleanBase = base.split("/").pop()?.trim() || base;
		cleanBase = stripSuffixes(cleanBase);
		// Clean the tag: strip trailing slashes.
		const cleanTag = tagInner.replace(/\/+$/, "");
		// If the base is empty, don't prepend a space before the tag.
		const prefix = cleanBase ? `${cleanBase} ` : "";
		return `${prefix}(${cleanTag})`;
	}
	let name = rawId.split("/").pop() || rawId;
	name = stripSuffixes(name);
	return name || rawId;
}

// ── /props + LM Studio catalog ─────────────────────────────────────────────
/**
 * halogen (owned_by:"halogen") is a proprietary OpenAI-compatible engine: it
 * publishes neither /props nor meta.n_ctx in /v1/models — the context lives
 * only in /health (context / slot_ctx), and its vision capability only in
 * /health.vision.enabled. Without this the registration chain falls back to
 * 32768 and pi compacts way too early, and images are rejected because pi
 * thinks the model is text-only. Probe /health once per scan and graft the
 * numbers onto the model entries.
 */
export interface EngineHealth {
	/** Served context (slot_ctx preferred, else context). */
	context?: number;
	/** /health.vision.enabled — halogen serves images when true. */
	vision?: boolean;
}

/** Read GET /health (halogen-flash-server). Returns undefined when the server
 *  has no /health or does not answer. */
export async function fetchEngineHealth(
	baseUrl: string,
	timeoutMs: number,
	apiKey?: string,
): Promise<EngineHealth | undefined> {
	const rootUrl = baseUrl.replace(/\/v1\/?$/, "");
	// /health probes the engine (seconds when busy); the generic 2 s discovery
	// timeout is too short for it. Give this one a floor of 8 s.
	const probeMs = Math.max(timeoutMs, 8000);
	try {
		const { status, body } = await httpGet(`${rootUrl}/health`, probeMs, apiKey);
		if (status < 200 || status >= 300) return undefined;
		const h = JSON.parse(body) as {
			context?: number;
			slot_ctx?: number;
			vision?: { enabled?: boolean };
		};
		const out: EngineHealth = {};
		const ctx = h.slot_ctx ?? h.context;
		if (typeof ctx === "number" && ctx > 0) out.context = ctx;
		if (h.vision?.enabled === true) out.vision = true;
		return out;
	} catch {
		// no /health
		return undefined;
	}
}

export async function applyHalogenHealth(
	baseUrl: string,
	models: LlamaCppModel[],
	timeoutMs: number,
	apiKey?: string,
	hostKey?: string,
): Promise<EngineHealth | undefined> {
	const health = await fetchEngineHealth(baseUrl, timeoutMs, apiKey);
	let ctx = health?.context;
	if (hostKey) {
		if (ctx !== undefined) shared.halogenCtx.set(hostKey, ctx);
		else ctx = shared.halogenCtx.get(hostKey); // transient miss: do not regress to 32768
	}
	if (typeof ctx === "number" && ctx > 0) {
		for (const m of models) {
			m.meta = { ...(m.meta ?? {}), n_ctx: m.meta?.n_ctx ?? ctx };
			m.max_model_len = m.max_model_len ?? ctx;
		}
	}
	return health;
}

export async function fetchServerProps(
	baseUrl: string,
	timeoutMs: number,
	apiKey?: string,
	model?: string,
): Promise<ServerProps | undefined> {
	const rootUrl = baseUrl.replace(/\/v1\/?$/, "");
	let url = `${rootUrl}/props`;
	if (model !== undefined) url += `?model=${encodeURIComponent(model)}&autoload=false`;
	try {
		const { status, body } = await httpGet(url, timeoutMs, apiKey);
		if (status >= 200 && status < 300) return JSON.parse(body) as ServerProps;
	} catch {
		// no /props → plain OpenAI-compatible server
	}
	return undefined;
}

/** One entry of `GET /slots` (llama.cpp and its forks). */
export interface ServerSlot {
	model?: string;
	speculative?: boolean;
	n_ctx?: number;
}

/**
 * `GET /slots`. gufo reports speculative decoding here and nowhere else: its
 * `/props` is a placeholder (so neither `model.draft_path` nor
 * `default_generation_settings.speculative` can fire) and a containerized gufo
 * is invisible to the /proc arg scan, so `/slots[].speculative` is the only
 * signal that survives all of its deployment shapes.
 */
export async function fetchServerSlots(
	baseUrl: string,
	timeoutMs: number,
	apiKey?: string,
): Promise<ServerSlot[] | undefined> {
	const rootUrl = baseUrl.replace(/\/v1\/?$/, "");
	try {
		const { status, body } = await httpGet(`${rootUrl}/slots`, timeoutMs, apiKey);
		if (status >= 200 && status < 300) {
			const parsed = JSON.parse(body) as unknown;
			return Array.isArray(parsed) ? (parsed as ServerSlot[]) : undefined;
		}
	} catch {
		// no /slots route → nothing to learn about speculative decoding
	}
	return undefined;
}

/** The slot describing `rawId`: gufo names the slot's model, but a single-slot
 *  server (gufo's `--sessions 1`) is unambiguous even when the name differs. */
export function slotForModel(slots: ServerSlot[] | undefined, rawId: string): ServerSlot | undefined {
	if (!slots || slots.length === 0) return undefined;
	return slots.find((s) => s.model === rawId) ?? (slots.length === 1 ? slots[0] : undefined);
}

export function lmStudioKey(info: LmStudioModelInfo): string | undefined {
	return info.key ?? info.id;
}

export function lmStudioQuantName(info: LmStudioModelInfo | undefined): string | undefined {
	if (!info) return undefined;
	const q = info.quantization;
	if (typeof q === "string") return q || undefined;
	return q?.name ?? undefined;
}

export function lmStudioContextLength(info: LmStudioModelInfo | undefined): number | undefined {
	if (!info) return undefined;
	const loadedCtx = info.loaded_instances?.find((inst) => typeof inst.config?.context_length === "number")?.config?.context_length;
	return loadedCtx ?? info.max_context_length;
}

function isLmStudioModelInfo(value: unknown): value is LmStudioModelInfo {
	const m = value as LmStudioModelInfo | undefined;
	if (!m || typeof m !== "object") return false;
	return Boolean(
		m.key ||
			m.id ||
			m.display_name ||
			m.compatibility_type ||
			m.format ||
			m.loaded_instances ||
			typeof m.max_context_length === "number" ||
			m.capabilities,
	);
}

export async function fetchLmStudioCatalog(
	baseUrl: string,
	timeoutMs: number,
	apiKey?: string,
): Promise<LmStudioModelInfo[] | undefined> {
	const rootUrl = baseUrl.replace(/\/v1\/?$/, "");
	for (const path of ["/api/v1/models", "/api/v0/models"]) {
		try {
			const { status, body } = await httpGet(`${rootUrl}${path}`, timeoutMs, apiKey);
			if (status < 200 || status >= 300) continue;
			const payload = JSON.parse(body) as LmStudioModelsResponse;
			const models = Array.isArray(payload.models) ? payload.models : Array.isArray(payload.data) ? payload.data : undefined;
			if (models && models.length > 0 && models.some(isLmStudioModelInfo)) return models;
		} catch {
			// Not LM Studio, or older server without the REST metadata endpoint.
		}
	}
	return undefined;
}

function buildLmStudioCatalogMap(catalog: LmStudioModelInfo[]): Map<string, LmStudioModelInfo> {
	const map = new Map<string, LmStudioModelInfo>();
	const add = (key: string | undefined, info: LmStudioModelInfo) => {
		const k = key?.trim().toLowerCase();
		if (k && !map.has(k)) map.set(k, info);
	};
	for (const info of catalog) {
		add(lmStudioKey(info), info);
		add(info.key, info);
		add(info.id, info);
		add(info.selected_variant, info);
		add(info.display_name, info);
		for (const variant of info.variants ?? []) add(variant, info);
		for (const inst of info.loaded_instances ?? []) add(inst.id, info);
	}
	return map;
}

function enrichWithLmStudioCatalog(models: LlamaCppModel[], catalog: LmStudioModelInfo[]): LlamaCppModel[] {
	const byKey = buildLmStudioCatalogMap(catalog);
	return models.map((model) => {
		const rawId = String(model.id ?? "");
		const info = byKey.get(rawId.toLowerCase()) ?? byKey.get(baseName(rawId).toLowerCase());
		if (!info) return model;
		return { ...model, display_name: info.display_name ?? model.display_name, lmStudio: info };
	});
}

// ── Server kind detection ──────────────────────────────────────────────────
/** gufo (a llama.cpp fork) names itself per model, and its /props is a 400 without
 *  `?model=` plus a placeholder with it, so identity can only come from the model
 *  list. Shared with the scan loop, which probes before detection runs. */
function isGufoModelList(models: LlamaCppModel[]): boolean {
	return models.some((m) => String(m.owned_by ?? "").toLowerCase() === "gufo");
}

/** basalt (https://github.com/jesdga95/basalt) names itself per model
 *  (`owned_by: "basalt"`) and in /props (`build_info: "basalt <version>"`). */
function isBasaltModelList(models: LlamaCppModel[]): boolean {
	return models.some((m) => String(m.owned_by ?? "").toLowerCase() === "basalt");
}

/** True when the model rows carry a clear identifier for another supported
 *  engine, so /api/config need not be consulted (e.g. llama.cpp, vLLM, gufo). */
function hasEngineModelIdentity(models: LlamaCppModel[]): boolean {
	const known = new Set([
		"vllm",
		"gufo",
		"basalt",
		"halogen",
		"zinc",
		"lmstudio",
	]);
	return models.some((m) => {
		const owner = String(m.owned_by ?? "").toLowerCase();
		if (known.has(owner)) return true;
		if (m.meta?.n_ctx !== undefined || m.meta?.n_ctx_train !== undefined) return true;
		if (m.max_model_len !== undefined || m.context_length !== undefined || m.context_window !== undefined) return true;
		if (m.lmStudio !== undefined) return true;
		if (String(m.owned_by ?? "").toLowerCase().includes("lmstudio")) return true;
		return false;
	});
}

/** Open-WebUI rows carry an `info` metadata card (`version_id`, `access_grants`,
 *  `params`, `meta.capabilities`) that no other supported server emits. */
export function isOpenWebUIModelList(models: LlamaCppModel[]): boolean {
	return models.some((m) => {
		const info = m.info;
		if (!info || typeof info !== "object") return false;
		return Boolean(
			info.version_id !== undefined ||
			(Array.isArray(info.access_grants) && info.access_grants.length > 0) ||
			(info.meta && typeof info.meta === "object" && typeof info.meta.capabilities === "object") ||
			(info.params && typeof info.params === "object" && ("num_ctx" in info.params || "model_controls" in info.params))
		);
	});
}

export async function detectServerKind(
	_baseUrl: string,
	models: LlamaCppModel[],
	props: ServerProps | undefined,
	lmStudioCatalog?: LmStudioModelInfo[],
): Promise<ServerKind | "unknown"> {
	const serverName = String(props?.server?.name ?? props?.build_info ?? "").toLowerCase();
	if (serverName.startsWith("luce")) return "lucebox";
	if (serverName.startsWith("dwarf") || serverName.startsWith("ds4")) return "dwarfstar";
	if (serverName.startsWith("basalt") || props?.basalt !== undefined) return "basalt";
	if (isOpenWebUIModelList(models)) return "openwebui";
	if (models.length > 0 && models[0].owned_by === "zinc") return "zinc";
	if (models.some((m) => String(m.owned_by ?? "").toLowerCase().includes("lmstudio"))) return "lmstudio";
	if (lmStudioCatalog && lmStudioCatalog.length > 0) return "lmstudio";
	if (models.some((m) => m.lmStudio)) return "lmstudio";
	// vLLM exposes owned_by:"vllm" + max_model_len (no /props, no meta.n_ctx).
	if (models.some((m) => String(m.owned_by ?? "").toLowerCase() === "vllm")) return "vllm";
	// basalt exposes owned_by:"basalt" + meta.n_ctx/context_length, and its
	// /props is "build_info": "basalt <version>" (checked above).
	if (isBasaltModelList(models)) return "basalt";
	// gufo exposes owned_by:"gufo" + context_length (its /props is a placeholder).
	if (isGufoModelList(models)) return "gufo";
	if (models.length > 0) return "llamacpp";
	return "unknown";
}

// ── DwarfStar probe ────────────────────────────────────────────────────────
export async function probeDs4Server(
	ep: EndpointResult,
	timeoutMs: number,
	apiKey?: string,
): Promise<EndpointResult> {
	const chatUrl = `${ep.baseUrl}/chat/completions`;
	const tryProbe = async (model?: string): Promise<string | null> => {
		const reqBody: Record<string, unknown> = {
			messages: [{ role: "user", content: "ping" }],
			max_tokens: 1,
		};
		if (model) reqBody.model = model;
		try {
			const res = await httpRequest("POST", chatUrl, JSON.stringify(reqBody), timeoutMs, apiKey);
			if (res.status < 200 || res.status >= 300) return null;
			const p = JSON.parse(res.body) as { model?: string };
			return p.model ?? model ?? "ds4-model";
		} catch {
			return null;
		}
	};

	try {
		let modelName = await tryProbe();
		if (!modelName) modelName = await tryProbe("ping");
		if (modelName) {
			ep.ok = true;
			ep.error = undefined;
			ep.loading = false;
			ep.server = "dwarfstar";
			ep.mode = "single";
			ep.models = [{ id: modelName, name: modelName }];
			ep.meta.set(modelName, { quant: extractQuantTag(modelName) });
			return ep;
		}
		ep.error = "ds4 probe: no response from /v1/chat/completions";
		return ep;
	} catch (error) {
		ep.error = `ds4 probe: ${error instanceof Error ? error.message : String(error)}`;
		return ep;
	}
}

// ── Per-model metadata ─────────────────────────────────────────────────────
export function buildModelMetadata(
	rawId: string,
	entry: LlamaCppModel,
	props: ServerProps | undefined,
	local: LocalServerInfo | undefined,
	kind?: ServerKind | "unknown",
	health?: { vision?: boolean },
	slot?: ServerSlot,
): ModelMetadata {
	const meta: ModelMetadata = {};

	// Quant: GGUF filename / router id / vLLM `root` / LM Studio metadata.
	const sourcePath = entry.path ?? entry.root ?? props?.model_path ?? rawId;
	meta.quant = extractQuantTag(sourcePath) ?? lmStudioQuantName(entry.lmStudio)?.toUpperCase();

	// Vision.
	if (entry.architecture?.input_modalities?.includes("image")) meta.vision = true;
	if (meta.vision === undefined && props?.modalities?.vision === true) meta.vision = true;
	if (!meta.vision && (entry.lmStudio?.capabilities?.vision === true || entry.lmStudio?.type === "vlm")) {
		meta.vision = true;
	}
	// Open-WebUI publishes text/image as booleans under info.meta.capabilities;
	// file_upload is not vision.
	if (kind === "openwebui" && entry.info?.meta?.capabilities?.vision === true) meta.vision = true;
	// halogen publishes neither /props nor architecture.input_modalities: its
	// vision capability lives only in /health.vision.enabled.
	if (!meta.vision && health?.vision) meta.vision = true;
	if (!meta.vision && local?.hasMmproj) meta.vision = true;
	// Local engine args are ground truth for OpenAI-compatible engines:
	// --language-model-only makes vLLM answer 400 'At most 0 image(s)', while
	// --limit-mm-per-prompt {"image":N} with N>0 means images are accepted.
	if (local?.acceptsImages !== undefined) meta.vision = local.acceptsImages;

	// Drafter.
	const argsInfo = entry.status?.args ? parseServerArgs(entry.status.args) : undefined;
	if (argsInfo?.draft) meta.drafter = argsInfo.draft;
	else if (argsInfo?.hasDraft) meta.drafter = "draft model";
	if (!meta.drafter) {
		const draftPath = props?.model?.draft_path ?? props?.draft_path;
		if (draftPath) meta.drafter = baseName(draftPath);
		else if (props?.default_generation_settings?.speculative === true) meta.drafter = "speculative";
	}
	if (!meta.drafter && local?.draft) meta.drafter = local.draft;
	else if (!meta.drafter && local?.hasDraft) meta.drafter = "draft model";
	// gufo spells speculative decoding `--speculative mtp --mtp-model …`, which
	// parseServerArgs has never seen, its /props placeholder cannot express it, and
	// a container hides the process anyway. /slots[].speculative is the surviving
	// signal, translated onto llama.cpp's existing "speculative" label so the 🚀
	// badge, /llama-infra list and the models cache need no gufo branch.
	if (!meta.drafter && kind === "gufo" && slot?.speculative === true) meta.drafter = "speculative";

	// Manual overrides win: vLLM publishes neither modalities nor drafter.
	const override = modelOptionsFor(rawId);
	if (override?.vision !== undefined) meta.vision = override.vision;
	if (override?.drafter !== undefined) meta.drafter = override.drafter;

	// KV cache quantization is GGUF/llama.cpp-specific (vLLM has no /props, no cache flags).
	if (kind === "llamacpp" || props !== undefined) {
		meta.cacheK = argsInfo?.cacheK ?? local?.cacheK ?? props?.cache_type_k?.toLowerCase();
		meta.cacheV = argsInfo?.cacheV ?? local?.cacheV ?? props?.cache_type_v?.toLowerCase();
	}
	// basalt publishes neither /props cache types nor GGUF flags: the KV type is
	// the `kv` field of the model row's `basalt` card (the engine's --kv value).
	if (kind === "basalt") {
		const kv = typeof entry.basalt?.kv === "string" ? entry.basalt.kv.toLowerCase() : undefined;
		if (kv) {
			meta.cacheK = kv;
			meta.cacheV = kv;
		}
	}

	// Router / LM Studio load status.
	if (entry.status?.value) meta.routerStatus = entry.status.value;
	else if (entry.lmStudio?.state && entry.lmStudio.state !== "loaded") meta.routerStatus = entry.lmStudio.state;

	return meta;
}

// ── Open-WebUI probing ────────────────────────────────────────────────────
/** JSON object guard: Open-WebUI SPA routes can answer 200 text/html. */
function parseJsonObject(body: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(body) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/** Fetch Open-WebUI identity from `<baseRoot>/api/config`. */
export async function fetchOpenWebUIConfig(
	rootUrl: string,
	timeoutMs: number,
	apiKey?: string,
): Promise<{ name?: string; version?: string } | undefined> {
	try {
		const { status, body } = await httpGet(`${rootUrl}/api/config`, timeoutMs, apiKey);
		if (status < 200 || status >= 300) return undefined;
		const cfg = parseJsonObject(body);
		if (!cfg || typeof cfg.name !== "string") return undefined;
		return { name: cfg.name, ...(typeof cfg.version === "string" ? { version: cfg.version } : {}) };
	} catch {
		return undefined;
	}
}

export function openWebUIModelDetailUrl(rootUrl: string, rawId: string): string {
	return `${rootUrl}/api/v1/models/model?id=${encodeURIComponent(rawId)}`;
}

/** Extract the context window published by an Open-WebUI model row/detail. */
export function openWebUIContextOf(entry: LlamaCppModel): number | undefined {
	const candidates = [entry.params?.num_ctx, entry.info?.params?.num_ctx, entry.num_ctx];
	for (const value of candidates) {
		if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
	}
	return undefined;
}

/** Opt-in per-model detail crawl for Open-WebUI: fetch params.num_ctx only for
 *  models without list-reported context or a per-model override. */
export async function fillOpenWebUIContexts(
	rootUrl: string,
	models: LlamaCppModel[],
	timeoutMs: number,
	apiKey?: string,
	concurrency = 4,
): Promise<void> {
	const missing = models.filter((m) => openWebUIContextOf(m) === undefined && !modelOptionsFor(String(m.id ?? ""))?.contextWindow);
	if (missing.length === 0) return;
	let index = 0;
	async function worker(): Promise<void> {
		for (;;) {
			const i = index++;
			if (i >= missing.length) return;
			const model = missing[i];
			const rawId = String(model.id ?? "");
			try {
				const { status, body } = await httpGet(openWebUIModelDetailUrl(rootUrl, rawId), timeoutMs, apiKey);
				if (status < 200 || status >= 300) continue;
				const detail = parseJsonObject(body);
				if (!detail) continue;
				const ctx = openWebUIContextOf(detail as unknown as LlamaCppModel);
				if (ctx !== undefined) model.params = { ...(model.params ?? {}), num_ctx: ctx };
			} catch {
				// per-model 404/timeout is tolerated: fallback stays 32,768
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), missing.length) }, () => worker()));
}

// ── One endpoint scan ──────────────────────────────────────────────────────
export async function fetchModelsFromEndpoint(
	srv: ServerConfig,
	port: number,
	settings: SettingsConfig,
	localServers: Map<number, LocalServerInfo>,
): Promise<EndpointResult> {
	const started = Date.now();
	let baseUrl = serverBaseUrl(srv, port);
	const ep: EndpointResult = {
		serverId: srv.id,
		host: srv.host,
		label: serverLabel(srv),
		port,
		baseUrl,
		server: "auto",
		mode: "unknown",
		models: [],
		meta: new Map(),
		ok: false,
	};
	try {
		// Generic /v1 first; fall back to Open-WebUI's native /api/v1 only when
		// /v1 did not yield a JSON model list (and is not a loading 503). Accept
		// JSON model lists only: Open-WebUI answers 200 text/html for unknown SPA
		// routes, and a failed fallback must never mask the original error.
		const v1BaseUrl = serverRootUrl(srv, port, "v1");
		const apiV1BaseUrl = serverRootUrl(srv, port, "api/v1");
		const readModelList = (res: { status: number; body: string }): LlamaCppModel[] | undefined => {
			if (res.status < 200 || res.status >= 300) return undefined;
			const payload = parseJsonObject(res.body);
			return payload && Array.isArray(payload.data) ? (payload.data as LlamaCppModel[]) : undefined;
		};
		let status = 0;
		let body = "";
		let apiBaseUrl = v1BaseUrl;
		let apiFamily: "v1" | "api/v1" = "v1";
		let models: LlamaCppModel[] | undefined;
		let v1ContentType = "";
		// Mount root (scheme + host + port + configured basePath).
		const baseRoot = v1BaseUrl.replace(/\/v1\/?$/, "");
		try {
			const res = await httpGet(`${v1BaseUrl}/models`, settings.discoveryTimeoutMs, srv.apiKey);
			status = res.status;
			body = res.body;
			v1ContentType = String(res.contentType ?? "").toLowerCase();
			models = readModelList(res);
		} catch (err) {
			// Keep the network failure as the endpoint error; do not shadow it
			// with a fallback error below.
			ep.latencyMs = Date.now() - started;
			const msg = err instanceof Error ? err.message : String(err);
			ep.error = msg;
			if (srv.probeDs4 && !isNetworkError(msg)) {
				return probeDs4Server(ep, settings.discoveryTimeoutMs, srv.apiKey);
			}
			return ep;
		}
		// Open-WebUI's native endpoint lives at /api/v1 on current builds. Only
		// query it when /v1 did not answer with a JSON list, the server is not
		// just loading (503) and /api/config identifies Open-WebUI (or /v1
		// answered the SPA HTML page), so ordinary engines never see the probe.
		let owuiConfig: { name?: string; version?: string } | undefined;
		if (models === undefined && status !== 503) {
			const htmlSpa = v1ContentType.includes("text/html");
			owuiConfig = htmlSpa ? undefined : await fetchOpenWebUIConfig(baseRoot, settings.discoveryTimeoutMs, srv.apiKey);
			const looksOpenWebUI = /open\s*webui/i.test(owuiConfig?.name ?? "");
			if (htmlSpa || looksOpenWebUI) {
				try {
					const res = await httpGet(`${apiV1BaseUrl}/models`, settings.discoveryTimeoutMs, srv.apiKey);
					const fallbackModels = readModelList(res);
					if (fallbackModels !== undefined) {
						models = fallbackModels;
						status = res.status;
						body = res.body;
						apiBaseUrl = apiV1BaseUrl;
						apiFamily = "api/v1";
					}
				} catch {
					// Keep the original /v1 response as the endpoint error.
				}
			}
		}
		ep.latencyMs = Date.now() - started;
		if (models) {
			baseUrl = apiBaseUrl;
			ep.baseUrl = baseUrl;
		}
		if (!models) {
			const trimmed = (body || "unknown error").slice(0, 200).replace(/\s+/g, " ");
			ep.error = `${status}: ${trimmed}`;
			ep.loading = status === 503;
			if (srv.probeDs4 && !ep.loading) return probeDs4Server(ep, settings.discoveryTimeoutMs, srv.apiKey);
			return ep;
		}
		const payload = parseJsonObject(body)!;

		const nameMap = new Map<string, string>();
		if (Array.isArray(payload.models)) {
			for (const m of payload.models as Array<{ model?: string; name?: string }>) {
				if (m.model && m.name) nameMap.set(m.model, m.name);
			}
		}

		const looksOpenWebUI = isOpenWebUIModelList(models);
		// A plain /v1/models list without engine markers may still be Open-WebUI
		// (older or proxy-shaped responses), so /api/config is consulted whenever
		// the rows do not identify another supported engine.
		if (
			owuiConfig === undefined &&
			(looksOpenWebUI || apiFamily === "api/v1" || !hasEngineModelIdentity(models))
		) {
			owuiConfig = await fetchOpenWebUIConfig(baseRoot, settings.discoveryTimeoutMs, srv.apiKey);
		}
		const isOpenWebUI = looksOpenWebUI
			? owuiConfig?.name === undefined || /open\s*webui/i.test(owuiConfig.name)
			: /open\s*webui/i.test(owuiConfig?.name ?? "");
		// On an older /v1 family, prefer Open-WebUI's richer native list when the
		// /v1 rows carry no metadata card (it supplies num_ctx and capabilities).
		if (isOpenWebUI && apiFamily === "v1" && !looksOpenWebUI) {
			try {
				const res = await httpGet(`${apiV1BaseUrl}/models`, settings.discoveryTimeoutMs, srv.apiKey);
				const rich = readModelList(res);
				if (rich !== undefined && isOpenWebUIModelList(rich)) {
					models = rich;
					status = res.status;
					body = res.body;
					apiBaseUrl = apiV1BaseUrl;
					apiFamily = "api/v1";
					baseUrl = apiBaseUrl;
					ep.baseUrl = baseUrl;
				}
			} catch {
				// keep the working /v1 list
			}
		}

		// Skip engine-specific probes for Open-WebUI. On its /api/v1 family the
		// rich model list is Open-WebUI's own, not an LM Studio catalog.
		let props = !isOpenWebUI && apiFamily === "v1" ? await fetchServerProps(baseUrl, settings.discoveryTimeoutMs, srv.apiKey) : undefined;
		const gufo = isGufoModelList(models);
		const basalt = isBasaltModelList(models);
		const lmStudioCatalog =
			isOpenWebUI || apiFamily === "api/v1" || props || gufo || basalt
				? undefined
				: await fetchLmStudioCatalog(baseUrl, settings.discoveryTimeoutMs, srv.apiKey);
		if (lmStudioCatalog) models = enrichWithLmStudioCatalog(models, lmStudioCatalog);
		const isRouterShape = models.some((m) => m.path !== undefined || m.status !== undefined);
		const routerProps = props?.role === "router";
		const mode = lmStudioCatalog
			? models.length > 1 ? "router" : "single"
			: isRouterShape || routerProps ? "router" : "single";
		if (mode === "router") props = undefined;

		const kind = isOpenWebUI ? "openwebui" : await detectServerKind(baseUrl, models, props, lmStudioCatalog);
		let engineHealth: EngineHealth | undefined;
		if (kind === "llamacpp" && props === undefined && models.some((m) => String(m.owned_by ?? "").toLowerCase() === "halogen")) {
			engineHealth = await applyHalogenHealth(baseUrl, models, settings.discoveryTimeoutMs, srv.apiKey, `${srv.host}:${port}`);
		}
		if (kind === "openwebui" && srv.probeOpenWebUIContext === true) {
			await fillOpenWebUIContexts(baseRoot, models, settings.discoveryTimeoutMs, srv.apiKey);
		}
		if (kind === "lucebox") {
			props = (await fetchServerProps(baseUrl, settings.discoveryTimeoutMs, srv.apiKey)) ?? props;
		}
		// Speculative decoding is only discoverable on /slots for gufo; llama.cpp and
		// its other forks already report it through /props.
		const slots =
			kind === "gufo" ? await fetchServerSlots(baseUrl, settings.discoveryTimeoutMs, srv.apiKey) : undefined;

		const local = isLocalHost(srv.host) && settings.detectVision ? localServers.get(port) : undefined;

		for (const model of models) {
			const rawId = String(model.id ?? "");
			let modelProps = props;
			if (mode === "router" && !model.architecture?.input_modalities && model.status?.value === "loaded") {
				modelProps = (await fetchServerProps(baseUrl, settings.discoveryTimeoutMs, srv.apiKey, rawId)) ?? undefined;
			}
			ep.meta.set(
				rawId,
				buildModelMetadata(rawId, model, modelProps, local, kind, engineHealth, slotForModel(slots, rawId)),
			);
		}

		ep.server = kind;
		ep.mode = mode;
		ep.models = models;
		ep.nameMap = nameMap;
		ep.props = props;
		ep.ok = true;
		return ep;
	} catch (err) {
		ep.latencyMs = Date.now() - started;
		const msg = err instanceof Error ? err.message : String(err);
		ep.error = msg;
		if (srv.probeDs4 && !isNetworkError(msg)) {
			return probeDs4Server(ep, settings.discoveryTimeoutMs, srv.apiKey);
		}
		return ep;
	}
}

// ── Signature + scan-all ───────────────────────────────────────────────────
export function modelsSignature(endpoints: EndpointResult[]): string {
	return endpoints
		.map((r) => {
			const models = r.models
				.filter((m) => {
					if (r.server === "lmstudio") return true;
					const st = r.meta.get(String(m.id ?? ""))?.routerStatus;
					return !st || st === "loaded" || shared.rIncludeUnloaded;
				})
				.map((m) => {
					const meta = r.meta.get(String(m.id ?? ""));
					const extra = r.server === "openwebui" ? `:ctx=${openWebUIContextOf(m) ?? ""}:v=${meta?.vision ? 1 : 0}` : "";
					return `${m.id}:${meta?.routerStatus ?? ""}${extra}`;
				})
				.sort()
				.join(",");
			return `${r.host}:${r.port}:${r.baseUrl}:${r.ok ? r.server : r.loading ? "loading" : "down"}:${models}`;
		})
		.join("|");
}

export async function scanAllServers(config: { servers: ServerConfig[]; settings: SettingsConfig }): Promise<ScanResult> {
	shared.rIncludeUnloaded = config.settings.includeUnloadedRouterModels;
	const enabled = config.servers.filter((s) => s.enabled && s.ports.length > 0);
	const localServers = config.settings.detectVision ? scanLocalServers() : new Map<number, LocalServerInfo>();
	const tasks: Array<Promise<EndpointResult>> = [];
	for (const srv of enabled) {
		for (const port of srv.ports) {
			tasks.push(fetchModelsFromEndpoint(srv, port, config.settings, localServers));
		}
	}
	const endpoints = await Promise.all(tasks);
	const serversUp = new Set(endpoints.filter((e) => e.ok).map((e) => e.serverId)).size;
	const totalModels = endpoints.reduce((acc, e) => acc + (e.ok ? e.models.length : 0), 0);
	return { endpoints, totalModels, serversUp, serversTotal: enabled.length };
}