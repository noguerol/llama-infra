// Standalone behavior test for footer visibility: showFooter=false hides
// llama-infra status output and skips speed/metrics work while cost accounting
// still runs.
// Run: node --experimental-strip-types test/footer-status.test.ts

import { DEFAULT_SETTINGS, normalizeSettings } from "../src/core.ts";
import { createCostTracker } from "../src/cost-tracker.ts";
import { WarmupStatus } from "../src/prompt-warmup.ts";

let failures = 0;
function check(label: string, cond: boolean, detail?: string): void {
	if (cond) console.log(`  ✓ ${label}`);
	else {
		failures++;
		console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

console.log("footer status: config default and normalization");
check("showFooter defaults to true", DEFAULT_SETTINGS.showFooter === true);
check("showFooter false is preserved", normalizeSettings({ showFooter: false }).showFooter === false);
check("showFooter true is preserved", normalizeSettings({ showFooter: true }).showFooter === true);

console.log("footer status: cost accounting continues while footer is hidden");
{
	const statuses: Array<string | undefined> = [];
	let showFooter = false;
	const tracker = createCostTracker({
		isActive: () => true,
		hasUI: (c) => !!c?.ui,
		isOurs: (c) => c?.model?.provider === "llama-infra",
		enabled: () => true,
		currency: () => "eur",
		profileFor: () => ({ kW: 0.15, ratePerKwh: 0.21 }),
		showFooter: () => showFooter,
	});
	const ctx = {
		model: { provider: "llama-infra", id: "m1" },
		ui: { setStatus: (_k: string, t: string | undefined) => statuses.push(t) },
	};
	const t0 = 1_000_000;
	tracker.onRequest(ctx, t0);
	const cost = tracker.onMessageEnd(ctx, { role: "assistant", usage: { cost: { total: 0 } } }, t0 + 120_000);
	check("cost still computed while footer hidden", Math.abs(cost - 0.00105) < 1e-12, String(cost));
	check("no 💰 footer written while footer hidden", !statuses.some((s) => s?.startsWith("💰")), JSON.stringify(statuses));
	showFooter = true;
	tracker.refreshStatus(ctx);
	check("refreshStatus shows 💰 when footer is re-enabled", statuses.some((s) => s?.startsWith("💰")), JSON.stringify(statuses));
}

console.log("footer status: warmup indicator respects showFooter");
{
	const updates: Array<string | undefined> = [];
	let showFooter = false;
	const status = new WarmupStatus("warmup-test", 10, () => showFooter);
	status.bind({ setStatus: (_k, t) => updates.push(t) });
	status.handle({ type: "start", model: "m" });
	check("warmup start is not shown while footer hidden", updates.every((u) => u === undefined), JSON.stringify(updates));
	showFooter = true;
	status.handle({ type: "start", model: "m" });
	check("warmup start is shown when footer visible", updates[updates.length - 1] === "☕", JSON.stringify(updates));
	showFooter = false;
	status.handle({ type: "done", model: "m", ms: 100 });
	check("warmup done clears while footer hidden", updates[updates.length - 1] === undefined, JSON.stringify(updates));
	status.dispose();
}

if (failures > 0) {
	console.error(`footer-status tests failed: ${failures}`);
	process.exit(1);
}
console.log("footer-status tests passed");
