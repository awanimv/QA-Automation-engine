import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeJourney, parseDurationToSeconds } from './normalize.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(resolve(__dirname, '__fixtures__/journey-product-launch.json'), 'utf8'),
);

describe('normalizeJourney', () => {
  const model = normalizeJourney(fixture);

  it('extracts journey identity', () => {
    expect(model.id).toBe('e5d79786-22af-4678-af17-77c7d5f5b14f');
    expect(model.name).toBe('Product Launch Journey_InternAutomation');
    expect(model.version).toBe('1.0');
    expect(model.state).toBe('updated');
    expect(model.sandboxName).toBe('capstone-sandbox-5');
    expect(model.initialStep).toBe('start');
  });

  it('extracts journey-level metadata', () => {
    expect(model.keyNamespace).toBe('lumaEmail');
    expect(model.reentrancePolicy).toBe('reentrance');
    expect(model.orgId).toBe('C73F174362AB26490A495EC6@AdobeOrg');
    expect(model.reviewState).toBe('Draft');
    expect(model.hasInlineCampaigns).toBe(true);
    expect(model.defaultActionTimeoutSeconds).toBe(30);
  });

  it('extracts timezone', () => {
    expect(model.timezone).toBeDefined();
    expect(model.timezone!.useProfileTimezone).toBe(false);
    expect(model.timezone!.zoneId).toBe('Asia/Calcutta');
  });

  it('extracts merge policy', () => {
    expect(model.mergePolicy).toBeDefined();
    expect(model.mergePolicy!.name).toBe('Default Timebased');
  });

  it('derives an event entry trigger', () => {
    expect(model.entryTrigger.kind).toBe('event');
    expect(model.entryTrigger.batchType).toBe('eventTriggered');
    expect(model.entryTrigger.refId).toBe('562cea74-233e-4b9f-8e59-49efa5204cf2');
    expect(model.entryTrigger.isRecurring).toBe(false);
    expect(model.entryTrigger.instanceTTLSeconds).toBe(7862400);
  });

  it('accepts both wrapped and unwrapped input', () => {
    const fromUnwrapped = normalizeJourney(fixture.result);
    expect(fromUnwrapped.id).toBe(model.id);
    expect(fromUnwrapped.activities.length).toBe(model.activities.length);
  });

  it('maps all node types without dropping any step', () => {
    expect(model.activities.length).toBe(fixture.result.steps.length);
    const types = model.activities.map((a) => a.type);
    expect(types).toContain('start');
    expect(types).toContain('segmentTrigger');
    expect(types).toContain('condition');
    expect(types).toContain('message');
    expect(types).toContain('end');
    expect(types).not.toContain('unknown');
  });

  it('orders activities by traversal from start', () => {
    const types = model.activities.map((a) => a.type).filter((t) => t !== 'start');
    expect(types.slice(0, 2)).toEqual(['segmentTrigger', 'condition']);
  });

  it('counts three conditions and one message', () => {
    const count = (t: string) => model.activities.filter((a) => a.type === t).length;
    expect(count('condition')).toBe(3);
    expect(count('message')).toBe(1);
    expect(count('end')).toBe(4);
  });

  it('extracts segment trigger details', () => {
    const st = model.activities.find((a) => a.type === 'segmentTrigger')!;
    expect(st.segmentTrigger).toBeDefined();
    expect(st.segmentTrigger!.segmentId).toBe('11dd4762-b53b-4542-a57a-983ee8ba2ea2');
    expect(st.segmentTrigger!.segmentName).toBe('Subscription - New_Product_Launch_Sign_Up');
    expect(st.segmentTrigger!.namespaceId).toBe('lumaEmail');
    expect(st.segmentTrigger!.throttlingRatePerSec).toBe(5000);
  });

  it('extracts the email send activity with all fields', () => {
    const msg = model.activities.find((a) => a.type === 'message')!;
    expect(msg.send).toBeDefined();
    expect(msg.send!.channel).toBe('email');
    expect(msg.send!.category).toBe('marketing');
    expect(msg.send!.openTracking).toBe(true);
    expect(msg.send!.clickTracking).toBe(true);
    expect(msg.send!.messageId).toBe('9d357c11-5c55-42fd-83ed-096c2692c881');
    expect(msg.send!.surfaceId).toBe('41189c56-66ff-414d-ab05-42cd998b9dcf');
    expect(msg.send!.channelOverrides).toBeDefined();
    expect(msg.send!.channelOverrides![0].name).toBe('address');
    expect(msg.send!.channelOverrides![0].expression).toContain('personalEmail.address');
  });

  it('extracts branch conditions with function name, expression, and conditionMeta', () => {
    const optedIn = model.byId['7dcb6c7e-ed6f-42e0-8d0c-5598167639d6'];
    expect(optedIn.type).toBe('condition');
    expect(optedIn.conditionMeta).toBeDefined();
    expect(optedIn.conditionMeta!.label).toBe('Opted in');
    expect(optedIn.conditionMeta!.evaluationType).toBe('resource');
    expect(optedIn.conditionMeta!.fallbackOnTimeoutOrError).toBe(false);
    expect(optedIn.branches).toHaveLength(2);

    const trueBranch = optedIn.branches!.find((b) => b.label === 'True')!;
    expect(trueBranch.functionName).toBe('inSegment');
    expect(trueBranch.expression).toBe('inSegment("Email Opt In")');
    expect(trueBranch.isOpposite).toBe(false);

    const falseBranch = optedIn.branches!.find((b) => b.label === 'False')!;
    expect(falseBranch.isOpposite).toBe(true);
  });

  it('extracts conditionConstants containing the segment UUID', () => {
    const optedIn = model.byId['7dcb6c7e-ed6f-42e0-8d0c-5598167639d6'];
    const trueBranch = optedIn.branches!.find((b) => b.label === 'True')!;
    expect(trueBranch.conditionConstants).toContain('a122e38e-c3a5-4c08-8b83-675241ba6405');
    // The False branch wraps with 'not' so its tree also contains the segment id
    const falseBranch = optedIn.branches!.find((b) => b.label === 'False')!;
    expect(falseBranch.conditionConstants).toContain('a122e38e-c3a5-4c08-8b83-675241ba6405');
  });

  it('extracts conditionFieldRefs for field-based conditions', () => {
    const cityOf = model.byId['871af99d-e265-41a6-9ccb-0b7a8d1471a5'];
    const existsBranch = cityOf.branches!.find((b) => b.label === 'Exists')!;
    expect(existsBranch.conditionFieldRefs.length).toBeGreaterThan(0);
    expect(existsBranch.conditionFieldRefs[0]).toContain('homeAddress/city');
  });

  it('extracts a structured conditionTree', () => {
    const optedIn = model.byId['7dcb6c7e-ed6f-42e0-8d0c-5598167639d6'];
    const trueBranch = optedIn.branches!.find((b) => b.label === 'True')!;
    expect(trueBranch.conditionTree).toBeDefined();
    expect(trueBranch.conditionTree!.kind).toBe('function');
    if (trueBranch.conditionTree!.kind === 'function') {
      expect(trueBranch.conditionTree.name).toBe('inSegment');
      expect(trueBranch.conditionTree.args[0].kind).toBe('constant');
    }
  });

  it('captures the city-check expression referencing launchRegion.city', () => {
    const cityCheck = model.byId['565662eb-eade-4ebd-b803-a854b56d8363'];
    const branch = cityCheck.branches![0];
    expect(branch.expression).toContain('launchRegion.city');
    expect(branch.conditionFieldRefs.some((r) => r.includes('launchRegion'))).toBe(true);
  });

  describe('paths', () => {
    it('produces one path per end node', () => {
      // 4 end nodes → 4 paths
      expect(model.paths.length).toBe(4);
    });

    it('every path starts at the initial step', () => {
      for (const p of model.paths) {
        expect(p.steps[0]).toBe('start');
      }
    });

    it('every path terminates at an end-type activity', () => {
      for (const p of model.paths) {
        const last = model.byId[p.endNodeId];
        expect(last.type).toBe('end');
      }
    });

    it('happy path passes through the email message node', () => {
      const happyPath = model.paths.find((p) =>
        p.steps.includes('6d025ee3-0207-49d8-9c14-1bb534d71376'),
      );
      expect(happyPath).toBeDefined();
      expect(happyPath!.typeSequence).toContain('message');
    });

    it('happy path records the correct branches taken', () => {
      const happyPath = model.paths.find((p) =>
        p.steps.includes('6d025ee3-0207-49d8-9c14-1bb534d71376'),
      )!;
      const optedInBranch = happyPath.branchesTaken.find(
        (b) => b.conditionId === '7dcb6c7e-ed6f-42e0-8d0c-5598167639d6',
      )!;
      expect(optedInBranch.branchLabel).toBe('True');
      expect(optedInBranch.isOpposite).toBe(false);
    });

    it('opt-out path takes the False (opposite) branch and never reaches message', () => {
      const optOutPaths = model.paths.filter((p) => {
        const b = p.branchesTaken.find(
          (b) => b.conditionId === '7dcb6c7e-ed6f-42e0-8d0c-5598167639d6',
        );
        return b?.isOpposite === true;
      });
      expect(optOutPaths.length).toBe(1);
      expect(optOutPaths[0].typeSequence).not.toContain('message');
    });

    it('no path visits the same node twice (no cycles)', () => {
      for (const p of model.paths) {
        const unique = new Set(p.steps);
        expect(unique.size).toBe(p.steps.length);
      }
    });
  });
});

describe('parseDurationToSeconds', () => {
  it('parses common duration shapes', () => {
    expect(parseDurationToSeconds('48h')).toBe(48 * 3600);
    expect(parseDurationToSeconds('30m')).toBe(1800);
    expect(parseDurationToSeconds('2d')).toBe(172800);
    expect(parseDurationToSeconds('45s')).toBe(45);
    expect(parseDurationToSeconds(3600)).toBe(3600);
    expect(parseDurationToSeconds('nope')).toBeUndefined();
  });
});
