import { describe, expect, it } from 'vitest';
import { extractOtpCode } from './otpCode.js';

describe('extractOtpCode', () => {
  it('extracts a 6-digit code from the subject line even before AI enrichment', () => {
    expect(
      extractOtpCode({
        subject: '482910 is your GitHub verification code',
        snippet: 'Enter this code to finish signing in.',
        expiryType: null,
      }),
    ).toEqual({ matched: true, code: '482910' });
  });

  it('extracts a code deep in body_text past the 100-char snippet limit', () => {
    const preamble =
      'Hello Allister, we received a sign-in request for your account from London. '.repeat(3);
    expect(
      extractOtpCode({
        subject: 'Sign-in verification',
        snippet: preamble.slice(0, 100),
        bodyText: `${preamble}\nYour verification code is:\n\n739 204\n\nThis code expires in 10 minutes.`,
        expiryType: null,
      }),
    ).toEqual({ matched: true, code: '739 204' });
  });

  it('extracts Google-style prefixed codes and hyphenated codes', () => {
    expect(
      extractOtpCode({
        subject: 'Your Google verification code',
        bodyText: 'G-519204 is your Google verification code.',
        expiryType: 'code',
      }),
    ).toEqual({ matched: true, code: 'G-519204' });

    expect(
      extractOtpCode({
        subject: 'Your Stripe login code: 441-829',
        bodyText: 'Use 441-829 to sign in.',
        expiryType: null,
      }),
    ).toEqual({ matched: true, code: '441-829' });
  });

  it('extracts an isolated code on its own line in body text', () => {
    expect(
      extractOtpCode({
        subject: 'Confirm your sign-in',
        bodyText:
          'Use the one-time code below to continue:\n\n904182\n\nIf this was not you, ignore this email.',
        expiryType: null,
      }),
    ).toEqual({ matched: true, code: '904182' });
  });

  it('ignores numbers inside URLs and calendar years', () => {
    expect(
      extractOtpCode({
        subject: 'Verify your login (December 2026)',
        bodyText:
          'Visit https://example.com/verify/987654321 to confirm.\nYour verification code is 615308.',
        expiryType: null,
      }),
    ).toEqual({ matched: true, code: '615308' });
  });

  it('does not match promotional discount codes', () => {
    expect(
      extractOtpCode({
        subject: 'Use your promo code 252525 at checkout',
        bodyText: 'Enter discount code 252525 to save 20% today.',
        expiryType: 'promotion',
      }),
    ).toEqual({ matched: false, code: null });
  });

  it('surfaces AI-classified code emails even when they only contain a sign-in link', () => {
    expect(
      extractOtpCode({
        subject: 'Sign in to Linear',
        bodyText: 'Click the link below to sign in: https://linear.app/magic/abcdef123456',
        expiryType: 'code',
      }),
    ).toEqual({ matched: true, code: null });
  });

  it('does not match ordinary emails without an OTP signal', () => {
    expect(
      extractOtpCode({
        subject: 'Invoice #482910 from Acme',
        bodyText: 'Thanks for your order. Total due: $450.',
        expiryType: null,
      }),
    ).toEqual({ matched: false, code: null });
  });
});
