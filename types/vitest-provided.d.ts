// Values the global setup (test/setup/test-build.ts) provides to T1 and T2 tests.
import "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    projectdBin: string;
    /** The test-build `pp`, beside `projectdBin`. */
    ppBin: string;
    /** The test-build operator extension (`pi-operator.js`, D129), beside `ppBin`. */
    piOperatorEntry: string;
    /** The test-build pi package (`index.js`), for `-e` in T2 children. */
    piPackageEntry: string;
  }
}
