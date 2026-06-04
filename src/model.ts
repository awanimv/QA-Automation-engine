/**
 * Stable internal journey model.
 *
 * Decoupled from AJO's raw `journeyVersions` shape so that when the undocumented
 * endpoint changes, only normalize.ts needs updating — not specs or rules.
 *
 * Everything the raw JSON contains that is relevant for client QA is captured
 * here: journey metadata, per-node details, full condition argument trees,
 * and computed end-to-end paths through the graph.
 */

export type ActivityType =
  | 'start'
  | 'event'
  | 'segmentTrigger'
  | 'condition'
  | 'wait'
  | 'message'
  | 'customAction'
  | 'end'
  | 'unknown';

export type Channel = 'email' | 'sms' | 'push' | 'inApp' | 'unknown';

// ---------------------------------------------------------------------------
// Entry trigger
// ---------------------------------------------------------------------------

export interface EntryTrigger {
  /** 'event' | 'segment' | 'unknown' — derived from start step + batchDefinition. */
  kind: 'event' | 'segment' | 'unknown';
  /** Event eventId / segment id, when resolvable. */
  refId?: string;
  /** Human-readable name (event name, segment name). */
  refName?: string;
  /** Raw batchType string, e.g. eventTriggered, segmentTriggered. */
  batchType?: string;
  /** Qualification verb for segment-qualification events, e.g. "realized", "exited". */
  qualificationVerb?: string;
  /** Whether the journey recurs on a schedule. */
  isRecurring?: boolean;
  /** Max lifetime of a journey instance in seconds. */
  instanceTTLSeconds?: number;
  /** Throttle rate (profiles/sec) on the segment trigger, when set. */
  throttlingRatePerSec?: number;
}

// ---------------------------------------------------------------------------
// Condition argument tree
// ---------------------------------------------------------------------------

/**
 * A node in the raw condition argument tree.  We flatten the recursive AJO
 * condition AST into a typed union so specs can make precise assertions
 * without regex hacks.
 */
export type ConditionArgNode =
  | { kind: 'constant'; dataType: string; value: unknown }
  | { kind: 'fieldRef'; source: 'profile' | 'event' | 'entity' | 'unknown'; fieldRef: string; dataType: string; entity?: string; transitionId?: string }
  | { kind: 'function'; name: string; args: ConditionArgNode[] };

// ---------------------------------------------------------------------------
// Branch / condition
// ---------------------------------------------------------------------------

export interface BranchCondition {
  /** Transition uid this branch belongs to. */
  uid: string;
  /** Branch label as shown in UI, e.g. "True", "City same as launch". */
  label?: string;
  /** Step this branch targets. */
  targetStep: string;
  /** Readable expression string from the UI node, e.g. inSegment("Email Opt In"). */
  expression?: string;
  /** Top-level function name of the raw condition tree, e.g. inSegment, not. */
  functionName?: string;
  /** Fully parsed condition argument tree from the raw transition data. */
  conditionTree?: ConditionArgNode;
  /**
   * Flat list of all constant values found anywhere in the condition tree
   * (segment IDs, string literals, numbers). Makes it easy to assert
   * "segment X is referenced" without traversing the tree.
   */
  conditionConstants: unknown[];
  /**
   * Flat list of all field references found in the condition tree
   * (profile fields, event fields, entity fields).
   */
  conditionFieldRefs: string[];
  /** Whether this is the catch-all / opposite branch. */
  isOpposite: boolean;
  /**
   * Condition evaluation type from UI metadata, e.g. "resource", "segment",
   * "dataSource". Set at the branch level because AJO stores it per-condition
   * in the UI node's conditions array (not per-transition in steps).
   */
  evaluationType?: string;
}

// ---------------------------------------------------------------------------
// Send (message node)
// ---------------------------------------------------------------------------

export interface ChannelOverride {
  /** Which field the channel is overriding, e.g. "address". */
  name: string;
  /** The AJO expression string resolving the override value. */
  expression?: string;
  channel: string;
}

export interface SendActivity {
  channel: Channel;
  messageId?: string;
  surfaceId?: string;
  surfaceName?: string;
  category?: string;
  clickTracking?: boolean;
  openTracking?: boolean;
  sendTimeOptimizationEnabled?: boolean;
  fallbackOnTimeoutOrError?: boolean;
  /** Channel address overrides, e.g. which profile field supplies the email. */
  channelOverrides?: ChannelOverride[];
}

// ---------------------------------------------------------------------------
// Wait node
// ---------------------------------------------------------------------------

export interface WaitActivity {
  /** Normalized duration in seconds, when resolvable. */
  durationSeconds?: number;
  /** Original raw duration expression, for transparency. */
  rawDuration?: string;
}

// ---------------------------------------------------------------------------
// Segment trigger node
// ---------------------------------------------------------------------------

export interface SegmentTriggerActivity {
  segmentId?: string;
  segmentName?: string;
  namespaceId?: string;
  throttlingRatePerSec?: number;
  deltaIsOn?: boolean;
  isMultipleReentrance?: boolean;
}

// ---------------------------------------------------------------------------
// Condition node metadata
// ---------------------------------------------------------------------------

export interface ConditionMeta {
  /** UI label for the condition group, e.g. "Opted in". */
  label?: string;
  /** Evaluation type: "resource", "segment", "dataSource". */
  evaluationType?: string;
  /** Whether timeout/error falls back to the opposite path. */
  fallbackOnTimeoutOrError?: boolean;
}

// ---------------------------------------------------------------------------
// Activity (one canvas node)
// ---------------------------------------------------------------------------

export interface Activity {
  /** Stable id (the step uid / nodeId). */
  id: string;
  type: ActivityType;
  /** Human label (nodeName / UI label). */
  name?: string;
  /** Raw AJO nodeType, kept for traceability. */
  rawNodeType?: string;
  /** Branch conditions, present on condition activities. */
  branches?: BranchCondition[];
  /** Condition-level metadata (label, evaluationType, fallback). */
  conditionMeta?: ConditionMeta;
  /** Send config, present on message activities. */
  send?: SendActivity;
  /** Wait config, present on wait activities. */
  wait?: WaitActivity;
  /** Segment trigger details, present on segmentTrigger activities. */
  segmentTrigger?: SegmentTriggerActivity;
  /** Ids of steps this activity transitions to (graph edges). */
  next: string[];
}

// ---------------------------------------------------------------------------
// Computed path through the graph
// ---------------------------------------------------------------------------

/**
 * One complete path from the initial step to a terminal (end) node.
 * Paths are computed by DFS so every branch of a condition is traced.
 */
export interface JourneyPath {
  /** Sequential activity ids from start to end. */
  steps: string[];
  /** Type sequence for quick structural assertions. */
  typeSequence: ActivityType[];
  /** Summary of condition branches taken on this path. */
  branchesTaken: Array<{
    conditionId: string;
    conditionName?: string;
    branchLabel?: string;
    branchUid: string;
    isOpposite: boolean;
  }>;
  /** Id of the terminal end node. */
  endNodeId: string;
}

// ---------------------------------------------------------------------------
// Journey-level metadata
// ---------------------------------------------------------------------------

export interface JourneyTimezone {
  useProfileTimezone: boolean;
  zoneId?: string;
}

export interface JourneyMergePolicy {
  id?: string;
  name?: string;
}

// ---------------------------------------------------------------------------
// Root model
// ---------------------------------------------------------------------------

export interface JourneyModel {
  /** Journey version uid. */
  id: string;
  /** Parent journey id. */
  journeyId?: string;
  name: string;
  version?: string;
  state?: string;
  /** Org id, e.g. C73F174362AB26490A495EC6@AdobeOrg */
  orgId?: string;
  sandboxName?: string;
  sandboxId?: string;
  /** Primary identity namespace, e.g. "lumaEmail". */
  keyNamespace?: string;
  /** Re-entrance policy: "reentrance", "noReentrance", etc. */
  reentrancePolicy?: string;
  /** Journey timezone settings. */
  timezone?: JourneyTimezone;
  /** Merge policy applied to profile reads. */
  mergePolicy?: JourneyMergePolicy;
  /** Default action execution timeout in seconds. */
  defaultActionTimeoutSeconds?: number;
  /** Whether the journey has inline campaigns. */
  hasInlineCampaigns?: boolean;
  /** Review/approval state, e.g. "Draft", "Approved". */
  reviewState?: string;

  entryTrigger: EntryTrigger;

  /**
   * Activities in graph order starting from the initial step (BFS/topo from
   * start). Order is the primary-path traversal; branch targets follow parents.
   */
  activities: Activity[];

  /** Id of the initial step. */
  initialStep: string;

  /** Map for direct id lookup. */
  byId: Record<string, Activity>;

  /**
   * All complete paths through the journey graph, one per terminal end node
   * reached by DFS.  Paths with cycles are cut at the repeated node.
   */
  paths: JourneyPath[];
}
