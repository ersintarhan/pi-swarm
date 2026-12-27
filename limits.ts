import timers from "node:timers/promises";
import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";

// Limits that last hours. Pi refuses to retry these but doesn't export the distinction.
const quota = /quota|usage.?limit|allowance|limit (?:has been |was )?reached|out of budget|billing|available balance|insufficient|"code"\s*:\s*"?1308(?!\d)|not available on .* plan/i;
// The provider doesn't accept this model from Pi, however often it is asked.
const refused = /client_attestation_denied/i;
const throttled = /(?<![a-z0-9])(?:429|529)(?![a-z0-9])|rate.?limit|too many requests|overloaded|throttl|busy|at capacity|high demand|ResourceExhausted/i;

export type LimitKind = "quota" | "busy" | "refused";

/** "quota" needs another model or a long wait, "refused" another model, "busy" passes by itself. Undefined: the request itself is at fault. */
export function limitKind(errorMessage: string): LimitKind | undefined {
  if (refused.test(errorMessage)) return "refused";
  if (isRetryableAssistantError({ stopReason: "error", errorMessage } as AssistantMessage)) return "busy";
  return quota.test(errorMessage) ? "quota" : undefined;
}

export const isThrottled = (errorMessage: string) => throttled.test(errorMessage);

/** What the team has learned about its providers, so workers don't each run into the same limit. */
export class Limits {
  private pauses = new Map<string, { until: number; next: number; spacing: number }>();
  private spent = new Map<string, { until: number; kind: LimitKind }>();

  /** Pauses every worker on this provider. */
  hold(provider: string, ms: number) {
    const until = Math.max(this.pauses.get(provider)?.until ?? 0, Date.now() + ms);
    this.pauses.set(provider, { until, next: until, spacing: Math.min(1000, ms / 2) });
  }

  /** Waits for the provider's pause and for `since`, then lets waiting workers go one after another. */
  async wait(provider: string, since: number, signal: AbortSignal | undefined, onWait: (ms: number) => void) {
    let slot = since;
    for (;;) {
      const pause = this.pauses.get(provider);
      if (pause && Date.now() < pause.until && slot < pause.until) {
        slot = pause.next;
        pause.next += pause.spacing;
      }
      const ms = slot - Date.now();
      if (ms <= 0) return;
      onWait(ms);
      await timers.setTimeout(ms, undefined, { signal });
    }
  }

  exhaust(model: string, kind: LimitKind) {
    const until = Date.now() + (kind === "busy" ? 5 : 30) * 60_000;
    // Another worker may still report the model as busy after its quota ran out. That must not bring it back sooner.
    if (until > (this.spent.get(model)?.until ?? 0)) this.spent.set(model, { until, kind });
  }

  /** Why the model is skipped for now, if it is. */
  exhausted(model: string) {
    const spent = this.spent.get(model);
    return spent && spent.until > Date.now() ? spent.kind : undefined;
  }

  isExhausted(model: string) {
    return !!this.exhausted(model);
  }
}
