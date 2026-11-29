// Model prices for the D7 cross-check: a mapped model with no price needs token caps. The table comes from pi's model
// catalog; tests pass a stub.

export interface ModelPrice {
  /** USD per million input tokens. */
  input: number;
  /** USD per million output tokens. */
  output: number;
}

export interface PriceTable {
  /** `model` is the config's `<provider>/<model id>` string. */
  priceOf(model: string): ModelPrice | undefined;
}

/** A $0 price leaves G6 unenforced just like a missing one (D7 rationale), so both count as unpriced. */
export function isPriced(table: PriceTable, model: string): boolean {
  const p = table.priceOf(model);
  return p !== undefined && p.input + p.output > 0;
}

/** Knows no prices, so every model needs token caps: the fail-closed table used until pi's catalog is wired in. */
export const NO_PRICES: PriceTable = { priceOf: () => undefined };

export function stubPriceTable(prices: Readonly<Record<string, ModelPrice>>): PriceTable {
  return { priceOf: (model) => prices[model] };
}
