const HEALTH_REQUEST_TIMEOUT_MS = 5000;

export async function health(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS), redirect: 'manual' });
    const healthy = response.status >= 200 && response.status <= 299;
    return healthy;
  } catch {
    return false;
  }
}
