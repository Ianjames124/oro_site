/**
 * The words of every text message.
 *
 * Each one fits in 160 plain characters, so it costs one credit. None names the complaint, the reason of a visit or
 * the reason of a refusal: a text shows on a locked phone. Semaphore silently drops a message that starts with
 * "TEST"; these all start with "OroConnect".
 */
import { formatSlotLabel } from "../../utils/datetime.ts";

export const MAX_SMS_LENGTH = 160;
const PLACE = "Barangay 34 Oro Site";
const MORE = "Open the OroConnect app for more information.";

/** Plain characters only: a single letter like ñ would make the message cost more and hold fewer characters. */
export function plainText(text: string): string {
  const plain = text.normalize("NFKD").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-")
    .replace(/\s+/g, " ").replace(/[^\x20-\x7e]/g, "").trim();
  return plain.length > MAX_SMS_LENGTH ? `${plain.slice(0, MAX_SMS_LENGTH - 3)}...` : plain;
}

/** "Fri, Jan 15, 2027" from "2027-01-15", whatever the time zone of the server. */
export function visitDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", year: "numeric", month: "short", day: "numeric" });
}

// The appointment texts follow the format of the texts sent earlier from the same Semaphore account.
type Visit = { date: string; time: string };
/** Document names are kept short enough for the longest sentence. */
const named = (document: string) => plainText(document).slice(0, 50).trim();

const WORDS = {
  registration_approved: () => "OroConnect: Your resident account has been approved. You may now log in and access barangay services.",
  registration_rejected: () => "OroConnect: Your resident registration was not approved. Please check your email or visit the barangay hall for assistance.",
  appointment_approved: (v: Visit) => `OroConnect: Your appointment is confirmed for ${visitDate(v.date)} at ${formatSlotLabel(v.time)} at ${PLACE}. Please arrive 10 minutes early.`,
  appointment_rejected: (v: Visit) => `OroConnect: Your appointment request for ${visitDate(v.date)} was not approved. ${MORE}`,
  appointment_cancelled: (v: Visit) => `OroConnect: Your appointment on ${visitDate(v.date)} at ${formatSlotLabel(v.time)} has been cancelled. To book again, open the OroConnect app or contact ${PLACE}.`,
  appointment_reminder: (v: Visit) => `OroConnect reminder: You have an appointment today, ${visitDate(v.date)} at ${formatSlotLabel(v.time)} at ${PLACE}.`,
  document_approved: (document: string) => `OroConnect: Your request for ${named(document)} is approved and being prepared. We will text you when it is ready.`,
  document_ready: (document: string) => `OroConnect: Your requested ${named(document)} is ready for claiming at the barangay hall.`,
  complaint_received: () => "OroConnect: Your complaint has been received and will be reviewed by barangay staff. Open the OroConnect app to follow it.",
  complaint_response: () => `OroConnect: The barangay has replied to your submitted complaint. ${MORE}`,
  complaint_status: (status: string) => `OroConnect: Your submitted complaint is now ${status.replace(/_/g, " ")}. ${MORE}`,
  complaint_resolved: () => `OroConnect: Your submitted complaint has been resolved. ${MORE}`,
  complaint_closed: () => `OroConnect: Your submitted complaint has been closed. ${MORE}`,
} as const;

export type SmsType = keyof typeof WORDS;
export const SMS_TYPES = Object.keys(WORDS) as SmsType[];
export type SmsDetails<T extends SmsType> = Parameters<(typeof WORDS)[T]>;
export const smsText = <T extends SmsType>(type: T, ...details: SmsDetails<T>): string =>
  plainText((WORDS[type] as (...values: unknown[]) => string)(...details));
