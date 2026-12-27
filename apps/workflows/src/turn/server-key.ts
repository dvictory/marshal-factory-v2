const ASK_TIMEOUT_MS = 5_000;

export interface ServerKeyDeps {
  /** The model proxy's URL as this process reaches it. */
  proxyUrl: string;
  fetch?: typeof fetch;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

/**
 * Whether the dashboard holds a server key. The worker never holds the key itself, so it asks the model proxy, which
 * answers 403 without one. Any other answer counts as a yes: the dashboard may only be restarting, and the proxy
 * refuses the turn's first call if there really is no key.
 */
export async function serverKeySet({ proxyUrl, fetch: ask = fetch, log }: ServerKeyDeps): Promise<boolean> {
  try {
    const { status } = await ask(`${proxyUrl.replace(/\/$/, "")}/api/hello`, { method: "HEAD", signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
    if (status === 403) return false;
    if (status !== 200) log("the model proxy did not say whether it has a server key", { status });
  } catch (error) {
    log("the model proxy did not say whether it has a server key", { error: String(error) });
  }
  return true;
}
