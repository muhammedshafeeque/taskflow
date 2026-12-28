import { canMove, methodNeedsBuyer, methodSkipsWipe, needsWipeCertificate, stockTakeResult, tagFromScan } from './lifecycleMath';

// AUT-211: the rules of the device lifecycle.
describe('device lifecycle rules', () => {
  it('asks for a wipe certificate only for devices that hold data, and not for lost or stolen ones', () => {
    // Whether a category holds data is the category's own property in the workspace's list (AUT-246).
    expect(needsWipeCertificate(true, 'sold')).toBe(true);
    expect(needsWipeCertificate(true, 'lost')).toBe(false);
    expect(needsWipeCertificate(false, 'scrapped')).toBe(false);
    expect(methodSkipsWipe('stolen')).toBe(true);
    expect(methodSkipsWipe('sold')).toBe(false);
    expect(methodNeedsBuyer('sold')).toBe(true);
    expect(methodNeedsBuyer('scrapped')).toBe(false);
  });

  it('moves a request only from the right status', () => {
    expect(canMove('fulfil', 'approved')).toBe(true);
    expect(canMove('fulfil', 'ordering')).toBe(true);
    expect(canMove('fulfil', 'pending_approval')).toBe(false);
    expect(canMove('order', 'ordering')).toBe(false);
    expect(canMove('cancel', 'fulfilled')).toBe(false);
    expect(canMove('cancel', 'pending_approval')).toBe(true);
  });

  it('splits a stock-take into found, missing and unexpected, each once', () => {
    expect(stockTakeResult(['a', 'b', 'c'], ['a', 'a', 'x'])).toEqual({ found: ['a'], missing: ['b', 'c'], unexpected: ['x'] });
    expect(stockTakeResult([], [])).toEqual({ found: [], missing: [], unexpected: [] });
  });

  it('reads the tag from a label link or the tag typed in', () => {
    expect(tagFromScan('LAP-0001')).toBe('LAP-0001');
    expect(tagFromScan('  LAP-0001 ')).toBe('LAP-0001');
    expect(tagFromScan('https://app.example.com/assets/tag/LAP-0001?x=1')).toBe('LAP-0001');
    expect(tagFromScan('https://app.example.com/assets/tag/AST%2F12')).toBe('AST/12');
    expect(tagFromScan(undefined)).toBe('');
  });
});
