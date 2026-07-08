import { defineConfig } from "@trigger.dev/sdk";

export default defineConfig({
  project: "proj_dkysifjlfbaesvagodde",
  runtime: "node",
  logLevel: "log",
  maxDuration: 300,
  dirs: ["./src/tasks"],
  retries: {
    enabledInDev: false,
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 1000,
      maxTimeoutInMs: 10000,
      factor: 2,
      randomize: true,
    },
  },
});
