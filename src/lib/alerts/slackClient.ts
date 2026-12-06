import { SLACK_WEBHOOK_PREFIX } from "@/lib/schemas";

const DEFAULT_SLACK_TIMEOUT_MS = 5000;

export interface SlackWebhookResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

/**
 * Post a plain-text/mrkdwn alert to a validated Slack Incoming Webhook URL
 * with a strict 5s timeout and redirect: "error" guard.
 */
export async function sendSlackWebhook(
  webhookUrl: string,
  text: string,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    contextLabel?: string;
  }
): Promise<SlackWebhookResult> {
  const trimmed = webhookUrl.trim();
  if (!trimmed.startsWith(SLACK_WEBHOOK_PREFIX)) {
    return {
      ok: false,
      status: null,
      error: `Slack webhook URL must start with ${SLACK_WEBHOOK_PREFIX}`,
    };
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SLACK_TIMEOUT_MS;
  const label = options?.contextLabel ?? "Slack";
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(trimmed, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      redirect: "error",
      signal: controller.signal,
    });

    if (!res.ok) {
      console.warn(`[OfferParity] ${label} webhook returned HTTP ${res.status}`);
      return {
        ok: false,
        status: res.status,
        error: `Slack webhook rejected payload with HTTP ${res.status}`,
      };
    }

    return { ok: true, status: res.status, error: null };
  } catch (err) {
    const reason =
      err instanceof Error ? err.message : "Failed to reach hooks.slack.com";
    console.warn(`[OfferParity] ${label} webhook delivery failed:`, reason);
    return {
      ok: false,
      status: null,
      error: "Failed to deliver alert to Slack Incoming Webhook",
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}
