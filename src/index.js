import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { facilitator } from "@payai/facilitator";

// Mollik Crypto Prices API — second paid API, same proven pattern as
// the Daily Quote API (v1.1.4). Payments go straight to Mollik's
// MetaMask wallet on Base. Buyers pay INTO this address; running the
// API costs nothing. The PayAI public facilitator needs no API key
// and no credits — exactly like the quote API.
const PAY_TO = "0x85bc619349f7e8603eaf94c886556470f2c95024";
const PRICE = "$0.001"; // USDC on Base, per call

// The exact accepts entry the server offers. The injected `accepted`
// (see repair middleware below) must deep-equal this, so it is
// defined once here and reused by the payment middleware config.
const ACCEPTS_ENTRY = {
  scheme: "exact",
  network: "eip155:8453",
  amount: "1000",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payTo: PAY_TO,
  maxTimeoutSeconds: 60,
  extra: { name: "USD Coin", version: "2" },
};

// Authenticated facilitator: @payai/facilitator reads
// PAYAI_API_KEY_ID / PAYAI_API_KEY_SECRET from the environment and
// signs requests, drawing on the account's free credits. Without
// this, settlement stops once the anonymous per-wallet free
// allowance runs out.
const facilitatorClient = new HTTPFacilitatorClient(facilitator);
const resourceServer = new x402ResourceServer(facilitatorClient).register(
  "eip155:8453",
  new ExactEvmScheme(),
);

const app = new Hono();

// Log every request: method, path, whether a payment header was sent,
// and the response status (same diagnostics as the quote API).
app.use("*", async (c, next) => {
  const h = c.req.header("x-payment");
  console.log(
    `[http] ${c.req.method} ${c.req.path} x-payment=${h ? "yes len=" + h.length : "no"}`,
  );
  await next();
  console.log(`[http] ${c.req.method} ${c.req.path} -> ${c.res.status}`);
});

// Repair incoming payments before the payment middleware sees them
// (the v1.1.2/v1.1.3 fix from the quote API): the vapi CLI sends
// X-PAYMENT as raw JSON without an `accepted` field, while this
// server reads PAYMENT-SIGNATURE (base64) and requires `accepted` to
// deep-equal its own accepts entry. Parse, inject, re-encode into
// both headers. The facilitator still verifies the real payment
// (amount, payTo, signature, balance, nonce) — only the transport
// mismatch is repaired.
app.use("/price", async (c, next) => {
  const h = c.req.header("x-payment");
  const hasSig = !!c.req.header("payment-signature");
  if (h) {
    console.log(`[pay] headers: x-payment=yes payment-signature=${hasSig ? "yes" : "no"}`);
    let payload = null;
    try {
      payload = JSON.parse(h);
    } catch {
      try {
        payload = JSON.parse(Buffer.from(h, "base64").toString("utf8"));
      } catch {
        console.log("[pay] could not parse x-payment header (not JSON, not base64 JSON)");
      }
    }
    if (payload) {
      console.log(
        `[pay] x402Version=${payload.x402Version} scheme=${payload.scheme} network=${payload.network} accepted=${payload.accepted ? "yes" : "MISSING -> injecting"}`,
      );
      if (!payload.accepted) {
        payload.accepted = ACCEPTS_ENTRY;
      }
      const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
      c.req.raw.headers.set("x-payment", encoded);
      c.req.raw.headers.set("payment-signature", encoded);
    }
  }
  await next();
});

// Paid endpoint: $0.001 USDC on Base (x402 v2, exact scheme).
// Unpaid requests get HTTP 402 with the payment details — that is the
// x402 protocol, not an error. Description is plain ASCII on purpose:
// the vapi CLI crashes on non-Latin1 characters in the 402 text.
app.use(
  paymentMiddleware(
    {
      "GET /price": {
        accepts: [
          {
            scheme: "exact",
            price: PRICE,
            network: "eip155:8453",
            payTo: PAY_TO,
            maxTimeoutSeconds: 60,
          },
        ],
        description: "BTC ETH SOL spot prices in USD. $0.001 USDC per call on Base.",
      },
    },
    resourceServer,
  ),
);

// Free: service info (lets vAPI and humans see what this is).
app.get("/", (c) =>
  c.json({
    name: "Mollik Crypto Prices API",
    paid_endpoint: "GET /price - $0.001 USDC on Base (x402 v2)",
    payTo: PAY_TO,
    docs: "/llms.txt",
    health: "/health",
  }),
);

// Free: health check — always 200 so uptime monitors stay green.
app.get("/health", (c) => c.json({ ok: true, time: new Date().toISOString() }));

// Free: agent-readable docs, served as plain text.
app.get("/llms.txt", (c) => {
  const text = [
    "# Mollik Crypto Prices API",
    "",
    "BTC, ETH and SOL spot prices in USD. Paid endpoint, no API key, no account.",
    "",
    "## Paid endpoint",
    "- GET /price - price $0.001 USDC on Base, paid in x402 v2 (HTTP 402 first).",
    "- Pay to: 0x85bc619349f7e8603eaf94c886556470f2c95024",
    "- Response: { BTC, ETH, SOL, currency, time }",
    "",
    "## Free endpoints",
    "- GET / - service info (JSON)",
    "- GET /health - { ok: true }",
  ].join("\n");
  return c.text(text, 200, { "Content-Type": "text/plain; charset=utf-8" });
});

// Spot prices from Binance's free public API (no key needed).
// Cached for 30 seconds; if Binance is unreachable, the last good
// prices are served instead of an error, so a paid call never
// returns empty-handed.
let cache = { at: 0, data: null };
async function getPrices() {
  if (cache.data && Date.now() - cache.at < 30_000) return cache.data;
  const url =
    'https://api.binance.com/api/v3/ticker/price?symbols=["BTCUSDT","ETHUSDT","SOLUSDT"]';
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error("Binance HTTP " + res.status);
  const rows = await res.json();
  const bySymbol = Object.fromEntries(rows.map((r) => [r.symbol, Number(r.price)]));
  const data = {
    BTC: bySymbol.BTCUSDT,
    ETH: bySymbol.ETHUSDT,
    SOL: bySymbol.SOLUSDT,
    currency: "USD",
    time: new Date().toISOString(),
  };
  cache = { at: Date.now(), data };
  return data;
}

// Paid: only runs after the $0.001 payment is verified and settled.
app.get("/price", async (c) => {
  try {
    return c.json(await getPrices());
  } catch (err) {
    console.log("[price] upstream error: " + (err?.message || err));
    if (cache.data) return c.json(cache.data);
    return c.json({ error: "price source unavailable, try again shortly" }, 502);
  }
});

const port = Number(process.env.PORT || 3000);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Mollik Crypto Prices API listening on http://localhost:${info.port}`);
  console.log(`Paid endpoint: GET /price - ${PRICE} USDC on Base (x402 v2), payTo ${PAY_TO}`);
});
