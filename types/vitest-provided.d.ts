// Values the T1 global setup (test/setup/test-build.ts) provides to tests.
import "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    projectdBin: string;
  }
}
