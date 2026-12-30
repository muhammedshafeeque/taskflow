import { grantCodes, grantFilter, permissionsHref } from './grantPermission';

describe('grant permission links (AUT-281)', () => {
  it('keeps only permission codes from the grant value', () => {
    expect(grantCodes('taskflow.guard.finance, taskflow.guard.access,taskflow.guard.finance')).toEqual(['taskflow.guard.finance', 'taskflow.guard.access']);
    expect(grantCodes('<b>x</b>,javascript:alert(1),guard')).toEqual([]);
    expect(grantCodes(null)).toEqual([]);
  });

  it('filters to the one code, or to what several codes share', () => {
    expect(grantFilter(['taskflow.guard.finance'])).toBe('taskflow.guard.finance');
    expect(grantFilter(['taskflow.guard.finance', 'taskflow.guard.access'])).toBe('taskflow.guard.');
    expect(grantFilter(['taskflow.guard.finance', 'auth.user.update'])).toBe('');
    expect(grantFilter([])).toBe('');
  });

  it('links to a person’s permissions page with the filter', () => {
    expect(permissionsHref('u1', [])).toBe('/users/u1/permissions');
    expect(permissionsHref('u1', ['taskflow.guard.finance', 'taskflow.guard.access'])).toBe('/users/u1/permissions?filter=taskflow.guard.');
  });
});
