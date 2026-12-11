// SPDX-License-Identifier: GPL-3.0-or-later
// Adapted from the user-supplied nikke-workshop-calculator-scheme-c.zip.
// Only the exact kernel is included; global allocation retains engine.js search.
import {
  isTargetCode, STAT_PROBS_BASE, targetIndexFromCode, TIER_PROBS,
  solveEquipment as solveReferenceEquipment,
  solveEquipmentBatch as solveReferenceBatch,
  solveGlobal as solveReferenceGlobal,
} from "./engine.js";
import { forcedRetentionMask, lockTransitionCost, rerollStoneCost } from "./forcedRetention.js";
import { canKeepRerollCandidate, normalizeCalculationRule, usesDuplicateSafeRerolls } from "./calculationRules.js";
import { duplicateSafeTierGroupOutcomes } from "./duplicateReroll.js";

const SLOT_PROBS = [1, 0.5, 0.3];

function bitCount(mask) {
  let count = 0;
  for (let value = mask; value; value >>>= 1) count += value & 1;
  return count;
}

function formatActionFromMask(slots, lockMask, mode) {
  const forcedSlots = [];
  const lockedSlots = [];
  for (let index = 0; index < 3; index += 1) {
    if (lockMask & (1 << index)) {
      if (slots[index].forced) forcedSlots.push(`${index + 1}号位`);
      else lockedSlots.push(`${index + 1}号位`);
    }
  }
  const parts = [];
  if (forcedSlots.length) parts.push(`强制保留 ${forcedSlots.join("、")}`);
  if (lockedSlots.length) parts.push(`锁定 ${lockedSlots.join("、")}`);
  const lockText = parts.length ? parts.join("，") : "全不锁";
  return `${lockText}，${mode === "name" ? "洗词条名称" : "洗数值"}`;
}

function packTokens(s0, s1, s2, base) {
  return s0 + base * (s1 + base * s2);
}

function unpackTokens(baseCode, base) {
  const s0 = baseCode % base;
  const rem = (baseCode - s0) / base;
  const s1 = rem % base;
  const s2 = (rem - s1) / base;
  return [s0, s1, s2];
}

class MinHeap {
  constructor(capacity) {
    this.heap = new Int32Array(capacity);
    this.pos = new Int32Array(capacity).fill(-1);
    this.size = 0;
  }

  pushOrDecrease(node, keys) {
    let index = this.pos[node];
    if (index < 0) {
      index = this.size++;
      this.heap[index] = node;
      this.pos[node] = index;
    }
    const key = keys[node];
    while (index > 0) {
      const parent = (index - 1) >> 1;
      const parentNode = this.heap[parent];
      if (keys[parentNode] <= key) break;
      this.heap[index] = parentNode;
      this.pos[parentNode] = index;
      index = parent;
    }
    this.heap[index] = node;
    this.pos[node] = index;
  }

  pop(keys) {
    const top = this.heap[0];
    this.pos[top] = -2;
    this.size -= 1;
    if (this.size > 0) {
      const last = this.heap[this.size];
      const key = keys[last];
      let index = 0;
      const half = this.size >> 1;
      while (index < half) {
        let left = (index << 1) + 1;
        const right = left + 1;
        if (right < this.size && keys[this.heap[right]] < keys[this.heap[left]]) left = right;
        if (key <= keys[this.heap[left]]) break;
        const childNode = this.heap[left];
        this.heap[index] = childNode;
        this.pos[childNode] = index;
        index = left;
      }
      this.heap[index] = last;
      this.pos[last] = index;
    }
    return top;
  }
}

function solveAllowKeepDijkstra({
  numStates,
  numActions,
  numTemplates,
  stateTerminals,
  templateOffsets,
  templateLengths,
  edgeDests,
  edgeProbs,
  actionTemplateIds,
  actionOwnerState,
  actionLocalIdx,
  actionCosts,
  values,
  policy,
}) {
  values.fill(Infinity);

  const revCounts = new Int32Array(numStates);
  for (let e = 0; e < edgeDests.length; e += 1) revCounts[edgeDests[e]] += 1;
  const revOffsets = new Int32Array(numStates + 1);
  for (let s = 0; s < numStates; s += 1) revOffsets[s + 1] = revOffsets[s] + revCounts[s];
  const revCursor = revOffsets.slice(0, numStates);
  const revTpl = new Int32Array(edgeDests.length);
  const revProb = new Float64Array(edgeDests.length);
  for (let t = 0; t < numTemplates; t += 1) {
    const start = templateOffsets[t];
    const end = start + templateLengths[t];
    for (let e = start; e < end; e += 1) {
      const dest = edgeDests[e];
      const pos = revCursor[dest]++;
      revTpl[pos] = t;
      revProb[pos] = edgeProbs[e];
    }
  }

  const tplUseCounts = new Int32Array(numTemplates);
  for (let a = 0; a < numActions; a += 1) tplUseCounts[actionTemplateIds[a]] += 1;
  const tplUseOffsets = new Int32Array(numTemplates + 1);
  for (let t = 0; t < numTemplates; t += 1) tplUseOffsets[t + 1] = tplUseOffsets[t] + tplUseCounts[t];
  const tplUseCursor = tplUseOffsets.slice(0, numTemplates);
  const tplActions = new Int32Array(numActions);
  for (let a = 0; a < numActions; a += 1) tplActions[tplUseCursor[actionTemplateIds[a]]++] = a;

  const actAccProb = new Float64Array(numActions);
  const actAccWVal = new Float64Array(numActions);
  const actBestQ = new Float64Array(numActions).fill(Infinity);
  const tplActiveRem = tplUseCounts.slice();

  const heap = new MinHeap(numStates);
  for (let s = 0; s < numStates; s += 1) {
    if (stateTerminals[s]) {
      values[s] = 0;
      heap.pushOrDecrease(s, values);
    }
  }

  while (heap.size > 0) {
    const u = heap.pop(values);
    const vu = values[u];
    const rStart = revOffsets[u];
    const rEnd = revOffsets[u + 1];

    for (let r = rStart; r < rEnd; r += 1) {
      const t = revTpl[r];
      if (tplActiveRem[t] === 0) continue;
      const p = revProb[r];
      const uStart = tplUseOffsets[t];
      const uEnd = tplUseOffsets[t + 1];

      for (let ui = uStart; ui < uEnd; ui += 1) {
        const a = tplActions[ui];
        if (a < 0) continue;
        const owner = actionOwnerState[a];
        if (heap.pos[owner] === -2 || vu >= actBestQ[a]) {
          tplActions[ui] = -1;
          tplActiveRem[t] -= 1;
          continue;
        }
        const np = actAccProb[a] + p;
        const nw = actAccWVal[a] + p * vu;
        const nextQ = (actionCosts[a] + nw) / np;
        actAccProb[a] = np;
        actAccWVal[a] = nw;
        actBestQ[a] = nextQ;

        const localAct = actionLocalIdx[a];
        if (nextQ < values[owner] - 1e-13 || (Math.abs(nextQ - values[owner]) <= 1e-13 && (policy[owner] < 0 || localAct < policy[owner]))) {
          if (nextQ < values[owner]) {
            values[owner] = nextQ;
            heap.pushOrDecrease(owner, values);
          }
          policy[owner] = localAct;
        }
      }
    }
  }
  return { sweeps: 1, residual: 0 };
}

function solveLegacyTemplateMPI({
  numStates,
  numActions,
  numTemplates,
  stateCodes,
  stateTerminals,
  stateActionOffsets,
  templateOffsets,
  templateLengths,
  edgeDests,
  edgeProbs,
  actionTemplateIds,
  actionOwnerState,
  actionMasks,
  actionCosts,
  values,
  policy,
  onProgress,
}) {
  values.fill(0);
  const tplRawSum = new Float64Array(numTemplates);
  const tolerance = 1e-10;
  let totalSweeps = 0;

  const actionSelfProb = new Float64Array(numActions);
  for (let a = 0; a < numActions; a += 1) {
    const owner = actionOwnerState[a];
    if (actionMasks[a] === (stateCodes[owner] & 7)) {
      const tplId = actionTemplateIds[a];
      const start = templateOffsets[tplId];
      const end = start + templateLengths[tplId];
      for (let e = start; e < end; e += 1) {
        if (edgeDests[e] === owner) {
          actionSelfProb[a] = edgeProbs[e];
          break;
        }
      }
    }
  }

  function updateTemplateSums() {
    for (let t = 0; t < numTemplates; t += 1) {
      const start = templateOffsets[t];
      const end = start + templateLengths[t];
      let sum = 0;
      for (let e = start; e < end; e += 1) sum += edgeProbs[e] * values[edgeDests[e]];
      tplRawSum[t] = sum;
    }
  }

  // Initial seed sweeps so policy starts proper and finite
  for (let seed = 0; seed < 4; seed += 1) {
    updateTemplateSums();
    for (let s = numStates - 1; s >= 0; s -= 1) {
      if (stateTerminals[s]) continue;
      const aStart = stateActionOffsets[s];
      const aEnd = stateActionOffsets[s + 1];
      let bestVal = Infinity;
      let bestAct = 0;
      for (let a = aStart; a < aEnd; a += 1) {
        const selfP = actionSelfProb[a];
        const denom = 1 - selfP;
        const cand = denom > 1e-14
          ? (actionCosts[a] + tplRawSum[actionTemplateIds[a]] - selfP * values[s]) / denom
          : Infinity;
        if (cand < bestVal) {
          bestVal = cand;
          bestAct = a - aStart;
        }
      }
      values[s] = bestVal;
      policy[s] = bestAct;
    }
    totalSweeps += 1;
  }

  let residual = Infinity;
  for (let outer = 0; outer < 60; outer += 1) {
    for (let inner = 0; inner < 60; inner += 1) {
      updateTemplateSums();
      let innerDiff = 0;
      let diverged = false;
      for (let s = numStates - 1; s >= 0; s -= 1) {
        if (stateTerminals[s]) continue;
        const a = stateActionOffsets[s] + policy[s];
        const selfP = actionSelfProb[a];
        const denom = 1 - selfP;
        if (denom <= 1e-14) { diverged = true; break; }
        const nextV = (actionCosts[a] + tplRawSum[actionTemplateIds[a]] - selfP * values[s]) / denom;
        if (!Number.isFinite(nextV)) { diverged = true; break; }
        const diff = Math.abs(nextV - values[s]);
        if (diff > innerDiff) innerDiff = diff;
        values[s] = nextV;
      }
      if (diverged || innerDiff < 1e-11) break;
    }

    updateTemplateSums();
    residual = 0;
    let changed = 0;
    for (let s = numStates - 1; s >= 0; s -= 1) {
      if (stateTerminals[s]) continue;
      const aStart = stateActionOffsets[s];
      const aEnd = stateActionOffsets[s + 1];
      let bestVal = Infinity;
      let bestAct = policy[s];
      for (let a = aStart; a < aEnd; a += 1) {
        const selfP = actionSelfProb[a];
        const denom = 1 - selfP;
        const cand = denom > 1e-14
          ? (actionCosts[a] + tplRawSum[actionTemplateIds[a]] - selfP * values[s]) / denom
          : Infinity;
        if (cand < bestVal - 1e-13 || (Math.abs(cand - bestVal) <= 1e-13 && (a - aStart) < bestAct)) {
          bestVal = cand;
          bestAct = a - aStart;
        }
      }
      const diff = Math.abs(bestVal - values[s]);
      if (diff > residual) residual = diff;
      if (bestAct !== policy[s]) {
        policy[s] = bestAct;
        changed += 1;
      }
      values[s] = bestVal;
    }
    totalSweeps += 1;
    if (outer % 5 === 0) onProgress("solve", totalSweeps, residual);
    if (changed === 0 && residual < tolerance) return { sweeps: totalSweeps, residual };
  }

  // Fallback Gauss-Seidel VI safeguard in case MPI hits an unusual oscillation
  for (let fallback = 0; fallback < 5000 && residual >= 1e-9; fallback += 1) {
    updateTemplateSums();
    residual = 0;
    for (let s = numStates - 1; s >= 0; s -= 1) {
      if (stateTerminals[s]) continue;
      const aStart = stateActionOffsets[s];
      const aEnd = stateActionOffsets[s + 1];
      let bestVal = Infinity;
      let bestAct = 0;
      for (let a = aStart; a < aEnd; a += 1) {
        const selfP = actionSelfProb[a];
        const denom = 1 - selfP;
        const cand = denom > 1e-14
          ? (actionCosts[a] + tplRawSum[actionTemplateIds[a]] - selfP * values[s]) / denom
          : Infinity;
        if (cand < bestVal) {
          bestVal = cand;
          bestAct = a - aStart;
        }
      }
      const diff = Math.abs(bestVal - values[s]);
      if (diff > residual) residual = diff;
      values[s] = bestVal;
      policy[s] = bestAct;
    }
    totalSweeps += 1;
  }
  return { sweeps: totalSweeps, residual };
}

function exactStageMilestoneText(stage, recordList, model) {
  function statusProbability(distribution, targetCode, predicate) {
    return distribution.reduce((sum, item) => {
      const state = recordList[item.stateIndex]?.state;
      const matches = state?.slots.some(slot => slot.code === targetCode && predicate(slot));
      return sum + (matches ? item.probability : 0);
    }, 0);
  }

  const completedTargets = model.targets.filter(target => {
    const before = statusProbability(stage.startDistribution, target.code, slot => slot.ok);
    const after = statusProbability(stage.exitDistribution, target.code, slot => slot.ok);
    return before < 1 - 1e-9 && after >= 1 - 1e-9;
  });
  if (completedTargets.length) {
    return `直到达标（${completedTargets.map(target => target.name).join("、")}）`;
  }

  const acquiredTargets = model.targets.filter(target => {
    const before = statusProbability(stage.startDistribution, target.code, () => true);
    const after = statusProbability(stage.exitDistribution, target.code, () => true);
    return before < 1 - 1e-9 && after >= 1 - 1e-9;
  });
  return acquiredTargets.length
    ? `直到获得（${acquiredTargets.map(target => target.name).join("、")}）`
    : "";
}

function exactStageConditionText(stage, recordList, model) {
  const unqualifiedTargets = model.targets.filter(target => {
    return stage.startDistribution.every(item => {
      const state = recordList[item.stateIndex]?.state;
      return state?.slots.some(slot => slot.code === target.code && !slot.ok);
    });
  });
  return unqualifiedTargets.length
    ? `若${unqualifiedTargets.map(target => target.name).join("、")}数值未达标，`
    : "";
}

/**
 * Scheme B: Lossless structural exact solver.
 * Produces exact same expectation, policy, stage summary, and lazy decision tree data as engine.js.
 */
export function solveCompactExact(
  initState,
  model,
  calculationRule,
  onProgress = () => {},
  retainPolicy = false,
) {
  const normalizedRule = normalizeCalculationRule(calculationRule);
  const allowKeep = canKeepRerollCandidate(normalizedRule);
  const dupSafe = usesDuplicateSafeRerolls(normalizedRule);
  const K = model.targets.length;

  const tokenTarget = [-1];
  const tokenWeight = [0];
  const tokenOk = [0];
  const targetTokenLookup = Array.from({ length: K }, () => new Map());

  for (let t = 0; t < K; t += 1) {
    const minTier = model.targets[t].minimumTier;
    if (!dupSafe) {
      for (const ok of [0, 1]) {
        if (minTier <= 1 && ok === 0) continue;
        if (minTier > 15 && ok === 1) continue;
        const id = tokenTarget.length;
        tokenTarget.push(t);
        tokenWeight.push(0);
        tokenOk.push(ok);
        targetTokenLookup[t].set(`0:${ok}`, id);
      }
    } else if (!retainPolicy && minTier <= 1) {
      const id = tokenTarget.length;
      tokenTarget.push(t);
      tokenWeight.push(0);
      tokenOk.push(1);
      targetTokenLookup[t].set("0:1", id);
    } else {
      const seen = new Set();
      for (let tier = 1; tier <= 15; tier += 1) {
        const weight = TIER_PROBS[tier - 1];
        const ok = tier >= minTier ? 1 : 0;
        const key = `${weight}:${ok}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const id = tokenTarget.length;
        tokenTarget.push(t);
        tokenWeight.push(weight);
        tokenOk.push(ok);
        targetTokenLookup[t].set(key, id);
      }
    }
  }

  const M = tokenTarget.length;
  const forcedMask = forcedRetentionMask(initState.slots);
  const forcedNonTargetCount = initState.slots.filter(slot => slot.forced && !isTargetCode(slot.code)).length;
  const goal = Math.max(0, Math.min(model.goal, 3 - forcedNonTargetCount));
  const optionalLockQuota = goal - model.mandatoryCodes.size;
  let mandatoryMaskBits = 0;
  for (let t = 0; t < K; t += 1) {
    if (model.targets[t].mandatory) mandatoryMaskBits |= 1 << t;
  }

  const slotToToken = slot => {
    if (!isTargetCode(slot.code)) return 0;
    const t = targetIndexFromCode(slot.code);
    const ok = slot.ok ? 1 : 0;
    const weight = (!dupSafe || (!retainPolicy && model.targets[t].minimumTier <= 1)) ? 0 : slot.tierWeight;
    return targetTokenLookup[t].get(`${weight}:${ok}`);
  };

  const initTokens = initState.slots.map(slotToToken);
  const initLockMask = initState.slots.reduce((mask, slot, idx) => mask | (slot.locked ? 1 << idx : 0), 0);

  const ordTierOut = Array.from({ length: K }, (_, t) => {
    const minTier = model.targets[t].minimumTier;
    if (!dupSafe || (!retainPolicy && minTier <= 1)) {
      const okProb = model.targets[t].successProbability;
      const list = [];
      if (okProb > 0) list.push({ tok: targetTokenLookup[t].get("0:1"), prob: okProb });
      if (okProb < 1) list.push({ tok: targetTokenLookup[t].get("0:0"), prob: 1 - okProb });
      return list;
    }
    return duplicateSafeTierGroupOutcomes(TIER_PROBS, minTier, null, false, false).map(outcome => ({
      tok: targetTokenLookup[t].get(`${outcome.tierWeight}:${outcome.ok ? 1 : 0}`),
      prob: outcome.probability,
    }));
  });

  const dupTierOutByToken = new Array(M).fill(null);
  if (dupSafe) {
    for (let tok = 1; tok < M; tok += 1) {
      const t = tokenTarget[tok];
      const minTier = model.targets[t].minimumTier;
      if (!retainPolicy && minTier <= 1) {
        dupTierOutByToken[tok] = ordTierOut[t];
      } else {
        dupTierOutByToken[tok] = duplicateSafeTierGroupOutcomes(
          TIER_PROBS, minTier, tokenWeight[tok], Boolean(tokenOk[tok]), true
        ).map(outcome => ({
          tok: targetTokenLookup[t].get(`${outcome.tierWeight}:${outcome.ok ? 1 : 0}`),
          prob: outcome.probability,
        }));
      }
    }
  }

  let baseNonTarget10 = 4;
  let baseNonTarget12 = 5;
  for (let t = 0; t < K; t += 1) {
    if (model.targets[t].weight === 10) baseNonTarget10 -= 1;
    else baseNonTarget12 -= 1;
  }

  const maxBaseCode = M * M * M;
  const maxStateCode = maxBaseCode * 8;
  const stateCodeToIndex = new Int32Array(maxStateCode).fill(-1);

  const stateCodes = [];
  const stateTerminals = [];
  const stateActionOffsets = [];
  const actionOwnerState = [];
  const actionLocalIdx = [];
  const actionModes = [];
  const actionMasks = [];
  const actionCosts = [];
  const actionTemplateIds = [];

  const templateMap = new Map();
  const templateOffsets = [0];
  const templateLengths = [];
  let edgeDestCap = 65536;
  let edgeDests = new Int32Array(edgeDestCap);
  let edgeProbs = new Float64Array(edgeDestCap);
  let totalEdges = 0;

  function appendTemplateEdges(dests, probs, count) {
    const tplId = templateLengths.length;
    if (totalEdges + count > edgeDestCap) {
      while (totalEdges + count > edgeDestCap) edgeDestCap *= 2;
      const nextDests = new Int32Array(edgeDestCap);
      const nextProbs = new Float64Array(edgeDestCap);
      nextDests.set(edgeDests.subarray(0, totalEdges));
      nextProbs.set(edgeProbs.subarray(0, totalEdges));
      edgeDests = nextDests;
      edgeProbs = nextProbs;
    }
    for (let i = 0; i < count; i += 1) {
      edgeDests[totalEdges + i] = dests[i];
      edgeProbs[totalEdges + i] = probs[i];
    }
    totalEdges += count;
    templateLengths.push(count);
    templateOffsets.push(totalEdges);
    return tplId;
  }

  function checkTerminal(s0, s1, s2) {
    let qualBits = 0;
    if (s0 > 0 && tokenOk[s0]) qualBits |= 1 << tokenTarget[s0];
    if (s1 > 0 && tokenOk[s1]) qualBits |= 1 << tokenTarget[s1];
    if (s2 > 0 && tokenOk[s2]) qualBits |= 1 << tokenTarget[s2];
    return (qualBits & mandatoryMaskBits) === mandatoryMaskBits && bitCount(qualBits) >= goal;
  }

  function registerState(s0, s1, s2, lockMask) {
    const code = (packTokens(s0, s1, s2, M) << 3) | lockMask;
    let idx = stateCodeToIndex[code];
    if (idx >= 0) return idx;
    idx = stateCodes.length;
    stateCodeToIndex[code] = idx;
    stateCodes.push(code);
    stateTerminals.push(checkTerminal(s0, s1, s2) ? 1 : 0);
    return idx;
  }

  const probAcc = new Float64Array(maxBaseCode);
  const touchedBases = new Int32Array(maxBaseCode);
  const tempDests = new Int32Array(maxBaseCode);
  const tempProbs = new Float64Array(maxBaseCode);

  function buildNameTemplate(s0, s1, s2, lockMask) {
    const eff0 = (!dupSafe && !(lockMask & 1)) ? 0 : s0;
    const eff1 = (!dupSafe && !(lockMask & 2)) ? 0 : s1;
    const eff2 = (!dupSafe && !(lockMask & 4)) ? 0 : s2;
    const tplKey = (packTokens(eff0, eff1, eff2, M) << 4) | (lockMask << 1) | 0;
    const existing = templateMap.get(tplKey);
    if (existing !== undefined) return existing;

    const inToks = [eff0, eff1, eff2];
    let usedT = 0;
    let lockedW = 0;
    let rem10 = baseNonTarget10;
    let rem12 = baseNonTarget12;
    for (let i = 0; i < 3; i += 1) {
      if (lockMask & (1 << i)) {
        const tok = inToks[i];
        if (tok > 0) {
          const t = tokenTarget[tok];
          usedT |= 1 << t;
          lockedW += model.targets[t].weight;
        } else if (initState.slots[i].forced && initState.slots[i].statName) {
          const w = STAT_PROBS_BASE[initState.slots[i].statName] || 0;
          lockedW += w;
          if (w === 10) rem10 -= 1;
          else if (w === 12) rem12 -= 1;
        }
      }
    }

    let touchedCount = 0;
    const out = [0, 0, 0];
    function visit(slotIdx, probability, uT, r10, r12, rW) {
      if (slotIdx === 3) {
        if (probability <= 0) return;
        const bCode = packTokens(out[0], out[1], out[2], M);
        if (probAcc[bCode] === 0) touchedBases[touchedCount++] = bCode;
        probAcc[bCode] += probability;
        return;
      }
      if (lockMask & (1 << slotIdx)) {
        out[slotIdx] = inToks[slotIdx];
        visit(slotIdx + 1, probability, uT, r10, r12, rW);
        return;
      }
      const appearance = SLOT_PROBS[slotIdx];
      if (appearance < 1) {
        out[slotIdx] = 0;
        visit(slotIdx + 1, probability * (1 - appearance), uT, r10, r12, rW);
      }
      if (r10 > 0) {
        out[slotIdx] = 0;
        visit(slotIdx + 1, probability * appearance * (10 * r10) / rW, uT, r10 - 1, r12, rW - 10);
      }
      if (r12 > 0) {
        out[slotIdx] = 0;
        visit(slotIdx + 1, probability * appearance * (12 * r12) / rW, uT, r10, r12 - 1, rW - 12);
      }
      const curTok = inToks[slotIdx];
      const curTarget = curTok > 0 ? tokenTarget[curTok] : -1;
      for (let t = 0; t < K; t += 1) {
        if (uT & (1 << t)) continue;
        const w = model.targets[t].weight;
        const pStat = probability * appearance * w / rW;
        const tierList = (dupSafe && curTarget === t) ? dupTierOutByToken[curTok] : ordTierOut[t];
        for (let j = 0; j < tierList.length; j += 1) {
          out[slotIdx] = tierList[j].tok;
          visit(slotIdx + 1, pStat * tierList[j].prob, uT | (1 << t), r10, r12, rW - w);
        }
      }
    }

    visit(0, 1, usedT, rem10, rem12, 100 - lockedW);
    for (let i = 0; i < touchedCount; i += 1) {
      const bCode = touchedBases[i];
      const [rem0, rem1, rem2] = unpackTokens(bCode, M);
      tempDests[i] = registerState(rem0, rem1, rem2, lockMask);
      tempProbs[i] = probAcc[bCode];
      probAcc[bCode] = 0;
    }
    const tplId = appendTemplateEdges(tempDests, tempProbs, touchedCount);
    templateMap.set(tplKey, tplId);
    return tplId;
  }

  function buildValueTemplate(s0, s1, s2, lockMask) {
    const tplKey = (packTokens(s0, s1, s2, M) << 4) | (lockMask << 1) | 1;
    const existing = templateMap.get(tplKey);
    if (existing !== undefined) return existing;

    const inToks = [s0, s1, s2];
    let touchedCount = 0;
    const out = [0, 0, 0];
    function visit(slotIdx, probability) {
      if (slotIdx === 3) {
        if (probability <= 0) return;
        const bCode = packTokens(out[0], out[1], out[2], M);
        if (probAcc[bCode] === 0) touchedBases[touchedCount++] = bCode;
        probAcc[bCode] += probability;
        return;
      }
      const tok = inToks[slotIdx];
      if ((lockMask & (1 << slotIdx)) || tok === 0) {
        out[slotIdx] = tok;
        visit(slotIdx + 1, probability);
        return;
      }
      const t = tokenTarget[tok];
      const tierList = dupSafe ? dupTierOutByToken[tok] : ordTierOut[t];
      for (let j = 0; j < tierList.length; j += 1) {
        out[slotIdx] = tierList[j].tok;
        visit(slotIdx + 1, probability * tierList[j].prob);
      }
    }

    visit(0, 1);
    for (let i = 0; i < touchedCount; i += 1) {
      const bCode = touchedBases[i];
      const [rem0, rem1, rem2] = unpackTokens(bCode, M);
      tempDests[i] = registerState(rem0, rem1, rem2, lockMask);
      tempProbs[i] = probAcc[bCode];
      probAcc[bCode] = 0;
    }
    const tplId = appendTemplateEdges(tempDests, tempProbs, touchedCount);
    templateMap.set(tplKey, tplId);
    return tplId;
  }

  const startIndex = registerState(initTokens[0], initTokens[1], initTokens[2], initLockMask);
  for (let cursor = 0; cursor < stateCodes.length; cursor += 1) {
    const baseActionOffset = actionModes.length;
    stateActionOffsets.push(baseActionOffset);
    if (stateTerminals[cursor]) continue;

    const code = stateCodes[cursor];
    const oldMask = code & 7;
    const [s0, s1, s2] = unpackTokens(code >> 3, M);
    const toks = [s0, s1, s2];

    let targetMask = 0;
    let qualMask = 0;
    let hasUnqual = false;
    for (let i = 0; i < 3; i += 1) {
      if (toks[i] > 0) {
        targetMask |= 1 << i;
        if (tokenOk[toks[i]]) qualMask |= 1 << i;
        else hasUnqual = true;
      }
    }

    const addMasks = (eligMask, mode) => {
      const eligible = eligMask | forcedMask;
      for (let mask = 0; mask < 8; mask += 1) {
        if ((mask & ~eligible) !== 0 || bitCount(mask) >= 3) continue;
        if ((mask & forcedMask) !== forcedMask) continue;
        let optLocks = 0;
        for (let i = 0; i < 3; i += 1) {
          if ((mask & (1 << i)) && toks[i] > 0) {
            const t = tokenTarget[toks[i]];
            if (!(mandatoryMaskBits & (1 << t))) optLocks += 1;
          }
        }
        if (optLocks > optionalLockQuota) continue;
        const tplId = mode === 1
          ? buildNameTemplate(s0, s1, s2, mask)
          : buildValueTemplate(s0, s1, s2, mask);
        actionOwnerState.push(cursor);
        actionLocalIdx.push(actionModes.length - baseActionOffset);
        actionModes.push(mode);
        actionMasks.push(mask);
        actionCosts.push(lockTransitionCost(oldMask, mask) + rerollStoneCost(mask));
        actionTemplateIds.push(tplId);
      }
    };

    addMasks(targetMask, 1);
    if (hasUnqual) addMasks(qualMask, 2);
    if (actionModes.length === baseActionOffset) {
      throw new Error("强制保留占满了可锁位置，当前目标没有可执行的洗练动作");
    }
    if (stateCodes.length > 150000) {
      throw new Error("压缩状态空间超过 150,000 个状态，请减少目标候选后重试");
    }
    if (cursor % 128 === 0) onProgress("graph", cursor + 1, stateCodes.length);
  }
  stateActionOffsets.push(actionModes.length);

  const numStates = stateCodes.length;
  const numActions = actionModes.length;
  const numTemplates = templateLengths.length;
  const trimmedDests = edgeDests.subarray(0, totalEdges);
  const trimmedProbs = edgeProbs.subarray(0, totalEdges);
  const values = new Float64Array(numStates);
  const policy = new Int16Array(numStates).fill(-1);

  const solverStats = allowKeep
    ? solveAllowKeepDijkstra({
      numStates,
      numActions,
      numTemplates,
      stateTerminals,
      templateOffsets,
      templateLengths,
      edgeDests: trimmedDests,
      edgeProbs: trimmedProbs,
      actionTemplateIds,
      actionOwnerState,
      actionLocalIdx,
      actionCosts,
      values,
      policy,
    })
    : solveLegacyTemplateMPI({
      numStates,
      numActions,
      numTemplates,
      stateCodes,
      stateTerminals,
      stateActionOffsets,
      templateOffsets,
      templateLengths,
      edgeDests: trimmedDests,
      edgeProbs: trimmedProbs,
      actionTemplateIds,
      actionOwnerState,
      actionMasks,
      actionCosts,
      values,
      policy,
      onProgress,
    });

  if (!Number.isFinite(values[startIndex])) {
    throw new Error("有限状态 MDP 未得到有限期望");
  }

  const firstActLocal = policy[startIndex];
  const firstActGlobal = firstActLocal >= 0 ? stateActionOffsets[startIndex] + firstActLocal : -1;
  const firstAction = firstActGlobal >= 0 ? {
    mode: actionModes[firstActGlobal] === 1 ? "name" : "value",
    lockMask: actionMasks[firstActGlobal],
    immediateCost: actionCosts[firstActGlobal],
  } : null;
  const firstActionText = firstAction
    ? formatActionFromMask(initState.slots, firstAction.lockMask, firstAction.mode)
    : "目标已经完成";

  let policyData = null;
  let policyStagePreview = null;

  if (retainPolicy) {
    // Share transition arrays per template (O(numTemplates) instead of O(numStates * deg))
    // and hydrate per-state action details lazily on demand in policyTree.js.
    const templateTransitions = new Array(numTemplates);
    for (let tplId = 0; tplId < numTemplates; tplId += 1) {
      const tStart = templateOffsets[tplId];
      const len = templateLengths[tplId];
      const arr = new Array(len);
      for (let i = 0; i < len; i += 1) {
        arr[i] = { index: trimmedDests[tStart + i], probability: trimmedProbs[tStart + i] };
      }
      templateTransitions[tplId] = arr;
    }

    const outPolicy = new Int16Array(numStates).fill(-1);
    const records = new Array(numStates);
    const decodeSlot = (tok, slotIndex, lockMask) => {
      const forced = Boolean(initState.slots[slotIndex].forced);
      const locked = Boolean(lockMask & (1 << slotIndex));
      if (tok === 0) {
        return {
          code: "X",
          tierWeight: 0,
          ok: false,
          locked,
          forced,
          statName: forced ? initState.slots[slotIndex].statName : "",
        };
      }
      const targetIndex = tokenTarget[tok];
      return {
        code: model.targets[targetIndex].code,
        tierWeight: tokenWeight[tok],
        ok: Boolean(tokenOk[tok]),
        locked,
        forced,
        statName: "",
      };
    };

    for (let s = 0; s < numStates; s += 1) {
      const code = stateCodes[s];
      const lockMask = code & 7;
      const [s0, s1, s2] = unpackTokens(code >> 3, M);
      const terminal = Boolean(stateTerminals[s]);
      records[s] = {
        state: {
          slots: [
            decodeSlot(s0, 0, lockMask),
            decodeSlot(s1, 1, lockMask),
            decodeSlot(s2, 2, lockMask),
          ],
        },
        terminal,
        actions: [],
      };
      if (!terminal && policy[s] >= 0) outPolicy[s] = 0;
    }

    const compact = {
      stateActionOffsets: Int32Array.from(stateActionOffsets),
      selectedActions: policy,
      actionModes: Uint8Array.from(actionModes),
      actionMasks: Uint8Array.from(actionMasks),
      actionCosts: Float64Array.from(actionCosts),
      actionTemplateIds: Int32Array.from(actionTemplateIds),
      templateTransitions,
      allowKeep,
    };

    // Fast typed-array stage summary (zero per-edge Map or string allocations)
    const stateActSig = new Int16Array(numStates).fill(-1);
    const sigTexts = [];
    const sigModes = [];
    const sigMap = new Map();
    for (let s = 0; s < numStates; s += 1) {
      if (stateTerminals[s] || policy[s] < 0) continue;
      const a = stateActionOffsets[s] + policy[s];
      const sigKey = (actionModes[a] << 4) | actionMasks[a];
      let sigId = sigMap.get(sigKey);
      if (sigId === undefined) {
        sigId = sigTexts.length;
        sigMap.set(sigKey, sigId);
        const modeStr = actionModes[a] === 1 ? "name" : "value";
        sigModes.push(modeStr);
        sigTexts.push(formatActionFromMask(initState.slots, actionMasks[a], modeStr));
      }
      stateActSig[s] = sigId;
    }

    const stages = [];
    let curStates = [startIndex];
    let curProbs = [1];
    const activeProb = new Float64Array(numStates);
    const nextProb = new Float64Array(numStates);
    const exitProb = new Float64Array(numStates);
    const activeList = new Int32Array(numStates);
    const nextList = new Int32Array(numStates);
    const exitList = new Int32Array(numStates);

    for (let stageIdx = 0; stageIdx < 8; stageIdx += 1) {
      let normSum = 0;
      const filtS = [];
      const filtP = [];
      for (let i = 0; i < curStates.length; i += 1) {
        const s = curStates[i];
        if (!stateTerminals[s] && curProbs[i] > 0) {
          filtS.push(s);
          filtP.push(curProbs[i]);
          normSum += curProbs[i];
        }
      }
      if (!filtS.length || normSum <= 0) { curStates = []; break; }
      const firstSig = stateActSig[filtS[0]];
      let singleAction = firstSig >= 0;
      for (let i = 0; i < filtS.length; i += 1) {
        filtP[i] /= normSum;
        if (stateActSig[filtS[i]] !== firstSig) singleAction = false;
      }
      if (!singleAction) break;

      let totalExpectedCost = 0;
      let activeCount = 0;
      const startDistribution = filtS.map((stateIndex, i) => {
        totalExpectedCost += filtP[i] * values[stateIndex];
        activeProb[stateIndex] = filtP[i];
        activeList[activeCount++] = stateIndex;
        return { stateIndex, probability: filtP[i] };
      });

      let exitCount = 0;
      let stageExpectedCost = 0;
      let converged = false;

      for (let iter = 0; iter < 10000; iter += 1) {
        let nextCount = 0;
        let remMass = 0;
        for (let ai = 0; ai < activeCount; ai += 1) {
          const s = activeList[ai];
          const sp = activeProb[s];
          activeProb[s] = 0;
          if (sp <= 0) continue;
          const a = stateActionOffsets[s] + policy[s];
          const tplId = actionTemplateIds[a];
          const tStart = templateOffsets[tplId];
          const tEnd = tStart + templateLengths[tplId];

          let effectiveOutMass = 0;
          if (allowKeep) {
            for (let e = tStart; e < tEnd; e += 1) {
              const dest = trimmedDests[e];
              if (dest !== s && values[dest] < values[s] - 1e-7) effectiveOutMass += trimmedProbs[e];
            }
          } else {
            effectiveOutMass = 1;
            for (let e = tStart; e < tEnd; e += 1) {
              if (trimmedDests[e] === s) { effectiveOutMass -= trimmedProbs[e]; break; }
            }
          }
          if (effectiveOutMass <= 1e-14) continue;
          const invMass = 1 / effectiveOutMass;
          stageExpectedCost += sp * actionCosts[a] * invMass;

          for (let e = tStart; e < tEnd; e += 1) {
            const dest = trimmedDests[e];
            if (dest === s) continue;
            if (allowKeep && !(values[dest] < values[s] - 1e-7)) continue;
            const tp = sp * trimmedProbs[e] * invMass;
            if (stateActSig[dest] === firstSig) {
              if (nextProb[dest] === 0) nextList[nextCount++] = dest;
              nextProb[dest] += tp;
              remMass += tp;
            } else {
              if (exitProb[dest] === 0) exitList[exitCount++] = dest;
              exitProb[dest] += tp;
            }
          }
        }
        if (remMass < 1e-12) {
          for (let ni = 0; ni < nextCount; ni += 1) nextProb[nextList[ni]] = 0;
          converged = true;
          break;
        }
        for (let ni = 0; ni < nextCount; ni += 1) {
          const d = nextList[ni];
          activeProb[d] = nextProb[d];
          nextProb[d] = 0;
          activeList[ni] = d;
        }
        activeCount = nextCount;
      }

      if (!converged) {
        for (let ai = 0; ai < activeCount; ai += 1) activeProb[activeList[ai]] = 0;
        for (let ei = 0; ei < exitCount; ei += 1) exitProb[exitList[ei]] = 0;
        break;
      }

      let exitSum = 0;
      let contMass = 0;
      const nextStates = [];
      const nextProbs = [];
      for (let ei = 0; ei < exitCount; ei += 1) {
        const d = exitList[ei];
        const ep = exitProb[d];
        exitSum += ep;
        if (!stateTerminals[d]) contMass += ep;
        nextStates.push(d);
        nextProbs.push(ep);
        exitProb[d] = 0;
      }
      const exitDistribution = nextStates.map((stateIndex, i) => {
        nextProbs[i] /= exitSum;
        return { stateIndex, probability: nextProbs[i] };
      });
      const stage = {
        actionText: sigTexts[firstSig],
        actionMode: sigModes[firstSig],
        stageExpectedCost,
        totalExpectedCost,
        continuationProbability: exitSum > 0 ? contMass / exitSum : 0,
        startDistribution,
        exitDistribution,
      };
      stage.milestoneText = exactStageMilestoneText(stage, records, model);
      stage.conditionText = exactStageConditionText(stage, records, model);
      stages.push(stage);
      curStates = nextStates;
      curProbs = nextProbs;
    }

    policyData = { records, policy: outPolicy, values, startIndex, compact };
    policyStagePreview = {
      stages,
      branched: curStates.some(stateIndex => !stateTerminals[stateIndex]),
    };
  }

  return {
    value: values[startIndex],
    firstAction,
    firstActionText,
    policyStagePreview,
    calculationRule: normalizedRule,
    model,
    stateCount: numStates,
    iterations: solverStats.sweeps,
    residual: solverStats.residual,
    policyData,
    solverKind: "compact-exact",
  };
}


// Keep validation, analytical checks, batch identities and the global search in
// the existing entry points; swap only their finite-state numerical backend.
export function solveEquipment(input, onProgress) {
  return solveReferenceEquipment(input, onProgress, solveCompactExact);
}
export function solveEquipmentBatch(input, onProgress) {
  return solveReferenceBatch(input, onProgress, solveCompactExact);
}
export function solveGlobal(input, onProgress) {
  return solveReferenceGlobal(input, onProgress, solveCompactExact);
}
