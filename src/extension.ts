// OMP extension — Tokenizer provider (https://tokenizer.id).
//
// Registers the "tokenizer" provider so OMP shows real models, pricing and
// key usage instead of guessed/free values:
//   GET /v1/models          model roster   (Authorization: Bearer <key>)
//   GET /v1/pricing         rate cards     (Authorization: Bearer <key>)
//   GET /v1/public/models   public catalog (price fallback + context window)
//   GET /v1/keys/me/usage   key usage      (Authorization: Bearer <key>)
//
// The API key is read from TOKENIZER_API_KEY at extension load:
//   export TOKENIZER_API_KEY=tz_...
//
// Provider id collision: ~/.omp/agent/models.yml must NOT also define a
// `tokenizer` provider with `discovery: openai-models-list`. That discovery
// writes an authoritative models.db cache row (<id>:openai-models-list-context-v6)
// that overrides extension-registered rows for the same provider id, so
// pricing would show 0 even after refresh. The models.yml block has been
// neutralized in favor of this extension.
//
// /v1/public/models is the main price/context source. /v1/pricing is the
// fallback for models the public catalog omits or marks sold out; models in
// neither source keep no `cost`, so OMP falls back to its bundled catalog
// reference instead of a fabricated price.

import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import type {
	UsageFetchContext,
	UsageFetchParams,
	UsageProvider,
	UsageReport,
} from "@oh-my-pi/pi-ai";

const PROVIDER = "tokenizer";
const BASE_URL = "https://tokenizer.id/v1";
const ENV_KEY = "TOKENIZER_API_KEY";

type PriceRow = {
	model: string;
	available?: boolean;
	input_per_m?: number | null;
	output_per_m?: number | null;
	cached_input_per_m?: number | null;
	cache_write_per_m?: number | null;
};

type PublicRow = {
	name?: string;
	model_id?: string;
	input_per_m?: number | null;
	output_per_m?: number | null;
	cached_per_m?: number | null;
	cache_write_per_m?: number | null;
	context_tokens?: number | null;
	sold_out?: boolean;
};

type ModelEntry = {
	id: string;
	name?: string;
	kind?: string;
};

type ModelList = {
	data?: ModelEntry[];
};

type BudgetRow = {
	period?: string;
	limit_tokens?: number | null;
	tokens_used?: number | null;
	tokens_remaining?: number | null;
	tokens_pct_used?: number | null;
	limit_usd?: number | null;
	spent_usd?: number | null;
	usd_remaining?: number | null;
	usd_pct_used?: number | null;
	alert?: boolean;
};

type BalanceRow = {
	usd_spent?: number | null;
	usd_remaining?: number | null;
	usd_limit?: number | null;
	alert?: boolean;
	type?: string;
};

function num(value?: number | null): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function usageStatus(alert: boolean | undefined, fraction: number | undefined) {
	if (alert === true || (fraction !== undefined && fraction >= 1)) return "exhausted" as const;
	if (fraction !== undefined && fraction >= 0.9) return "warning" as const;
	return "ok" as const;
}

/**
 * Row OMP accepts at runtime. Omitted capability/limit fields (`input`,
 * `reasoning`, `maxTokens`) are filled from the bundled catalog by
 * `finalizeCustomModel(useDefaults)`, even though the published
 * `ProviderModelConfig` type declares them required.
 */
type DynamicModelRow = {
	id: string;
	name: string;
	api: string;
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow?: number;
};

// Match roster ids against catalog ids, tolerating dots vs dashes.
function norm(id: string | undefined): string {
	return (id ?? "").toLowerCase().replace(/\./g, "-");
}

function get(path: string, apiKey: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
	return fetchImpl(`${BASE_URL}${path}`, {
		headers: { Authorization: `Bearer ${apiKey}` },
	});
}

async function loadMap<T extends object>(
	path: string,
	apiKey: string,
	keyOf: (row: T) => string | undefined,
): Promise<Map<string, T>> {
	try {
		const res = await get(path, apiKey);
		if (!res.ok) return new Map();
		// External JSON at a network boundary; each caller asserts its row shape.
		const payload = (await res.json()) as { models?: T[] };
		const map = new Map<string, T>();
		for (const row of payload.models ?? []) {
			const key = keyOf(row);
			if (key) map.set(norm(key), row);
		}
		return map;
	} catch {
		// Optional enrichment: a network failure must not hide the roster.
		return new Map();
	}
}

export async function fetchDynamicModels(apiKey: string | undefined): Promise<DynamicModelRow[]> {
	if (!apiKey) return [];
	const [modelsRes, prices, publicModels] = await Promise.all([
		get("/models", apiKey),
		loadMap<PriceRow>("/pricing", apiKey, (row) => row.model),
		loadMap<PublicRow>("/public/models", apiKey, (row) => row.model_id ?? row.name),
	]);
	if (!modelsRes.ok) return [];
	const roster = (await modelsRes.json()) as ModelList;
	const rows: DynamicModelRow[] = [];
	for (const entry of roster.data ?? []) {
		if (entry.kind && entry.kind !== "llm") continue;
		const price = prices.get(norm(entry.id)) ?? prices.get(norm(entry.name));
		const pub = publicModels.get(norm(entry.id)) ?? publicModels.get(norm(entry.name));
		const row: DynamicModelRow = {
			id: entry.id,
			name: entry.name ?? entry.id,
			api: "openai-completions",
		};
		// /v1/public/models is the main source (it also carries context_tokens);
		// /v1/pricing is the fallback for models it omits or marks sold out.
		// No cost in either source means OMP uses its bundled catalog reference
		// instead of a fabricated price.
		if (pub && pub.sold_out !== true && pub.input_per_m != null && pub.output_per_m != null) {
			row.cost = {
				input: pub.input_per_m,
				output: pub.output_per_m,
				cacheRead: pub.cached_per_m ?? 0,
				cacheWrite: pub.cache_write_per_m ?? 0,
			};
		} else if (price && price.available !== false && price.input_per_m != null && price.output_per_m != null) {
			row.cost = {
				input: price.input_per_m,
				output: price.output_per_m,
				cacheRead: price.cached_input_per_m ?? 0,
				cacheWrite: price.cache_write_per_m ?? 0,
			};
		}
		if (pub?.context_tokens) row.contextWindow = pub.context_tokens;
		rows.push(row);
	}
	return rows;
}

export async function fetchUsage(
	params: UsageFetchParams,
	ctx: UsageFetchContext,
): Promise<UsageReport | null> {
	const apiKey = params.credential.apiKey;
	if (!apiKey) return null;
	const res = await get("/keys/me/usage", apiKey, ctx.fetch);
	if (!res.ok) return null;
	const payload = (await res.json()) as {
		models_source?: string;
		current_period?: {
			prompt_tokens?: number;
			completion_tokens?: number;
			total_requests?: number;
			cost_usd?: number;
		};
		budgets?: BudgetRow[];
		balance?: BalanceRow | null;
	};
	const period = payload.current_period ?? {};
	const budgets = payload.budgets ?? [];
	const scope = { provider: PROVIDER };
	const limits: UsageReport["limits"] = [];
	let hasTokenMeter = false;

	for (const budget of budgets) {
		const label = budget.period ?? "total";
		const used = num(budget.spent_usd) ?? 0;
		const limit = num(budget.limit_usd);
		const remaining = num(budget.usd_remaining);
		const pct = num(budget.usd_pct_used);
		const fraction = pct === undefined ? undefined : pct / 100;
		limits.push({
			id: `budget-${label}`,
			label: `Budget (${label})`,
			scope,
			amount: {
				used,
				...(limit !== undefined ? { limit } : {}),
				...(remaining !== undefined ? { remaining } : {}),
				...(fraction !== undefined ? { usedFraction: fraction } : {}),
				unit: "usd",
			},
			status: usageStatus(budget.alert, fraction),
		});

		const tokensUsed = num(budget.tokens_used);
		if (tokensUsed !== undefined) {
			hasTokenMeter = true;
			const tokenLimit = num(budget.limit_tokens);
			const tokenPct = num(budget.tokens_pct_used);
			const tokenRemaining = num(budget.tokens_remaining);
			const hasTokenLimit = tokenLimit !== undefined && tokenLimit > 0;
			const tokenFraction = hasTokenLimit && tokenPct !== undefined ? tokenPct / 100 : undefined;
			limits.push({
				id: `budget-${label}-tokens`,
				label: `Tokens (${label})`,
				scope,
				amount: {
					used: tokensUsed,
					...(hasTokenLimit ? { limit: tokenLimit } : {}),
					...(hasTokenLimit && tokenRemaining !== undefined ? { remaining: tokenRemaining } : {}),
					...(tokenFraction !== undefined ? { usedFraction: tokenFraction } : {}),
					unit: "tokens",
				},
			});
		}
	}

	const balance = payload.balance;
	if (balance) {
		const balanceLimit = num(balance.usd_limit);
		const balanceUsed = num(balance.usd_spent);
		const duplicate = budgets.some(
			(budget) => num(budget.limit_usd) === balanceLimit && num(budget.spent_usd) === balanceUsed,
		);
		if (!duplicate) {
			const balanceRemaining = num(balance.usd_remaining);
			const fraction =
				balanceLimit !== undefined && balanceLimit > 0 && balanceUsed !== undefined
					? balanceUsed / balanceLimit
					: undefined;
			limits.push({
				id: "balance",
				label: `Balance (${balance.type ?? "credit"})`,
				scope,
				amount: {
					used: balanceUsed ?? 0,
					...(balanceLimit !== undefined ? { limit: balanceLimit } : {}),
					...(balanceRemaining !== undefined ? { remaining: balanceRemaining } : {}),
					...(fraction !== undefined ? { usedFraction: fraction } : {}),
					unit: "usd",
				},
				status: usageStatus(balance.alert, fraction),
			});
		}
	}

	// No budget or balance rows: fall back to the current period's spend.
	if (budgets.length === 0 && !balance) {
		const cost = num(period.cost_usd);
		if (cost !== undefined) {
			limits.push({
				id: "current-period",
				label: "Current period",
				scope,
				amount: { used: cost, unit: "usd" },
			});
		}
	}

	const requests = num(period.total_requests);
	if (requests !== undefined) {
		limits.push({
			id: "current-period-requests",
			label: "Requests (current period)",
			scope,
			amount: { used: requests, unit: "requests" },
		});
	}

	if (!hasTokenMeter) {
		const tokens = (num(period.prompt_tokens) ?? 0) + (num(period.completion_tokens) ?? 0);
		limits.push({
			id: "current-period-tokens",
			label: "Tokens (current period)",
			scope,
			amount: { used: tokens, unit: "tokens" },
		});
	}

	return {
		provider: PROVIDER,
		fetchedAt: Date.now(),
		limits,
		...(payload.models_source ? { metadata: { modelsSource: payload.models_source } } : {}),
	};
}

export default function (pi: ExtensionAPI) {
	const apiKey = process.env[ENV_KEY];
	// Bump whenever the report shape changes; OMP otherwise serves cached
	// reports of the old shape (up to 24 h when a refresh fails).
	const usage: UsageProvider = { id: PROVIDER, cacheVersion: 2, fetchUsage };
	const config: ProviderConfig = {
		baseUrl: BASE_URL,
		api: "openai-completions",
		// With oauth present, apiKey is only a fallback: a key saved by /login
		// wins. Only send a literal key when the env var is set — an unset env
		// var name must never be transmitted as "Bearer <NAME>".
		...(apiKey ? { apiKey } : {}),
		oauth: {
			name: "Tokenizer",
			async login(callbacks) {
				const key = (
					await callbacks.onPrompt({
						message: "Tokenizer API key (tz_…)",
						placeholder: "tz_…",
						secret: true,
					})
				).trim();
				if (!key) throw new Error("Tokenizer API key is empty");
				// A plain string is stored as an API-key credential, so
				// fetchDynamicModels and fetchUsage receive it as `apiKey`.
				return key;
			},
		},
		// Rows omit capability/limit fields so the catalog supplies them; the
		// published type is stricter than the runtime contract (see DynamicModelRow).
		fetchDynamicModels: async (key) => (await fetchDynamicModels(key)) as ProviderModelConfig[],
		usage,
	};
	pi.registerProvider(PROVIDER, config);
}
