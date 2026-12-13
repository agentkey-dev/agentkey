import { Suspense } from "react";

import { NotificationsForm } from "@/components/dashboard/notifications-form";
import { StewardSetup } from "@/components/dashboard/steward-setup";
import { requireDashboardContext } from "@/lib/auth/admin";
import { getAppOrigin } from "@/lib/origin";
import { getNotificationSettings } from "@/lib/services/notifications";
import { listStewardKeys } from "@/lib/services/steward";

export default async function NotificationsPage() {
  const context = await requireDashboardContext();

  return (
    <div className="space-y-8">
      <div className="max-w-3xl">
        <div className="text-[11px] uppercase tracking-[0.22em] text-primary">
          Workspace
        </div>
        <h1 className="mt-3 text-3xl font-bold tracking-tight text-on-surface">
          Notifications and stewards
        </h1>
        <p className="mt-2 text-base leading-relaxed text-on-surface-variant">
          Choose who reviews access requests and where to send alerts.
        </p>
      </div>

      <section id="stewards" aria-labelledby="stewards-heading" className="scroll-mt-6">
        <Suspense fallback={<div className="h-36 animate-pulse bg-surface-container" aria-busy="true" />}>
          <StewardSection organizationId={context.organization.id} />
        </Suspense>
      </section>

      <Suspense fallback={<NotificationsFormSkeleton />}>
        <NotificationsFormSection organizationId={context.organization.id} />
      </Suspense>
    </div>
  );
}

async function StewardSection({ organizationId }: { organizationId: string }) {
  const keys = await listStewardKeys(organizationId);
  return (
    <StewardSetup
      key={organizationId}
      baseUrl={getAppOrigin()}
      activeKeys={keys.filter((key) => key.status === "active")}
    />
  );
}

async function NotificationsFormSection({
  organizationId,
}: {
  organizationId: string;
}) {
  const settings = await getNotificationSettings(organizationId);
  return <NotificationsForm settings={settings} />;
}

function NotificationsFormSkeleton() {
  return (
    <div
      className="space-y-6 border border-white/10 bg-surface-container p-6"
      aria-busy="true"
    >
      {[0, 1].map((i) => (
        <div key={i} className="space-y-3">
          <div className="h-4 w-32 animate-pulse rounded bg-white/10" />
          <div className="h-10 animate-pulse rounded bg-white/5" />
          <div className="h-3 w-64 animate-pulse rounded bg-white/5" />
        </div>
      ))}
      <div className="h-10 w-32 animate-pulse rounded bg-white/10" />
    </div>
  );
}
