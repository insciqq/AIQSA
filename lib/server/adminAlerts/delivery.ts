import type { BrowserPushMessage } from "../../contracts/browserPush";
import type { SmtpProductMessage, SmtpProductMessageKind } from "../email/definitions";
import type { EmailDispatchResult } from "../email/dispatcher";
import { databaseFailureCode } from "../observability/databaseFailure";

/** What every administrator receives for one alert: an email (the recipient is added per address) and a push. */
export type AdminAlertContent = Readonly<{
  email: Readonly<{ subject: string; text: string }>;
  push: BrowserPushMessage;
}>;

/** An active administrator; `email` only when it is the account's verified address. */
export type AdminAlertRecipient = Readonly<{ email: string | null; userId: string }>;

export type AdminAlertChannels = Readonly<{
  /** Product email; resolves to the dispatch outcome. */
  sendEmail(message: SmtpProductMessage): Promise<EmailDispatchResult>;
  /** Browser push to the user's live devices; resolves to the devices that accepted it. */
  sendPush(userId: string, message: BrowserPushMessage, jobId: string): Promise<number>;
}>;

/** Sends one alert to every administrator; `true` when anyone received it on any channel. */
export async function deliverAdminAlert(channels: AdminAlertChannels, input: Readonly<{
  content: AdminAlertContent;
  jobId: string;
  kind: SmtpProductMessageKind;
  onEmailFailure(prismaCode: string | undefined): void;
  recipients: readonly AdminAlertRecipient[];
}>): Promise<boolean> {
  let reached = false;
  let emailAvailable = true;
  for (const recipient of input.recipients) {
    if (recipient.email && emailAvailable) {
      try {
        const result = await channels.sendEmail({ kind: input.kind, ...input.content.email, to: recipient.email });
        // An ambiguous result may have been delivered; resending could duplicate it.
        if (result.kind === "accepted" || result.kind === "ambiguous_after_data") reached = true;
        if (result.kind === "unavailable") emailAvailable = false;
      } catch (error) {
        emailAvailable = false;
        input.onEmailFailure(databaseFailureCode(error));
      }
    }
    try {
      if (await channels.sendPush(recipient.userId, input.content.push, input.jobId) > 0) reached = true;
    } catch {
      // Browser push is best effort; the sender logs its own failures.
    }
  }
  return reached;
}
