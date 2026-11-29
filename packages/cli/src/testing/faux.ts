// __pp_test_sentinel__ cli/faux. Test builds only (04 §8.6): `pp init` imports this inside `if (__PP_TEST__)`, so a
// release `pp` has no faux path and runs `pi auth check` for every provider of the model map.

/** pp-faux's provider is registered by the pp-faux extension, which `pi auth check` does not load; it needs no auth. */
export const FAUX_PROVIDERS: ReadonlySet<string> = new Set(["pp-faux"]);
