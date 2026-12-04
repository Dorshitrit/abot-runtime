const busyRetryMs = 30_000;
let timer: NodeJS.Timeout | undefined;
let running = false;
let wanted = false;
let requestedAgain = false;

function queue(delay: number) {
  clearTimeout(timer);
  timer = setTimeout(() => { void attempt(); }, delay);
  timer.unref();
}

async function attempt() {
  timer = undefined;
  running = true;
  let busy = false;
  try {
    const {runAutomaticSandboxMaintenance} = await import("./readiness.js");
    if (wanted) busy = (await runAutomaticSandboxMaintenance())?.busy === true;
  } catch { /* Only explicitly reported contention is safe to retry in the background. */ }
  finally {
    running = false;
    if (wanted && (requestedAgain || busy)) queue(requestedAgain ? 0 : busyRetryMs);
    requestedAgain = false;
  }
}

/** The host rechecks installation, machine consent and the current package on every attempt. */
export function scheduleSandboxAutoUpdate(): void {
  wanted = true;
  if (running) requestedAgain = true;
  else queue(0);
}

/** Leave shared maintenance alone. Process shutdown cancels only queued checks. */
export function cancelScheduledSandboxAutoUpdate(): void {
  wanted = requestedAgain = false;
  clearTimeout(timer);
  timer = undefined;
}
