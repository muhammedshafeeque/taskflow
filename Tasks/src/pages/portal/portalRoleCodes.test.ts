jest.mock('../../lib/api', () => ({ portalApi: {}, customerOrgsApi: {} }));
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));

import { CUSTOMER_PERMISSIONS } from './customerPermissions';
import { CUSTOMER_PERMISSIONS_LIST } from '../admin/CustomerOrgDetail';
import { userHasPermission } from '../../utils/permissions';
import { CUSTOMER_PERMISSIONS as CP } from '@shared/constants/permissions';

describe('portal role editors (AUT-301)', () => {
  const wanted = ['quotes:view', 'quotes:respond', 'requirements:view', 'requirements:approve', 'contracts:view', 'contracts:request'];

  it('both editors offer Quotations, Requirements and Agreements', () => {
    expect(CUSTOMER_PERMISSIONS.map((p) => p.value)).toEqual(expect.arrayContaining(wanted));
    expect(CUSTOMER_PERMISSIONS_LIST.map((p) => p.code)).toEqual(expect.arrayContaining(wanted));
  });

  it('the codes open the portal pages', () => {
    expect(userHasPermission(['quotes:view'], CP.QUOTE.QUOTE.LIST)).toBe(true);
    expect(userHasPermission(['requirements:approve'], CP.REQUIREMENT.REQUIREMENT.LIST)).toBe(true);
    expect(userHasPermission(['requests:create'], CP.QUOTE.QUOTE.LIST)).toBe(false);
  });
});
