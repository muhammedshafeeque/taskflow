import { readUploadLimits, sizeLabel, tooLargeMessage, uploadLimitProblems } from './uploadLimits';

const MB = 1024 * 1024;

describe('upload limits (AUT-254)', () => {
  it('defaults to 50 MB direct and 10 GB in all', () => {
    expect(readUploadLimits({})).toEqual({ directMaxBytes: 50 * MB, maxBytes: 10240 * MB });
    expect(tooLargeMessage(50 * MB)).toBe('Files can be up to 50 MB');
    expect(sizeLabel(10240 * MB)).toBe('10 GB');
  });

  it('reads the settings and checks them', () => {
    expect(readUploadLimits({ UPLOAD_DIRECT_MAX_MB: '20', UPLOAD_MAX_MB: '500' })).toEqual({ directMaxBytes: 20 * MB, maxBytes: 500 * MB });
    expect(uploadLimitProblems({ UPLOAD_DIRECT_MAX_MB: '20', UPLOAD_MAX_MB: '500' })).toEqual([]);
    expect(uploadLimitProblems({ UPLOAD_DIRECT_MAX_MB: '100', UPLOAD_MAX_MB: '50' })[0]).toMatch(/can't be smaller/);
    expect(uploadLimitProblems({ UPLOAD_DIRECT_MAX_MB: '0' })[0]).toMatch(/whole number/);
    expect(uploadLimitProblems({ UPLOAD_MAX_MB: '1.5GB' })[0]).toMatch(/whole number/);
  });
});
