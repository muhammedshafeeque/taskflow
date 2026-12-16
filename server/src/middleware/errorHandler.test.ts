import type { Request, Response } from 'express';
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../utils/ApiError';
import { monitorError } from '../shared/monitorClient';
import { errorHandler } from './errorHandler';

jest.mock('../shared/monitorClient', () => ({ monitorError: jest.fn() }));

const Sample = mongoose.model(
  'ErrorHandlerSample',
  new Schema({
    body: { type: String, required: true },
    status: { type: String, enum: ['draft', 'live'] },
    count: Number,
    ownerId: Schema.Types.ObjectId,
    code: { type: String, validate: { validator: (v: string) => v !== 'bad', message: 'Pick another code' } },
    address: new Schema({ city: { type: String, required: true } }),
    lines: [new Schema({ name: { type: String, required: true } })],
  })
);

function handle(err: unknown) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  errorHandler(err, { method: 'POST', path: '/x' } as Request, res as unknown as Response, jest.fn());
  return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
}

const validation = (doc: Record<string, unknown>) => handle(new Sample(doc).validateSync());

/** The error a real query gives; casting fails before the database is needed. */
async function queryError(filter: Record<string, unknown>) {
  return Sample.findOne(filter).then(
    () => { throw new Error('expected the query to fail'); },
    (e: unknown) => e
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('errorHandler', () => {
  it.each([
    ['a missing field', {}, 'body: is required'],
    ['a value outside the enum', { body: 'x', status: 'nope' }, 'status: must be one of draft, live'],
    ['a value of the wrong type', { body: 'x', count: 'many' }, 'count: must be a valid number'],
    ['a malformed reference', { body: 'x', ownerId: 'undefined' }, 'ownerId: is not a valid id'],
    ['a custom validator', { body: 'x', code: 'bad' }, 'code: Pick another code'],
    ['a subdocument field, once', { body: 'x', address: {} }, 'address.city: is required'],
    ['a list item field', { body: 'x', lines: [{}] }, 'lines.0.name: is required'],
    ['several fields', { status: 'nope' }, 'body: is required; status: must be one of draft, live'],
  ])('answers 400 for %s', (_name, doc, message) => {
    const { status, body } = validation(doc);
    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.message.split('; ').sort()).toEqual(message.split('; ').sort());
    expect(monitorError).not.toHaveBeenCalled();
  });

  it('answers 404 when the id looked up is malformed', async () => {
    const { status, body } = handle(await queryError({ _id: 'undefined' }));
    expect(status).toBe(404);
    expect(body).toEqual({ success: false, message: 'Not found: the id is not valid' });
    expect(monitorError).not.toHaveBeenCalled();
  });

  it('answers 400 when another filter value is malformed', async () => {
    const { status, body } = handle(await queryError({ ownerId: 'undefined' }));
    expect(status).toBe(400);
    expect(body.message).toBe('ownerId: is not a valid id');
    expect(monitorError).not.toHaveBeenCalled();
  });

  it('answers 400 when an id cannot be parsed', () => {
    let err: unknown;
    try {
      new mongoose.Types.ObjectId('undefined');
    } catch (e) {
      err = e;
    }
    expect(handle(err)).toEqual({ status: 400, body: { success: false, message: 'The id is not valid' } });
    expect(monitorError).not.toHaveBeenCalled();
  });

  it('keeps ApiError status and details', () => {
    expect(handle(new ApiError(409, 'Taken', { id: 1 }))).toEqual({
      status: 409,
      body: { success: false, message: 'Taken', data: { id: 1 } },
    });
  });

  it('still reports real crashes and hides their message', () => {
    const err = new Error('secret');
    expect(handle(err)).toEqual({ status: 500, body: { success: false, message: 'Internal server error' } });
    expect(monitorError).toHaveBeenCalledWith(err);
  });
});
