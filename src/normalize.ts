import type {
  Activity,
  ActivityType,
  BranchCondition,
  Channel,
  ChannelOverride,
  ConditionArgNode,
  ConditionMeta,
  EntryTrigger,
  JourneyModel,
  JourneyPath,
  SendActivity,
  SegmentTriggerActivity,
  WaitActivity,
} from './model.js';

/**
 * Normalize a raw AJO journeyVersions definition into the stable internal model.
 *
 * Input is the FULL response body (with top-level `result`) OR the unwrapped
 * `result` object — both are accepted.
 *
 * Two raw representations are merged:
 *   - result.steps[]      → authoritative graph (sequence, transitions, conditions, actions)
 *   - result.ui.nodes[id] → human-readable labels, segment names, expression strings
 *
 * Unknown nodeTypes pass through as 'unknown' with rawNodeType preserved so
 * nothing is silently dropped.
 */

export interface NormalizeOptions {
  /**
   * Map of raw AJO nodeType -> internal ActivityType. Defaults cover observed
   * types; extend here after capturing journeys with new node types.
   */
  nodeTypeMap?: Record<string, ActivityType>;
}

const DEFAULT_NODE_TYPE_MAP: Record<string, ActivityType> = {
  start: 'start',
  event: 'event',
  segmentTrigger: 'segmentTrigger',
  condition: 'condition',
  message: 'message',
  end: 'end',
  wait: 'wait',
  timer: 'wait',
  pause: 'wait',
  action: 'customAction',
  customAction: 'customAction',
};

// ---------------------------------------------------------------------------
// Raw AJO shapes (internal to this file)
// ---------------------------------------------------------------------------

interface RawConditionNode {
  type?: string;
  function?: string;
  args?: RawConditionNode[];
  dataType?: string;
  value?: unknown;
  fieldRef?: string;
  entity?: string;
  transition?: string;
}

interface RawTransition {
  uid: string;
  name?: string;
  targetStep?: string;
  nodeId?: string;
  elementRef?: { type?: string; uid?: string };
  condition?: RawConditionNode;
}

interface RawStep {
  uid: string;
  nodeId?: string;
  nodeName?: string;
  nodeType?: string;
  type?: string;
  action?: any;
  transitions?: RawTransition[];
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function unwrap(raw: any): any {
  if (raw && typeof raw === 'object' && 'result' in raw && !('steps' in raw)) {
    return raw.result;
  }
  return raw;
}

function mapChannel(c: string | undefined): Channel {
  switch ((c ?? '').toLowerCase()) {
    case 'email': return 'email';
    case 'sms': return 'sms';
    case 'push': return 'push';
    case 'inapp':
    case 'in-app': return 'inApp';
    default: return 'unknown';
  }
}

/** Parse durations like "48h", "30m", "2d", or a raw seconds number. */
export function parseDurationToSeconds(raw: unknown): number | undefined {
  if (raw == null) return undefined;
  if (typeof raw === 'number') return raw;
  const s = String(raw).trim();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|h|hr|hrs|d|day|days)?$/i);
  if (!m) return undefined;
  const n = parseFloat(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  const mult = unit.startsWith('d') ? 86400 : unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
  return n * mult;
}

// ---------------------------------------------------------------------------
// Condition argument tree parsing
// ---------------------------------------------------------------------------

function parseConditionNode(node: RawConditionNode | undefined): ConditionArgNode | undefined {
  if (!node) return undefined;

  if (node.type === 'constant') {
    return { kind: 'constant', dataType: node.dataType ?? 'unknown', value: node.value };
  }

  if (node.type === 'entityFieldRef' || node.type === 'eventFieldRef' || node.type === 'profileFieldRef') {
    const source =
      node.type === 'eventFieldRef' ? 'event'
      : node.type === 'profileFieldRef' ? 'profile'
      : 'entity';
    return {
      kind: 'fieldRef',
      source,
      fieldRef: node.fieldRef ?? '',
      dataType: node.dataType ?? 'unknown',
      entity: node.entity,
      transitionId: node.transition,
    };
  }

  if (node.type === 'function' && node.function) {
    const args = (node.args ?? []).map(parseConditionNode).filter((n): n is ConditionArgNode => n !== undefined);
    return { kind: 'function', name: node.function, args };
  }

  // Fallback: treat as opaque function with no args
  return { kind: 'function', name: node.function ?? node.type ?? 'unknown', args: [] };
}

/** Recursively collect all constant values from a condition tree. */
function collectConstants(node: ConditionArgNode | undefined): unknown[] {
  if (!node) return [];
  if (node.kind === 'constant') return [node.value];
  if (node.kind === 'fieldRef') return [];
  return node.args.flatMap(collectConstants);
}

/** Recursively collect all field refs from a condition tree. */
function collectFieldRefs(node: ConditionArgNode | undefined): string[] {
  if (!node) return [];
  if (node.kind === 'fieldRef') return [node.fieldRef];
  if (node.kind === 'constant') return [];
  return node.args.flatMap(collectFieldRefs);
}

function topFunctionName(condition: RawConditionNode | undefined): string | undefined {
  if (condition?.type === 'function' && condition.function) return condition.function;
  return undefined;
}

// ---------------------------------------------------------------------------
// Per-node extractors
// ---------------------------------------------------------------------------

function extractBranches(step: RawStep, uiData: any): BranchCondition[] | undefined {
  if (!step.transitions || step.transitions.length === 0) return undefined;
  const uiConditions: any[] = uiData?.conditions ?? [];

  return step.transitions.map((t): BranchCondition => {
    const tree = parseConditionNode(t.condition);
    const fn = topFunctionName(t.condition);
    const isOpposite = fn === 'not' || /opposite/i.test(t.name ?? '');
    const uiCond = uiConditions.find((c: any) => c.name === t.name);
    return {
      uid: t.uid,
      label: t.name,
      targetStep: t.targetStep ?? '',
      expression: uiCond?.expression,
      functionName: fn,
      conditionTree: tree,
      conditionConstants: collectConstants(tree),
      conditionFieldRefs: collectFieldRefs(tree),
      isOpposite: Boolean(isOpposite) || uiCond?.conditionType === 'opposite',
      evaluationType: uiCond?.evaluationType ?? uiData?.type,
    };
  });
}

function extractConditionMeta(uiData: any): ConditionMeta | undefined {
  if (!uiData) return undefined;
  return {
    label: uiData.label,
    evaluationType: uiData.type,
    fallbackOnTimeoutOrError: uiData.fallbackOnTimeoutOrError,
  };
}

function extractSend(step: RawStep, uiData: any): SendActivity | undefined {
  const action = step.action;
  if (!action && !uiData) return undefined;
  const surface = action?.surface;

  const rawOverrides: any[] = uiData?.channelOverrides ?? [];
  const channelOverrides: ChannelOverride[] = rawOverrides.map((o: any) => ({
    name: o.name,
    expression: o.expression?.plainText ?? (typeof o.expression === 'string' ? o.expression : undefined),
    channel: o.channel ?? '',
  }));

  return {
    channel: mapChannel(surface?.channel ?? uiData?.subtype),
    messageId: action?.messageId ?? uiData?.messageId,
    surfaceId: surface?.uid ?? uiData?.surfaceId,
    surfaceName: surface?.name ?? uiData?.surfaceName,
    category: action?.category ?? uiData?.category,
    clickTracking: action?.trackingOptions?.clickTrackingEnabled ?? uiData?.trackingOptions?.clickTrackingEnabled,
    openTracking: action?.trackingOptions?.openTrackingEnabled ?? uiData?.trackingOptions?.openTrackingEnabled,
    sendTimeOptimizationEnabled: uiData?.sendTimeOptimizationIsOn,
    fallbackOnTimeoutOrError: uiData?.fallbackOnTimeoutOrError,
    channelOverrides: channelOverrides.length > 0 ? channelOverrides : undefined,
  };
}

function extractWait(step: RawStep, uiData: any): WaitActivity | undefined {
  const rawDur =
    (step as any).waitDuration ??
    (step as any).duration ??
    uiData?.waitDuration ??
    uiData?.duration ??
    uiData?.delay;
  if (rawDur == null) return undefined;
  return { rawDuration: String(rawDur), durationSeconds: parseDurationToSeconds(rawDur) };
}

function extractSegmentTrigger(uiData: any): SegmentTriggerActivity | undefined {
  if (!uiData) return undefined;
  const seg = uiData.segment;
  return {
    segmentId: seg?.id,
    segmentName: seg?.name,
    namespaceId: uiData.namespaceId,
    throttlingRatePerSec: uiData.throttlingRatePerSec,
    deltaIsOn: uiData.deltaIsOn,
    isMultipleReentrance: uiData.isMultipleReentrance,
  };
}

// ---------------------------------------------------------------------------
// Entry trigger
// ---------------------------------------------------------------------------

function deriveEntryTrigger(result: any, steps: RawStep[], uiNodes: any): EntryTrigger {
  const batchDef = result?.batchDefinition ?? {};
  const batchType: string | undefined = batchDef.batchType;
  const segInfo = batchDef.segmentInfo;

  const startStep = steps.find((s) => (s.nodeType ?? s.type) === 'start' || s.uid === result?.initialStep);
  const startTransition = startStep?.transitions?.[0];
  const elementRef = startTransition?.elementRef;

  if (elementRef?.type === 'event') {
    const nodeId = (startTransition as any)?.nodeId;
    const uiNode = nodeId ? uiNodes?.[nodeId] : undefined;
    const uiData = uiNode?.data;
    return {
      kind: 'event',
      refId: elementRef.uid,
      refName: uiNode?.label ?? uiData?.description,
      batchType,
      isRecurring: batchDef.isRecurring,
      instanceTTLSeconds: batchDef.unitaryInstanceTTLInSecs,
      throttlingRatePerSec: segInfo?.throttlingRatePerSec,
    };
  }

  if (segInfo?.id || /segment/i.test(batchType ?? '')) {
    return {
      kind: 'segment',
      refId: segInfo?.id,
      batchType,
      isRecurring: batchDef.isRecurring,
      instanceTTLSeconds: batchDef.unitaryInstanceTTLInSecs,
      throttlingRatePerSec: segInfo?.throttlingRatePerSec,
    };
  }

  return { kind: 'unknown', batchType, isRecurring: batchDef.isRecurring };
}

// ---------------------------------------------------------------------------
// Graph ordering + path computation
// ---------------------------------------------------------------------------

/** BFS from initial step to produce a stable activity ordering. */
function orderByTraversal(initial: string, byId: Record<string, Activity>): Activity[] {
  const ordered: Activity[] = [];
  const seen = new Set<string>();
  const queue = [initial];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    const a = byId[id];
    if (!a) continue;
    seen.add(id);
    ordered.push(a);
    for (const n of a.next) if (!seen.has(n)) queue.push(n);
  }
  for (const a of Object.values(byId)) if (!seen.has(a.id)) ordered.push(a);
  return ordered;
}

/**
 * DFS from the initial step, tracing every branch of every condition.
 * Produces one JourneyPath per terminal end node reached.
 * Cycles are cut by refusing to revisit a node already on the current stack.
 */
function computePaths(initial: string, byId: Record<string, Activity>): JourneyPath[] {
  const results: JourneyPath[] = [];

  interface Frame {
    id: string;
    stackIds: string[];
    stackTypes: ActivityType[];
    branchesTaken: JourneyPath['branchesTaken'];
  }

  const stack: Frame[] = [{
    id: initial,
    stackIds: [],
    stackTypes: [],
    branchesTaken: [],
  }];

  while (stack.length) {
    const { id, stackIds, stackTypes, branchesTaken } = stack.pop()!;
    if (stackIds.includes(id)) continue; // cycle guard

    const activity = byId[id];
    if (!activity) continue;

    const newIds = [...stackIds, id];
    const newTypes = [...stackTypes, activity.type];

    if (activity.type === 'end' || activity.next.length === 0) {
      results.push({
        steps: newIds,
        typeSequence: newTypes,
        branchesTaken,
        endNodeId: id,
      });
      continue;
    }

    // For condition nodes, record which branch we take
    if (activity.type === 'condition' && activity.branches) {
      for (const branch of activity.branches) {
        if (!branch.targetStep) continue;
        stack.push({
          id: branch.targetStep,
          stackIds: newIds,
          stackTypes: newTypes,
          branchesTaken: [
            ...branchesTaken,
            {
              conditionId: id,
              conditionName: activity.conditionMeta?.label ?? activity.name,
              branchLabel: branch.label,
              branchUid: branch.uid,
              isOpposite: branch.isOpposite,
            },
          ],
        });
      }
    } else {
      for (const nextId of activity.next) {
        stack.push({ id: nextId, stackIds: newIds, stackTypes: newTypes, branchesTaken });
      }
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

export function normalizeJourney(raw: any, opts: NormalizeOptions = {}): JourneyModel {
  const result = unwrap(raw);
  if (!result || typeof result !== 'object') {
    throw new Error('normalizeJourney: input has no journey definition object');
  }

  const nodeTypeMap = { ...DEFAULT_NODE_TYPE_MAP, ...(opts.nodeTypeMap ?? {}) };
  const steps: RawStep[] = Array.isArray(result.steps) ? result.steps : [];
  const uiNodes: Record<string, any> = result.ui?.nodes ?? {};

  const byId: Record<string, Activity> = {};

  for (const step of steps) {
    const id = step.uid ?? step.nodeId!;
    const rawNodeType = step.nodeType ?? step.type ?? 'unknown';
    const type: ActivityType = nodeTypeMap[rawNodeType] ?? 'unknown';
    const uiNode = uiNodes[id];
    const uiData = uiNode?.data;

    const next = (step.transitions ?? [])
      .map((t) => t.targetStep)
      .filter((x): x is string => Boolean(x));

    const activity: Activity = {
      id,
      type,
      name: step.nodeName ?? uiData?.label ?? uiNode?.label,
      rawNodeType,
      next,
    };

    if (type === 'condition') {
      activity.branches = extractBranches(step, uiData);
      activity.conditionMeta = extractConditionMeta(uiData);
    }
    if (type === 'message') activity.send = extractSend(step, uiData);
    if (type === 'wait') activity.wait = extractWait(step, uiData);
    if (type === 'segmentTrigger') activity.segmentTrigger = extractSegmentTrigger(uiData);

    byId[id] = activity;
  }

  const initialStep = result.initialStep ?? steps[0]?.uid ?? '';
  const activities = orderByTraversal(initialStep, byId);
  const paths = computePaths(initialStep, byId);

  const tz = result.timezone;
  const mp = result.mergePolicy;

  return {
    id: result.uid ?? result._id ?? '',
    journeyId: result.journey,
    name: result.name ?? '',
    version: result.journeyVersion,
    state: result.state,
    orgId: result.orgId,
    sandboxName: result.sandboxName,
    sandboxId: result.sandboxId,
    keyNamespace: result.keyNamespace,
    reentrancePolicy: result.reentrancePolicy,
    timezone: tz ? { useProfileTimezone: Boolean(tz.useProfileTimezone), zoneId: tz.zoneId } : undefined,
    mergePolicy: mp ? { id: mp.id, name: mp.name } : undefined,
    defaultActionTimeoutSeconds: result.defaultActionExecutionTimeoutInSecs,
    hasInlineCampaigns: result.hasInlineCampaigns,
    reviewState: result.reviewState,
    entryTrigger: deriveEntryTrigger(result, steps, uiNodes),
    activities,
    initialStep,
    byId,
    paths,
  };
}
