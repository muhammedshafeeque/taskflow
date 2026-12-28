/** AUT-258, AUT-259: countries and regions matched to codes, and compared by code first. */
import { countryInList, placeCodes, regionInList, resolveCountry, resolveRegion } from './places';
import { territoryMatches } from '../../crm/territories/territories.service';
import { ruleMatches } from '../../crm/leads/leadAssignment';

describe('matching text to codes', () => {
  it('knows countries by code, name and the other names people type', () => {
    for (const v of ['AE', 'ARE', 'ae', 'UAE', 'U.A.E.', 'United Arab Emirates', ' united  arab emirates ']) expect(resolveCountry(v)?.iso2).toBe('AE');
    expect(resolveCountry('St. Lucia')?.iso2).toBe('LC');
    expect(resolveCountry('The Gambia')?.iso2).toBe('GM');
    expect(resolveCountry('Sao Tome and Principe')?.iso2).toBe('ST');
    expect(resolveCountry('Korea, South')?.iso2).toBe('KR');
    expect(resolveCountry('Atlantis')).toBeNull();
    expect(resolveCountry('')).toBeNull();
  });
  it('knows regions within their country, by code, short code, name and old names', () => {
    expect(resolveRegion('IN', 'Kerala')?.code).toBe('IN-KL');
    expect(resolveRegion('IN', 'KL')?.code).toBe('IN-KL');
    expect(resolveRegion('in', 'kerala')?.code).toBe('IN-KL');
    expect(resolveRegion(null, 'IN-KL')?.code).toBe('IN-KL');
    expect(resolveRegion('IN', 'Orissa')?.code).toBe('IN-OD');
    expect(resolveRegion('IN', 'IN-TG')?.code).toBe('IN-TS');
    expect(resolveRegion('AE', 'Dubai')?.code).toBe('AE-DU');
    expect(resolveRegion('IN', 'kerala state')).toBeNull();
    expect(resolveRegion('AE', 'IN-KL')).toBeNull();
  });
  it('works out the codes to save beside the text', () => {
    expect(placeCodes({ country: 'UAE', region: 'Dubai' })).toEqual({ countryCode: 'AE', regionCode: 'AE-DU' });
    expect(placeCodes({ countryCode: 'in', regionCode: 'IN-KL' })).toEqual({ countryCode: 'IN', regionCode: 'IN-KL', country: 'India', region: 'Kerala' });
    expect(placeCodes({ country: 'India', region: 'Dubai' })).toEqual({ countryCode: 'IN', regionCode: null });
    expect(placeCodes({ country: 'Atlantis', region: 'North' })).toEqual({ countryCode: null, regionCode: null });
  });
});

describe('territories and assignment rules compare codes first', () => {
  it('a territory for UAE takes a lead in United Arab Emirates; one for Kerala takes KL', () => {
    expect(territoryMatches({ countries: ['UAE', 'Saudi Arabia'] }, { country: 'United Arab Emirates' })).toBe(true);
    expect(territoryMatches({ countries: ['AE'] }, { country: 'whatever was typed', countryCode: 'AE' })).toBe(true);
    expect(territoryMatches({ countries: ['India'], regions: ['Kerala'] }, { country: 'India', region: 'KL' })).toBe(true);
    expect(territoryMatches({ countries: ['India'], regions: ['IN-KL'] }, { country: 'IN', region: 'Kerala' })).toBe(true);
    expect(territoryMatches({ countries: ['India'], regions: ['Kerala'] }, { country: 'India', region: 'Tamil Nadu' })).toBe(false);
    expect(territoryMatches({ countries: ['India'] }, { country: 'UAE' })).toBe(false);
    // Text that is no known place still matches the same text.
    expect(territoryMatches({ countries: ['Atlantis'], regions: ['North'] }, { country: 'atlantis', region: 'NORTH' })).toBe(true);
  });
  it('an assignment rule for UAE takes a lead in United Arab Emirates', () => {
    expect(ruleMatches({ countries: ['UAE'] }, { country: 'United Arab Emirates' })).toBe(true);
    expect(ruleMatches({ countries: ['uae'] }, { country: 'UAE' })).toBe(true);
    expect(ruleMatches({ countries: ['uae'] }, { country: 'India' })).toBe(false);
  });
  it('lists that are empty match anything', () => {
    expect(countryInList([], {})).toBe(true);
    expect(regionInList(undefined, { region: 'x' })).toBe(true);
  });
});
