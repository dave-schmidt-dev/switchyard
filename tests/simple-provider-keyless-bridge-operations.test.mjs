// @test-phase: other
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	formatOpenCodeGoBridgeDiagnostic,
	formatProxyRequestEvent,
	runBridge,
	startProxy,
} from "../ops/simple-provider-keyless-bridge.mjs";
import { HANG_GUARD_MS } from "./helpers/hang-guard.mjs";
import {
	SECRET,
	setup,
	withOpenCodeServer,
} from "./helpers/keyless-bridge-fixtures.mjs";

const SERVER_URL = /^http:\/\/127\.0\.0\.1:[0-9]+$/u;
test("proxy request event formatter emits only the bounded safe schema", () => {
	const line = formatProxyRequestEvent({
		sequence: 7,
		elapsedMs: 23,
		durationMs: 5,
		outcome: "upstream_http_error",
		httpStatus: 429,
		upstreamStatus: 429,
		model: "sensitive-model-name",
		body: "sensitive-request-body",
		nonce: "sensitive-nonce",
	});
	assert.equal(
		line,
		'SWITCHYARD_PROXY_REQUEST_V1 {"sequence":7,"elapsedMs":23,"durationMs":5,"outcome":"upstream_http_error","httpStatus":429,"upstreamStatus":429}\n',
	);
	assert.equal(line.includes("sensitive"), false);
	assert.throws(
		() => formatProxyRequestEvent({ sequence: 1, outcome: "untrusted" }),
		/simple-provider-keyless-bridge: invalid proxy request event/u,
	);
});
async function localServer(handler) {
	const server = http.createServer(handler);
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	return {
		url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
		close: () => new Promise((done) => server.close(done)),
	};
}
function post(port, path, nonce, model) {
	return fetch(`http://127.0.0.1:${port}${path}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${nonce}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({ model }),
	});
}
test("oversized request body has its own safe outcome", async () => {
	const upstream = await localServer((request, response) => {
		request.resume();
		response.end("{}");
	});
	const events = [];
	const proxy = await startProxy({
		target: "opencode-go",
		model: "opencode-go/deepseek-v4.1-flash",
		secret: SECRET,
		upstream: upstream.url,
		onRequestEvent: (event) => events.push(event),
	});
	try {
		await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
			method: "POST",
			headers: { authorization: `Bearer ${proxy.nonce}` },
			body: "x".repeat(8 * 1024 * 1024 + 1),
		}).catch(() => null);
		assert.equal(events.length, 1);
		assert.equal(events[0].outcome, "request_body_error");
		assert.equal(events[0].upstreamStatus, null);
	} finally {
		await proxy.close();
		await upstream.close();
	}
});
test("proxy diagnostic counts chat requests, upstream statuses, and proxy rejections", async () => {
	const events = [];
	const upstream = await localServer((_request, response) => {
		response.writeHead(429, { "content-type": "text/plain" });
		response.end("synthetic-upstream-body-sentinel");
	});
	const proxy = await startProxy({
		target: "opencode-go",
		model: "opencode-go/deepseek-v4.1-flash",
		secret: SECRET,
		upstream: upstream.url,
		onRequestEvent: (event) => events.push(event),
	});
	try {
		assert.equal(
			formatOpenCodeGoBridgeDiagnostic(proxy.getDiagnostic()),
			"SWITCHYARD_OPENCODE_GO_DIAG_V1 requests=0 upstream_status=0 proxy_rejections=0\n",
		);
		assert.equal(
			(
				await post(
					proxy.port,
					"/v1/chat/completions",
					"invalid-nonce",
					"deepseek-v4.1-flash",
				)
			).status,
			403,
		);
		assert.equal(
			formatOpenCodeGoBridgeDiagnostic(proxy.getDiagnostic()),
			"SWITCHYARD_OPENCODE_GO_DIAG_V1 requests=1 upstream_status=0 proxy_rejections=1\n",
		);
		assert.equal(events.length, 1);
		assert.deepEqual(
			{
				sequence: events[0].sequence,
				outcome: events[0].outcome,
				httpStatus: events[0].httpStatus,
				upstreamStatus: events[0].upstreamStatus,
			},
			{
				sequence: 1,
				outcome: "request_auth_rejected",
				httpStatus: 403,
				upstreamStatus: null,
			},
		);
		assert.equal(
			(
				await post(
					proxy.port,
					"/v1/chat/completions",
					proxy.nonce,
					"deepseek-v4.1-flash",
				)
			).status,
			429,
		);
		assert.equal(
			formatOpenCodeGoBridgeDiagnostic(proxy.getDiagnostic()),
			"SWITCHYARD_OPENCODE_GO_DIAG_V1 requests=2 upstream_status=429 proxy_rejections=1\n",
		);
		assert.equal(events.length, 2);
		assert.deepEqual(
			{
				sequence: events[1].sequence,
				outcome: events[1].outcome,
				httpStatus: events[1].httpStatus,
				upstreamStatus: events[1].upstreamStatus,
			},
			{
				sequence: 2,
				outcome: "upstream_http_error",
				httpStatus: 429,
				upstreamStatus: 429,
			},
		);
		for (const event of events) {
			assert.deepEqual(Object.keys(event).sort(), [
				"durationMs",
				"elapsedMs",
				"httpStatus",
				"outcome",
				"sequence",
				"upstreamStatus",
			]);
			assert.equal(Number.isInteger(event.elapsedMs), true);
			assert.equal(Number.isInteger(event.durationMs), true);
			assert.equal(JSON.stringify(event).includes(SECRET), false);
			assert.equal(JSON.stringify(event).includes(proxy.nonce), false);
			assert.equal(
				JSON.stringify(event).includes("deepseek-v4.1-flash"),
				false,
			);
			assert.equal(
				JSON.stringify(event).includes("synthetic-upstream-body-sentinel"),
				false,
			);
		}
	} finally {
		await proxy.close();
		await upstream.close();
	}
	assert.equal(
		formatOpenCodeGoBridgeDiagnostic({
			chatRequestCount: Number.MAX_SAFE_INTEGER,
			lastUpstreamStatus: 700,
			proxyRejectionCount: -1,
		}),
		"SWITCHYARD_OPENCODE_GO_DIAG_V1 requests=999999 upstream_status=0 proxy_rejections=0\n",
	);
});
test("OpenCode Go failures expose numeric proxy diagnostics without CLI output", async (t) => {
	const check = spawnSync(
		"/usr/bin/sandbox-exec",
		[
			"-p",
			"(version 1) (deny default) (allow process*) (allow file-read*)",
			"/usr/bin/true",
		],
		{ encoding: "utf8" },
	);
	if (check.status !== 0 && /Operation not permitted/u.test(check.stderr)) {
		t.skip("host Seatbelt unavailable under outer sandbox");
		return;
	}

	for (const scenario of [
		{
			name: "upstream error",
			request: true,
			rejectRequest: false,
			expected:
				"SWITCHYARD_OPENCODE_GO_DIAG_V1 requests=1 upstream_status=429 proxy_rejections=0\n",
		},
		{
			name: "no proxy request",
			request: false,
			rejectRequest: false,
			expected:
				"SWITCHYARD_OPENCODE_GO_DIAG_V1 requests=0 upstream_status=0 proxy_rejections=0\n",
		},
		{
			name: "proxy rejection",
			request: true,
			rejectRequest: true,
			expected:
				"SWITCHYARD_OPENCODE_GO_DIAG_V1 requests=1 upstream_status=0 proxy_rejections=1\n",
		},
	]) {
		const item = setup();
		const bridgeStderr = [];
		let upstreamCalls = 0;
		const upstream = await localServer((_request, response) => {
			upstreamCalls += 1;
			response.writeHead(429, { "content-type": "text/plain" });
			response.end("synthetic-upstream-body-sentinel");
		});
		const fake = join(item.worktree, "fake-opencode-failure.mjs");
		writeFileSync(
			fake,
			`#!/usr/bin/env node
const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const url = cfg.providers['opencode-go'].models['deepseek-v4.1-flash'].settings.baseURL + '/chat/completions';
const request = ${JSON.stringify(scenario.request)};
const rejectRequest = ${JSON.stringify(scenario.rejectRequest)};
let responseText = '';
if (request) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: rejectRequest ? 'Bearer invalid' : 'Bearer ' + process.env.OPENCODE_API_KEY,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash' }),
  });
  responseText = await response.text();
}
process.stdout.write('raw-cli-stdout-sentinel ' + responseText);
process.stderr.write('raw-cli-stderr-sentinel');
process.exit(1);
`,
			{ mode: 0o755 },
		);
		try {
			const originalStderrWrite = process.stderr.write;
			process.stderr.write = (chunk, encoding, callback) => {
				bridgeStderr.push(
					Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk),
				);
				if (typeof encoding === "function") encoding();
				else if (typeof callback === "function") callback();
				return true;
			};
			let result;
			try {
				result = await runBridge({
					target: "opencode-go",
					model: "opencode-go/deepseek-v4.1-flash",
					variant: "low",
					worktree: item.worktree,
					prompt: "synthetic diagnostic prompt",
					secret: SECRET,
					cliPath: withOpenCodeServer(fake),
					upstream: upstream.url,
					timeoutMs: HANG_GUARD_MS,
				});
			} finally {
				process.stderr.write = originalStderrWrite;
			}
			assert.equal(result.code, 1, scenario.name);
			assert.equal(result.stdout, scenario.expected, scenario.name);
			assert.equal(result.stderr, "", scenario.name);
			assert.equal(result.stdout.includes("sentinel"), false, scenario.name);
			assert.equal(result.stderr.includes("sentinel"), false, scenario.name);
			const requestLines = bridgeStderr
				.join("")
				.split("\n")
				.filter((line) => line.startsWith("SWITCHYARD_PROXY_REQUEST_V1 "));
			assert.equal(
				requestLines.length,
				scenario.request ? 1 : 0,
				scenario.name,
			);
			const endLines = bridgeStderr
				.join("")
				.split("\n")
				.filter((line) => line.startsWith("SWITCHYARD_PROXY_END_V1 "));
			assert.equal(endLines.length, 1, scenario.name);
			assert.deepEqual(
				JSON.parse(endLines[0].slice("SWITCHYARD_PROXY_END_V1 ".length)),
				{ requests: scenario.request ? 1 : 0 },
			);
			if (requestLines.length === 1) {
				const event = JSON.parse(
					requestLines[0].slice("SWITCHYARD_PROXY_REQUEST_V1 ".length),
				);
				assert.equal(
					event.outcome,
					scenario.rejectRequest
						? "request_auth_rejected"
						: "upstream_http_error",
				);
				assert.equal(event.httpStatus, scenario.rejectRequest ? 403 : 429);
				assert.equal(event.upstreamStatus, scenario.rejectRequest ? null : 429);
				assert.equal(JSON.stringify(event).includes(SECRET), false);
				assert.equal(
					JSON.stringify(event).includes("deepseek-v4.1-flash"),
					false,
				);
				assert.equal(
					JSON.stringify(event).includes("synthetic-upstream-body-sentinel"),
					false,
				);
			}
			assert.equal(
				upstreamCalls,
				scenario.name === "upstream error" ? 1 : 0,
				scenario.name,
			);
		} finally {
			await upstream.close();
			item.cleanup();
		}
	}
});
test("Seatbelt child gets nonce and proxy only; host file and alternate network port are denied", async (t) => {
	const check = spawnSync(
		"/usr/bin/sandbox-exec",
		[
			"-p",
			"(version 1) (deny default) (allow process*) (allow file-read*)",
			"/usr/bin/true",
		],
		{ encoding: "utf8" },
	);
	if (check.status !== 0 && /Operation not permitted/u.test(check.stderr)) {
		t.skip("host Seatbelt unavailable under outer sandbox");
		return;
	}
	assert.equal(check.status, 0, check.stderr);
	const item = setup();
	const forbidden = join(tmpdir(), `keyless-forbidden-${randomUUID()}`);
	writeFileSync(forbidden, "host-only");
	let upstreamCalls = 0;
	const upstream = await localServer((request, response) => {
		upstreamCalls += 1;
		request.resume();
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ ok: true, reflected: SECRET }));
	});
	const fake = join(item.worktree, "fake-cli.mjs");
	writeFileSync(
		fake,
		`#!/usr/bin/env node
import { writeFileSync, readFileSync, readdirSync } from 'node:fs';
const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const url = cfg.providers['opencode-go'].models['deepseek-v4.1-flash'].settings.baseURL + '/chat/completions';
let readDenied = false; let writeDenied = false; let outsideDenied = false; let homeListDenied = false; let tempListDenied = false;
try { readFileSync(${JSON.stringify(forbidden)}); } catch { readDenied = true; }
try { writeFileSync(${JSON.stringify(forbidden)}, 'escape'); } catch { writeDenied = true; }
try { readdirSync('/Users/dave'); } catch { homeListDenied = true; }
try { readdirSync(${JSON.stringify(realpathSync(tmpdir()))}); } catch { tempListDenied = true; }
try { await fetch(${JSON.stringify(upstream.url)}); } catch { outsideDenied = true; }
const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + process.env.OPENCODE_API_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-v4.1-flash' }) });
writeFileSync('probe.json', JSON.stringify({ readDenied, writeDenied, outsideDenied, homeListDenied, tempListDenied, status: response.status, realKeyInEnv: Object.values(process.env).some((x) => x.includes('synthetic-real-api-key')), realKeyInArgv: process.argv.some((x) => x.includes('synthetic-real-api-key')) }));
process.stdout.write(await response.text());
`,
		{ mode: 0o755 },
	);
	try {
		const result = await runBridge({
			target: "opencode-go",
			model: "opencode-go/deepseek-v4.1-flash",
			variant: "low",
			worktree: item.worktree,
			prompt: "synthetic task",
			secret: SECRET,
			cliPath: withOpenCodeServer(fake),
			upstream: upstream.url,
			timeoutMs: HANG_GUARD_MS,
		});
		assert.equal(result.code, 0, result.stderr);
		const probe = JSON.parse(
			readFileSync(join(item.worktree, "probe.json"), "utf8"),
		);
		assert.deepEqual(probe, {
			readDenied: true,
			writeDenied: true,
			outsideDenied: true,
			homeListDenied: true,
			tempListDenied: true,
			status: 200,
			realKeyInEnv: false,
			realKeyInArgv: false,
		});
		assert.equal(upstreamCalls, 1);
		assert.equal(result.stdout.includes(SECRET), false);
		assert.equal(result.stderr.includes(SECRET), false);
		for (const name of readdirSync(item.worktree)) {
			if (name === ".git") continue;
			assert.equal(
				readFileSync(join(item.worktree, name), "utf8").includes(SECRET),
				false,
			);
		}
		assert.equal(readFileSync(forbidden, "utf8"), "host-only");
		assert.equal(
			readdirSync(item.root).some((name) =>
				name.startsWith(".switchyard-keyless-"),
			),
			false,
		);
	} finally {
		await upstream.close();
		item.cleanup();
		rmSync(forbidden, { force: true });
	}
});
test("Vibe completion fails closed when persisted served alias differs", async (t) => {
	const check = spawnSync(
		"/usr/bin/sandbox-exec",
		[
			"-p",
			"(version 1) (deny default) (allow process*) (allow file-read*)",
			"/usr/bin/true",
		],
		{ encoding: "utf8" },
	);
	if (check.status !== 0 && /Operation not permitted/u.test(check.stderr)) {
		t.skip("host Seatbelt unavailable under outer sandbox");
		return;
	}
	const item = setup();
	const fake = join(item.worktree, "fake-vibe");
	writeFileSync(
		fake,
		'#!/bin/sh\ncat >/dev/null\nmkdir -p "$VIBE_HOME/logs/session/session_probe"\nprintf \'{"config":{"active_model":"mistral-medium-3.5"}}\' >"$VIBE_HOME/logs/session/session_probe/meta.json"\n',
		{ mode: 0o755 },
	);
	try {
		await assert.rejects(
			runBridge({
				target: "vibe",
				model: "glm-5-3",
				worktree: item.worktree,
				prompt: "synthetic task",
				secret: SECRET,
				cliPath: fake,
				timeoutMs: HANG_GUARD_MS,
			}),
			/does not prove the requested model alias/,
		);
		assert.equal(
			readdirSync(item.root).some((name) =>
				name.startsWith(".switchyard-keyless-"),
			),
			false,
		);
	} finally {
		item.cleanup();
	}
});
test("Vibe auto-approves bash while OpenCode argv stays fixed", async (t) => {
	const check = spawnSync(
		"/usr/bin/sandbox-exec",
		[
			"-p",
			"(version 1) (deny default) (allow process*) (allow file-read*)",
			"/usr/bin/true",
		],
		{ encoding: "utf8" },
	);
	if (check.status !== 0 && /Operation not permitted/u.test(check.stderr)) {
		t.skip("host Seatbelt unavailable under outer sandbox");
		return;
	}
	const item = setup();
	const fake = join(item.worktree, "fake-provider.sh");
	writeFileSync(
		fake,
		`#!/bin/sh
printf '%s\\n' "$@" > provider-argv.txt
cat >/dev/null
agent=""
auto_approve=false
previous=""
for arg in "$@"; do
	if [ "$previous" = "--agent" ]; then agent="$arg"; fi
	if [ "$arg" = "--auto-approve" ]; then auto_approve=true; fi
	previous="$arg"
done
if [ "$1" = "-p" ] && [ "$agent" = "accept-edits" ]; then
	if [ "$auto_approve" != true ]; then
		printf 'Allow bash? approval callback; bash effect cancelled\\n'
		exit 0
	fi
	/bin/bash -c "printf 'approved edit\\n' > approval-edit.txt"
	mkdir -p "$VIBE_HOME/logs/session/unified/session_approval"
	printf '{"config":{"active_model":"glm-5-3"}}' > "$VIBE_HOME/logs/session/unified/session_approval/meta.json"
	mkdir -p "$VIBE_HOME/logs/session/plugins/pkg"
	printf x > "$VIBE_HOME/logs/session/plugins/pkg/plugin.json"
	chmod 500 "$VIBE_HOME/logs/session/plugins/pkg"
fi
`,
		{ mode: 0o755 },
	);
	try {
		const vibe = await runBridge({
			target: "vibe",
			model: "glm-5-3",
			worktree: item.worktree,
			prompt: "Use bash to create approval-edit.txt.",
			secret: SECRET,
			cliPath: fake,
			timeoutMs: HANG_GUARD_MS,
		});
		assert.equal(vibe.code, 0, vibe.stderr);
		assert.equal(
			readFileSync(join(item.worktree, "approval-edit.txt"), "utf8"),
			"approved edit\n",
		);
		assert.deepEqual(
			readFileSync(join(item.worktree, "provider-argv.txt"), "utf8")
				.trimEnd()
				.split("\n"),
			[
				"-p",
				"--agent",
				"accept-edits",
				"--auto-approve",
				"--trust",
				"--workdir",
				item.worktree,
				"--output",
				"json",
			],
		);

		const opencode = await runBridge({
			target: "opencode-go",
			model: "opencode-go/deepseek-v4.1-flash",
			variant: "low",
			worktree: item.worktree,
			prompt: "synthetic task",
			secret: SECRET,
			cliPath: withOpenCodeServer(fake),
			timeoutMs: HANG_GUARD_MS,
		});
		assert.equal(opencode.code, 0, opencode.stderr);
		const argv = readFileSync(join(item.worktree, "provider-argv.txt"), "utf8")
			.trimEnd()
			.split("\n");
		assert.match(argv[2], SERVER_URL);
		const port = argv[2].split(":").at(-1);
		assert.deepEqual(argv, [
			"run",
			"--server",
			`http://127.0.0.1:${port}`,
			"--agent",
			"build",
			"--auto",
			"--title",
			"switchyard",
			"--model",
			"opencode-go/deepseek-v4.1-flash#low",
		]);
		assert.deepEqual(
			readFileSync(join(item.worktree, "serve-argv.txt"), "utf8")
				.trimEnd()
				.split("\n"),
			["serve", "--hostname", "127.0.0.1", "--port", port],
		);
	} finally {
		item.cleanup();
	}
});
