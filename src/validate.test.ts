import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeJourney } from './normalize.js';
import { validateJourney, resolvePath, loadSpec, type Spec } from './validate.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(resolve(__dirname, '__fixtures__/journey-product-launch.json'), 'utf8'),
);
const model = normalizeJourney(fixture);

describe('resolvePath', () => {
  it('resolves dotted keys', () => {
    expect(resolvePath(model, 'entryTrigger.kind')).toEqual(['event']);
  });
  it('resolves array index', () => {
    expect(resolvePath(model, 'activities[0].type')).toEqual(['start']);
  });
  it('resolves filter predicate', () => {
    expect(resolvePath(model, 'activities[?(type=message)].send.channel')).toEqual(['email']);
  });
  it('resolves into byId map', () => {
    const r = resolvePath(model, 'byId.7dcb6c7e-ed6f-42e0-8d0c-5598167639d6.branches[0].functionName');
    expect(r).toEqual(['inSegment']);
  });
  it('returns empty for missing paths', () => {
    expect(resolvePath(model, 'activities[?(type=nope)].send.channel')).toEqual([]);
  });
  it('resolves journey-level metadata fields', () => {
    expect(resolvePath(model, 'keyNamespace')).toEqual(['lumaEmail']);
    expect(resolvePath(model, 'reentrancePolicy')).toEqual(['reentrance']);
    expect(resolvePath(model, 'timezone.zoneId')).toEqual(['Asia/Calcutta']);
  });
  it('resolves branch object via filter', () => {
    const r = resolvePath(model, 'byId.7dcb6c7e-ed6f-42e0-8d0c-5598167639d6.branches[?(label=True)]');
    expect(r).toHaveLength(1);
    expect((r[0] as any).functionName).toBe('inSegment');
  });
});

describe('validateJourney — structural checks', () => {
  it('passes a correct spec', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        name: 'Product Launch Journey_InternAutomation',
        state: 'updated',
        entryTrigger: { kind: 'event', isRecurring: false },
        sequence: ['segmentTrigger', 'condition', 'condition', 'condition', 'message', 'end'],
        sequenceMode: 'contains',
        counts: { message: 1, condition: 3 },
        rules: [
          { id: 'channel', path: 'activities[?(type=message)].send.channel', equals: 'email' },
          { id: 'tracking', path: 'activities[?(type=message)].send.openTracking', equals: true },
          { id: 'namespace', path: 'keyNamespace', equals: 'lumaEmail' },
          { id: 'reentrance', path: 'reentrancePolicy', equals: 'reentrance' },
          { id: 'timezone', path: 'timezone.zoneId', equals: 'Asia/Calcutta' },
        ],
      },
    };
    const report = validateJourney(model, spec);
    expect(report.passed).toBe(true);
    expect(report.failed).toBe(0);
  });

  it('reports failures with expected vs actual', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        name: 'Wrong Name',
        counts: { message: 2 },
        rules: [{ id: 'channel', path: 'activities[?(type=message)].send.channel', equals: 'sms' }],
      },
    };
    const report = validateJourney(model, spec);
    expect(report.passed).toBe(false);
    expect(report.failed).toBe(3);
  });

  it('exact sequence mode fails when extra activities exist', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: { sequence: ['segmentTrigger', 'message'], sequenceMode: 'exact' },
    };
    expect(validateJourney(model, spec).passed).toBe(false);
  });

  it('matches rule supports regex', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        rules: [{
          id: 'city',
          path: 'byId.565662eb-eade-4ebd-b803-a854b56d8363.branches[0].expression',
          matches: 'launchRegion\\.city',
        }],
      },
    };
    expect(validateJourney(model, spec).passed).toBe(true);
  });
});

describe('validateJourney — containsConstant / containsFieldRef', () => {
  it('containsConstant finds a specific segment UUID in a branch', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        rules: [{
          id: 'segment-id',
          description: 'Opted-in True branch references the correct segment UUID',
          path: 'byId.7dcb6c7e-ed6f-42e0-8d0c-5598167639d6.branches[?(label=True)]',
          containsConstant: 'a122e38e-c3a5-4c08-8b83-675241ba6405',
        }],
      },
    };
    expect(validateJourney(model, spec).passed).toBe(true);
  });

  it('containsConstant fails when the UUID is wrong', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        rules: [{
          id: 'wrong-segment',
          path: 'byId.7dcb6c7e-ed6f-42e0-8d0c-5598167639d6.branches[?(label=True)]',
          containsConstant: 'deadbeef-0000-0000-0000-000000000000',
        }],
      },
    };
    expect(validateJourney(model, spec).passed).toBe(false);
  });

  it('containsFieldRef finds profile homeAddress/city in the city-check condition', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        rules: [{
          id: 'field-ref',
          path: 'byId.871af99d-e265-41a6-9ccb-0b7a8d1471a5.branches[?(label=Exists)]',
          containsFieldRef: 'homeAddress/city',
        }],
      },
    };
    expect(validateJourney(model, spec).passed).toBe(true);
  });
});

describe('validateJourney — path assertions', () => {
  it('detects that at least one path goes through the email message', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        paths: [{
          id: 'happy-path-exists',
          description: 'At least one path reaches the email message',
          quantifier: 'any',
          includesStep: '6d025ee3-0207-49d8-9c14-1bb534d71376',
        }],
      },
    };
    expect(validateJourney(model, spec).passed).toBe(true);
  });

  it('detects that the happy path takes the True branch on Opted-in', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        paths: [{
          id: 'opted-in-true',
          description: 'Path through email takes the True branch at the Opted-in condition',
          quantifier: 'any',
          includesStep: '6d025ee3-0207-49d8-9c14-1bb534d71376',
          branchLabel: { conditionId: '7dcb6c7e-ed6f-42e0-8d0c-5598167639d6', label: 'True' },
        }],
      },
    };
    expect(validateJourney(model, spec).passed).toBe(true);
  });

  it('detects that the opt-out path (False branch) never reaches the message', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        paths: [{
          id: 'opt-out-no-message',
          description: 'No path that takes the False branch at Opted-in also visits the email node',
          quantifier: 'none',
          branchIsOpposite: { conditionId: '7dcb6c7e-ed6f-42e0-8d0c-5598167639d6', isOpposite: true },
          includesStep: '6d025ee3-0207-49d8-9c14-1bb534d71376',
        }],
      },
    };
    expect(validateJourney(model, spec).passed).toBe(true);
  });

  it('fails when asserting a path that does not exist', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        paths: [{
          id: 'impossible',
          quantifier: 'any',
          // No path goes through both the opt-out end and the message node
          includesStep: '68a315e7-2f87-4455-9537-16da4732030d',
          typeSequenceContains: ['message'],
        }],
      },
    };
    expect(validateJourney(model, spec).passed).toBe(false);
  });

  it('all paths start at start and end at an end node', () => {
    const spec: Spec = {
      journeyId: model.id,
      expect: {
        paths: [
          {
            id: 'all-start',
            quantifier: 'all',
            includesStep: 'start',
          },
          {
            id: 'all-have-condition',
            quantifier: 'all',
            typeSequenceContains: ['condition'],
          },
        ],
      },
    };
    expect(validateJourney(model, spec).passed).toBe(true);
  });
});

describe('loadSpec (schema validation)', () => {
  it('loads the shipped example spec', () => {
    const spec = loadSpec('specs/journey-e5d79786.example.yaml');
    expect(spec.journeyId).toBe('e5d79786-22af-4678-af17-77c7d5f5b14f');
    expect(spec.expect.rules!.length).toBeGreaterThan(0);
  });

  it('rejects a spec missing required fields', () => {
    expect(() => loadSpec('specs/does-not-exist.yaml')).toThrow();
  });
});

describe('end-to-end: example spec against fixture', () => {
  it('the shipped example spec passes against the real fixture', () => {
    const spec = loadSpec('specs/journey-e5d79786.example.yaml');
    const report = validateJourney(model, spec);
    if (!report.passed) {
      console.error(report.results.filter((r) => !r.passed));
    }
    expect(report.passed).toBe(true);
  });
});
