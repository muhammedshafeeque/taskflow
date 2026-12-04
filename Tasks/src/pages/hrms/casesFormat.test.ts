import { aboutText, nextGrievanceStatuses } from './casesFormat';

describe('warnings and grievances labels (AUT-65)', () => {
  it('moves a grievance only forward, or reopens a settled one', () => {
    expect(nextGrievanceStatuses('open')).toEqual(['investigating', 'resolved', 'closed']);
    expect(nextGrievanceStatuses('investigating')).toEqual(['resolved', 'closed']);
    expect(nextGrievanceStatuses('resolved')).toEqual(['open']);
    expect(nextGrievanceStatuses('withdrawn')).toEqual([]);
  });

  it('names who a grievance is about', () => {
    expect(aboutText([])).toBe('nobody named');
    expect(aboutText([{ name: 'Hal' }, { name: 'Mia' }])).toBe('Hal, Mia');
  });
});
