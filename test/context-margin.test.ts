// Standalone behavior test for the advertisement context margin
// (settings.contextMarginRatio).
// Run: node --experimental-strip-types test/context-margin.test.ts

import { DEFAULT_SETTINGS, setActiveConfig } from "../src/core.ts";
import { buildAndRegisterProvider } from "../src/registration.ts";
import { CONTEXT_MARGIN_MIN_TOKENS, advertisedContextWindow } from "../src/runtime.ts";
import type { InfraConfig, ScanResult } from "../src/types.ts";

let failures = 0;

function check(label: string, cond: boolean, detail?: string): void {
	if (cond) console.log(`  ✓ ${label}`);
	else {
		failures++;
		console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

console.log("context-margin: shave the window advertised to pi");

// ── advertisedContextWindow ───────────────────────────────────────────────
const big = 262_144;
check("ratio 0 leaves the window untouched", advertisedContextWindow(big, 0) === big, String(advertisedContextWindow(big, 0)));
check(
	"negative ratio leaves the window untouched",
	advertisedContextWindow(big, -0.1) === big,
	String(advertisedContextWindow(big, -0.1)),
);
check(
	"NaN ratio leaves the window untouched",
	advertisedContextWindow(big, Number.NaN) === big,
	String(advertisedContextWindow(big, Number.NaN)),
);
check("invalid window is returned as-is", advertisedContextWindow(0, 0.04) === 0 && advertisedContextWindow(-5, 0.04) === -5);

const margin = advertisedContextWindow(big, 0.04);
check(
	"4% of a 262144 window shaves ceil(4%)",
	margin === big - Math.ceil(big * 0.04),
	`advertised=${margin}`,
);
check("the shaved window keeps the engine's capacity for the request clamp", big - margin < big * 0.05, String(big - margin));

const tiny = advertisedContextWindow(4096, 0.04);
check(
	"a small window never shaves less than the 1024-token floor",
	tiny === 4096 - CONTEXT_MARGIN_MIN_TOKENS,
	String(tiny),
);
check(
	"an absurd ratio is capped at half the window",
	advertisedContextWindow(8192, 0.99) === 4096,
	String(advertisedContextWindow(8192, 0.99)),
);
check("a window is never shaved below 1", advertisedContextWindow(512, 0.5) === 1, String(advertisedContextWindow(512, 0.5)));

// ── registration: the margin reaches the registered pi model ──────────────
let registered: any;
const pi: any = {
	unregisterProvider: () => undefined,
	registerProvider: (_name: string, cfg: any) => {
		registered = cfg;
	},
};

const endpoint = {
	ok: true,
	serverId: "local",
	host: "127.0.0.1",
	port: 8080,
	baseUrl: "http://127.0.0.1:8080/v1",
	server: "basalt" as const,
	mode: "router" as const,
	latencyMs: 1,
	models: [
		{ id: "wide-model", meta: { n_ctx: 262_144 } },
		{ id: "small-model", meta: { n_ctx: 4096 } },
	],
	meta: new Map(),
};
const scanOf = (): ScanResult => ({
	totalModels: 2,
	serversUp: 1,
	serversTotal: 1,
	endpoints: [endpoint],
});

// Off by default: the engine's number is advertised verbatim.
{
	const config: InfraConfig = {
		servers: [{ id: "local", host: "127.0.0.1", ports: [8080], enabled: true }],
		settings: { ...DEFAULT_SETTINGS },
		modelOptions: {},
	};
	const models = buildAndRegisterProvider(pi, scanOf(), config, { persistCache: false });
	const wide = models.find((m) => m.serverModelId === "wide-model");
	const small = models.find((m) => m.serverModelId === "small-model");
	check("default ratio 0 advertises the engine window verbatim", wide?.contextWindow === 262_144, String(wide?.contextWindow));
	check("default ratio 0 leaves the small model untouched", small?.contextWindow === 4096, String(small?.contextWindow));
	check("provider still registers with the default settings", typeof registered?.streamSimple === "function");
}

// Enabled: every model is shaved, and the output cap follows the advertised window.
{
	const config: InfraConfig = {
		servers: [{ id: "local", host: "127.0.0.1", ports: [8080], enabled: true }],
		settings: { ...DEFAULT_SETTINGS, contextMarginRatio: 0.04, maxOutputTokens: 32_768 },
		modelOptions: {},
	};
	const models = buildAndRegisterProvider(pi, scanOf(), config, { persistCache: false });
	const wide = models.find((m) => m.serverModelId === "wide-model");
	const small = models.find((m) => m.serverModelId === "small-model");
	check(
		"ratio 0.04 shaves the advertised window",
		wide?.contextWindow === 262_144 - Math.ceil(262_144 * 0.04),
		String(wide?.contextWindow),
	);
	check("ratio 0.04 also shaves the small window", small?.contextWindow === 4096 - CONTEXT_MARGIN_MIN_TOKENS, String(small?.contextWindow));
	check("output cap stays at the policy on the big window", wide?.maxTokens === 32_768, String(wide?.maxTokens));
	check("output cap follows the shaved small window", small?.maxTokens === 4096 - CONTEXT_MARGIN_MIN_TOKENS, String(small?.maxTokens));
}

// A per-model maxTokens override is clamped to the ADVERTISED window, never above it.
{
	const config: InfraConfig = {
		servers: [{ id: "local", host: "127.0.0.1", ports: [8080], enabled: true }],
		settings: { ...DEFAULT_SETTINGS, contextMarginRatio: 0.04 },
		modelOptions: { "wide-model": { maxTokens: 260_000 } },
	};
	setActiveConfig(config);
	const models = buildAndRegisterProvider(pi, scanOf(), config, { persistCache: false });
	const wide = models.find((m) => m.serverModelId === "wide-model");
	check(
		"a huge per-model cap is clamped to the advertised window",
		wide?.maxTokens === wide?.contextWindow && wide?.maxTokens === 262_144 - Math.ceil(262_144 * 0.04),
		`maxTokens=${wide?.maxTokens} ctx=${wide?.contextWindow}`,
	);
}

if (failures > 0) {
	console.error(`context-margin tests failed: ${failures}`);
	process.exit(1);
}
console.log("context-margin checks passed ✅");
