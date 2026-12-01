// @test-phase: serial
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import {
	defaultExecuteProvider,
	runSimpleTask,
	runSimpleWriter,
} from "../src/switchyard/simple/index.mjs";
import { simpleQuarantinePath } from "../src/switchyard/simple/worktree-cleanup.mjs";
import { HANG_GUARD_MS } from "./helpers/hang-guard.mjs";
import { tempDir } from "./helpers/tempdir.mjs";

const originalTmpdirEnv = process.env.TMPDIR;
const originalRunStoreEnv = process.env.SWITCHYARD_RUN_STORE_ROOT;
const ORIGINAL_REAL_TMPDIR = realpathSync(tmpdir());
function listRealTmpSimpleDirectoryNames(
	dir = ORIGINAL_REAL_TMPDIR,
	prefix = "switchyard-simple-",
) {
	return new Set(
		readdirSync(dir, { withFileTypes: true })
			.filter((dirent) => dirent.name.startsWith(prefix))
			.map((dirent) => dirent.name),
	);
}
function findNewSimpleRoots(
	initialSnapshot,
	currentEntries,
	prefix = "switchyard-simple-",
) {
	const initialSet =
		initialSnapshot instanceof Set ? initialSnapshot : new Set(initialSnapshot);
	return Array.from(currentEntries).filter(
		(name) => name.startsWith(prefix) && !initialSet.has(name),
	);
}
function assertNoLeakedSimpleRoots(initialSnapshot, currentEntries, prefix) {
	const leaked = findNewSimpleRoots(initialSnapshot, currentEntries, prefix);
	deepStrictEqual(
		leaked,
		[],
		`isolated simple tests leaked real temp roots: ${leaked.join(", ")}`,
	);
}
const initialRealTmpSimpleRoots =
	listRealTmpSimpleDirectoryNames(ORIGINAL_REAL_TMPDIR);
const SUITE_TMPDIR = realpathSync(tempDir("switchyard-suite-tmp-"));
process.env.TMPDIR = SUITE_TMPDIR;
process.env.SWITCHYARD_RUN_STORE_ROOT = join(SUITE_TMPDIR, "run-store");
const retainedWorktrees = [];
function makeRepo() {
	const root = tempDir("switchyard-simple-test-");
	const projectPath = join(root, "project");
	mkdirSync(join(projectPath, "src"), { recursive: true });
	writeFileSync(join(projectPath, "src", "a.txt"), "base\n", "utf8");
	execFileSync("git", ["init", "-q"], { cwd: projectPath });
	execFileSync("git", ["add", "-A"], { cwd: projectPath });
	execFileSync(
		"git",
		[
			"-c",
			"user.name=Switchyard Tests",
			"-c",
			"user.email=switchyard@example.invalid",
			"commit",
			"-qm",
			"base",
		],
		{ cwd: projectPath },
	);
	const promptPath = join(root, "prompt.txt");
	writeFileSync(promptPath, "Change src/a.txt", "utf8");
	return { root, projectPath, promptPath };
}
function options(repo, overrides = {}) {
	return {
		promptPath: repo.promptPath,
		projectPath: repo.projectPath,
		capability: "standard",
		files: ["src/a.txt"],
		checks: ["test -f src/a.txt"],
		deadlineMs: 100_000,
		...overrides,
	};
}
function dependencies(overrides = {}) {
	return {
		now: () => 1_000,
		taskId: "simple-test",
		attemptId: "attempt-1",
		acquireProjectLock: async () => {},
		releaseProjectLock: async () => true,
		route: () => ({ provider: "Codex (Spark)", reason: "priority_fill" }),
		resolveTargetIdentity: () => ({
			targetId: "codex",
			harnessKey: "codex",
			ambiguous: false,
		}),
		getInvocationDescriptor: () => ({
			target_id: "codex",
			selector: "gpt-5.3-codex-spark",
			invocation_args: [],
		}),
		assertFundedRoute: () => {},
		executeProvider: async ({ worktreePath }) => {
			writeFileSync(join(worktreePath, "src", "a.txt"), "provider\n", "utf8");
			return { success: true, code: 0, writerLifecycle: "stopped" };
		},
		...overrides,
	};
}
function retain(result, projectPath) {
	if (result.partialWorktree) {
		retainedWorktrees.push({
			projectPath,
			worktreePath: result.partialWorktree,
		});
	}
}
afterEach(() => {
	for (const { worktreePath } of retainedWorktrees.splice(0)) {
		const root = dirname(resolve(worktreePath));
		if (
			dirname(root) === SUITE_TMPDIR &&
			basename(root).startsWith("switchyard-simple-")
		) {
			try {
				rmSync(root, { recursive: true, force: true });
			} catch {}
		}
	}
	if (existsSync(SUITE_TMPDIR)) {
		for (const entry of readdirSync(SUITE_TMPDIR)) {
			if (/^switchyard-simple-[0-9a-f-]{36}$/u.test(entry)) {
				try {
					rmSync(join(SUITE_TMPDIR, entry), { recursive: true, force: true });
				} catch {}
			}
		}
	}
});
after(() => {
	const ownQuarantineRoots = [];
	const ownRealTmpRoots = [];
	const runsDir = join(SUITE_TMPDIR, "run-store", "runs");
	if (existsSync(runsDir)) {
		for (const entry of readdirSync(runsDir)) {
			const recordPath = join(runsDir, entry, "run.json");
			if (!existsSync(recordPath)) continue;
			const record = JSON.parse(readFileSync(recordPath, "utf8"));
			const recordedPath = record.worktree?.path;
			if (
				typeof recordedPath === "string" &&
				dirname(recordedPath) ===
					join(ORIGINAL_REAL_TMPDIR, "switchyard-simple-roots") &&
				existsSync(recordedPath)
			)
				ownRealTmpRoots.push(recordedPath);
			if (record.worktree?.nonce) {
				const quarantine = simpleQuarantinePath(record.worktree.nonce);
				if (existsSync(quarantine)) ownQuarantineRoots.push(quarantine);
			}
		}
	}
	if (originalTmpdirEnv === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = originalTmpdirEnv;
	if (originalRunStoreEnv === undefined)
		delete process.env.SWITCHYARD_RUN_STORE_ROOT;
	else process.env.SWITCHYARD_RUN_STORE_ROOT = originalRunStoreEnv;
	try {
		rmSync(SUITE_TMPDIR, { recursive: true, force: true });
	} catch {}

	const syntheticRoot = "switchyard-simple-synthetic-leak-check";
	deepStrictEqual(
		findNewSimpleRoots(initialRealTmpSimpleRoots, [
			...initialRealTmpSimpleRoots,
			syntheticRoot,
		]),
		[syntheticRoot],
	);
	throws(
		() =>
			assertNoLeakedSimpleRoots(initialRealTmpSimpleRoots, [
				...initialRealTmpSimpleRoots,
				syntheticRoot,
			]),
		/isolated simple tests leaked real temp roots/,
	);

	deepStrictEqual(
		ownRealTmpRoots,
		[],
		"simple tests leaked owned real temp roots",
	);
	deepStrictEqual(
		ownQuarantineRoots,
		[],
		"simple tests leaked owned quarantines",
	);
});
describe("simple local execution path", () => {
	it("settles a dedicated process group on cancellation", async () => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 50);
		try {
			const result = await runSimpleWriter("/bin/sleep", ["30"], {
				signal: controller.signal,
				timeoutMs: HANG_GUARD_MS,
				termGraceMs: 100,
			});
			strictEqual(result.cancelled, true);
			strictEqual(result.writerLifecycle, "stopped");
			throws(() => process.kill(-result.processGroupId, 0), {
				code: "ESRCH",
			});
		} finally {
			clearTimeout(timer);
		}
	});
	for (const [label, output, verdict, expectedStatus] of [
		["non-JSON", "provider prose", "agy_unparseable", "failed"],
		["non-SUCCESS", '{"status":"FAILED"}', "agy_non_success", "failed"],
		["SUCCESS", '{"status":"SUCCESS"}', "agy_success", "succeeded"],
	]) {
		it(`runs diff capture and checks after agy exit 0 with ${label} output`, async () => {
			const repo = makeRepo();
			const events = [];
			const result = await runSimpleTask(
				options(repo),
				dependencies({
					onStatus: (event) => events.push(event),
					route: () => ({ provider: "Antigravity", reason: "priority_fill" }),
					resolveTargetIdentity: () => ({
						targetId: "antigravity",
						harnessKey: "agy",
						ambiguous: false,
					}),
					getInvocationDescriptor: () => ({
						target_id: "antigravity",
						selector: "gemini-4-hydrogen-high",
						invocation_args: [],
					}),
					executeProvider: (context) =>
						defaultExecuteProvider({
							...context,
							spawnFn: () => {
								const child = new EventEmitter();
								child.stdout = new EventEmitter();
								child.stderr = new EventEmitter();
								child.stdin = {
									end() {
										writeFileSync(
											join(context.worktreePath, "src", "a.txt"),
											"provider\n",
										);
										queueMicrotask(() => {
											child.stdout.emit("data", Buffer.from(output));
											child.emit("close", 0, null);
										});
									},
								};
								queueMicrotask(() => {
									child.emit("spawn");
								});
								return child;
							},
						}),
				}),
			);
			retain(result, repo.projectPath);
			const milestones = events.map((event) => event.milestone).filter(Boolean);
			const providerStartedIndex = milestones.indexOf("provider_started");
			const firstChangeIndex = milestones.indexOf("first_change_observed");
			ok(providerStartedIndex >= 0);
			ok(firstChangeIndex > providerStartedIndex);
			strictEqual(result.status, expectedStatus);
			strictEqual(result.providerLifecycle?.exitCode, 0);
			strictEqual(result.providerVerdictCode, verdict);
			deepStrictEqual(result.changedFiles, ["src/a.txt"]);
			ok(result.checks.length > 0);
			ok(result.checks.every((check) => check.status === "passed"));
			if (expectedStatus === "failed") {
				strictEqual(result.failureReason, "provider_verdict_rejected");
				strictEqual(result.errorKind, "execution_failed");
				ok(result.partialWorktree);
			}
			strictEqual(
				readFileSync(join(repo.projectPath, "src", "a.txt"), "utf8"),
				expectedStatus === "succeeded" ? "provider\n" : "base\n",
			);
		});
	}
});
