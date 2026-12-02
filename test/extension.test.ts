import { afterEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { UsageFetchContext, UsageFetchParams } from "@oh-my-pi/pi-ai";
import factory, { fetchDynamicModels, fetchUsage } from "../src/extension.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ROSTER = {
	object: "list",
	data: [
		{ id: "claude-haiku-5.5", name: "claude-haiku-5.5", kind: "llm" },
		{ id: "custom-model", name: "custom-model", kind: "llm" },
		{ id: "sold-out-model", name: "sold-out-model", kind: "llm" },
		{ id: "unknown-model", name: "unknown-model", kind: "llm" },
	],
};

const PRICING = {
	models: [
		{
			model: "claude-haiku-5.5",
			available: true,
			input_per_m: 0.0705,
			output_per_m: 0.3525,
			cached_input_per_m: 0.00705,
			cache_write_per_m: 0.088125,
		},
		{ model: "sold-out-model", available: false, input_per_m: 1, output_per_m: 2 },
	],
};

const PUBLIC_MODELS = {
	models: [
		{
			name: "claude-haiku-5.5",
			input_per_m: 99,
			output_per_m: 99,
			cached_per_m: 9,
			cache_write_per_m: 11,
			context_tokens: 1_048_576,
			sold_out: false,
		},
		{
			name: "custom-model",
			input_per_m: 0.5,
			output_per_m: 1.5,
			cached_per_m: 0.05,
			cache_write_per_m: 0.1,
			context_tokens: 262_144,
			sold_out: false,
		},
		{ name: "sold-out-model", input_per_m: 1, output_per_m: 2, sold_out: true },
	],
};

type Routes = { models: () => Response; pricing: () => Response; publicModels: () => Response };

function stubApi(routes: Routes) {
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input);
		if (url.endsWith("/v1/public/models")) return routes.publicModels();
		if (url.endsWith("/v1/models")) return routes.models();
		if (url.endsWith("/v1/pricing")) return routes.pricing();
		throw new Error(`unexpected fetch: ${url}`);
	}) as typeof fetch;
}

test("public catalog is the main source; pricing fills its gaps", async () => {
	stubApi({ models: () => json(ROSTER), pricing: () => json(PRICING), publicModels: () => json(PUBLIC_MODELS) });
	const rows = await fetchDynamicModels("key");
	expect(rows.map((row) => row.id)).toEqual([
		"claude-haiku-5.5",
		"custom-model",
		"sold-out-model",
		"unknown-model",
	]);
	// Public catalog wins over /v1/pricing.
	expect(rows[0].cost).toEqual({ input: 99, output: 99, cacheRead: 9, cacheWrite: 11 });
	expect(rows[0].contextWindow).toBe(1_048_576);
	// Only present in the public catalog.
	expect(rows[1].cost).toEqual({ input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.1 });
	expect(rows[1].contextWindow).toBe(262_144);
	// Sold out in public and unavailable in pricing.
	expect(rows[2].cost).toBeUndefined();
	// In neither catalog.
	expect(rows[3].cost).toBeUndefined();
	expect(rows[3].contextWindow).toBeUndefined();
	expect(rows[0].api).toBe("openai-completions");
	expect(rows.every((row) => !("reasoning" in row) && !("input" in row))).toBe(true);
});

test("falls back to pricing for a model the public catalog omits", async () => {
	const pricingOnly = {
		models: [
			{ model: "unknown-model", available: true, input_per_m: 2, output_per_m: 3 },
		],
	};
	stubApi({
		models: () => json(ROSTER),
		pricing: () => json(pricingOnly),
		publicModels: () => json({ models: [] }),
	});
	const rows = await fetchDynamicModels("key");
	const unknown = rows.find((row) => row.id === "unknown-model");
	expect(unknown?.cost).toEqual({ input: 2, output: 3, cacheRead: 0, cacheWrite: 0 });
});

test("keeps the roster and public prices when pricing fails", async () => {
	stubApi({
		models: () => json(ROSTER),
		pricing: () => json({ error: "boom" }, 500),
		publicModels: () => json(PUBLIC_MODELS),
	});
	const rows = await fetchDynamicModels("key");
	expect(rows).toHaveLength(4);
	expect(rows[0].cost).toEqual({ input: 99, output: 99, cacheRead: 9, cacheWrite: 11 });
	expect(rows[1].cost).toEqual({ input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.1 });
});

test("keeps the roster when both catalogs reject", async () => {
	globalThis.fetch = (async (input: string | URL | Request) => {
		if (String(input).endsWith("/v1/models")) return json(ROSTER);
		throw new Error("network down");
	}) as typeof fetch;
	const rows = await fetchDynamicModels("key");
	expect(rows).toHaveLength(4);
	expect(rows.every((row) => row.cost === undefined)).toBe(true);
});

test("returns no models without a key", async () => {
	let called = false;
	globalThis.fetch = (async () => {
		called = true;
		return json(ROSTER);
	}) as typeof fetch;
	expect(await fetchDynamicModels(undefined)).toEqual([]);
	expect(called).toBe(false);
});

const usageParams: UsageFetchParams = {
	provider: "tokenizer",
	credential: { type: "api_key", apiKey: "key" },
};

function usageCtx(body: unknown, status = 200): UsageFetchContext {
	return { fetch: (async () => json(body, status)) as typeof fetch } as UsageFetchContext;
}

const USAGE = {
	key_name: "portal:test",
	models_source: "plan",
	current_period: { prompt_tokens: 10, completion_tokens: 5, total_requests: 3, cost_usd: 1.25 },
	budgets: [
		{
			period: "total",
			limit_tokens: 0,
			tokens_used: 15,
			tokens_remaining: 0,
			tokens_pct_used: 0,
			limit_usd: 5,
			spent_usd: 1.25,
			usd_remaining: 3.75,
			usd_pct_used: 25,
			alert: false,
		},
	],
	balance: { usd_spent: 1.25, usd_remaining: 3.75, usd_limit: 5, type: "payg", alert: false },
};

test("maps budgets to usd meters with limit, remaining and percent", async () => {
	const report = await fetchUsage(usageParams, usageCtx(USAGE));
	expect(report).not.toBeNull();
	expect(report!.provider).toBe("tokenizer");
	expect(report!.limits).toEqual([
		{
			id: "budget-total",
			label: "Budget (total)",
			scope: { provider: "tokenizer" },
			amount: { used: 1.25, limit: 5, remaining: 3.75, usedFraction: 0.25, unit: "usd" },
			status: "ok",
		},
		{
			id: "budget-total-tokens",
			label: "Tokens (total)",
			scope: { provider: "tokenizer" },
			amount: { used: 15, unit: "tokens" },
		},
		{
			id: "current-period-requests",
			label: "Requests (current period)",
			scope: { provider: "tokenizer" },
			amount: { used: 3, unit: "requests" },
		},
	]);
	expect(report!.metadata).toEqual({ modelsSource: "plan" });
});

test("marks an over-budget meter exhausted and keeps token caps", async () => {
	const report = await fetchUsage(
		usageParams,
		usageCtx({
			current_period: { prompt_tokens: 60, completion_tokens: 40, total_requests: 9 },
			budgets: [
				{
					period: "monthly",
					limit_tokens: 100,
					tokens_used: 40,
					tokens_remaining: 60,
					tokens_pct_used: 40,
					limit_usd: 5,
					spent_usd: 5.1,
					usd_remaining: 0,
					usd_pct_used: 102,
					alert: true,
				},
			],
			balance: null,
		}),
	);
	const usd = report!.limits[0];
	expect(usd.status).toBe("exhausted");
	expect(usd.amount).toEqual({
		used: 5.1,
		limit: 5,
		remaining: 0,
		usedFraction: 1.02,
		unit: "usd",
	});
	const tokens = report!.limits[1];
	expect(tokens.amount).toEqual({
		used: 40,
		limit: 100,
		remaining: 60,
		usedFraction: 0.4,
		unit: "tokens",
	});
});

test("adds a balance meter when it differs from every budget", async () => {
	const report = await fetchUsage(
		usageParams,
		usageCtx({
			budgets: [
				{
					period: "monthly",
					limit_usd: 5,
					spent_usd: 1.25,
					usd_remaining: 3.75,
					usd_pct_used: 25,
				},
			],
			balance: { usd_spent: 2, usd_remaining: 8, usd_limit: 10, type: "payg", alert: false },
		}),
	);
	const balance = report!.limits.find((limit) => limit.id === "balance");
	expect(balance?.label).toBe("Balance (payg)");
	expect(balance?.amount).toEqual({
		used: 2,
		limit: 10,
		remaining: 8,
		usedFraction: 0.2,
		unit: "usd",
	});
});

test("falls back to current-period meters without budgets or balance", async () => {
	const report = await fetchUsage(
		usageParams,
		usageCtx({
			current_period: { prompt_tokens: 10, completion_tokens: 5, total_requests: 3, cost_usd: 1.25 },
			budgets: [],
			balance: null,
		}),
	);
	expect(report!.limits.map((limit) => limit.id)).toEqual([
		"current-period",
		"current-period-requests",
		"current-period-tokens",
	]);
	expect(report!.limits[0].amount).toEqual({ used: 1.25, unit: "usd" });
	expect(report!.limits[2].amount).toEqual({ used: 15, unit: "tokens" });
});

test("returns null when the usage request fails", async () => {
	expect(await fetchUsage(usageParams, usageCtx({}, 401))).toBeNull();
});

test("reports warning in the 90-99% band", async () => {
	const report = await fetchUsage(
		usageParams,
		usageCtx({
			budgets: [
				{
					period: "monthly",
					limit_usd: 5,
					spent_usd: 4.75,
					usd_remaining: 0.25,
					usd_pct_used: 95,
					alert: false,
				},
			],
			balance: null,
		}),
	);
	expect(report!.limits[0].status).toBe("warning");
});

test("matches catalog ids across dot and dash spellings", async () => {
	stubApi({
		models: () => json({ data: [{ id: "vendor.model-1", name: "vendor.model-1", kind: "llm" }] }),
		pricing: () => json({ models: [] }),
		publicModels: () =>
			json({
				models: [
					{
						name: "vendor-model-1",
						model_id: "vendor-model-1",
						input_per_m: 1,
						output_per_m: 2,
						cached_per_m: 0.1,
						cache_write_per_m: 0.2,
						context_tokens: 1000,
						sold_out: false,
					},
				],
			}),
	});
	const rows = await fetchDynamicModels("key");
	expect(rows).toHaveLength(1);
	expect(rows[0].cost).toEqual({ input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 });
	expect(rows[0].contextWindow).toBe(1000);
});

test("indexes public rows by model_id when name is a display label", async () => {
	stubApi({
		models: () => json({ data: [{ id: "claude-haiku-5.5", name: "claude-haiku-5.5", kind: "llm" }] }),
		pricing: () => json({ models: [] }),
		publicModels: () =>
			json({
				models: [
					{
						name: "Claude Haiku 5.5",
						model_id: "claude-haiku-5.5",
						input_per_m: 1,
						output_per_m: 2,
					},
				],
			}),
	});
	const rows = await fetchDynamicModels("key");
	expect(rows[0].cost).toEqual({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
});

test("drops non-chat roster rows", async () => {
	stubApi({
		models: () =>
			json({
				data: [
					{ id: "chat-model", name: "chat-model", kind: "llm" },
					{ id: "image-model", name: "image-model", kind: "image" },
				],
			}),
		pricing: () => json({ models: [] }),
		publicModels: () => json({ models: [] }),
	});
	const rows = await fetchDynamicModels("key");
	expect(rows.map((row) => row.id)).toEqual(["chat-model"]);
});

type Login = (callbacks: {
	onPrompt: (prompt: { message: string; secret?: boolean }) => Promise<string>;
}) => Promise<unknown>;

function capturedLogin(): Login {
	let config: Record<string, unknown> | null = null;
	const pi = {
		registerProvider: (_id: string, value: Record<string, unknown>) => {
			config = value;
		},
	} as unknown as ExtensionAPI;
	factory(pi);
	if (!config) throw new Error("registerProvider was not called");
	// Shape asserted by the extension itself in the same file.
	const oauth = config.oauth as { login?: Login } | undefined;
	if (!oauth?.login) throw new Error("oauth.login missing");
	return oauth.login;
}

test("login returns the trimmed key from a masked prompt", async () => {
	const login = capturedLogin();
	let secret: boolean | undefined;
	const key = await login({
		onPrompt: async (prompt) => {
			secret = prompt.secret;
			return "  tz_abc  ";
		},
	});
	expect(key).toBe("tz_abc");
	expect(secret).toBe(true);
});

test("login rejects an empty key", async () => {
	const login = capturedLogin();
	await expect(login({ onPrompt: async () => "   " })).rejects.toThrow("empty");
});
