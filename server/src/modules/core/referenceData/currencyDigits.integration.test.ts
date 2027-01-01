/** AUT-368: a currency added by hand rounds and shows with the decimal places it was given. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import './dataSets';
import { addListEntry } from './listEntries';
import { loadAddedCurrencyDigits } from './currencyDigitsCache';
import { addedCurrencyDigits, currencyDigits, formatMoney, roundMoney, setAddedCurrencyDigits } from '../../../shared/money';
import { Currency } from '../models/currency.model';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';

jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
const admin = { id: String(new mongoose.Types.ObjectId()), role: 'admin', permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.CORE.CURRENCY.MANAGE] } as never;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('rounds an added currency to 0 or 3 decimals, and keeps ISO codes as they are', async () => {
  await addListEntry('currencies', { code: 'ZZP', name: 'Zero Pound', decimalDigits: 0 }, admin);
  await addListEntry('currencies', { code: 'ZZT', name: 'Three Dinar', decimalDigits: 3 }, admin);
  expect(roundMoney(10.5, 'ZZP')).toBe(11);
  expect(formatMoney(10.5, 'ZZP')).toBe('11');
  expect(roundMoney(1.23456, 'ZZT')).toBe(1.235);
  expect(formatMoney(1.2, 'ZZT')).toBe('1.200');
  expect(addedCurrencyDigits()).toEqual({ ZZP: 0, ZZT: 3 });
  // A row for an ISO code can't change its decimal places.
  await Currency.create({ code: 'KWD', name: 'Kuwaiti Dinar', symbol: 'KD', decimalDigits: 2 });
  await loadAddedCurrencyDigits();
  expect(currencyDigits('KWD')).toBe(3);
  expect(currencyDigits('XYZ')).toBe(2);
  // Loading again after a restart picks them up from the database.
  setAddedCurrencyDigits([]);
  expect(currencyDigits('ZZP')).toBe(2);
  await loadAddedCurrencyDigits();
  expect(currencyDigits('ZZP')).toBe(0);
});
