// The D7 price table from pi's built-in model catalog, which ships inside the pinned pi-ai package and needs no
// network (children run `--offline`, D80, so this is the catalog they see). Models only in the operator's
// `models.json` are not in it and count as unpriced (fail closed: they need token caps).

import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ModelPrice, PriceTable } from "./prices.ts";

let cached: ReadonlyMap<string, ModelPrice> | undefined;

function catalog(): ReadonlyMap<string, ModelPrice> {
  if (cached === undefined) {
    const prices = new Map<string, ModelPrice>();
    for (const provider of getBuiltinProviders()) {
      for (const m of getBuiltinModels(provider)) {
        // The base (lowest) tier is the price; long-context tiers only raise it.
        prices.set(`${provider}/${m.id}`, { input: m.cost.input, output: m.cost.output });
      }
    }
    cached = prices;
  }
  return cached;
}

/** `<provider>/<model id>` → USD per million tokens; a model id may itself contain `/` (openrouter). */
export const PI_CATALOG_PRICES: PriceTable = { priceOf: (model) => catalog().get(model) };
