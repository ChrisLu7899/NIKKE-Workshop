// SPDX-License-Identifier: GPL-3.0-or-later
import { createPolicyStageSummary } from "./policySummary.js";
import { applyKeepOrReplacePolicy, evaluateKeepOrReplaceAction } from "./calculationRules.js";

function selectedAction(records, policy, stateIndex, values, compact, withTransitions = true) {
  const record = records[stateIndex];
  const actionIndex = policy[stateIndex];
  if (actionIndex < 0 || !record || record.terminal) return null;
  if (record.actions[actionIndex]) return record.actions[actionIndex];
  if (!compact || compact.selectedActions[stateIndex] < 0) return null;
  const index = compact.stateActionOffsets[stateIndex] + compact.selectedActions[stateIndex];
  const action = {
    mode: compact.actionModes[index] === 1 ? "name" : "value",
    lockMask: compact.actionMasks[index],
    immediateCost: compact.actionCosts[index],
    allowKeep: compact.allowKeep,
  };
  // Listing a child's next action must not expand that child's transitions.
  if (!withTransitions) return action;
  const transitions = compact.templateTransitions[compact.actionTemplateIds[index]];
  if (compact.allowKeep) {
    const decision = evaluateKeepOrReplaceAction(action.immediateCost, transitions, values, stateIndex);
    const accepted = new Set([...decision.acceptedStateIndexes]
      .filter(next => values[next] < values[stateIndex] - 1e-7));
    action.candidateTransitions = transitions;
    action.acceptedStateIndexes = [...accepted];
    action.acceptedProbability = transitions.reduce((sum, t) => sum + (accepted.has(t.index) ? t.probability : 0), 0);
    action.transitions = applyKeepOrReplacePolicy(transitions, stateIndex, accepted);
  } else {
    action.transitions = transitions;
  }
  record.actions[actionIndex] = action;
  return action;
}

export function createPolicyBranchStage({
  records,
  policy,
  values,
  startIndex,
  describeAction,
  compact = null,
}) {
  const record = records[startIndex];
  if (!record || record.terminal) {
    return {
      terminal: true,
      startIndex,
      actionText: "目标已经完成",
      stageExpectedCost: 0,
      totalExpectedCost: 0,
      branches: [],
    };
  }

  const summary = createPolicyStageSummary({
    recordList: records,
    policy,
    values,
    startIndex,
    describeAction,
    maxStages: 1,
    getAction: index => selectedAction(records, policy, index, values, compact),
    getActionInfo: index => selectedAction(records, policy, index, values, compact, false),
  });
  const stage = summary.stages[0];
  if (!stage) return null;

  return {
    terminal: false,
    startIndex,
    actionText: stage.actionText,
    actionMode: stage.actionMode,
    stageExpectedCost: stage.stageExpectedCost,
    totalExpectedCost: stage.totalExpectedCost,
    branches: stage.exitDistribution.map(({ stateIndex, probability }) => {
      const nextRecord = records[stateIndex];
      const nextAction = selectedAction(records, policy, stateIndex, values, compact, false);
      return {
        stateIndex,
        probability,
        terminal: Boolean(nextRecord?.terminal || !nextAction),
        remainingExpectedCost: Number(values[stateIndex] || 0),
        nextActionText: nextRecord?.terminal || !nextAction
          ? "目标已经完成"
          : describeAction(nextRecord.state, nextAction),
        state: nextRecord?.state || null,
      };
    }).sort((left, right) => right.probability - left.probability),
  };
}

export function createCandidateDecisionStage({
  records,
  policy,
  values,
  startIndex,
  describeAction,
  compact = null,
}) {
  const record = records[startIndex];
  if (!record || record.terminal) {
    return {
      terminal: true,
      startIndex,
      actionText: "目标已经完成",
      singleCost: 0,
      acceptedProbability: 1,
      retainProbability: 0,
      expectedAttempts: 0,
      stageExpectedCost: 0,
      totalExpectedCost: 0,
      branches: [],
    };
  }

  const action = selectedAction(records, policy, startIndex, values, compact);
  if (!action?.candidateTransitions || !Array.isArray(action.acceptedStateIndexes)) return null;

  const acceptedStateIndexes = new Set(action.acceptedStateIndexes);
  const branches = [];
  let acceptedProbability = 0;
  let retainProbability = 0;

  action.candidateTransitions.forEach(transition => {
    if (!acceptedStateIndexes.has(transition.index)) {
      retainProbability += transition.probability;
      return;
    }
    acceptedProbability += transition.probability;
    const nextRecord = records[transition.index];
    const nextAction = selectedAction(records, policy, transition.index, values, compact, false);
    branches.push({
      stateIndex: transition.index,
      probability: transition.probability,
      terminal: Boolean(nextRecord?.terminal || !nextAction),
      remainingExpectedCost: Number(values[transition.index] || 0),
      nextActionText: nextRecord?.terminal || !nextAction
        ? "目标已经完成"
        : describeAction(nextRecord.state, nextAction),
      state: nextRecord?.state || null,
    });
  });

  const singleCost = Number(action.immediateCost || 0);
  const expectedAttempts = acceptedProbability > 0 ? 1 / acceptedProbability : Infinity;
  return {
    terminal: false,
    startIndex,
    action,
    actionText: describeAction(record.state, action),
    singleCost,
    acceptedProbability,
    retainProbability,
    expectedAttempts,
    stageExpectedCost: acceptedProbability > 0 ? singleCost / acceptedProbability : Infinity,
    totalExpectedCost: Number(values[startIndex] || 0),
    branches: branches.sort((left, right) => right.probability - left.probability),
  };
}
