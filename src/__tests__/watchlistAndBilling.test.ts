import type Stripe from "stripe";
import { beforeEach, describe, expect, it } from "vitest";
import { POST as billingPortalPost } from "@/app/api/billing/portal/route";
import { GET as billingSessionGet } from "@/app/api/billing/session/route";
import {
  handleStripeWebhookEvent,
  POST as billingWebhookPost,
} from "@/app/api/billing/webhook/route";
import { GET as watchlistGet, POST as watchlistPost } from "@/app/api/watchlist/route";
import {
  buildRegressionSlackMessage,
  runAllActiveWorkspacesAudit,
  runWorkspaceWatchlistAudit,
} from "@/lib/monitor/hourlyRunner";
import {
  addWatchlistItems,
  createPilotWorkspace,
  getWorkspaceByCustomerId,
  getWorkspaceItems,
  listActiveWorkspaces,
  provisionPaidWorkspace,
  resetInMemoryWatchlistStore,
} from "@/lib/storage/watchlistStore";
import type { DnsLookupFn } from "@/lib/verifier/ssrfGuard";

const mockPublicDns: DnsLookupFn = async () => [
  { address: "93.184.216.34", family: 4 },
];

describe("Watchlist Store, Hourly Regression Runner & Billing Routes (Option 2)", () => {
  beforeEach(() => {
    resetInMemoryWatchlistStore();
  });

  it("creates a pilot workspace, masks Slack webhook URLs, and runs regression-only alerts + recovery", async () => {
    const slackDeliveries: string[] = [];
    const currentProductStatus = 200;
    let currentAvailable = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      if (url.startsWith("https://hooks.slack.com/services/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
        if (body.text) slackDeliveries.push(body.text);
        return new Response("ok", { status: 200 });
      }

      if (url.endsWith(".js")) {
        return new Response(
          JSON.stringify({
            title: "Storm Puffer",
            price: 11830,
            available: currentAvailable,
            variants: [
              { id: 1, title: "M", price: 11830, available: currentAvailable },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (currentProductStatus >= 400) {
        return new Response("Not Found", { status: currentProductStatus });
      }

      return new Response(
        `<!doctype html><html><head><title>Storm Puffer</title><meta property="og:price:currency" content="GBP" /></head><body></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } }
      );
    };

    const ws = await createPilotWorkspace({
      email: "growth@tala.example.com",
      brandName: "WE ARE TALA",
      slackWebhookUrl: "https://hooks.slack.com/services/T000/B000/SECRET1234",
    });

    await addWatchlistItems(ws.managementToken, [
      {
        adName: "Storm Puffer UK",
        adCopy: "Fan favourite returns better than ever.",
        landingPageUrl:
          "https://tala.example.com/products/storm-puffer?utm_source=meta&utm_medium=paid_social&utm_campaign=winter",
        dailyBudget: 500,
      },
    ]);

    // 1. Initial healthy run -> PASS, 0 Slack alerts
    const run1 = await runWorkspaceWatchlistAudit(ws, {
      fetchImpl: mockFetch,
      lookupFn: mockPublicDns,
    });
    expect(run1.passCount).toBe(1);
    expect(run1.regressionCount).toBe(0);
    expect(slackDeliveries).toHaveLength(0);

    // 2. Product goes OOS -> FAIL regression triggers 1 Slack alert
    currentAvailable = false;
    const run2 = await runWorkspaceWatchlistAudit(ws, {
      fetchImpl: mockFetch,
      lookupFn: mockPublicDns,
    });
    expect(run2.failCount).toBe(1);
    expect(run2.regressionCount).toBe(1);
    expect(run2.slackAlertSent).toBe(true);
    expect(slackDeliveries).toHaveLength(1);
    expect(slackDeliveries[0]).toContain("New Offer Break");

    // 3. Steady-state FAIL on next hour -> NO duplicate Slack alert
    const run3 = await runWorkspaceWatchlistAudit(ws, {
      fetchImpl: mockFetch,
      lookupFn: mockPublicDns,
    });
    expect(run3.failCount).toBe(1);
    expect(run3.regressionCount).toBe(0);
    expect(slackDeliveries).toHaveLength(1);

    // 4. Product restocks -> Recovery Slack alert sent
    currentAvailable = true;
    const run4 = await runWorkspaceWatchlistAudit(ws, {
      fetchImpl: mockFetch,
      lookupFn: mockPublicDns,
    });
    expect(run4.passCount).toBe(1);
    expect(run4.recoveryCount).toBe(1);
    expect(slackDeliveries).toHaveLength(2);
    expect(slackDeliveries[1]).toContain("Recovered");
  });

  it("applies transient 5xx damping (requires 2 consecutive hourly failures) and executionId idempotency", async () => {
    const slackDeliveries: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.startsWith("https://hooks.slack.com/services/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
        if (body.text) slackDeliveries.push(body.text);
        return new Response("ok", { status: 200 });
      }
      return new Response("Bad Gateway", { status: 502 });
    };

    const ws = await provisionPaidWorkspace({
      email: "agency@nest.example.com",
      brandName: "Nest Agency",
      plan: "agency",
      stripeCustomerId: "cus_test_123",
      stripeSubscriptionId: "sub_test_123",
      stripeCheckoutSessionId: "cs_test_123",
    });

    await addWatchlistItems(ws.managementToken, [
      {
        adName: "Hero Ad",
        adCopy: "Shop our best-selling serum for $28.",
        landingPageUrl: "https://shop.example.com/products/serum",
        dailyBudget: 400,
      },
    ]);

    // Update Slack webhook via API route
    const updateRes = await watchlistPost(
      new Request("http://localhost:3000/api/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_settings",
          token: ws.managementToken,
          slackWebhookUrl:
            "https://hooks.slack.com/services/T111/B111/SECRET9999",
        }),
      })
    );
    expect(updateRes.status).toBe(200);
    const updateJson = (await updateRes.json()) as {
      workspace: { slackWebhookMasked: string; slackWebhookUrl?: string };
    };
    expect(updateJson.workspace.slackWebhookUrl).toBeUndefined();
    expect(updateJson.workspace.slackWebhookMasked).toContain("...");

    // Run 1 (502): damped, no Slack alert yet
    const exec1 = await runAllActiveWorkspacesAudit({
      executionId: "exec-hour-1",
      fetchImpl: mockFetch,
      lookupFn: mockPublicDns,
    });
    expect(exec1.skippedDuplicate).toBe(false);
    expect(exec1.summaries[0]?.regressionCount).toBe(0);
    expect(slackDeliveries).toHaveLength(0);

    // Duplicate executionId is skipped cleanly
    const execDup = await runAllActiveWorkspacesAudit({
      executionId: "exec-hour-1",
      fetchImpl: mockFetch,
      lookupFn: mockPublicDns,
    });
    expect(execDup.skippedDuplicate).toBe(true);

    // Run 2 (second consecutive 502): triggers Slack alert
    const exec2 = await runAllActiveWorkspacesAudit({
      executionId: "exec-hour-2",
      fetchImpl: mockFetch,
      lookupFn: mockPublicDns,
    });
    expect(exec2.summaries[0]?.regressionCount).toBe(1);
    expect(slackDeliveries).toHaveLength(1);
  });

  it("handles watchlist API CSV import, GET lookup, and billing route validation cleanly", async () => {
    const createRes = await watchlistPost(
      new Request("http://localhost:3000/api/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_pilot",
          email: "team@brand.example.com",
          brandName: "Brand Co",
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { managementToken: string };

    const csvRes = await watchlistPost(
      new Request("http://localhost:3000/api/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "import_csv",
          token: created.managementToken,
          csvText: `ad_name,ad_copy,landing_page_url,daily_budget\n"Ad 1","Save 20% with SAVE20","https://brand.example.com/products/a",300`,
        }),
      })
    );
    expect(csvRes.status).toBe(200);
    const csvJson = (await csvRes.json()) as { addedCount: number };
    expect(csvJson.addedCount).toBe(1);

    const getRes = await watchlistGet(
      new Request(
        `http://localhost:3000/api/watchlist?token=${encodeURIComponent(created.managementToken)}`
      )
    );
    expect(getRes.status).toBe(200);

    const webhookRes = await billingWebhookPost(
      new Request("http://localhost:3000/api/billing/webhook", {
        method: "POST",
        body: "{}",
      })
    );
    expect([400, 503]).toContain(webhookRes.status);

    const portalRes = await billingPortalPost(
      new Request("http://localhost:3000/api/billing/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceToken: created.managementToken }),
      })
    );
    expect([404, 503]).toContain(portalRes.status);
  });

  it("auto-provisions a non-expiring agency admin workspace when OFFERPARITY_ADMIN_TOKEN matches", async () => {
    const prev = process.env.OFFERPARITY_ADMIN_TOKEN;
    process.env.OFFERPARITY_ADMIN_TOKEN = "adm_test_secret_token_1234567890";
    try {
      const denied = await watchlistGet(
        new Request("http://localhost:3000/api/watchlist?token=wrong_token_12345678")
      );
      expect(denied.status).toBe(404);

      const okRes = await watchlistGet(
        new Request(
          "http://localhost:3000/api/watchlist?token=adm_test_secret_token_1234567890"
        )
      );
      expect(okRes.status).toBe(200);
      const data = (await okRes.json()) as {
        workspace: { plan: string; maxItems: number; email: string; pilotExpiresAt: string | null };
      };
      expect(data.workspace.plan).toBe("agency");
      expect(data.workspace.maxItems).toBe(250);
      expect(data.workspace.email).toBe("offerparity@gmail.com");
      expect(data.workspace.pilotExpiresAt).toBeNull();
    } finally {
      if (prev === undefined) {
        delete process.env.OFFERPARITY_ADMIN_TOKEN;
      } else {
        process.env.OFFERPARITY_ADMIN_TOKEN = prev;
      }
    }
  });

  it("persists all 6 concurrent item statuses atomically, embeds full adCopy in Slack X-Ray links, and defers cleanly on deadlineMs", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes("/404")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        `<!doctype html><html><head><title>Serum</title><meta property="product:price:amount" content="28.00" /><meta property="product:price:currency" content="USD" /><meta property="product:availability" content="in stock" /></head><body></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } }
      );
    };

    const ws = await createPilotWorkspace({
      email: "ops@brand.example.com",
      brandName: "Brand Concurrent",
    });

    await addWatchlistItems(
      ws.managementToken,
      Array.from({ length: 6 }, (_, idx) => ({
        adName: `Ad #${idx + 1}`,
        adCopy: `Get Serum #${idx + 1} today for $28 with code SAVE20.`,
        landingPageUrl:
          idx === 2
            ? "https://shop.example.com/products/404"
            : `https://shop.example.com/products/serum-${idx + 1}`,
        dailyBudget: 350,
      }))
    );

    const summary = await runWorkspaceWatchlistAudit(ws, {
      fetchImpl: mockFetch,
      lookupFn: mockPublicDns,
      sendSlackAlerts: false,
    });
    expect(summary.checkedCount).toBe(6);
    expect(summary.failCount).toBe(1);

    const storedItems = await getWorkspaceItems(ws.id);
    expect(storedItems.every((item) => item.lastCheckedAt !== null)).toBe(true);
    expect(storedItems.filter((item) => item.lastStatus === "FAIL")).toHaveLength(1);

    // Verify Slack X-Ray link carries adCopy (not adName) and dailyBudget
    const regressionOutcomes = summary.outcomes.filter((o) => o.regressionTriggered);
    const slackMsg = buildRegressionSlackMessage(
      ws,
      regressionOutcomes,
      [],
      "https://offerparity.vercel.app"
    );
    expect(slackMsg).toContain(encodeURIComponent("Get Serum #3 today for $28 with code SAVE20."));
    expect(slackMsg).toContain("&budget=350");

    // Verify soft deadlineMs defers items cleanly
    const deferredSummary = await runWorkspaceWatchlistAudit(ws, {
      fetchImpl: mockFetch,
      lookupFn: mockPublicDns,
      sendSlackAlerts: false,
      deadlineMs: Date.now() - 10,
    });
    expect(deferredSummary.checkedCount).toBe(0);
    expect(deferredSummary.deferredCount).toBe(6);
  });

  it("handles all 4 Stripe webhook lifecycle events and GET /api/billing/session hydration", async () => {
    // 1. checkout.session.completed -> provisions Growth workspace
    await handleStripeWebhookEvent({
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_test_1",
          customer: "cus_live_test_1",
          subscription: "sub_live_test_1",
          customer_details: { email: "buyer@brand.com" },
          metadata: { plan_tier: "growth" },
        },
      },
    } as unknown as Stripe.Event);

    const provisioned = await getWorkspaceByCustomerId("cus_live_test_1");
    expect(provisioned?.plan).toBe("growth");
    expect(provisioned?.status).toBe("active");
    expect(provisioned?.maxItems).toBe(25);

    // GET /api/billing/session returns token + workspace, and 400 when missing session_id
    const missingRes = await billingSessionGet(
      new Request("http://localhost:3000/api/billing/session")
    );
    expect(missingRes.status).toBe(400);

    const sessionRes = await billingSessionGet(
      new Request("http://localhost:3000/api/billing/session?session_id=cs_live_test_1")
    );
    expect(sessionRes.status).toBe(200);
    const sessionJson = (await sessionRes.json()) as {
      ok: boolean;
      managementToken: string;
      workspace: { plan: string };
    };
    expect(sessionJson.ok).toBe(true);
    expect(sessionJson.managementToken).toBe(provisioned?.managementToken);

    // 2. customer.subscription.updated -> upgrades to Agency
    await handleStripeWebhookEvent({
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_live_test_1",
          customer: "cus_live_test_1",
          status: "active",
          metadata: { plan_tier: "agency" },
          items: { data: [] },
        },
      },
    } as unknown as Stripe.Event);
    expect((await getWorkspaceByCustomerId("cus_live_test_1"))?.plan).toBe("agency");

    // 3. invoice.payment_failed -> marks past_due
    await handleStripeWebhookEvent({
      type: "invoice.payment_failed",
      data: {
        object: {
          customer: "cus_live_test_1",
        },
      },
    } as unknown as Stripe.Event);
    expect((await getWorkspaceByCustomerId("cus_live_test_1"))?.status).toBe("past_due");

    // 4. customer.subscription.deleted -> marks canceled and removes from active cron list
    await handleStripeWebhookEvent({
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_live_test_1",
          customer: "cus_live_test_1",
        },
      },
    } as unknown as Stripe.Event);
    expect((await getWorkspaceByCustomerId("cus_live_test_1"))?.status).toBe("canceled");
    expect(await listActiveWorkspaces()).toHaveLength(0);
  });
});
