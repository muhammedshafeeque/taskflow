import { titleFits } from './jobTitles';

describe('job title suggestions (AUT-265)', () => {
  it('fits when each typed word starts a word of the title, in order', () => {
    expect(titleFits('Software Engineer', 'soft eng')).toBe(true);
    expect(titleFits('Senior Software Engineer', 'soft eng')).toBe(true);
    expect(titleFits('Software Engineer', 'eng soft')).toBe(false);
    expect(titleFits('Software Engineer', 'ware')).toBe(false);
    expect(titleFits('UI/UX Designer', 'ux des')).toBe(true);
    expect(titleFits('Software Engineer', '')).toBe(false);
  });
});
