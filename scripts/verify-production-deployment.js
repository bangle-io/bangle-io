import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import packageJson from '../package.json' with { type: 'json' };

async function readLiveRelease(url, timeoutMs) {
  const probe = new URL(url);
  probe.searchParams.set('deployment-check', randomUUID());
  const response = await fetch(probe, {
    headers: { 'Cache-Control': 'no-cache' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });

  const html = await response.text();
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}`);
  }
  if (!/^text\/html\b/i.test(response.headers.get('content-type') ?? '')) {
    throw new Error('The response was not HTML');
  }
  const cacheStatus = response.headers.get('cf-cache-status');
  if (
    Number(response.headers.get('age')) > 0 ||
    /^(stale|updating)$/i.test(cacheStatus ?? '')
  ) {
    throw new Error(
      `Cached HTML (Age=${response.headers.get('age')}, CF-Cache-Status=${cacheStatus})`,
    );
  }

  // Vite embeds the full release ID in the inline locale bootstrap.
  for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/gi)) {
    if (script.includes('window.__bangleApplyLocale=')) {
      const match = /\bvar version="([^"]+)";/.exec(script);
      if (match) return match[1];
    }
  }
  throw new Error('Missing locale bootstrap release ID');
}

export async function verifyProductionDeployment(
  sha,
  { timeoutSeconds = 600, intervalMs = 10_000 } = {},
) {
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('Expected a full 40-character commit SHA');
  }
  if (
    !Number.isSafeInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > 600
  ) {
    throw new Error('Timeout must be between 1 and 600 seconds');
  }
  const url = 'https://app.bangle.io/';
  const expected = `${process.env.BANGLE_RELEASE_VERSION || packageJson.version}+${sha}`;
  const deadline = performance.now() + timeoutSeconds * 1000;
  const remainingMs = () =>
    Math.max(0, Math.ceil(deadline - performance.now()));
  console.log(`Waiting up to ${timeoutSeconds}s for ${expected} at ${url}`);
  while (remainingMs() > 0) {
    try {
      const release = await readLiveRelease(
        url,
        Math.min(15_000, remainingMs()),
      );
      if (release === expected && remainingMs() > 0) {
        console.log(`Verified live production release ${release}`);
        return;
      }
      console.log(`Observed release ${release}`);
    } catch (error) {
      console.log(`Probe failed: ${error.message}`);
    }
    await delay(Math.min(intervalMs, remainingMs()));
  }
  throw new Error(`Timed out waiting for ${expected} at ${url}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [sha, seconds] = process.argv.slice(2);
  verifyProductionDeployment(sha, {
    timeoutSeconds: seconds === undefined ? undefined : Number(seconds),
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
