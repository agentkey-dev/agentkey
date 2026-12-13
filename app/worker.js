import openNextWorker from "./.open-next/worker.js";
import { serveWithResponsePrivacy } from "./src/lib/response-privacy.ts";
import { getCanonicalHostResponse } from "./src/lib/canonical-host.ts";
import { runScheduledMaintenance } from "./src/lib/maintenance.ts";
import { recordSecurityAlerts } from "./src/lib/security-alerts.ts";

const worker = {
  fetch(request, env, ctx) {
    return getCanonicalHostResponse(request) ?? serveWithResponsePrivacy(
      request,
      (nextRequest) => openNextWorker.fetch(nextRequest, env, ctx),
    );
  },
  scheduled(event, env, ctx) {
    // Keep alerts independent of session cleanup and the request path.
    ctx.waitUntil(
      recordSecurityAlerts(env.DB, event.scheduledTime)
        .then((count) => {
          console.log(JSON.stringify({ event: "security_alert_scan_complete", count }));
        })
        .catch(() => {
          throw new Error("Security alert scan failed.");
        }),
    );
    ctx.waitUntil(
      runScheduledMaintenance(env.DB, event.scheduledTime).then((result) => {
        console.log(
          JSON.stringify({
            event: "scheduled_maintenance_complete",
            scheduledTime: event.scheduledTime,
            ...result,
          }),
        );
      }),
    );
  },
};

export default worker;
