import type { HealthAttentionConnection, HealthFinding } from "../admin/attention/healthRules";
import { healthAttentionItems } from "../admin/attention/healthRules";
import { logEvent } from "../observability";
import { deliverAdminAlert, type AdminAlertChannels, type AdminAlertContent, type AdminAlertRecipient } from "./delivery";
import type { ProviderHealthAlertKey, ProviderHealthAlertKind, ProviderHealthAlertStore } from "./providerAlertsRepository";

/** Failures alert when at least this share of the hour's requests failed; Control Center shows them from a quarter. */
export const PROVIDER_ALERT_MIN_FAILED_SHARE = 0.5;
/** An alert not seen for this long is over: the connection's next trouble is news again. */
export const PROVIDER_ALERT_QUIET_MS = 24 * 3_600_000;

const KINDS: Readonly<Partial<Record<HealthFinding["code"], ProviderHealthAlertKind>>> = {
  provider_runtime_failing: "failing",
  provider_runtime_key_rejected: "key_rejected",
  provider_runtime_quota_exhausted: "quota_exhausted"
};

export type DueProviderAlert = Readonly<{ content: AdminAlertContent; key: ProviderHealthAlertKey }>;

/**
 * The provider findings of the Control Center attention list worth an email and a push: a rejected key, a spent quota or
 * balance, and a connection most of whose requests fail. The copy is the list's own: the connection's name and counts,
 * never prompts, chats or people. A connection that is off or gone, or whose key was replaced since, has no item.
 */
export function dueProviderAlerts(findings: readonly HealthFinding[], connections: readonly HealthAttentionConnection[],
  appBaseUrl: string): DueProviderAlert[] {
  return findings.flatMap((finding): DueProviderAlert[] => {
    const kind = KINDS[finding.code];
    if (!kind || !("connectionId" in finding)) return [];
    if (finding.code === "provider_runtime_failing" && finding.failures / finding.total < PROVIDER_ALERT_MIN_FAILED_SHARE) return [];
    const [item] = healthAttentionItems([finding], connections);
    if (!item) return [];
    const path = `/admin?section=providers&resource=${encodeURIComponent(finding.connectionId)}`;
    const detail = item.detail.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ");
    return [{
      content: {
        email: {
          subject: `AIQSA: ${item.title}`,
          text: [`${detail}.`, "", "Answers through this connection may fail until it is fixed. This alert is not repeated while the trouble lasts.",
            "", "Open the connection in Control Center:", new URL(path, appBaseUrl).toString()].join("\n")
        },
        // One notice per connection and trouble: a shared tag would let one connection replace another's.
        push: { body: detail, tag: `aiqsa-provider-${kind}-${finding.connectionId}`, title: item.title, url: path, v: 1 }
      },
      key: { connectionId: finding.connectionId, kind }
    }];
  });
}

export type ProviderAlertCheckDeps = AdminAlertChannels & Readonly<{
  appBaseUrl: string;
  listRecipients(): Promise<readonly AdminAlertRecipient[]>;
  readConnections(): Promise<readonly HealthAttentionConnection[]>;
  readFindings(now: Date): Promise<readonly HealthFinding[]>;
  store: ProviderHealthAlertStore;
}>;

/**
 * One provider alert check. Each alert is claimed in PostgreSQL before any email or push, so concurrent checks, replicas
 * and restarts send it at most once; one that reached nobody is claimed again by a later check, a bounded number of
 * times. Trouble that is still there only keeps its row, so a long outage is one alert (operator decision 2026-12-28:
 * a gateway was down for ten days and only Control Center said so).
 */
export function createProviderAlertCheck(deps: ProviderAlertCheckDeps) {
  return async function check(now: Date): Promise<Readonly<{ delivered: number; undelivered: number }>> {
    const findings = await deps.readFindings(now);
    const candidates = findings.some(({ code }) => KINDS[code])
      ? dueProviderAlerts(findings, await deps.readConnections(), deps.appBaseUrl) : [];
    await deps.store.touch(candidates.map(({ key }) => key), now);
    await deps.store.pruneUnseenSince(new Date(now.getTime() - PROVIDER_ALERT_QUIET_MS));
    if (candidates.length === 0) return { delivered: 0, undelivered: 0 };
    // Recipients are read before claiming, so only delivery and settlement follow a claim.
    const recipients = await deps.listRecipients();
    if (recipients.length === 0) return { delivered: 0, undelivered: 0 };
    let delivered = 0;
    let undelivered = 0;
    for (const { content, key } of candidates) {
      const id = await deps.store.claim(key, now);
      if (id === null) continue;
      const reached = await deliverAdminAlert(deps, { content, jobId: id, kind: "provider_health_alert", recipients,
        onEmailFailure: (prismaCode) => logEvent("job_attempt", { subsystem: "admin", stage: "dispatch", outcome: "failed", action: "skip",
          code: "email_repository_failed", job_id: id, prisma_code: prismaCode }) });
      logEvent("job_attempt", { subsystem: "admin", stage: "dispatch", job_id: id,
        ...(reached ? { outcome: "completed" } : { action: "retry", code: "provider_alert_undelivered", outcome: "skipped" }) });
      await deps.store.settle(id, reached ? "delivered" : "undelivered", now);
      if (reached) delivered += 1;
      else undelivered += 1;
    }
    return { delivered, undelivered };
  };
}
