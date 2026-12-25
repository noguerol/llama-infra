// Standalone behavior test for provider registration limits.
// Run: node --experimental-strip-types test/registration.test.ts

import * as http from "node:http";
import { DEFAULT_MAX_OUTPUT_TOKENS, DEFAULT_PROVIDER_TIMEOUT_MS, DEFAULT_SETTINGS } from "../src/core.ts";
import { buildAndRegisterProvider } from "../src/registration.ts";
import { fetchModelsFromEndpoint } from "../src/scan.ts";
import type { InfraConfig, ScanResult } from "../src/types.ts";

let failures = 0;

function check(label: string, cond: boolean, detail?: string): void {
	if (cond) console.log(`  ✓ ${label}`);
	else {
		failures++;
		console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

console.log("registration: output cap and stream timeout hook");

let registeredProvider: any;
const pi: any = {
	unregisterProvider: () => undefined,
	registerProvider: (_name: string, config: any) => {
		registeredProvider = config;
	},
};

const config: InfraConfig = {
	servers: [{ id: "local", host: "127.0.0.1", ports: [8080], enabled: true }],
	settings: { ...DEFAULT_SETTINGS },
	modelOptions: {},
};

const scan: ScanResult = {
	totalModels: 3,
	serversUp: 1,
	serversTotal: 1,
	endpoints: [
		{
			ok: true,
			serverId: "local",
			host: "127.0.0.1",
			port: 8080,
			baseUrl: "http://127.0.0.1:8080/v1",
			server: "llamacpp",
			mode: "router",
			latencyMs: 1,
			models: [
				{ id: "big-context-qwen.gguf", meta: { n_ctx: 131_072 } },
				{ id: "small-context-llama.gguf", meta: { n_ctx: 4096 } },
				{ id: "server-explicit.gguf", meta: { n_ctx: 131_072 }, max_tokens: 65_536 },
			],
			meta: new Map(),
		},
	],
};

const models = buildAndRegisterProvider(pi, scan, config, { persistCache: false });
const byServerId = new Map(models.map((m) => [m.serverModelId, m]));

check(
	"large-context models default to 32768 output tokens",
	byServerId.get("big-context-qwen.gguf")?.maxTokens === DEFAULT_MAX_OUTPUT_TOKENS,
	String(byServerId.get("big-context-qwen.gguf")?.maxTokens),
);
check(
	"small-context models stay bounded by context",
	byServerId.get("small-context-llama.gguf")?.maxTokens === 4096,
	String(byServerId.get("small-context-llama.gguf")?.maxTokens),
);
check(
	"server-reported explicit max_tokens is respected",
	byServerId.get("server-explicit.gguf")?.maxTokens === 65_536,
	String(byServerId.get("server-explicit.gguf")?.maxTokens),
);
check("provider uses the long-timeout stream wrapper", typeof registeredProvider?.streamSimple === "function");

if (failures > 0) {
	console.error(`registration tests failed: ${failures}`);
	process.exit(1);
}

// ── Regression: an endpoint whose /props errors still registers its model ──
// Some engines serve only /v1/models: /props answers with an error body and no
// context/meta fields are published, so the model row itself carries the facts.
// When such a host is reachable only over IPv6 (AAAA-only name), the scan saw
// the model locally while it never reached pi's /model list — DNS was pinned to
// family 4 (fixed in src/net.ts; see test/transport.test.ts). This pins the
// durable half: discovery + registration of such an endpoint over ::1 with no
// usable /props, context read from `context_length`, vision from
// `architecture.input_modalities`.
await (async () => {
	const MODEL_ID = "example-local-model";
	let srv: http.Server | undefined;
	try {
		srv = http.createServer((req, res) => {
			const send = (code: number, body: unknown) => {
				res.writeHead(code, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
			};
			if ((req.url ?? "").startsWith("/v1/models")) {
				return send(200, {
					object: "list",
					data: [
						{
							object: "model",
							id: MODEL_ID,
							created: 1,
							owned_by: "local",
							architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
							reasoning: true,
							context_length: 524288,
							limits: { max_output_tokens: 524288 },
						},
					],
				});
			}
			if ((req.url ?? "").startsWith("/props")) {
				// Error body: /props carries nothing this plugin can parse.
				return send(404, { error: { message: "not found", type: "not_found" } });
			}
			return send(404, { error: { message: "not found" } });
		});
		await new Promise<void>((resolve, reject) => {
			srv!.once("error", reject);
			srv!.listen(0, "::1", resolve);
		});
		const port = (srv.address() as { port: number }).port;
		const server = { id: "v6local", host: "::1", ports: [port], enabled: true };
		const ep = await fetchModelsFromEndpoint(server, port, DEFAULT_SETTINGS, new Map());
		check("IPv6-only endpoint with an erroring /props is scanned", ep.ok === true, ep.error);
		check("its model is in the scan", ep.models.length === 1 && ep.models[0].id === MODEL_ID, JSON.stringify(ep.models.map((m) => m.id)));

		const cfg: InfraConfig = { servers: [server], settings: { ...DEFAULT_SETTINGS }, modelOptions: {} };
		const scan: ScanResult = { totalModels: 1, serversUp: 1, serversTotal: 1, endpoints: [ep] };
		const registered = buildAndRegisterProvider(pi, scan, cfg, { persistCache: false });
		const m = registered.find((x) => x.serverModelId === MODEL_ID);
		check("the model reaches pi's model list", !!m, registered.map((x) => x.id).join(","));
		check("context read from context_length (no /props, no meta.n_ctx)", m?.contextWindow === 524288, String(m?.contextWindow));
		check("vision read from architecture.input_modalities", m?.input.includes("image") === true, JSON.stringify(m?.input));
		check("reasoning stays on for an unknown llama-shaped engine", m?.reasoning === true);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") {
			console.log(`  ↷ skipped (no IPv6 loopback here: ${code})`);
		} else {
			check("IPv6-only endpoint registration", false, err instanceof Error ? err.message : String(err));
		}
	} finally {
		srv?.close();
	}
})();

if (failures > 0) {
	console.error(`registration tests failed: ${failures}`);
	process.exit(1);
}
console.log("registration tests passed");
