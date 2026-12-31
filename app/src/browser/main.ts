// The `browser` process: one per SCOPE, kept running by supervisord.
import { BrowserHost, releaseProfileLock } from "./host.ts";
import { buildBrowserServer } from "./server.ts";
import { browserSettings } from "./settings.ts";

const settings = browserSettings();
const host = new BrowserHost(settings);
const server = buildBrowserServer(host).listen(settings.port, "127.0.0.1", async () => {
  // Holding the port means no other browser process runs, so a lock left by a removed container is stale.
  releaseProfileLock(settings.profileDir);
  console.log(`browser: listening on 127.0.0.1:${settings.port}`);
  // Chrome starts with the process, so a broken installation shows in the log at once; requests try again.
  await host.page().catch((error) => console.error("browser: Chrome did not start:", error.message));
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    server.close();
    await host.close(); // lets Chrome flush the profile
    process.exit(0);
  });
}
