/**
 * ScaleRouter image generation for pi.
 *
 * Registers a tool `image_generate` that calls ScaleRouter's
 * POST /v1/images/generations endpoint, saves files locally, and
 * returns the images to the model.
 *
 * API: https://scalerouter.net/dashboard/docs#media
 *   Response: { object:"generation.job", status, result:{urls:[...]}, costVnd }
 *   Base: https://api.scalerouter.net/api/v1/v1
 */

import { Type } from "typebox";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BASE_URL = "https://api.scalerouter.net/api/v1/v1";
const API_KEY = process.env.SCALEROUTER_API_KEY ?? "";
const POLL_INTERVAL_MS = 1500;
const POLL_TIMEOUT_MS = 120_000;
const OUTPUT_DIR = process.env.PI_IMAGE_OUTPUT_DIR ?? resolve(homedir(), "Pictures", "Pi-Image");

const MODELS = ["flux-1-dev", "gpt-image-2.5", "qwen-image-2-1", "z-image-turbo", "krea-2"] as const;
const FORMATS = ["png", "jpeg", "webp", "avif", "heif", "heic", "raw"] as const;

// Short language-support note shown next to each model in the /image-gen wizard.
const MODEL_LANG_NOTE: Record<(typeof MODELS)[number], string> = {
	"flux-1-dev": "Hỗ trợ ngôn ngữ Anh",
	"gpt-image-2.5": "Hỗ trợ ngôn ngữ Việt/Anh",
	"qwen-image-2-1": "Hỗ trợ ngôn ngữ Việt/Anh",
	"z-image-turbo": "Hỗ trợ ngôn ngữ Việt/Anh",
	"krea-2": "Hỗ trợ ngôn ngữ Việt/Anh",
};

// Actual output sizes per model (verified via API). Key = what we send to the
// API, value = the real dimensions the provider returns (after any fallback).
// "native" entries are the provider's official supported sizes; the rest are
// fallback sizes users can still pick from.
const MODEL_SIZES: Partial<Record<(typeof MODELS)[number], Record<string, string>>> = {
	"gpt-image-2.5": {
		"512x512": "1254x1254",
		"1024x1024": "1254x1254",
		"768x768": "1254x1254",
		"2048x2048": "1254x1254",
		"1024x768": "1448x1086",
		"1280x720": "1672x941",
		"1920x1080": "1672x941",
		"2560x1440": "1672x941",
		"3840x2160": "1672x941",
		"1024x1536": "1024x1536",
		"1536x1024": "1536x1024",
	},
	"qwen-image-2-1": {
		"512x512": "512x512",
		"768x768": "768x768",
		"1024x768": "1024x768",
		"1024x1024": "1024x1024",
		"1024x1536": "1024x1536",
		"1280x720": "1280x704",
	},
	"z-image-turbo": {
		"1024x1024": "1024x1024",
		"1280x720": "1280x720",
	},
	"krea-2": {
		"512x512": "512x512",
		"768x768": "768x768",
		"1024x768": "1024x768",
		"1024x1024": "1024x1024",
		"1024x1536": "1024x1536",
		"1280x720": "1280x720",
		"1536x1024": "1536x1024",
		"1920x1080": "1920x1088",
		"2048x2048": "2048x2048",
		"2560x1440": "2048x1152",
		"3840x2160": "2048x1152",
	},
};

type JobResponse = {
	id?: string;
	object?: string;
	status?: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED";
	result?: { urls?: string[] };
	error?: { message?: string } | string | null;
	costVnd?: number;
};

async function postJob(model: string, prompt: string, n: number, size: string | undefined, signal: AbortSignal): Promise<JobResponse> {
	const body: Record<string, unknown> = { model, prompt, n };
	if (size) body.size = size;

	// Retry on transient upstream errors (502/503/504/429). Backoff: 2s, 5s, 10s.
	const retryStatuses = new Set([429, 502, 503, 504]);
	const delays = [0, 2000, 5000, 10000];
	let lastErr: Error | null = null;

	for (let attempt = 0; attempt < delays.length; attempt++) {
		if (delays[attempt] > 0) {
			await new Promise((r) => setTimeout(r, delays[attempt]));
			if (signal.aborted) throw new Error("Aborted");
		}
		try {
			const res = await fetch(`${BASE_URL}/images/generations`, {
				method: "POST",
				headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal,
			});
			if (!res.ok) {
				const text = await res.text().catch(() => "");
				if (retryStatuses.has(res.status) && attempt < delays.length - 1) {
					lastErr = new Error(`ScaleRouter HTTP ${res.status}: ${text.slice(0, 300)}`);
					continue;
				}
				throw new Error(`ScaleRouter HTTP ${res.status}: ${text.slice(0, 300)}`);
			}
			return (await res.json()) as JobResponse;
		} catch (err) {
			if (err instanceof Error && err.message.startsWith("ScaleRouter")) throw err;
			if (err instanceof Error && err.message === "Aborted") throw err;
			lastErr = err instanceof Error ? err : new Error(String(err));
			if (attempt >= delays.length - 1) throw lastErr;
		}
	}
	throw lastErr ?? new Error("ScaleRouter request failed");
}

async function getJob(jobId: string, signal: AbortSignal): Promise<JobResponse> {
	const res = await fetch(`${BASE_URL}/media/${encodeURIComponent(jobId)}`, {
		headers: { Authorization: `Bearer ${API_KEY}` },
		signal,
	});
	if (!res.ok) throw new Error(`ScaleRouter poll HTTP ${res.status}`);
	return (await res.json()) as JobResponse;
}

async function waitForJob(jobId: string, signal: AbortSignal): Promise<JobResponse> {
	const deadline = Date.now() + POLL_TIMEOUT_MS;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
		if (signal.aborted) throw new Error("Aborted");
		const job = await getJob(jobId, signal);
		if (job.status === "SUCCEEDED" || job.status === "FAILED") return job;
	}
	throw new Error("ScaleRouter job polling timed out");
}

async function fetchImage(url: string, format: string, signal: AbortSignal) {
	const res = await fetch(url, { signal });
	if (!res.ok) throw new Error(`Download HTTP ${res.status}`);
	const buf = Buffer.from(await res.arrayBuffer());

	// Convert via sharp. Source is WebP; output format is what the caller asked for.
	let output = buf;
	let mimeType = "image/webp";
	let ext = "webp";
	if (format !== "webp") {
		const pipeline = sharp(buf);
		if (format === "png") {
			output = await pipeline.png().toBuffer();
			mimeType = "image/png";
			ext = "png";
		} else if (format === "jpeg") {
			output = await pipeline.jpeg({ quality: 92 }).toBuffer();
			mimeType = "image/jpeg";
			ext = "jpeg";
		} else if (format === "webp") {
			output = await pipeline.webp({ quality: 92 }).toBuffer();
			mimeType = "image/webp";
			ext = "webp";
		} else if (format === "avif") {
			output = await pipeline.avif().toBuffer();
			mimeType = "image/avif";
			ext = "avif";
		} else if (format === "heif" || format === "heic") {
			output = await pipeline.heif().toBuffer();
			mimeType = `image/${format}`;
			ext = format;
		}
		// raw: keep source WebP bytes
	}

	mkdirSync(OUTPUT_DIR, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const path = join(OUTPUT_DIR, `${stamp}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
	writeFileSync(path, output);
	return { path, bytes: output.length, mimeType };
}

// OSC 8 hyperlink. Use a short label so pi's renderer keeps the escape sequence
// (long paths can be re-styled as code and lose the link).
function terminalLink(path: string, label?: string): string {
	const uri = pathToFileURL(path).href;
	return `\u001b]8;;${uri}\u0007${label ?? path}\u001b]8;;\u0007`;
}

function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "image_generate",
		label: "ScaleRouter Image",
		description:
			"Generate images via ScaleRouter. Saves files to C:\\Users\\Admin\\Pictures\\Pi-Image and returns them to the model. Models: flux-1-dev (default, fast, Black Forest Labs), gpt-image-2.5 (OpenAI-style, supports reference_images), qwen-image-2-1 (supports reference_images), z-image-turbo (fast), krea-2.",
		parameters: Type.Object({
			prompt: Type.String({ description: "What to draw." }),
			model: Type.Optional(
				Type.Union(MODELS.map((m) => Type.Literal(m)), { description: "Model id. Default: flux-1-dev" }),
			),
			n: Type.Optional(
				Type.Integer({ minimum: 1, maximum: 10, description: "Number of images (1-10, default 1)." }),
			),
			reference_images: Type.Optional(
				Type.Array(Type.String(), {
					maxItems: 10,
					description:
						"URLs or data URIs of reference images. Only gpt-image-2.5 and qwen-image-2-1 support this; other models return 400.",
				}),
			),
			format: Type.Optional(
				Type.Union(FORMATS.map((f) => Type.Literal(f)), {
					description: "Output file format. Default: webp. Options: png, jpeg, webp, avif, heif, heic, raw.",
				}),
			),
			size: Type.Optional(
				Type.String({
					description: 'Image size as "WIDTHxHEIGHT", e.g. "1024x1024", "1920x1080". Default: provider default.',
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate) {
			const model = params.model ?? "flux-1-dev";
			const n = params.n ?? 1;
			const format = params.format ?? "webp";
			const size = params.size;
			onUpdate?.({ content: [{ type: "text", text: `ScaleRouter: generating ${n} image(s) with ${model}${size ? ` @${size}` : ""} (${format})...` }] });

			let job: JobResponse;
			try {
				job = await postJob(model, params.prompt, n, size, signal);
			} catch (err) {
				return {
					content: [
						{ type: "text", text: `ScaleRouter error: ${err instanceof Error ? err.message : String(err)}` },
					],
					details: { error: String(err) },
				};
			}

			if (job.status !== "SUCCEEDED" && job.status !== "FAILED") {
				const id = job.id;
				if (!id) {
					return { content: [{ type: "text", text: `ScaleRouter job has no id and status=${job.status}` }] };
				}
				try {
					job = await waitForJob(id, signal);
				} catch (err) {
					return {
						content: [
							{ type: "text", text: `ScaleRouter poll error: ${err instanceof Error ? err.message : String(err)}` },
						],
					};
				}
			}

			if (job.status === "FAILED") {
				const msg = typeof job.error === "string" ? job.error : job.error?.message ?? "unknown";
				return { content: [{ type: "text", text: `ScaleRouter job FAILED: ${msg}` }] };
			}

			const urls = job.result?.urls ?? [];
			if (urls.length === 0) {
				return { content: [{ type: "text", text: "ScaleRouter returned no image URLs" }] };
			}

			const saved: { path: string; bytes: number; mimeType: string }[] = [];
			const errors: string[] = [];
			for (const url of urls) {
				try {
					const img = await fetchImage(url, format, signal);
					saved.push(img);
				} catch (err) {
					errors.push(`Failed to download ${url.slice(0, 80)}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			const totalBytes = saved.reduce((s, i) => s + i.bytes, 0);
			const textParts: string[] = [];
			if (saved.length > 0) {
				textParts.push(`ScaleRouter generated ${saved.length} image(s) with ${model} (${format}, ${formatBytes(totalBytes)}).`);
				for (const img of saved) {
					const name = img.path.split(/[\\/]/).pop() ?? img.path;
					textParts.push(`Saving: ${terminalLink(img.path, name)}`);
				}
				if (saved.length > 1) {
					// Multiple images: add individual open links too
					textParts.push("Open:");
					saved.forEach((img, i) => {
						textParts.push(`  [${i + 1}] ${terminalLink(img.path, `Open #${i + 1}`)}`);
					});
				} else {
					textParts.push(terminalLink(saved[0].path, "Click to Open"));
				}
			}
			if (errors.length > 0) textParts.push(...errors);

			// Give the model the images too so it can describe them.
			const content: (
				| { type: "text"; text: string }
				| { type: "image"; data: string; mimeType: string }
			)[] = [];
			for (const img of saved) {
				const { readFileSync } = await import("node:fs");
				content.push({
					type: "image",
					data: readFileSync(img.path).toString("base64"),
					mimeType: img.mimeType,
				});
			}
			content.unshift({ type: "text", text: textParts.join("\n") });

			return { content, details: { model, savedPaths: saved.map((s) => s.path), costVnd: job.costVnd } };
		},
	});

	pi.registerCommand("image-gen", {
		description: "Generate an image via ScaleRouter (interactive wizard)",
		async handler(_args, ctx) {
			const selected = await ctx.ui.select(
				"Model (↑/↓ to choose, Enter to confirm):",
				MODELS.map((m) => `${m}  —  ${MODEL_LANG_NOTE[m]}`),
			);
			if (!selected) return;
			const model = MODELS.find((m) => selected.startsWith(m));
			if (!model) return;

			const prompt = await ctx.ui.input("Prompt:", "What to draw...");
			if (!prompt || !prompt.trim()) return;

			const sizeMap = MODEL_SIZES[model] ?? { "1024x1024": "1024x1024" };
			// Build display list: native sizes first, then fallback sizes, all deduped.
			const nativeFor: Record<(typeof MODELS)[number], string[]> = {
				"gpt-image-2.5": ["1024x1024", "1024x1536", "1536x1024"],
				"qwen-image-2-1": ["512x512", "768x768", "1024x768", "1024x1024", "1024x1536", "1280x720"],
				"z-image-turbo": ["1024x1024", "1280x720"],
				"krea-2": ["512x512", "768x768", "1024x768", "1024x1024", "1024x1536", "1280x720", "1536x1024", "1920x1080", "2048x2048"],
				"flux-1-dev": [],
			};
			const nativeActuals = new Set((nativeFor[model] ?? []).map((r) => sizeMap[r]).filter(Boolean));

			// Dedupe by actual, but keep native + fallback separate in the label.
			const byActual = new Map<string, string>();
			for (const [req, actual] of Object.entries(sizeMap)) {
				if (!byActual.has(actual)) byActual.set(actual, req);
			}
			const sizeItems: { label: string; request: string }[] = [];
			const seen = new Set<string>();
			// Native first
			for (const actual of nativeActuals) {
				if (seen.has(actual)) continue;
				seen.add(actual);
				sizeItems.push({ label: `${actual}  (native)`, request: byActual.get(actual) as string });
			}
			// Then fallback
			for (const [actual, req] of byActual) {
				if (seen.has(actual)) continue;
				seen.add(actual);
				sizeItems.push({ label: `${actual}  (fallback)`, request: req });
			}

			const selectedActual = await ctx.ui.select(
				`Resolution for ${model} (↑/↓ to choose, Enter to confirm):`,
				sizeItems.map((s) => s.label),
			);
			if (!selectedActual) return;
			const chosenItem = sizeItems.find((s) => s.label === selectedActual);
			if (!chosenItem) return;
			const sizeClean = chosenItem.request;

			const format = await ctx.ui.select(
				"Image Type (↑/↓ to choose, Enter to confirm):",
				[...FORMATS],
			);
			if (!format) return;

			// ctx.signal is undefined inside command handlers (only defined during tool calls)
			const signal = new AbortController().signal;

			ctx.ui.notify(`Generating with ${model}${sizeClean ? ` @${sizeClean}` : ""} (${format})...`, "info");

			try {
				let job = await postJob(model, prompt, 1, sizeClean, signal);
				if (job.status !== "SUCCEEDED" && job.status !== "FAILED") {
					if (!job.id) throw new Error(`job status=${job.status}, no id`);
					job = await waitForJob(job.id, signal);
				}
				if (job.status === "FAILED") {
					const msg = typeof job.error === "string" ? job.error : job.error?.message ?? "unknown";
					ctx.ui.notify(`Failed: ${msg}`, "error");
					return;
				}

				const urls = job.result?.urls ?? [];
				if (urls.length === 0) {
					ctx.ui.notify("No image URLs returned", "error");
					return;
				}

				for (const url of urls) {
					const img = await fetchImage(url, format, signal);
					ctx.ui.notify(`Saving: ${basename(img.path)} (${formatBytes(img.bytes)})`, "info");
					await ctx.ui.input(`Open: ${terminalLink(img.path, "Press Enter → Click to Open")}`, "");
				}
			} catch (err) {
				ctx.ui.notify(`Error: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});
}
