import { readProviderHealthFindings } from "../admin/attention/healthRules";
import { getAuthConfig, isTestAuthEnabled } from "../auth/config";
import { emailDispatcher } from "../email/defaultEmail";
import { prisma } from "../prisma";
import { getDefaultBrowserPush } from "../push/defaultBrowserPush";
import { createPrismaTelemetryStore } from "../telemetry/store";
import { createUsageLimitAlertWorker, type UsageLimitAlertWorker } from "../usageLimits/alerts";
import { createUsageLimitAlertStore } from "../usageLimits/alertsRepository";
import { createProviderAlertCheck } from "./providerAlerts";
import { createProviderHealthAlertStore } from "./providerAlertsRepository";

const CHECK_INTERVAL_MS = 5 * 60_000;
const CHECK_JITTER_MS = 60_000;

const globalForAlerts = globalThis as unknown as { __aiqsaProviderAlerts?: UsageLimitAlertWorker };

/** One provider alert worker per application process, shared across route bundles. */
export function getDefaultProviderAlertWorker(): UsageLimitAlertWorker {
  if (!globalForAlerts.__aiqsaProviderAlerts) {
    const telemetry = createPrismaTelemetryStore(prisma);
    const check = createProviderAlertCheck({
      appBaseUrl: getAuthConfig().appBaseUrl,
      listRecipients: () => createUsageLimitAlertStore(prisma).listRecipients(),
      readConnections: async () => (await prisma.providerConnection.findMany({
        select: { credentials: { select: { activeVersion: { select: { activatedAt: true, revokedAt: true } }, enabled: true } },
          displayName: true, enabled: true, id: true }
      })).map((connection) => ({ ...connection, credentials: connection.credentials.map(({ activeVersion, enabled }) => ({ enabled,
        activeVersion: activeVersion && { activatedAt: activeVersion.activatedAt.toISOString(),
          revokedAt: activeVersion.revokedAt?.toISOString() ?? null } })) })),
      readFindings: (now) => readProviderHealthFindings(telemetry, now),
      sendEmail: (message) => emailDispatcher.send(message),
      sendPush: (userId, message, jobId) => getDefaultBrowserPush().sender.sendMessage(userId, message, jobId),
      store: createProviderHealthAlertStore(prisma)
    });
    globalForAlerts.__aiqsaProviderAlerts = createUsageLimitAlertWorker({
      check, failureCode: "provider_alert_check_failed", intervalMs: CHECK_INTERVAL_MS, jitterMs: CHECK_JITTER_MS, subsystem: "admin"
    });
  }
  return globalForAlerts.__aiqsaProviderAlerts;
}

/** Browser tests share one installation with captured email and seeded failures, so they never alert on their own. */
export function startDefaultProviderAlerts(): void {
  if (isTestAuthEnabled()) return;
  getDefaultProviderAlertWorker().start();
}
