#!/usr/bin/env node
// Fixed BWS consumer for the local Vibe and OpenCode Go simple lanes.
// The broker delivers the key over an anonymous pipe, never in this process's
// environment. The sandboxed CLI receives only a per-run nonce.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	createReadStream,
	existsSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const SAFE_PATH =
	"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const VIBE = "/Users/dave/.local/share/uv/tools/mistral-vibe/bin/vibe";
// Homebrew's OpenCode 2.x; the CLI contract canary checks its flags before
// each run (src/switchyard/cli-contract/canary.mjs).
const OPENCODE = "/opt/homebrew/bin/opencode";
const VIBE_RUNTIME = "/Users/dave/.local/share/uv/tools/mistral-vibe";
const UV_PYTHON = "/Users/dave/.local/share/uv/python";
const MAX_PROMPT = 256 * 1024;
const MAX_BODY = 8 * 1024 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;
const MAX_WAIT_MS = 30 * 60 * 1000;
// A warm OpenCode 2.x server listens in about 0.2 s; a cold launch on a loaded
// host has stalled for 10 s (audit section 6.5).
const SERVER_READY_MS = 60_000;
const MODELS = Object.freeze({
	"glm-5-3-medium": {
		target: "vibe",
		upstreamModel: "zai-glm-5-3",
	},
	"glm-5-3": { target: "vibe", upstreamModel: "zai-glm-5-3" },
	"opencode-go/deepseek-v4.1-flash": {
		target: "opencode-go",
		upstreamModel: "deepseek-v4.1-flash",
	},
});
const UPSTREAM = Object.freeze({
	vibe: "https://api.mistral.ai/v1/chat/completions",
	"opencode-go": "https://opencode.ai/zen/go/v1/chat/completions",
});
const PROXY_REQUEST_OUTCOMES = new Set([
	"request_method_rejected",
	"request_route_rejected",
	"request_auth_rejected",
	"request_host_rejected",
	"request_body_error",
	"invalid_json",
	"model_rejected",
	"upstream_redirect_rejected",
	"upstream_http_success",
	"upstream_http_error",
	"upstream_response_too_large",
	"upstream_response_error",
	"upstream_timeout",
	"upstream_connection_error",
	"client_disconnected",
	"proxy_internal_error",
]);
// biome-ignore lint/complexity/useRegexLiterals: control-byte grammar is easier to audit as string data.
const TERMINAL_ESCAPE_PATTERN = new RegExp(
	String.raw`\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*(?:\x1b\\)|\[[0-?]*[ -/]*[@-~]|.)`,
	"gu",
);
// biome-ignore lint/complexity/useRegexLiterals: control-byte grammar is easier to audit as string data.
const UNSAFE_CONTROL_PATTERN = new RegExp(
	String.raw`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`,
	"gu",
);

/**
 * Marks an error raised by `fail()`. Its message is a fixed reason plus trusted
 * status fields only; it never carries provider output.
 */
class BridgeFailure extends Error {}
/** A status field printed as-is only when it is an upper-case token. */
function statusToken(value) {
	if (value === undefined || value === null) return "none";
	return /^[A-Z][A-Z0-9_]{0,31}$/u.test(String(value))
		? String(value)
		: "unknown";
}
function fail(reason) {
	throw new BridgeFailure(`simple-provider-keyless-bridge: ${reason}`);
}
const KEY_WINDOW = 12;
/** Every 12-character window of the key, or none for a shorter key. */
function keyWindows(secret) {
	const windows = new Set();
	for (let i = 0; i + KEY_WINDOW <= secret.length; i += 1)
		windows.add(secret.slice(i, i + KEY_WINDOW));
	return windows;
}
function redactKey(text, secret, windows) {
	const exact = text.split(secret).join("[redacted]");
	if (windows.size === 0) return exact;
	let result = "";
	let copied = 0;
	let start = -1;
	let end = -1;
	const flush = () => {
		if (start < 0) return;
		result += `${exact.slice(copied, start)}[redacted]`;
		copied = end;
	};
	for (let i = 0; i + KEY_WINDOW <= exact.length; i += 1) {
		if (!windows.has(exact.slice(i, i + KEY_WINDOW))) continue;
		if (start < 0 || i > end) {
			flush();
			start = i;
		}
		end = i + KEY_WINDOW;
	}
	flush();
	return result + exact.slice(copied);
}
/**
 * Redact the credential, strip terminal escapes and control bytes, then redact
 * again. Redaction replaces the exact key and, for a key of 12 or more
 * characters, every 12-character window of it, so a key split by a newline or
 * a character-consuming escape loses each half of 12 or more characters.
 * Residual: fragments of up to 11 characters survive. Failure messages carry
 * no provider text, so nothing depends on this for them.
 */
function boundedText(bytes, secret) {
	const windows = keyWindows(secret);
	return redactKey(
		redactKey(bytes.toString("utf8"), secret, windows)
			.replace(TERMINAL_ESCAPE_PATTERN, "")
			.replace(UNSAFE_CONTROL_PATTERN, ""),
		secret,
		windows,
	);
}
// Lines the bridge writes itself start with one of these prefixes.
const RESERVED_LINE_PATTERN =
	/(^|[\n\r\u2028\u2029])([^\S\n\r\u2028\u2029]*(?:SWITCHYARD_|simple-provider-keyless-bridge:|switchyard:))/gu;
/** Child output, redacted and stripped, with look-alike bridge lines marked. */
function childOutput(bytes, secret) {
	return boundedText(bytes, secret).replace(
		RESERVED_LINE_PATTERN,
		"$1child: $2",
	);
}
/**
 * The one stderr line for a failed bridge run. A `fail()` message is a fixed
 * reason plus trusted status fields, so it is kept (as one printable-ASCII
 * line). Any other error stays generic because its message may hold paths or
 * secrets.
 */
export function formatBridgeFailure(error) {
	if (!(error instanceof BridgeFailure))
		return "simple-provider-keyless-bridge: failed closed\n";
	const line = error.message.replace(/[^\x20-\x7e]+/gu, " ").trim();
	return `${line.slice(0, 400)}\n`;
}
function safePath(path) {
	if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0"))
		fail("worktree must be absolute");
	const canonical = realpathSync(path);
	if (
		canonical !== path ||
		lstatSync(path).isSymbolicLink() ||
		!lstatSync(path).isDirectory()
	)
		fail("worktree must be a canonical directory");
	const parent = dirname(path);
	if (
		!/^switchyard-simple-[0-9a-f-]{36}$/iu.test(parent.split(sep).at(-1)) ||
		path !== join(parent, "worktree")
	)
		fail("worktree is not a simple disposable clone");
	if (
		!existsSync(join(parent, ".switchyard-cleanup-owner.json")) ||
		!existsSync(join(path, ".git"))
	)
		fail("worktree ownership marker is absent");
	return path;
}
export function parseBridgeArgs(argv) {
	if (argv.length % 2 !== 0 || argv.length < 6 || argv.length > 8)
		fail("invalid fixed argument set");
	const values = {};
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		if (
			!["--target", "--model", "--worktree", "--variant"].includes(flag) ||
			flag in values
		)
			fail("unknown or duplicate argument");
		values[flag] = argv[i + 1];
	}
	const target = values["--target"];
	const model = values["--model"];
	const descriptor = MODELS[model];
	if (!descriptor || descriptor.target !== target)
		fail("target/model pair is not approved");
	const variant = values["--variant"];
	if (target === "vibe" && variant !== undefined)
		fail("Vibe variant must be selected by model alias");
	if (target === "opencode-go" && !["low", "max"].includes(variant))
		fail("OpenCode variant must be low or max");
	return {
		target,
		model,
		variant,
		descriptor,
		worktree: safePath(values["--worktree"]),
	};
}

function schemePath(path) {
	return JSON.stringify(path);
}
const validPort = (port) =>
	Number.isInteger(port) && port >= 1 && port <= 65535;
export function seatbeltProfile({
	worktree,
	runtime,
	proxyPort,
	serverPort = null,
	cliReads = [],
}) {
	if (!validPort(proxyPort)) fail("invalid proxy port");
	if (
		serverPort !== null &&
		(!validPort(serverPort) || serverPort === proxyPort)
	)
		fail("invalid server port");
	const reads = [
		"/System",
		"/usr",
		"/bin",
		"/sbin",
		"/dev",
		worktree,
		runtime,
		...cliReads,
	];
	const ancestors = new Set(["/"]);
	for (const path of reads) {
		let current = dirname(path);
		while (current !== "/") {
			ancestors.add(current);
			current = dirname(current);
		}
	}
	return [
		"(version 1)",
		"(deny default)",
		"(allow process-exec)",
		"(allow process-fork)",
		"(allow sysctl-read)",
		// dyld needs read-data on / itself; other ancestors need metadata only.
		'(allow file-read* (literal "/"))',
		`(allow file-read-metadata ${[...ancestors]
			.filter((p) => p !== "/")
			.map((p) => `(literal ${schemePath(p)})`)
			.join(" ")})`,
		`(allow file-read* ${reads.map((p) => `(subpath ${schemePath(p)})`).join(" ")})`,
		`(allow file-write* (subpath ${schemePath(worktree)}) (subpath ${schemePath(runtime)}) (literal "/dev/null"))`,
		`(allow network-outbound (remote tcp "localhost:${proxyPort}"))`,
		// OpenCode 2.x splits into a loopback server and a client; both stay on
		// this one bridge-chosen port, and the server demands a per-run password.
		...(serverPort === null
			? []
			: [
					`(allow network-bind (local tcp "localhost:${serverPort}"))`,
					`(allow network-inbound (local tcp "localhost:${serverPort}"))`,
					`(allow network-outbound (remote tcp "localhost:${serverPort}"))`,
				]),
	].join("\n");
}

function constantTimeEquals(actual, expected) {
	const a = Buffer.from(String(actual ?? ""));
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}
function reject(response, code) {
	response.writeHead(code, { "content-type": "text/plain" });
	response.end("proxy request rejected\n");
}
function readBody(request, onLimit) {
	return new Promise((resolveBody, rejectBody) => {
		const chunks = [];
		let size = 0;
		request.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				onLimit?.();
				request.destroy();
				rejectBody(new Error("body too large"));
			} else chunks.push(chunk);
		});
		request.on("end", () => resolveBody(Buffer.concat(chunks)));
		request.on("error", rejectBody);
	});
}
function redactBuffer(buffer, secret) {
	return Buffer.from(buffer.toString("utf8").split(secret).join("[redacted]"));
}
export function formatProxyRequestEvent(event) {
	const validStatus = (status) =>
		status === null ||
		(Number.isInteger(status) && status >= 100 && status <= 599);
	if (
		!event ||
		typeof event !== "object" ||
		!Number.isSafeInteger(event.sequence) ||
		event.sequence < 1 ||
		!Number.isSafeInteger(event.elapsedMs) ||
		event.elapsedMs < 0 ||
		!Number.isSafeInteger(event.durationMs) ||
		event.durationMs < 0 ||
		!PROXY_REQUEST_OUTCOMES.has(event.outcome) ||
		!validStatus(event.httpStatus) ||
		!validStatus(event.upstreamStatus)
	)
		fail("invalid proxy request event");
	const safeEvent = {
		sequence: event.sequence,
		elapsedMs: event.elapsedMs,
		durationMs: event.durationMs,
		outcome: event.outcome,
		httpStatus: event.httpStatus,
		upstreamStatus: event.upstreamStatus,
	};
	return `SWITCHYARD_PROXY_REQUEST_V1 ${JSON.stringify(safeEvent)}\n`;
}
export function formatOpenCodeGoBridgeDiagnostic({
	chatRequestCount = 0,
	lastUpstreamStatus = 0,
	proxyRejectionCount = 0,
} = {}) {
	const boundedCount = (value) =>
		Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 999999) : 0;
	const status =
		Number.isInteger(lastUpstreamStatus) &&
		lastUpstreamStatus >= 100 &&
		lastUpstreamStatus <= 599
			? lastUpstreamStatus
			: 0;
	return `SWITCHYARD_OPENCODE_GO_DIAG_V1 requests=${boundedCount(chatRequestCount)} upstream_status=${status} proxy_rejections=${boundedCount(proxyRejectionCount)}\n`;
}
export async function startProxy({
	target,
	model,
	secret,
	upstream = UPSTREAM[target],
	onRequestEvent,
}) {
	if (!UPSTREAM[target] || !MODELS[model] || MODELS[model].target !== target)
		fail("invalid proxy target");
	if (onRequestEvent !== undefined && typeof onRequestEvent !== "function")
		fail("request event callback must be a function");
	const nonce = randomBytes(32).toString("hex");
	const upstreamUrl = new URL(upstream);
	if (!["https:", "http:"].includes(upstreamUrl.protocol))
		fail("invalid upstream protocol");
	if (upstreamUrl.protocol === "http:" && upstreamUrl.hostname !== "127.0.0.1")
		fail("test HTTP upstream must be loopback");
	if (
		upstreamUrl.username ||
		upstreamUrl.password ||
		upstreamUrl.search ||
		upstreamUrl.hash
	)
		fail("upstream URL contains unsupported components");
	const inflight = new Set();
	const proxyStartedAt = performance.now();
	let chatRequestCount = 0;
	let requestSequence = 0;
	let lastUpstreamStatus = 0;
	let proxyRejectionCount = 0;
	const incrementDiagnosticCount = (current) => Math.min(current + 1, 999999);
	const server = http.createServer(async (request, response) => {
		const requestStartedAt = performance.now();
		const sequence = ++requestSequence;
		let upstreamStatus = null;
		let finalized = false;
		let outbound;
		let oversizedUpstreamResponse = false;
		let requestBodyTooLarge = false;
		const finishRequest = (outcome) => {
			if (finalized) return false;
			finalized = true;
			if (onRequestEvent) {
				const endedAt = performance.now();
				const httpStatus = response.headersSent ? response.statusCode : null;
				const event = {
					sequence,
					elapsedMs: Math.max(0, Math.round(endedAt - proxyStartedAt)),
					durationMs: Math.max(0, Math.round(endedAt - requestStartedAt)),
					outcome,
					httpStatus:
						Number.isInteger(httpStatus) &&
						httpStatus >= 100 &&
						httpStatus <= 599
							? httpStatus
							: null,
					upstreamStatus,
				};
				try {
					onRequestEvent(event);
				} catch {
					// Observability callbacks must not change request handling.
				}
			}
			return true;
		};
		const rejectRequest = (status, outcome) => {
			if (finalized || response.destroyed) return false;
			proxyRejectionCount = incrementDiagnosticCount(proxyRejectionCount);
			reject(response, status);
			return finishRequest(outcome);
		};
		response.once("close", () => {
			if (!response.writableFinished) {
				finishRequest(
					requestBodyTooLarge ? "request_body_error" : "client_disconnected",
				);
				outbound?.destroy();
			}
		});
		try {
			if (request.url === "/v1/chat/completions") {
				chatRequestCount = incrementDiagnosticCount(chatRequestCount);
			}
			let rejectedRequestOutcome = null;
			if (request.method !== "POST")
				rejectedRequestOutcome = "request_method_rejected";
			else if (request.url !== "/v1/chat/completions")
				rejectedRequestOutcome = "request_route_rejected";
			else if (
				!constantTimeEquals(request.headers.authorization, `Bearer ${nonce}`)
			)
				rejectedRequestOutcome = "request_auth_rejected";
			else if (request.headers.host !== `127.0.0.1:${server.address().port}`)
				rejectedRequestOutcome = "request_host_rejected";
			if (rejectedRequestOutcome) {
				return rejectRequest(403, rejectedRequestOutcome);
			}
			let body;
			try {
				body = await readBody(request, () => {
					requestBodyTooLarge = true;
				});
			} catch {
				return rejectRequest(400, "request_body_error");
			}
			let document;
			try {
				document = JSON.parse(body.toString("utf8"));
			} catch {
				return rejectRequest(400, "invalid_json");
			}
			if (
				!document ||
				Array.isArray(document) ||
				document.model !== MODELS[model].upstreamModel
			) {
				return rejectRequest(403, "model_rejected");
			}
			const transport = upstreamUrl.protocol === "https:" ? https : http;
			// Preserve only the two client identity fields required by OpenCode Go.
			// Node has already parsed headers; bound values again before forwarding.
			const clientAgent = request.headers["user-agent"];
			const clientSession = request.headers["x-opencode-session"];
			const goHeaders =
				target === "opencode-go"
					? {
							...(typeof clientAgent === "string" &&
							clientAgent.length <= 256 &&
							/^[\x20-\x7e]+$/u.test(clientAgent)
								? { "user-agent": clientAgent }
								: {}),
							...(typeof clientSession === "string" &&
							clientSession.length <= 128 &&
							/^[A-Za-z0-9._:-]+$/u.test(clientSession)
								? { "x-opencode-session": clientSession }
								: {}),
						}
					: {};
			let outboundTimedOut = false;
			outbound = transport.request(
				upstreamUrl,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${secret}`,
						"content-type": "application/json",
						accept:
							request.headers.accept === "text/event-stream"
								? "text/event-stream"
								: "application/json",
						"content-length": body.length,
						...goHeaders,
					},
					timeout: 120_000,
				},
				(upstreamResponse) => {
					if (finalized || response.destroyed) {
						upstreamResponse.resume();
						return;
					}
					upstreamStatus =
						Number.isInteger(upstreamResponse.statusCode) &&
						upstreamResponse.statusCode >= 100 &&
						upstreamResponse.statusCode <= 599
							? upstreamResponse.statusCode
							: null;
					lastUpstreamStatus =
						Number.isInteger(upstreamResponse.statusCode) &&
						upstreamResponse.statusCode >= 100 &&
						upstreamResponse.statusCode <= 599
							? upstreamResponse.statusCode
							: 0;
					// No redirect is followed. A 3xx remains a failed provider response.
					if (
						(upstreamResponse.statusCode ?? 500) >= 300 &&
						(upstreamResponse.statusCode ?? 500) < 400
					) {
						upstreamResponse.resume();
						return rejectRequest(502, "upstream_redirect_rejected");
					}
					const headers = {
						"content-type":
							upstreamResponse.headers["content-type"] ?? "application/json",
					};
					const pieces = [];
					let size = 0;
					upstreamResponse.on("data", (chunk) => {
						if (finalized || response.destroyed) {
							upstreamResponse.destroy();
							return;
						}
						size += chunk.length;
						if (size > MAX_BODY) {
							oversizedUpstreamResponse = true;
							upstreamResponse.destroy(new Error("response too large"));
						} else pieces.push(chunk);
					});
					upstreamResponse.on("end", () => {
						if (finalized || response.destroyed) return;
						const status = upstreamResponse.statusCode ?? 502;
						response.writeHead(status, headers);
						response.end(redactBuffer(Buffer.concat(pieces), secret));
						finishRequest(
							status >= 200 && status < 300
								? "upstream_http_success"
								: "upstream_http_error",
						);
					});
					upstreamResponse.on("error", () => {
						const outcome = oversizedUpstreamResponse
							? "upstream_response_too_large"
							: "upstream_response_error";
						if (finalized || response.destroyed) return;
						if (!response.headersSent) {
							rejectRequest(502, outcome);
						} else {
							finishRequest(outcome);
							response.destroy();
						}
					});
				},
			);
			inflight.add(outbound);
			outbound.once("close", () => inflight.delete(outbound));
			outbound.on("timeout", () => {
				outboundTimedOut = true;
				outbound.destroy(new Error("upstream timeout"));
			});
			outbound.on("error", () => {
				if (finalized || response.destroyed) return;
				const outcome = outboundTimedOut
					? "upstream_timeout"
					: "upstream_connection_error";
				if (!response.headersSent) {
					rejectRequest(502, outcome);
				} else {
					finishRequest(outcome);
					response.destroy();
				}
			});
			outbound.end(body);
		} catch {
			if (finalized || response.destroyed) return;
			if (!response.headersSent) {
				rejectRequest(400, "proxy_internal_error");
			} else {
				finishRequest("proxy_internal_error");
				response.destroy();
			}
		}
	});
	await new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", resolveListen);
	});
	return {
		server,
		nonce,
		port: server.address().port,
		getDiagnostic: () => ({
			chatRequestCount,
			lastUpstreamStatus,
			proxyRejectionCount,
		}),
		getRequestCount: () => requestSequence,
		close: () => {
			for (const request of inflight) request.destroy();
			server.closeAllConnections();
			return new Promise((done) => server.close(done));
		},
	};
}

function renderVibeConfig(model, port, runtime) {
	// The simple medium alias follows Vibe's UI mapping to API reasoning_effort=high.
	return `active_model = ${JSON.stringify(model)}\nenable_telemetry = false\nenable_otel = false\nenable_update_checks = false\nenable_auto_update = false\n\n[session_logging]\nsave_dir = ${JSON.stringify(join(runtime, "vibe", "logs", "session"))}\n\n[[providers]]\nname = "mistral"\napi_base = "http://127.0.0.1:${port}/v1"\napi_key_env_var = "MISTRAL_API_KEY"\n\n[[models]]\nname = "zai-glm-5-3"\nprovider = "mistral"\nalias = "glm-5-3-medium"\nthinking = "high"\n\n[[models]]\nname = "zai-glm-5-3"\nprovider = "mistral"\nalias = "glm-5-3"\nthinking = "max"\n`;
}
function renderOpenCodeConfig(port, upstreamModel) {
	// A V2 catalog model carries its own endpoint, which outranks the
	// provider's, so the proxy endpoint is set on the model too.
	const settings = {
		baseURL: `http://127.0.0.1:${port}/v1`,
		apiKey: "{env:OPENCODE_API_KEY}",
	};
	return JSON.stringify({
		$schema: "https://opencode.ai/config.json",
		providers: {
			"opencode-go": {
				settings,
				models: {
					[upstreamModel]: {
						settings,
						variants: [
							{ id: "low", settings: { reasoningEffort: "low" } },
							{ id: "max", settings: { reasoningEffort: "max" } },
						],
					},
				},
			},
		},
	});
}
function verifyVibeSession(runtime, model) {
	// Vibe 3.1.5 writes sessions under `unified/`; older releases wrote them
	// directly under the save directory.
	const root = join(runtime, "vibe", "logs", "session");
	return [root, join(root, "unified")].some(
		(sessions) =>
			existsSync(sessions) &&
			readdirSync(sessions, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.some((dir) => {
					try {
						return (
							JSON.parse(
								readFileSync(join(sessions, dir.name, "meta.json"), "utf8"),
							)?.config?.active_model === model
						);
					} catch {
						return false;
					}
				}),
	);
}
function cliReadPaths(target, cliPath) {
	return target === "vibe"
		? [VIBE_RUNTIME, UV_PYTHON, cliPath]
		: [
				dirname(cliPath),
				"/opt/homebrew/bin",
				"/opt/homebrew/opt",
				"/opt/homebrew/Cellar",
				"/opt/homebrew/lib",
				"/opt/homebrew/share",
			];
}
function detachSharedClone(worktree) {
	const alternate = join(worktree, ".git", "objects", "info", "alternates");
	if (!existsSync(alternate)) return;
	const env = {
		PATH: SAFE_PATH,
		HOME: dirname(worktree),
		LC_ALL: "C",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const repack = spawnSync(
		"/usr/bin/git",
		["-C", worktree, "repack", "-a", "-d"],
		{ env, encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 120_000 },
	);
	if (repack.status !== 0) fail("shared clone could not be detached");
	unlinkSync(alternate);
	const fsck = spawnSync(
		"/usr/bin/git",
		["-C", worktree, "fsck", "--connectivity-only", "--no-reflogs"],
		{ env, encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 120_000 },
	);
	if (fsck.status !== 0) fail("detached clone connectivity check failed");
}
function killGroup(child, signal) {
	if (child.pid) {
		try {
			process.kill(-child.pid, signal);
		} catch {}
	}
}
function groupPresent(child) {
	if (!child?.pid) return false;
	try {
		process.kill(-child.pid, 0);
		return true;
	} catch (error) {
		return error?.code !== "ESRCH";
	}
}
async function settleGroup(child) {
	if (!groupPresent(child)) return true;
	killGroup(child, "SIGTERM");
	for (let i = 0; i < 10 && groupPresent(child); i += 1)
		await new Promise((done) => setTimeout(done, 100));
	if (!groupPresent(child)) return true;
	killGroup(child, "SIGKILL");
	for (let i = 0; i < 40 && groupPresent(child); i += 1)
		await new Promise((done) => setTimeout(done, 100));
	return !groupPresent(child);
}
/** A loopback port free at this moment; the server's own bind is the proof. */
function freeLoopbackPort() {
	return new Promise((done, reject) => {
		const probe = net.createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address();
			probe.close(() => done(port));
		});
	});
}
/**
 * Resolve true once this server child, and no other process, reports that it
 * listens on `port`; false when it exits or `timeoutMs` passes first.
 */
function serverListening(server, port, timeoutMs) {
	const ready = `server listening on http://127.0.0.1:${port}`;
	return new Promise((done) => {
		let text = "";
		const finish = (value) => {
			clearTimeout(timer);
			server.stdout.removeListener("data", onData);
			server.removeListener("close", onClose);
			server.removeListener("error", onClose);
			// Keep draining so a chatty server never blocks on a full pipe.
			server.stdout.resume();
			done(value);
		};
		const onData = (chunk) => {
			text = (text + chunk.toString("utf8")).slice(-4096);
			if (text.split(/\r?\n/u).some((line) => line.trim() === ready))
				finish(true);
		};
		const onClose = () => finish(false);
		const timer = setTimeout(() => finish(false), timeoutMs);
		server.stdout.on("data", onData);
		server.once("close", onClose);
		server.once("error", onClose);
	});
}
export async function runBridge({
	target,
	model,
	variant,
	worktree,
	prompt,
	secret,
	cliPath,
	upstream,
	timeoutMs = MAX_WAIT_MS,
	verifySession = true,
}) {
	if (typeof secret !== "string" || secret.length < 8 || secret.length > 65536)
		fail("credential missing or invalid");
	if (
		typeof prompt !== "string" ||
		!prompt ||
		Buffer.byteLength(prompt) > MAX_PROMPT
	)
		fail("prompt is empty or too large");
	if (!MODELS[model] || MODELS[model].target !== target)
		fail("target/model mismatch");
	const actualCli = cliPath ?? (target === "vibe" ? VIBE : OPENCODE);
	detachSharedClone(worktree);
	const runtime = mkdtempSync(join(dirname(worktree), ".switchyard-keyless-"));
	let proxy;
	let server;
	let child;
	let inFlight;
	let interrupted = null;
	let stopWatching = () => {};
	try {
		proxy = await startProxy({
			target,
			model,
			secret,
			upstream,
			onRequestEvent: (event) => {
				process.stderr.write(formatProxyRequestEvent(event));
			},
		});
		const serverPort =
			target === "opencode-go" ? await freeLoopbackPort() : null;
		const profile = seatbeltProfile({
			worktree,
			runtime,
			proxyPort: proxy.port,
			serverPort,
			cliReads: cliReadPaths(target, actualCli),
		});
		const env = {
			PATH: SAFE_PATH,
			HOME: runtime,
			TMPDIR: runtime,
			TMP: runtime,
			TEMP: runtime,
			USER: "dave",
			LOGNAME: "dave",
			LC_ALL: "C",
			NO_COLOR: "1",
			CI: "1",
			OPENSSL_CONF: "/dev/null",
			XDG_CONFIG_HOME: join(runtime, "config"),
			XDG_DATA_HOME: join(runtime, "data"),
			XDG_CACHE_HOME: join(runtime, "cache"),
			OPENCODE_DISABLE_AUTOUPDATE: "1",
			VIBE_DISABLE_TELEMETRY: "1",
		};
		let args;
		if (target === "vibe") {
			env.VIBE_HOME = join(runtime, "vibe");
			env.MISTRAL_API_KEY = proxy.nonce;
			writeFileSync(
				join(runtime, "vibe-config.toml"),
				renderVibeConfig(model, proxy.port, runtime),
				{ mode: 0o600 },
			);
			// Vibe expects the config at VIBE_HOME/config.toml.
			const { mkdirSync, copyFileSync } = await import("node:fs");
			mkdirSync(env.VIBE_HOME, { mode: 0o700 });
			copyFileSync(
				join(runtime, "vibe-config.toml"),
				join(env.VIBE_HOME, "config.toml"),
			);
			args = [
				"-p",
				"--agent",
				"accept-edits",
				"--auto-approve",
				"--trust",
				"--workdir",
				worktree,
				"--output",
				"json",
			];
		} else {
			env.OPENCODE_API_KEY = proxy.nonce;
			// Gates the loopback server; client and server share this env.
			env.OPENCODE_PASSWORD = randomBytes(24).toString("hex");
			env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
			env.OPENCODE_DISABLE_CLAUDE_CODE = "1";
			env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = "1";
			env.OPENCODE_DISABLE_MODELS_FETCH = "1";
			env.OPENCODE_DISABLE_FILEWATCHER = "1";
			env.OPENCODE_CONFIG_CONTENT = renderOpenCodeConfig(
				proxy.port,
				MODELS[model].upstreamModel,
			);
			args = [
				"run",
				"--server",
				`http://127.0.0.1:${serverPort}`,
				"--agent",
				"build",
				"--auto",
				// A fixed title skips the extra title-generation model request.
				"--title",
				"switchyard",
				"--model",
				`${model}#${variant}`,
			];
		}
		const sandbox = "/usr/bin/sandbox-exec";
		const heartbeat = setInterval(
			() =>
				process.stderr.write("switchyard: keyless provider still running\n"),
			15_000,
		);
		const interrupt = (reason) => {
			interrupted ??= reason;
			for (const group of [child, server]) {
				if (!group) continue;
				killGroup(group, "SIGTERM");
				setTimeout(() => killGroup(group, "SIGKILL"), 1_000).unref();
			}
		};
		const timer = setTimeout(() => interrupt("duration-limit"), timeoutMs);
		const onTerm = () => interrupt("SIGTERM");
		const onInt = () => interrupt("SIGINT");
		process.once("SIGTERM", onTerm);
		process.once("SIGINT", onInt);
		stopWatching = () => {
			clearInterval(heartbeat);
			clearTimeout(timer);
			process.removeListener("SIGTERM", onTerm);
			process.removeListener("SIGINT", onInt);
		};
		if (serverPort !== null) {
			server = spawn(
				sandbox,
				[
					"-p",
					profile,
					actualCli,
					"serve",
					"--hostname",
					"127.0.0.1",
					"--port",
					String(serverPort),
				],
				{
					cwd: worktree,
					env,
					detached: true,
					stdio: ["ignore", "pipe", "ignore"],
				},
			);
			// The client gets the password only after this server proves the port.
			if (!(await serverListening(server, serverPort, SERVER_READY_MS)))
				fail(
					interrupted === null
						? "OpenCode server did not start"
						: `provider terminated before a verified completion (code none, signal none, error none, interrupt ${interrupted})`,
				);
		}
		child = spawn(sandbox, ["-p", profile, actualCli, ...args], {
			cwd: worktree,
			env,
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdinError = null;
		child.stdin.on("error", (error) => {
			stdinError = error;
			killGroup(child, "SIGTERM");
		});
		child.stdin.end(prompt);
		const output = [];
		const errors = [];
		let outputSize = 0;
		let errorSize = 0;
		child.stdout.on("data", (chunk) => {
			outputSize += chunk.length;
			if (outputSize <= MAX_OUTPUT) output.push(chunk);
			else killGroup(child, "SIGTERM");
		});
		child.stderr.on("data", (chunk) => {
			errorSize += chunk.length;
			if (errorSize <= MAX_OUTPUT) errors.push(chunk);
			else killGroup(child, "SIGTERM");
		});
		const status = await new Promise((done) => {
			child.once("error", (error) => done({ error }));
			child.once("close", (code, signal) => done({ code, signal }));
		});
		stopWatching();
		if (stdinError)
			fail(
				`${target === "vibe" ? "Vibe" : "OpenCode"} prompt pipe failed (${statusToken(stdinError.code)})`,
			);
		if (
			interrupted !== null ||
			status.error ||
			status.signal ||
			outputSize > MAX_OUTPUT ||
			errorSize > MAX_OUTPUT
		)
			fail(
				`provider terminated before a verified completion (code ${Number.isSafeInteger(status.code) ? status.code : "none"}, signal ${statusToken(status.signal)}, error ${statusToken(status.error?.code)}, interrupt ${interrupted ?? "none"})`,
			);
		if (status.code !== 0 && target === "opencode-go") {
			return {
				code: status.code || 76,
				stdout: formatOpenCodeGoBridgeDiagnostic(proxy.getDiagnostic()),
				stderr: "",
			};
		}
		if (status.code !== 0) {
			return {
				code: status.code || 76,
				stdout: childOutput(Buffer.concat(output), secret),
				stderr: childOutput(Buffer.concat(errors), secret),
			};
		}
		if (
			target === "vibe" &&
			verifySession &&
			!verifyVibeSession(runtime, model)
		)
			fail("Vibe session does not prove the requested model alias");
		return {
			code: 0,
			stdout: childOutput(Buffer.concat(output), secret),
			stderr: childOutput(Buffer.concat(errors), secret),
		};
	} catch (error) {
		inFlight = error;
		throw error;
	} finally {
		// Cleanup never replaces the first error; with none in flight it still
		// fails closed.
		stopWatching();
		let stopped = false;
		let cleanupFailed = false;
		try {
			const settled = await Promise.all([
				settleGroup(child),
				settleGroup(server),
			]);
			stopped = settled.every(Boolean);
		} catch {
			cleanupFailed = true;
		}
		try {
			if (proxy) {
				await proxy.close();
				process.stderr.write(
					`SWITCHYARD_PROXY_END_V1 ${JSON.stringify({ requests: proxy.getRequestCount() })}\n`,
				);
			}
		} catch {
			cleanupFailed = true;
		}
		try {
			removeRuntime(runtime);
		} catch {
			cleanupFailed = true;
		}
		if (inFlight === undefined) {
			if (!stopped) fail("provider process group did not stop");
			if (cleanupFailed) fail("runtime cleanup failed");
		}
	}
}

// Vibe 3.1.5 unpacks bundled plugins into read-only directories under the
// session log, so a plain recursive delete fails. Make only real directories
// writable (lstat: the Keychains symlink is never followed) and retry once.
function removeRuntime(runtime) {
	try {
		rmSync(runtime, { recursive: true, force: true });
		return;
	} catch {}
	const unlock = (path) => {
		if (!lstatSync(path).isDirectory()) return;
		chmodSync(path, 0o700);
		for (const name of readdirSync(path)) unlock(join(path, name));
	};
	unlock(runtime);
	rmSync(runtime, { recursive: true, force: true });
}

async function readBoundedStdin() {
	const chunks = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		size += chunk.length;
		if (size > MAX_PROMPT) fail("prompt too large");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}
async function main() {
	const options = parseBridgeArgs(process.argv.slice(2));
	// The broker passes only an anonymous read FD. Neither this process nor any
	// sandboxed descendant starts with the real key in its OS environment.
	const descriptor = process.env.SWITCHYARD_BWS_SECRET_FD;
	if (
		!/^[0-9]+$/u.test(descriptor ?? "") ||
		!Number.isSafeInteger(Number(descriptor)) ||
		Number(descriptor) < 3
	)
		fail("broker credential pipe missing");
	delete process.env.SWITCHYARD_BWS_SECRET_FD;
	const secret = await new Promise((done, rejectSecret) => {
		const chunks = [];
		let size = 0;
		const stream = createReadStream(null, {
			fd: Number(descriptor),
			autoClose: true,
		});
		stream.on("data", (chunk) => {
			size += chunk.length;
			if (size > 4096) {
				stream.destroy();
				rejectSecret(new Error("credential too large"));
			} else chunks.push(chunk);
		});
		stream.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
		stream.on("error", rejectSecret);
	});
	const prompt = await readBoundedStdin();
	const result = await runBridge({ ...options, prompt, secret });
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	process.exitCode = result.code;
}
if (process.argv[1] && resolve(process.argv[1]) === SELF)
	main().catch((error) => {
		process.stderr.write(formatBridgeFailure(error));
		process.exitCode = 76;
	});
