import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // global-setup.ts prints once per run why the "integ:" tests skip (see
    // test/analysis-venv.ts); node-copy.ts makes the awh live rig's node copy.
    globalSetup: ["test/global-setup.ts", "test/live/node-copy.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**"],
      // The supervisor runs as a child process (`awh live supervise`), which
      // v8 coverage in the test worker does not see; its behaviour is
      // covered by the awh live tests (docs/specs/live-lifecycle/design.md,
      // "Shape").
      exclude: ["src/live/supervisor.ts"],
      reporter: ["text", "json-summary"],
      // Floors only go up; see docs/quality-plan.md. Re-based when tests
      // started running index.ts in-process (quality plan item 7): its
      // functions and branches had not been counted at all before.
      thresholds: { lines: 51, branches: 78, functions: 80, statements: 51 }, // groundwork-allow: re-based on the true index.ts measurement
    },
  },
});
