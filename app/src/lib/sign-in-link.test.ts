import { describe, expect, it } from 'vitest';
import { signInLinkToken, signInLinkUrl } from './sign-in-link';

describe('sign-in links', () => {
  it('carry the token in the fragment, and read it back', () => {
    const token = 'a+b/c=_-';
    const url = new URL(signInLinkUrl('http://nas.local:3005', token));
    expect(url).toMatchObject({ origin: 'http://nas.local:3005', pathname: '/auth/link', search: '' });
    expect(signInLinkToken(url.hash)).toBe(token);
  });

  it('have no token without one', () => {
    expect(['', '#', '#token=', '#other=1'].map(signInLinkToken)).toEqual([null, null, null, null]);
  });
});
