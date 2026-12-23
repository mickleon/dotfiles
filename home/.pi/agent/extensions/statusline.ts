import { createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const TTL = 60_000;
const HOME = homedir();
const CACHE = join(process.env.XDG_CACHE_HOME || join(HOME, ".cache"), "pi-statusline");
const STATUS_KEY = "qcode-usage";

type Cost = { daily: number; total: number; limit: number; ts: number };
type CostState = { value?: Cost; issue?: string; retryAt: number; pending?: Promise<void> };

function resellerPrefix(model: ExtensionContext["model"]) {
	if (!model || (model.provider !== "anthropic" && model.provider !== "qcode-gpt")) return;
	// Do not show reseller billing for a direct Anthropic endpoint.
	const url = URL.parse(model.baseUrl);
	if (url?.protocol !== "https:" || !/(^|\.)qcode\.cc$/i.test(url.hostname)) return;
	return model.provider === "anthropic" ? "API_CLAUDE" : "API_QCODE_GPT";
}

function resellerKey(prefix: string | undefined) {
	if (!prefix) return;
	const token = process.env[`${prefix}_TOKEN_FOR_CHECK_LIMITS`]?.trim();
	const id = process.env[`${prefix}_ID_FOR_CHECK_LIMITS`]?.trim();
	if (!token || !id) return;
	const key = createHash("sha256").update(id).digest("hex");
	return { token, id, key };
}

function parseCost(input: unknown, fromCache = false): Cost | undefined {
	if (!input || typeof input !== "object") return;
	const obj = input as Record<string, unknown>;
	const daily = obj[fromCache ? "daily" : "daily_cost_usd"];
	const total = obj[fromCache ? "total" : "total_cost_usd"];
	const limit = obj[fromCache ? "limit" : "total_cost_limit_usd"];
	const ts = fromCache ? obj.ts : Date.now();
	if (typeof daily !== "number" || !Number.isFinite(daily) ||
		typeof total !== "number" || !Number.isFinite(total) ||
		typeof limit !== "number" || !Number.isFinite(limit) ||
		typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0 || ts > Date.now()) return;
	return { daily, total, limit, ts };
}

async function saveCost(path: string, cost: Cost) {
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	await mkdir(CACHE, { recursive: true, mode: 0o700 });
	try {
		await writeFile(tmp, JSON.stringify(cost), { mode: 0o600, flag: "wx" });
		await rename(tmp, path);
	} finally {
		await unlink(tmp).catch(() => {});
	}
}

const money = (value: number) => `$${value.toFixed(Number.isInteger(value) ? 0 : 2)}`;

export default function (pi: ExtensionAPI) {
	const costs = new Map<string, CostState>();
	let controller: AbortController | undefined;
	let lastStatus: string | undefined;
	let activeKey: string | undefined;

	function publishStatus(ctx: ExtensionContext, text: string | undefined) {
		if (text === lastStatus) return;
		lastStatus = text;
		ctx.ui.setStatus(STATUS_KEY, text);
	}

	function showCost(ctx: ExtensionContext, state: CostState) {
		const cost = state.value;
		if (!cost) {
			publishStatus(ctx, `${state.issue ?? "usage…"}`);
			return;
		}
		const stale = Date.now() - cost.ts >= TTL ? " (cached)" : "";
		const usedPercent = cost.limit > 0 ? `${(cost.total / cost.limit * 100).toFixed(1)}% ` : "";
		publishStatus(ctx, `1d ${money(cost.daily)} · total ${usedPercent}${money(cost.total)}/${money(cost.limit)}${stale}`);
	}

	function refreshCost(ctx: ExtensionContext) {
		const signal = controller?.signal;
		if (!signal || signal.aborted) return;
		const prefix = resellerPrefix(ctx.model);
		const auth = resellerKey(prefix);
		activeKey = auth?.key;
		if (!auth) {
			publishStatus(ctx, prefix ? "missing limit credentials" : undefined);
			return;
		}
		const state = costs.get(auth.key) ?? { retryAt: 0 };
		costs.set(auth.key, state);
		showCost(ctx, state);
		if (state.pending || Date.now() < state.retryAt) return;
		state.pending = (async () => {
			const path = join(CACHE, `${auth.key}.json`);
			if (!state.value) {
				try { state.value = parseCost(JSON.parse(await readFile(path, "utf8")), true); } catch {}
			}
			if (state.value && Date.now() - state.value.ts < TTL) {
				state.retryAt = state.value.ts + TTL;
				return;
			}
			if (/^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "")) {
				state.issue = "offline";
				return;
			}
			try {
				const response = await fetch(`https://reseller.qcode.cc/api/v1/reseller/keys/${encodeURIComponent(auth.id)}`, {
					headers: { Authorization: `Bearer ${auth.token}` },
					redirect: "error",
					signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
				});
				if (!response.ok) {
					state.issue = `HTTP ${response.status}`;
					return;
				}
				const cost = parseCost(await response.json().catch(() => undefined));
				if (signal.aborted) return;
				if (!cost) {
					state.issue = "invalid response";
					return;
				}
				state.issue = undefined;
				state.value = cost;
				await saveCost(path, cost).catch(() => {});
			} catch (error) {
				if (!signal.aborted) state.issue = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network error";
			}
		})().finally(() => {
			state.pending = undefined;
			if (state.retryAt <= Date.now()) state.retryAt = Date.now() + TTL;
			if (!signal.aborted && activeKey === auth.key) showCost(ctx, state);
		});
	}

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		controller = new AbortController();
		refreshCost(ctx);
	});
	// Show updated costs between turns of a multi-step run, and after the run settles.
	// The existing 60-second cache limits API requests; there is no idle polling.
	pi.on("model_select", (_event, ctx) => refreshCost(ctx));
	pi.on("turn_end", (_event, ctx) => { refreshCost(ctx); });
	pi.on("agent_settled", (_event, ctx) => refreshCost(ctx));
	pi.on("session_shutdown", (_event, ctx) => {
		controller?.abort();
		controller = undefined;
		if (ctx.mode === "tui") publishStatus(ctx, undefined);
		activeKey = undefined;
		costs.clear();
	});
}
