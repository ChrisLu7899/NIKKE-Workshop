import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { solveEquipment, solveGlobal } from "../src/calculator/compactEngine.js";
import {
  solveEquipment as referenceEquipment,
  solveGlobal as referenceGlobal,
  exactActionDescription,
} from "../src/calculator/engine.js";
import { createCandidateDecisionStage, createPolicyBranchStage } from "../src/calculator/policyTree.js";

const fixtures = JSON.parse(await fs.readFile(new URL("./fixtures/calculator-worker-baseline.json", import.meta.url), "utf8"));
const rules = ["cn-legacy", "global-current"];
const stats = ["优越代码伤害增加", "攻击力增加", "最大装弹数增加", "蓄力速度增加", "暴击率增加"];
const line = (stat = "空词条", tier = 0, flagged = false, forceKeep = false) => ({ stat, tier, flagged, forceKeep });
const empty = () => [line(), line(), line()];
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-7, `${message}: ${actual} != ${expected}`);

test("compact exact kernel preserves all original numerical and first-action fixtures", async () => {
  for (const fixture of fixtures) {
    const actual = (await solveEquipment(fixture)).exactSolution;
    close(actual.value, fixture.expected.value, fixture.name);
    assert.equal(actual.firstActionText, fixture.expected.firstActionText, fixture.name);
    assert.ok(actual.policyData?.compact);
    assert.ok(actual.policyStagePreview);
    assert.ok(actual.residual < 1e-7);
  }
});

test("compact kernel agrees with reference on seeded intermediate boards, physical slots and forced non-targets", async () => {
  let seed = 20261209;
  const random = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  for (let i = 0; i < 12; i++) {
    const targets = [line(stats[0], 1 + random(15), true), line(stats[1], 1 + random(15), true)];
    const initial = i % 3 === 0
      ? [line(stats[0], 1 + random(15), Boolean(i % 2)), line(), line(stats[1], 1 + random(15))]
      : [line(stats[0], 1 + random(15)), line("防御力增加", 8, Boolean(i % 2), true), line(stats[1], 1 + random(15))];
    for (const calculationRule of rules) {
      const input = { initialInput: initial, targetInput: targets, calculationRule };
      const reference = await referenceEquipment(input);
      const actual = await solveEquipment(input);
      close(actual.exactSolution.value, reference.exactSolution.value, `${i}/${calculationRule}`);
      assert.equal(actual.exactSolution.firstActionText, reference.exactSolution.firstActionText);
      assert.deepEqual(actual.formulaResult, reference.formulaResult);
    }
  }
});

test("five candidates retain exact policy data and expand only the requested candidate node", async () => {
  for (const calculationRule of rules) {
    const result = (await solveEquipment({
      initialInput: empty(), targetInput: stats.map((stat, i) => line(stat, 10, i < 2)), calculationRule,
    })).exactSolution;
    assert.ok(Number.isFinite(result.value));
    const policy = structuredClone(result.policyData);
    const hydrated = () => policy.records.filter(record => record.actions.length > 0).length;
    assert.equal(hydrated(), 0);
    if (calculationRule === "global-current") {
      const root = createCandidateDecisionStage({ ...policy, describeAction: exactActionDescription });
      assert.equal(hydrated(), 1);
      close(root.acceptedProbability + root.retainProbability, 1, "probability mass");
      const child = root.branches.find(branch => !branch.terminal);
      assert.ok(child);
      createCandidateDecisionStage({ ...policy, startIndex: child.stateIndex, describeAction: exactActionDescription });
      assert.equal(hydrated(), 2);
    }
  }
});

test("compact legacy branches preserve the whole same-action stage and its expected cost", async () => {
  const input = {
    initialInput: empty(), targetInput: [line(stats[0], 3, true), line(stats[1], 6, true)], calculationRule: "cn-legacy",
  };
  const expected = (await referenceEquipment(input)).exactSolution;
  const actual = (await solveEquipment(input)).exactSolution;
  const oldStage = createPolicyBranchStage({ ...expected.policyData, describeAction: exactActionDescription });
  const stage = createPolicyBranchStage({ ...actual.policyData, describeAction: exactActionDescription });
  assert.equal(stage.actionText, oldStage.actionText);
  close(stage.stageExpectedCost, oldStage.stageExpectedCost, "same-action stage cost");
  close(stage.branches.reduce((s, b) => s + b.probability, 0), 1, "branch probability mass");
  close(stage.stageExpectedCost + stage.branches.reduce((s, b) => s + b.probability * b.remainingExpectedCost, 0), actual.value, "total expected cost");
});

test("candidate decisions preserve joint slot conditions and reject the known worse 2/6 result", async () => {
  const result = (await solveEquipment({
    initialInput: [line(stats[0], 1), line(stats[1], 1), line()],
    targetInput: [line(stats[0], 10, true), line(stats[1], 10, true)], calculationRule: "global-current",
  })).exactSolution;
  const stage = createCandidateDecisionStage({ ...result.policyData, describeAction: exactActionDescription });
  const bad = stage.action.candidateTransitions.find(t => {
    const [a, b] = result.policyData.records[t.index].state.slots;
    return a.code === "T0" && a.tierWeight === 12 && !a.ok && b.code === "T1" && b.tierWeight === 7 && !b.ok;
  });
  assert.ok(bad);
  assert.ok(result.policyData.values[bad.index] > result.value);
  assert.ok(!stage.action.acceptedStateIndexes.includes(bad.index));
  assert.ok(!stage.branches.some(b => b.stateIndex === bad.index));
});

test("global compact evaluation retains the existing search and validates final allocations", async () => {
  for (const calculationRule of rules) {
    const input = { calculationRule,
      activeEquipments: [0, 3].map(index => ({ index, label: `part-${index}`, initialInput: empty() })),
      config: { conditions: [{ stat: stats[1], minCount: 2, minTotalBasis: 2200 }], requiredLines: 2 },
    };
    const expected = await referenceGlobal(input);
    const actual = await solveGlobal(input);
    close(actual.bestResult.totalExpectedCost, expected.bestResult.totalExpectedCost, "global value");
    assert.equal(actual.candidateCount, expected.candidateCount);
    assert.deepEqual(actual.bestResult.equipmentResults.map(e => e.index), [0, 3]);
    for (const item of actual.bestResult.equipmentResults) {
      const verification = (await referenceEquipment({ initialInput: item.initialInput,
        targetInput: item.targets.map(t => line(t.stat, t.tier, true)), calculationRule })).exactSolution;
      close(item.exactSolution.value, verification.value, "final plan independent verification");
      assert.ok(item.exactSolution.policyData.compact);
    }
  }
});

test("compact entry points preserve validation failures instead of returning plausible numbers", async () => {
  for (const calculationRule of rules) {
    await assert.rejects(solveEquipment({ initialInput: empty(), targetInput: [], calculationRule }), /至少设置/);
    await assert.rejects(solveEquipment({ initialInput: [line(stats[0], 1), line(stats[0], 2), line()], targetInput: [line(stats[1], 1)], calculationRule }), /重复/);
    await assert.rejects(solveEquipment({ initialInput: [line(stats[0], 1, false, true), line(), line()], targetInput: [line(stats[0], 10, true)], calculationRule }), /强制保留/);
  }
});
