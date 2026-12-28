import { setUploadLimits, tooLargeMessage, uploadLimits, uploadRoute } from './uploadLimits';

const MB = 1024 * 1024;

describe('upload limits from the server (AUT-254)', () => {
  it('chooses direct, chunked or refused around both limits', () => {
    setUploadLimits({ directMaxBytes: 20 * MB, maxBytes: 100 * MB });
    expect(uploadRoute(20 * MB)).toBe('direct');
    expect(uploadRoute(20 * MB + 1)).toBe('chunked');
    expect(uploadRoute(100 * MB)).toBe('chunked');
    expect(uploadRoute(100 * MB + 1)).toBe('too_large');
    expect(tooLargeMessage()).toBe('Files can be up to 100 MB');
  });

  it('ignores values that make no sense', () => {
    setUploadLimits({ directMaxBytes: 20 * MB, maxBytes: 100 * MB });
    setUploadLimits({ directMaxBytes: 200 * MB, maxBytes: 100 * MB });
    setUploadLimits({ directMaxBytes: 'x', maxBytes: null });
    expect(uploadLimits()).toEqual({ directMaxBytes: 20 * MB, maxBytes: 100 * MB });
  });
});
