import { getTranslationBootstrapScript } from '@bangle.io/translations';
import { afterEach, expect, test, vi } from 'vitest';
import packageJson from '../package.json';
import { verifyProductionDeployment } from './verify-production-deployment.js';

const sha = 'a'.repeat(40);
const release = `${packageJson.version}+${sha}`;

function page(version, headers = {}) {
  const script = getTranslationBootstrapScript({ supported: ['en'], version });
  return new Response(`<html><script>${script}</script></html>`, {
    headers: { 'content-type': 'text/html', ...headers },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('waits for a fresh homepage containing the exact build release', async () => {
  vi.stubEnv('BANGLE_RELEASE_VERSION', '');
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('Connection reset'))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(page(release, { age: '25' }))
    .mockResolvedValueOnce(page(release, { 'cf-cache-status': 'STALE' }))
    .mockResolvedValueOnce(page(release, { 'content-type': 'text/plain' }))
    .mockResolvedValueOnce(
      new Response(`<p>${release}</p>`, {
        headers: { 'content-type': 'text/html' },
      }),
    )
    .mockResolvedValueOnce(page(release.slice(0, -1) + 'b'))
    .mockResolvedValueOnce(page(release.slice(0, -33)))
    .mockResolvedValueOnce(page(release));
  vi.stubGlobal('fetch', fetch);

  await verifyProductionDeployment(sha, { timeoutSeconds: 2, intervalMs: 1 });

  expect(fetch).toHaveBeenCalledTimes(9);
  const probes = fetch.mock.calls.map(([url, options]) => {
    expect(url.origin + url.pathname).toBe('https://app.bangle.io/');
    expect(options.headers['Cache-Control']).toBe('no-cache');
    return url.searchParams.get('deployment-check');
  });
  expect(probes).not.toContain(null);
  expect(new Set(probes).size).toBe(probes.length);
});

test('bounds a stalled request by the overall deadline', async () => {
  vi.stubGlobal(
    'fetch',
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  await expect(
    verifyProductionDeployment(sha, { timeoutSeconds: 1 }),
  ).rejects.toThrow('Timed out');
});

test('rejects an abbreviated target before probing production', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(verifyProductionDeployment(sha.slice(0, 7))).rejects.toThrow(
    'full 40-character',
  );
  expect(fetch).not.toHaveBeenCalled();
});
