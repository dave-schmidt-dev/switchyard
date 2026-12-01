// @test-phase: other
import { notStrictEqual, ok, strictEqual } from "node:assert";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	__resetRosterCacheForTests,
	getCapabilityClass,
	getInvocationDescriptorIdentity,
	getModelForCapability,
	getRightSizedModel,
	PROVIDER_CAPABILITIES,
	passesCapabilityFilter,
	resolveTargetIdentity,
} from "../src/switchyard/roster/index.mjs";
import { route, routeBlind } from "../src/switchyard/router/index.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const FIXTURE_PATH = resolve(
	__dirname,
	"fixtures",
	"roster.dual-opencode.fixture.json",
);
const OPENCODE_ZEN = "OpenCode Zen";
const OPENCODE_GO = "OpenCode Go";
const SNAPSHOT_PATH = join(
	tmpdir(),
	`switchyard-dual-opencode-${process.pid}-${randomUUID()}.json`,
);
const QUALIFIED_FIXTURE_PATH = join(
	tmpdir(),
	`switchyard-dual-opencode-qualified-${process.pid}-${randomUUID()}.json`,
);
const previousRosterPath = process.env.SWITCHYARD_ROSTER_PATH;
function withDispatchQualifiedDescriptors(roster) {
	const testedAt = new Date().toISOString();
	for (const [targetId, target] of Object.entries(roster.targets)) {
		if (!target.enabled) continue;
		for (const slots of Object.values(target.slots ?? {})) {
			for (const slot of slots ?? []) {
				if (slot.manual_only) continue;
				const model = roster.models[slot.model_ref];
				if (model?.status !== "active") continue;
				const core = {
					target_id: targetId,
					model_ref: slot.model_ref,
					selector: model.selector,
					effort: slot.effort ?? null,
					variant: slot.variant ?? null,
					invocation_args: slot.invocation_args ?? [],
				};
				const descriptorIdentity = getInvocationDescriptorIdentity(
					core,
					target.harness,
				);
				target.qualifications ??= {};
				target.qualifications[descriptorIdentity] = {
					...core,
					descriptor_identity: descriptorIdentity,
					status: "dispatch_qualified",
					tested_at: testedAt,
					credential_profile: target.credential_profile,
				};
			}
		}
	}
	return roster;
}
before(() => {
	process.env.SWITCHYARD_SNAPSHOT_PATH_OVERRIDE = SNAPSHOT_PATH;
	writeFileSync(
		QUALIFIED_FIXTURE_PATH,
		JSON.stringify(
			withDispatchQualifiedDescriptors(
				JSON.parse(readFileSync(FIXTURE_PATH, "utf8")),
			),
		),
		"utf8",
	);
	process.env.SWITCHYARD_ROSTER_PATH = QUALIFIED_FIXTURE_PATH;
	__resetRosterCacheForTests();
});
after(() => {
	delete process.env.SWITCHYARD_SNAPSHOT_PATH_OVERRIDE;
	if (previousRosterPath === undefined) {
		delete process.env.SWITCHYARD_ROSTER_PATH;
	} else {
		process.env.SWITCHYARD_ROSTER_PATH = previousRosterPath;
	}
	__resetRosterCacheForTests();
	try {
		rmSync(SNAPSHOT_PATH, { force: true });
		rmSync(QUALIFIED_FIXTURE_PATH, { force: true });
	} catch {
		// ignore
	}
});
function writeSnapshot(providers) {
	writeFileSync(
		SNAPSHOT_PATH,
		JSON.stringify({ schema_version: 2, providers }),
		"utf8",
	);
}
function removeSnapshot() {
	try {
		rmSync(SNAPSHOT_PATH, { force: true });
	} catch {
		// ignore
	}
}
describe("capability gate functions resolve each opencode target INDEPENDENTLY (C.5/C.6)", () => {
	it("getModelForCapability returns the CORRECT target's selector for each snapshot name", () => {
		strictEqual(
			getModelForCapability(OPENCODE_GO, "standard"),
			"fixture-opencode-go-standard",
		);
		strictEqual(getModelForCapability(OPENCODE_ZEN, "standard"), null);
		notStrictEqual(
			getModelForCapability(OPENCODE_GO, "standard"),
			getModelForCapability(OPENCODE_ZEN, "standard"),
			"the two opencode-harness targets must never collapse to the same model",
		);
	});

	it("getRightSizedModel is consistent with getModelForCapability for both targets", () => {
		strictEqual(
			getRightSizedModel(OPENCODE_GO, "standard"),
			"fixture-opencode-go-standard",
		);
		strictEqual(getRightSizedModel(OPENCODE_ZEN, "standard"), null);
	});

	it("getCapabilityClass / passesCapabilityFilter reflect each target's OWN technical_ceiling", () => {
		strictEqual(getCapabilityClass(OPENCODE_GO), "standard");
		strictEqual(getCapabilityClass(OPENCODE_ZEN), null);
		strictEqual(passesCapabilityFilter(OPENCODE_GO, "standard"), true);
		strictEqual(passesCapabilityFilter(OPENCODE_ZEN, "standard"), false);
		// Neither target's fixture qualifies a high slot -> both fail high.
		strictEqual(passesCapabilityFilter(OPENCODE_GO, "high"), false);
		strictEqual(passesCapabilityFilter(OPENCODE_ZEN, "high"), false);
	});

	it("PROVIDER_CAPABILITIES stays harness-keyed (no snapshot_name pollution of Object.keys)", () => {
		// Task C.5 must NOT fix this by adding snapshot-name keys directly onto
		// the harness-keyed PROVIDER_CAPABILITIES table: router/index.mjs's blind
		// fallback reads Object.keys(PROVIDER_CAPABILITIES) directly (line ~135)
		// to build its candidate order, and that list must contain "opencode" exactly
		// once, not once per opencode-harness target. Disambiguation must live in a
		// path getCapabilityClass/getModelForCapability consult BEFORE falling back to
		// the harness-keyed table, not in the table's own key set.
		const keys = Object.keys(PROVIDER_CAPABILITIES);
		const opencodeCount = keys.filter((k) => k === "opencode").length;
		strictEqual(
			opencodeCount,
			1,
			`expected exactly one "opencode" key, got: ${keys}`,
		);
		ok(
			!keys.includes(OPENCODE_ZEN) && !keys.includes(OPENCODE_GO),
			`PROVIDER_CAPABILITIES keys must not include raw snapshot names, got: ${keys}`,
		);
	});
});
describe("route() gives each opencode target independent candidacy (C.5/C.6)", () => {
	it("routes to the OpenCode Go bucket's model when it has the most headroom", () => {
		writeSnapshot([
			{
				name: OPENCODE_GO,
				ok: true,
				windows: [{ percent_left: 90, pace_delta: 0 }],
			},
			{
				name: OPENCODE_ZEN,
				ok: true,
				windows: [{ percent_left: 40, pace_delta: 0 }],
			},
		]);
		const result = route({ requiredCapability: "standard" });
		strictEqual(result.provider, OPENCODE_GO);
		strictEqual(result.model, "fixture-opencode-go-standard");
		strictEqual(result.resolvedTargetId, "opencode-go");
	});

	it("does not route to the OpenCode Zen bucket even when it has the most headroom", () => {
		writeSnapshot([
			{
				name: OPENCODE_GO,
				ok: true,
				windows: [{ percent_left: 30, pace_delta: 0 }],
			},
			{
				name: OPENCODE_ZEN,
				ok: true,
				windows: [{ percent_left: 95, pace_delta: 0 }],
			},
		]);
		const result = route({ requiredCapability: "standard" });
		strictEqual(result.provider, OPENCODE_GO);
		strictEqual(result.model, "fixture-opencode-go-standard");
		strictEqual(result.resolvedTargetId, "opencode-go");
	});

	it("an explicitly named OpenCode Zen snapshot is skipped without same-harness fallback", () => {
		// The disabled exact target is diagnosed, but the enabled OpenCode Go target
		// remains the sole automatic candidate.
		writeSnapshot([
			{
				name: OPENCODE_GO,
				ok: true,
				windows: [{ percent_left: 50, pace_delta: 0 }],
			},
			{
				name: OPENCODE_ZEN,
				ok: true,
				windows: [{ percent_left: 50, pace_delta: 0 }],
			},
		]);
		const result = route({ requiredCapability: "standard" });
		const mentionsGo = result.log.some((line) => line.includes(OPENCODE_GO));
		const mentionsZen = result.log.some(
			(line) => line.includes(OPENCODE_ZEN) && !line.includes(OPENCODE_GO),
		);
		ok(mentionsGo, `expected log to mention ${OPENCODE_GO}: ${result.log}`);
		ok(mentionsZen, `expected log to mention ${OPENCODE_ZEN}: ${result.log}`);
		strictEqual(result.provider, OPENCODE_GO);
	});

	it("blind fallback keeps the enabled opencode target in the candidate order", () => {
		removeSnapshot();
		const result = route({ requiredCapability: "standard" });
		ok(
			result.log.some((line) => line.startsWith("snapshot missing")),
			"expected the blind-routing path to have been taken",
		);
		const blindLine = result.log.find((line) =>
			line.startsWith("blind candidates:"),
		);
		ok(blindLine, `expected a blind candidates log line, got: ${result.log}`);
		strictEqual(result.provider, "claude");
		strictEqual(result.resolvedTargetId, "claude-code");
		ok(
			blindLine.includes("opencode"),
			`expected opencode in blind candidates, got: ${blindLine}`,
		);
	});

	it("plain opencode resolves to the separately enabled OpenCode Go target", () => {
		strictEqual(resolveTargetIdentity("opencode").ambiguous, false);
		strictEqual(resolveTargetIdentity("opencode").targetId, "opencode-go");
		const result = route({
			requiredCapability: "standard",
			only: ["opencode"],
		});
		strictEqual(result.provider, "opencode");
		strictEqual(result.resolvedTargetId, "opencode-go");
	});

	it("routeBlind uses the enabled OpenCode Go target for a plain opencode alias", () => {
		const result = routeBlind(["opencode"]);
		strictEqual(result.provider, "opencode");
		strictEqual(result.resolvedTargetId, "opencode-go");
	});

	it("routeBlind rejects an exact disabled OpenCode Zen target without same-harness fallback", () => {
		const result = routeBlind([OPENCODE_ZEN]);
		strictEqual(result.provider, null);
		strictEqual(result.reason, "no_eligible_blind");
	});

	it("allows an exact target id to select only its shared-harness target", () => {
		writeSnapshot([
			{
				name: OPENCODE_GO,
				ok: true,
				windows: [{ percent_left: 40, pace_delta: 0 }],
			},
			{
				name: OPENCODE_ZEN,
				ok: true,
				windows: [{ percent_left: 95, pace_delta: 0 }],
			},
		]);
		const result = route({
			requiredCapability: "standard",
			only: ["opencode-go"],
		});
		strictEqual(result.provider, OPENCODE_GO);
		strictEqual(result.resolvedTargetId, "opencode-go");
	});

	it("--only-provider cannot force the disabled OpenCode Zen target", () => {
		writeSnapshot([
			{
				name: OPENCODE_ZEN,
				ok: true,
				windows: [{ percent_left: 99, pace_delta: 0 }],
			},
		]);
		const result = route({
			requiredCapability: "standard",
			only: ["opencode-zen"],
		});
		strictEqual(result.provider, null);
		strictEqual(result.resolvedTargetId, null);
	});
});
