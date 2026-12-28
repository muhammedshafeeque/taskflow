import { addressProblems } from './env';

const prod = { nodeEnv: 'production', appUrl: 'https://work.example.com', apiPublicUrl: 'https://work.example.com', isSmtpEnabled: false, mailFromSet: false };

describe('server addresses (AUT-248)', () => {
  it('lets development and tests run on localhost', () => {
    expect(addressProblems({ ...prod, nodeEnv: 'development', appUrl: 'http://localhost:5173', apiPublicUrl: 'http://localhost:5000' })).toEqual([]);
    expect(addressProblems({ ...prod, nodeEnv: 'test', appUrl: '' })).toEqual([]);
  });

  it('stops a production start without a public APP_URL, saying what to set', () => {
    expect(addressProblems(prod)).toEqual([]);
    expect(addressProblems({ ...prod, appUrl: '' })[0]).toMatch(/APP_URL is not set/);
    expect(addressProblems({ ...prod, appUrl: 'http://localhost:5173' })[0]).toMatch(/local address/);
    expect(addressProblems({ ...prod, apiPublicUrl: 'http://127.0.0.1:5000' })[0]).toMatch(/API_PUBLIC_URL/);
    expect(addressProblems({ ...prod, isSmtpEnabled: true })[0]).toMatch(/MAIL_FROM/);
    expect(addressProblems({ ...prod, isSmtpEnabled: true, mailFromSet: true })).toEqual([]);
  });
});
