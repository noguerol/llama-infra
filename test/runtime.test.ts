// Standalone behavior test for llama-infra runtime request defaults.
// Run: node --experimental-strip-types test/runtime.test.ts

import { createServer } from "node:http";
import { DEFAULT_PROVIDER_TIMEOUT_MS, DEFAULT_SETTINGS, setActiveConfig, shared } from "../src/core.ts";
import { createLongTimeoutOpenAICompletionsStream, restoreRegisteredResponseModel, toServerRequestModel, withLocalRuntimeDefaults } from "../src/runtime.ts";
import type { InfraConfig } from "../src/types.ts";

let failures = 0;

function check(label: string, cond: boolean, detail?: string): void {
	if (cond) console.log(`  ✓ ${label}`);
	else {
		failures++;
		console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

console.log("runtime defaults: timeout floor");

check(
	"missing timeout becomes 20 minutes",
	withLocalRuntimeDefaults(undefined).timeoutMs === DEFAULT_PROVIDER_TIMEOUT_MS,
	String(withLocalRuntimeDefaults(undefined).timeoutMs),
);

check(
	"shorter timeout is raised to 20 minutes",
	withLocalRuntimeDefaults({ timeoutMs: 300_000 }).timeoutMs === DEFAULT_PROVIDER_TIMEOUT_MS,
	String(withLocalRuntimeDefaults({ timeoutMs: 300_000 }).timeoutMs),
);

check(
	"longer timeout is preserved",
	withLocalRuntimeDefaults({ timeoutMs: 3_600_000 }).timeoutMs === 3_600_000,
	String(withLocalRuntimeDefaults({ timeoutMs: 3_600_000 }).timeoutMs),
);

check(
	"other stream options are preserved",
	withLocalRuntimeDefaults({ maxRetries: 0, maxTokens: 1024 }).maxTokens === 1024,
	JSON.stringify(withLocalRuntimeDefaults({ maxRetries: 0, maxTokens: 1024 })),
);

// Regression for the critique/extension nested-call 404: ctx.modelRegistry
// .complete() bypasses the session's before_provider_request hook, so the
// provider stream itself must rewrite the pi-visible (decorated) id to the
// raw server id.
console.log("runtime: server model id rewrite for nested calls");

const ids = new Map([["Example-27B (gpu-host:8000)", "Example-27B"]]);

const decorated = { id: "Example-27B (gpu-host:8000)", provider: "llama-infra" };
check(
	"decorated id is rewritten to the raw server id",
	toServerRequestModel(decorated, ids).id === "Example-27B",
	toServerRequestModel(decorated, ids).id,
);
check(
	"rewrite returns a copy and does not mutate the input",
	toServerRequestModel(decorated, ids) !== decorated && decorated.id === "Example-27B (gpu-host:8000)",
);
check(
	"an already-raw id is returned unchanged (same object)",
	toServerRequestModel({ id: "Example-27B" }, ids).id === "Example-27B",
);
check(
	"an unmapped id is returned unchanged",
	toServerRequestModel({ id: "some-other-model" }, ids).id === "some-other-model",
);
check(
	"a model without an id is returned unchanged",
	toServerRequestModel({} as { id?: string }, ids).id === undefined,
);

console.log("runtime: streamed assistant messages keep the registered model id");
{
	const raw = "Example-27B";
	const registered = "Example-27B (gpu-host:8000)";
	const partial = { role: "assistant", model: raw, responseModel: raw };
	const start = restoreRegisteredResponseModel({ type: "start", partial }, raw, registered);
	check("start partial uses the registered id", partial.model === registered, String(partial.model));
	check("server response model stays raw", partial.responseModel === raw, String(partial.responseModel));
	check("event is preserved", start.type === "start" && start.partial === partial);
	const error = restoreRegisteredResponseModel({ type: "error", error: { model: raw } }, raw, registered);
	check("error message uses the registered id", error.error.model === registered, String(error.error.model));
	const unchanged = { type: "done", message: { model: raw } };
	check(
		"identical ids are left untouched",
		restoreRegisteredResponseModel(unchanged, raw, raw).message.model === raw,
	);
}

console.log("runtime: streamed turn keeps the registered id on the wire and in the message");
await (async () => {
	const raw = "acme/my-model";
	const servedVersion = "acme/my-model-2026";
	const registered = "my-model (owui:3000)";
	const seen: Array<Record<string, any>> = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			try {
				seen.push(JSON.parse(body || "{}"));
			} catch {
				seen.push({});
			}
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const chunk = (delta: unknown, finish: string | null) =>
				`data: ${JSON.stringify({
					id: "chatcmpl-runtime",
					object: "chat.completion.chunk",
					created: 1,
					model: servedVersion,
					choices: [{ index: 0, delta, finish_reason: finish }],
				})}\n\n`;
			res.write(chunk({ role: "assistant", content: "ok" }, null));
			res.write(chunk({}, "stop"));
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	try {
		setActiveConfig({ servers: [], settings: { ...DEFAULT_SETTINGS }, modelOptions: {} } as InfraConfig);
		shared.serverModelIds.clear();
		shared.serverModelIds.set(registered, raw);
		const model: any = {
			id: registered,
			name: "my-model",
			api: "openai-completions",
			provider: "llama-infra",
			baseUrl: `http://127.0.0.1:${port}/v1`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 8192,
			compat: { maxTokensField: "max_tokens", supportsUsageInStreaming: true, supportsStrictMode: false },
		};
		const events: any[] = [];
		const stream = createLongTimeoutOpenAICompletionsStream(
			model,
			{ messages: [{ role: "user", content: "hi" }] },
			{ apiKey: "no-auth", maxTokens: 1024 },
		);
		for await (const event of stream) events.push(event);
		await stream.result();
		check("stream request sends the raw server id", seen[0]?.model === raw, String(seen[0]?.model));
		const start = events.find((e) => e?.type === "start");
		const done = events.find((e) => e?.type === "done");
		check("stream start carries the registered id", start?.partial?.model === registered, String(start?.partial?.model));
		check("stream final message carries the registered id", done?.message?.model === registered, String(done?.message?.model));
		check(
			"server-reported responseModel stays untouched",
			start?.partial?.responseModel === servedVersion && done?.message?.responseModel === servedVersion,
			`start=${start?.partial?.responseModel} done=${done?.message?.responseModel}`,
		);
		check("stream produced visible text", events.some((e) => e?.type === "text_delta" && e.delta === "ok"));
		check("no stream error", events.every((e) => e?.type !== "error"), JSON.stringify(events.find((e) => e?.type === "error")?.error?.errorMessage ?? events).slice(0, 300));
	} finally {
		server.close();
	}
})();

if (failures > 0) {
	console.error(`runtime defaults tests failed: ${failures}`);
	process.exit(1);
}
console.log("runtime defaults tests passed");
