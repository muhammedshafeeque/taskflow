/** AUT-363: the address parts saved beside a customer's or vendor's address. */
import { addressParts } from './addressFields';

it('cleans what was sent, clears what was emptied, and leaves out what was not sent', () => {
  expect(addressParts({ billingPostalCode: ' 679328 ', billingCity: 'Perinthalmanna', billingState: 'Kerala', billingCountry: 'in' })).toEqual({ billingPostalCode: '679328', billingCity: 'Perinthalmanna', billingState: 'Kerala', billingCountry: 'IN' });
  expect(addressParts({ billingCity: '', name: 'x' })).toEqual({ billingCity: null });
  expect(() => addressParts({ billingCountry: 'India' })).toThrow(/two-letter code/);
});
