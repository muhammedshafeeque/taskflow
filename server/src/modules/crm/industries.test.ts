import { INDUSTRY_DEFAULTS, industryFor, industryInList } from './industries';

const options = INDUSTRY_DEFAULTS.map((d, i) => ({ ...d, order: i, active: true }));

describe('industries (AUT-263)', () => {
  it('ships the NAICS sectors and everyday names, each with a sector and a name that fits a pick list', () => {
    expect(INDUSTRY_DEFAULTS.filter((d) => d.key.startsWith('naics_'))).toHaveLength(20);
    expect(INDUSTRY_DEFAULTS.every((d) => d.label.length <= 60 && d.props.naics)).toBe(true);
    expect(new Set(INDUSTRY_DEFAULTS.map((d) => d.label.toLowerCase())).size).toBe(INDUSTRY_DEFAULTS.length);
    expect(INDUSTRY_DEFAULTS.find((d) => d.key === 'naics_52')).toMatchObject({ label: 'Finance and Insurance' });
  });

  it('matches names and other names for certain, ignoring case and spaces', () => {
    expect(industryFor(options, 'FinTech company')?.key).toBe('fintech');
    expect(industryFor(options, ' financial  technology ')?.key).toBe('fintech');
    expect(industryFor(options, 'saas')?.key).toBe('software_saas');
    expect(industryFor(options, 'Finance and Insurance')?.key).toBe('naics_52');
    expect(industryFor(options, 'Fin')).toBeUndefined();
    expect(industryFor(options, '')).toBeUndefined();
  });

  it('routes by key, and still by text saved before the list', () => {
    expect(industryInList(['fintech'], { industry: 'Financial technology', industryCode: 'fintech' })).toBe(true);
    expect(industryInList(['fintech'], { industry: 'Banking', industryCode: 'banking_financial' })).toBe(false);
    expect(industryInList(['Retail'], { industry: 'retail' })).toBe(true);
    expect(industryInList([], { industry: 'anything' })).toBe(true);
  });
});
