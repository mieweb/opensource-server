const { redirectUriProblem, isManagerResource, isLoopbackRedirect, scopeOrDefault, unsupportedScopeProblem } = require('../service/policy');

describe('redirectUriProblem', () => {
  test.each([
    'https://chat.example.com/cb',
    'http://127.0.0.1:33418/callback',
    'http://localhost/cb',
    'http://[::1]:8080/cb',
    'vscode://vscode.github-authentication/did-authenticate',
    'cursor://anysphere.cursor-retrieval/oauth/callback',
    'com.example.app:/oauth2redirect',
  ])('accepts %s', (uri) => {
    expect(redirectUriProblem(uri)).toBeNull();
  });

  test.each([
    'http://example.com/cb',
    'http://127.0.0.1.evil.com/cb',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'https://a.example/cb#x',
    'https://user:pw@a.example/cb',
    '/relative',
    '',
  ])('rejects %s', (uri) => {
    expect(redirectUriProblem(uri)).not.toBeNull();
  });
});

describe('isManagerResource', () => {
  const origin = 'https://m.example';
  test.each([
    ['https://m.example', true],
    ['https://m.example/mcp', true],
    ['https://M.EXAMPLE/mcp', true],
    ['https://other.example/mcp', false],
    ['https://m.example/mcp#x', false],
    ['not a url', false],
  ])('%s -> %s', (resource, expected) => {
    expect(isManagerResource(resource, origin)).toBe(expected);
  });
});

describe('isLoopbackRedirect', () => {
  test.each([
    ['http://127.0.0.1:33418/callback', true],
    ['http://localhost/cb', true],
    ['http://[::1]:8080/cb', true],
    ['https://chat.example.com/cb', false],
    ['vscode://vscode.github-authentication/did-authenticate', false],
    ['not a url', false],
  ])('%s -> %s', (uri, expected) => {
    expect(isLoopbackRedirect(uri)).toBe(expected);
  });
});

describe('scopes', () => {
  test.each([[undefined], [''], ['  ']])('no scope (%j) gets the default, full_access', (requested) => {
    expect(scopeOrDefault(requested)).toBe('full_access');
    expect(unsupportedScopeProblem(requested)).toBeNull();
  });

  test('full_access is accepted; offline_access is accepted and ignored', () => {
    expect(unsupportedScopeProblem('full_access')).toBeNull();
    expect(unsupportedScopeProblem('full_access full_access')).toBeNull();
    expect(unsupportedScopeProblem('full_access offline_access')).toBeNull();
  });

  test.each([
    ['openid'],
    ['containers:read'],
    ['full_access containers:read'],
    ['openid full_access'],
  ])('%j names a scope we do not grant: refused, never widened', (requested) => {
    expect(unsupportedScopeProblem(requested)).toMatch(/^Unsupported scope /);
  });
});
