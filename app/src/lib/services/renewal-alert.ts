import { runCredentialAlerts } from "@/lib/credential-alerts";
import { getCloudflareEnv } from "@/lib/db/client";

export async function notifyRenewalFailure(organizationId: string, toolId: string) {
  await runCredentialAlerts(getCloudflareEnv(), Date.now(), { organizationId, toolId });
}
