import http from "http";
import app from "./app";
import { connectDb } from "./config/db";
import { startExchangeRateScheduler } from "./modules/core/fx.service";
import { activeCurrencyCodes } from "./modules/core/core.service";
import { env, validateRuntimeConfig } from "./config/env";
import { internalSecretFilePath, loadOrCreateInternalSecret } from "./config/internalSecret";
import { initWebSocket } from "./websocket";
import { startAdoAutoSyncScheduler } from "./modules/integrations/ado/adoAutoSync.scheduler";
import { startMonitorUptimeScheduler } from "./modules/monitor/uptime.scheduler";
import { startReminderScheduler } from "./modules/reminders/reminders.scheduler";
import { startSupportMailPoller } from "./modules/service-desk/emailInbound";
import { monitorError, monitorLog } from "./shared/monitorClient";
import { syncUpdatesFromFile } from "./modules/updates/updates.sync";

async function startServer() {
  try {
    validateRuntimeConfig();
    // Zero-config service auth for the WhatsApp PA: create the shared key if missing.
    loadOrCreateInternalSecret();
    console.log(`[internal] PA service key ready (${process.env.ATRIUM_INTERNAL_SECRET ? 'env' : internalSecretFilePath()})`);
    await connectDb();
    await syncUpdatesFromFile().catch((err) => {
      console.error("[updates] Startup sync failed (continuing startup):", err);
    });

    const server = http.createServer(app);

    initWebSocket(server);
    startAdoAutoSyncScheduler();
    startMonitorUptimeScheduler();
    startReminderScheduler();
    startExchangeRateScheduler((orgId) => activeCurrencyCodes(orgId));
    startSupportMailPoller();

    process.on("uncaughtException", (err) => {
      monitorError(err, "crash");
    });
    process.on("unhandledRejection", (reason) => {
      monitorError(reason);
    });

    server.listen(env.port, () => {
      console.log(`Server running on port ${env.port}`);
      monitorLog(`API started on port ${env.port}`, "info", { nodeEnv: env.nodeEnv });
    });

  } catch (err) {
    console.error("Server startup failed:", err);
    monitorError(err, "crash");
    process.exit(1);
  }
}

startServer();