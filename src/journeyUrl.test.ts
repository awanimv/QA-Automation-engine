import { describe, it, expect } from 'vitest';
import { parseJourneyUrl } from './journeyUrl.js';

describe('parseJourneyUrl', () => {
  const id = 'e5d79786-22af-4678-af17-77c7d5f5b14f';

  it('parses a full AJO canvas URL', () => {
    const url = `https://experience.adobe.com/#/@acssandboxgdcthree/sname:capstone-sandbox-5/journey-optimizer/journeys/journey/${id}`;
    const r = parseJourneyUrl(url);
    expect(r.journeyId).toBe(id);
    expect(r.tenant).toBe('acssandboxgdcthree');
    expect(r.sandbox).toBe('capstone-sandbox-5');
  });

  it('accepts a bare uuid', () => {
    expect(parseJourneyUrl(id).journeyId).toBe(id);
  });

  it('prefers the id after /journey/ when multiple uuids exist', () => {
    const url = `https://x/journeys/journey/${id}?surface=41189c56-66ff-414d-ab05-42cd998b9dcf`;
    expect(parseJourneyUrl(url).journeyId).toBe(id);
  });

  it('throws when no uuid is present', () => {
    expect(() => parseJourneyUrl('https://experience.adobe.com/#/journeys')).toThrow();
  });
});
