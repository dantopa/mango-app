import { beforeEach, describe, expect, it, vi } from "vitest";

import { calculateUsd, extractReference, resetRateCache, resolveTxRate } from "./fx";
import { applyTemplate, type ParserTemplate } from "./parsers/llm-fallback";
import type { PushPayload } from "./types";

/**
 * Nexo "Paid X CUR (€Y|$Y) at M" notifications, through the two learned templates
 * exactly as stored in push_parser_templates. They pinned the currency (USD and
 * COP) instead of using the (?<currency>) group: "Paid 458.48 UYU (€10.34)" was
 * stored as USD 458.48, and "Paid 450.00 UYU ($11.03)" as COP 450 = USD 0.13.
 */

// Rates as the API would answer; only UYU, DOP and EUR are ever asked for here.
const RATES: Record<string, number> = { UYU: 0.024488, DOP: 0.016564, EUR: 1.08 };
const fetchRate = vi.fn();
vi.stubGlobal("fetch", fetchRate);

function answerRates(rates: Record<string, number>) {
  fetchRate.mockImplementation(async (url: string) => {
    const code = decodeURIComponent(String(url).split("/").pop()!.split("?")[0]);
    if (!(code in rates)) return { ok: false, json: async () => ({}) };
    return { ok: true, json: async () => ({ result: "success", rates: { USD: rates[code] } }) };
  });
}

const tail = "at (?<merchant>.+?)\\. Crypto cashback: [0-9]+\\.[0-9]+ NEXO\\.$";
const EURO_TEMPLATE: ParserTemplate = {
  id: "84d1641a-e8c6-4c37-b34d-40ebb067e6a4",
  text_pattern: `^Paid (?<amount>[0-9]+\\.[0-9]{2}) (?<currency>[A-Z]{3}) \\(€[0-9]+\\.[0-9]{2}\\) ${tail}`,
  title_pattern: null,
  amount_group: null,
  merchant_group: null,
  currency: "USD",
  account_name: "Nexo Card",
  outcome: "expense",
  hit_count: 8,
};
const DOLLAR_TEMPLATE: ParserTemplate = {
  ...EURO_TEMPLATE,
  id: "d9bb551d-70f3-44e3-a62e-f0a7b866b9f2",
  text_pattern: `^Paid (?<amount>[0-9]+\\.[0-9]{2}) (?<currency>[A-Z]{3}) \\(\\$[0-9]+\\.[0-9]{2}\\) ${tail}`,
  currency: "COP",
  hit_count: 5,
};

const nexo = (text: string): PushPayload => ({
  packageName: "com.nexowallet",
  title: "Nexo Card",
  text: `${text} Crypto cashback: 0.04420271 NEXO.`,
  timestamp: Date.UTC(2026, 11, 4, 18),
});

/** Template → currency, amount and USD, as the pipeline freezes them. */
async function ingest(template: ParserTemplate, text: string) {
  const result = applyTemplate(template, nexo(text));
  if (result.kind !== "transaction") throw new Error(`expected a transaction, got ${result.kind}`);
  const fx = await resolveTxRate({ ...result.tx, native_currency: result.tx.native_currency! });
  if (!fx.ok) throw new Error("no rate");
  return {
    currency: result.tx.native_currency,
    amount: result.tx.amount_native,
    usd: calculateUsd(result.tx.amount_native, fx.rate),
    rate: fx.rate,
  };
}

describe("Nexo foreign-currency notifications", () => {
  beforeEach(() => {
    resetRateCache();
    fetchRate.mockReset();
    answerRates(RATES);
  });

  it("PedidosYa Ébano: UYU, not USD 458.48", async () => {
    const tx = await ingest(EURO_TEMPLATE, "Paid 458.48 UYU (€10.34) at DLO*PedidosYa Ebano.");
    expect(tx).toMatchObject({ currency: "UYU", amount: 458.48 });
    expect(tx.usd).toBeCloseTo(11.2273, 3); // the value corrected by hand
  });

  it("PedidosYa Envío: UYU", async () => {
    const tx = await ingest(EURO_TEMPLATE, "Paid 87.54 UYU (€1.97) at DLO*PedidosYa Envio.");
    expect(tx).toMatchObject({ currency: "UYU", amount: 87.54 });
    expect(tx.usd).toBeCloseTo(2.1437, 3);
  });

  it("La Terraza del Gordo: DOP, about USD 6.88", async () => {
    const tx = await ingest(EURO_TEMPLATE, "Paid 415.36 DOP (€6.29) at LA TERRAZA DEL GORDO.");
    expect(tx.currency).toBe("DOP");
    expect(tx.usd).toBeCloseTo(6.88, 2);
  });

  it("McDonald's: UYU 97.54 ≈ USD 2.39, so it can pair with Google Wallet's '97,54 UYU'", async () => {
    const tx = await ingest(EURO_TEMPLATE, "Paid 97.54 UYU (€2.21) at MC DONALD S.");
    expect(tx).toMatchObject({ currency: "UYU", amount: 97.54 });
    expect(tx.usd).toBeCloseTo(97.54 * RATES.UYU, 4);
  });

  it("Cellfix: '$' is USD, so amount_usd is the $11.03 itself, without asking for a rate", async () => {
    const tx = await ingest(DOLLAR_TEMPLATE, "Paid 450.00 UYU ($11.03) at CELLFIX MVD S*HANDY*0M.");
    expect(tx).toMatchObject({ currency: "UYU", amount: 450 });
    expect(tx.usd).toBe(11.03);
    expect(fetchRate).not.toHaveBeenCalled();
  });

  it("a COP charge on the '$' template keeps working: COP 15000 = USD 4.71", async () => {
    const tx = await ingest(DOLLAR_TEMPLATE, "Paid 15000.00 COP ($4.71) at GOOGLE *CLOUD GNC5JN.");
    expect(tx).toMatchObject({ currency: "COP", amount: 15000 });
    expect(tx.usd).toBe(4.71);
  });

  it("a USD charge with a euro reference stays USD 14", async () => {
    const tx = await ingest(EURO_TEMPLATE, "Paid 14.00 USD (€12.58) at GRANOLA INC.");
    expect(tx).toMatchObject({ currency: "USD", amount: 14, usd: 14, rate: 1 });
    expect(fetchRate).not.toHaveBeenCalled();
  });

  it("falls back to the euro reference through EUR→USD when the currency has no rate", async () => {
    answerRates({ EUR: 1.08 }); // no UYU
    const tx = await ingest(EURO_TEMPLATE, "Paid 458.48 UYU (€10.34) at DLO*PedidosYa Ebano.");
    expect(tx.currency).toBe("UYU");
    expect(tx.usd).toBeCloseTo(10.34 * 1.08, 3);
  });
});

describe("a captured currency the ingest does not know", () => {
  it("is not registered under the template's fixed currency", () => {
    const result = applyTemplate(EURO_TEMPLATE, nexo("Paid 100.00 XYZ (€5.00) at SOMEWHERE."));
    expect(result.kind).toBe("no_match");
  });
});

describe("extractReference", () => {
  it.each([
    ["Paid 458.48 UYU (€10.34) at X.", { currency: "EUR", amount: 10.34 }],
    ["Paid 450.00 UYU ($11.03) at X.", { currency: "USD", amount: 11.03 }],
    ["Paid 1,410.97 ARS ($1,410.97) at X.", { currency: "USD", amount: 1410.97 }],
  ])("%s", (text, expected) => {
    expect(extractReference(text)).toEqual(expected);
  });

  it("ignores a parenthesis that does not follow an amount and its code", () => {
    expect(extractReference("Paid $8.00 at SHOP ($5 cashback).")).toBeNull();
    expect(extractReference("Gastaste U$S 10 en Anthropic")).toBeNull();
  });
});
