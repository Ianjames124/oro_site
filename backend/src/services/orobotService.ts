/**
 * OroBot: a rule-based, read-only virtual barangay assistant.
 *
 * It is NOT generative AI and never says it is. A question is classified into a few fixed topics, an intent
 * and a language by plain rules, and the answer is assembled from:
 *   - live Neon data (document types, current fees, requirements, appointment hours, published announcements), and
 *   - workflow descriptions written here that describe how OroConnect works today.
 * Nothing is invented: when a value is not available (a fee that was never published, office contact numbers
 * and office hours, which OroConnect does not store) the answer says so and points to the barangay office.
 *
 * Privacy: a question that contains personal data, secrets or a verification code is refused before anything
 * is read. The question and the answer are never stored or logged. No write happens anywhere in this module.
 *
 * Ported from the legacy PHP OroBotConversation (topic/intent/language rules, privacy rule, fixed shortcut
 * actions); the workflow facts were rewritten for the current system.
 */
import { COMPLAINT_CATEGORIES, SUPPORTED_ID_TYPES } from "../config/constants.ts";
import { env } from "../config/env.ts";
import { sha256Hex } from "../utils/crypto.ts";
import { manilaDate } from "../utils/datetime.ts";
import * as announcements from "./announcementService.ts";
import * as appointments from "./appointmentService.ts";
import * as documentService from "./documentService.ts";
import { APPOINTMENT_SLOT_MINUTES } from "../config/constants.ts";

export const DOCUMENT_TOPICS = ["Barangay Business Clearance", "Barangay Certification", "Certificate of Indigency"] as const;
export const GENERAL_TOPICS = [
  "documents", "payments", "registration", "appointments", "complaints",
  "announcements", "notifications", "tracking", "navigation", "barangay_services",
] as const;
export const TOPICS: readonly string[] = [...DOCUMENT_TOPICS, ...GENERAL_TOPICS];
/** Fixed shortcut buttons. The client maps each to a screen; an answer never carries a URL or a transaction. */
export const ACTIONS = ["documents", "appointment", "requests", "announcements", "notifications", "profile", "complaint"] as const;
export type Action = (typeof ACTIONS)[number];
export type Language = "english" | "filipino" | "mixed_english_filipino";
export type Intent = "fees" | "requirements" | "claiming" | "status" | "cancel" | "navigation" | "workflow";

export type Source = { reference: string; version: string; sha256: string };
export type OroBotAnswer = {
  answer: string;
  mode: "guide" | "guide_unavailable" | "privacy_blocked";
  context_service: string | null;
  language: Language;
  sources: Source[];
  actions: Action[];
};

// -- Live data ------------------------------------------------------------------

export type DocInfo = { name: string; fee_centavos: number | null; requirements: string[] };
export type Schedule = { start: string; end: string; is_unavailable: boolean; note: string };
export type Notice = { title: string; message: string };
export type LiveSources = {
  /** Whether this server sends text messages. */
  sms?: boolean;
  today(): string;
  documents(): Promise<DocInfo[]>;
  schedule(date: string): Promise<Schedule>;
  announcements(): Promise<Notice[]>;
};

/** The real data sources: the same services the app screens use. Read-only. */
export const liveSources: LiveSources = {
  sms: env.sms.enabled,
  today: () => manilaDate(),
  async documents() {
    const catalogue = await documentService.getDocumentCatalogue();
    return catalogue.map((d) => ({ name: d.name, fee_centavos: d.fee_centavos, requirements: d.requirements }));
  },
  async schedule(date) {
    const w = await appointments.getWorkingHours(date);
    return { start: w.start_working_time.slice(0, 5), end: w.end_working_time.slice(0, 5), is_unavailable: w.is_unavailable, note: w.unavailable_note };
  },
  async announcements() {
    const { announcements: rows } = await announcements.listPublishedAnnouncements(3);
    return rows.map((r) => ({ title: r.title, message: r.message }));
  },
};

// -- Request understanding ------------------------------------------------------

export class OroBotInputError extends Error {}

/** Levenshtein distance, bounded: used only to forgive a typo in a long word. */
function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

/** Refuse rather than redact: nothing sensitive should be asked here. */
const PRIVATE = new RegExp(
  [
    "@", "https?:", "\\b(?:\\d[ .-]?){6,}\\b",
    "\\b(?:token|cookie|authorization|bearer|api[ _-]?key|id[ _-]?number|my name is|ako si|pangalan ko|my address|address ko)\\b",
    "\\b(?:password|passcode|otp|pin)\\s*(?:is|ay|[:=])",
    "\\b(?:code|kodigo)\\s*(?:[:=]\\s*[a-z0-9-]{6,}|(?:is|ay)\\s+(?=[a-z0-9-]*\\d)[a-z0-9-]{6,})",
    "\\b(?=[a-z]*\\d)(?=\\d*[a-z])[a-hj-km-np-z2-9]{10}\\b",
    "\\b[a-hj-km-np-z2-9]{4}-[a-hj-km-np-z2-9]{4}-[a-hj-km-np-z2-9]{2}\\b",
    "\\b(?:sk|akia)[-_a-z0-9]{12,}",
  ].join("|"),
  "iu",
);

const ALIASES: Record<string, string[]> = {
  "Barangay Business Clearance": ["business", "negosyo", "business clearance", "tindahan", "puwesto"],
  "Barangay Certification": ["certification", "sertipikasyon", "sertifikasyon", "certificate", "certfication", "residency"],
  "Certificate of Indigency": ["indigency", "indigent", "indigensi", "indigency certificate", "walang kakayahan"],
  documents: ["document", "dokumento", "clearance", "clearence", "papeles", "papel", "sertipiko"],
  payments: ["payment", "pay", "bayad", "bayaran", "magbayad", "gcash", "paymaya", "maya", "online payment", "receipt", "resibo", "cash", "pera"],
  registration: ["register", "registration", "rehistro", "magrehistro", "signup", "sign up", "create account", "gumawa ng account", "account",
    "national id", "postal id", "driver", "license", "licence", "otp", "verification code", "barangay code", "kodigo", "code", "verify", "verification",
    "beripika", "password", "ocr", "face", "liveness", "selfie", "id"],
  appointments: ["appointment", "appoinment", "apointment", "schedule", "scheduling", "iskedyul", "booking", "book", "oras", "slot", "reschedule", "ilipat", "kansel", "tipan"],
  complaints: ["complaint", "complain", "reklamo", "ireklamo", "magreklamo", "concern", "evidence", "ebidensya"],
  announcements: ["announcement", "anunsyo", "balita", "news", "advisory"],
  notifications: ["notification", "notipikasyon", "notif", "email notification", "email alert", "sms", "text message", "alert", "paalala", "abiso"],
  tracking: ["track", "tracking", "status", "subaybayan", "kalagayan", "my requests", "nasaan na"],
  navigation: ["navigate", "navigation", "saan makikita", "where can i find", "profile", "pindutin", "menu", "screen"],
  barangay_services: ["contact", "office", "opisina", "hours", "tawag", "phone", "telepono"],
};

/** Every single-word alias. A word that is itself an alias is never "corrected" into a different topic. */
const KNOWN_WORDS = new Set(Object.values(ALIASES).flat().filter((t) => !t.includes(" ")));

function matchesTerm(q: string, words: string[], term: string): boolean {
  if (term.includes(" ")) return q.includes(term);
  if (term.length <= 4) return words.includes(term);
  if (q.includes(term)) return true;
  if (term.length < 6) return false;
  const allowed = term.length >= 10 ? 2 : 1;
  return words.some((w) => w.length >= 5 && w.length <= 40 && !KNOWN_WORDS.has(w) && distance(w, term) <= allowed);
}

function anyTerm(q: string, words: string[], terms: string[]): boolean {
  return terms.some((t) => matchesTerm(q, words, t));
}

/** Phrases that ask who handles a request and what barangay staff do. */
const STAFF_TERMS = [
  "who processes", "who process", "who handles", "who reviews", "who approves", "who is responsible", "who takes care", "staff do", "staff does",
  "role of staff", "role of the staff", "staff responsibilit", "staff role", "what does the barangay do", "what do the barangay",
  "sino ang nagpoproseso", "sino ang nagpo-proseso", "sino ang nagpo-process", "sino ang nagpoprocess", "sino ang nagproseso", "sino nagpoproseso",
  "sino ang humahawak", "sino ang nag-aasikaso", "sino ang tumitingin", "sino ang nagre-review", "ginagawa ng staff", "gawain ng staff",
  "tungkulin ng staff", "trabaho ng staff", "ginagawa ng barangay staff",
];
const STAFF_SCOPE = ["documents", "appointments", "complaints", "tracking"];

/** What a question is really about, so the answer can leave the rest out. */
export type About = "how" | "cancel" | "barangay_code" | "face" | "password";
export type Understood = { topics: string[]; intent: Intent; language: Language; sensitive: boolean; staff?: boolean; about?: About[] };

export function understand(question: string, context: string | null): Understood {
  if (typeof question !== "string" || [...question].length > 500 || question.trim() === "" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(question)) {
    throw new OroBotInputError("Ask a service question of 1-500 characters.");
  }
  if (context !== null && !TOPICS.includes(context)) throw new OroBotInputError("Invalid guidance context.");

  const sensitive = PRIVATE.test(question);
  const q = question.toLowerCase();
  const words = q.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

  let topics: string[] = [];
  for (const [topic, terms] of Object.entries(ALIASES)) if (anyTerm(q, words, terms)) topics.push(topic);
  // "Certificate of Indigency" contains the word "certificate"; it is not the Barangay Certification.
  if (topics.includes("Certificate of Indigency") && !/\b(?:certification|sertipikasyon|sertifikasyon|certfication)\b/u.test(q)) {
    topics = topics.filter((t) => t !== "Barangay Certification");
  }
  // "documents" is the umbrella: drop it when a specific document was named.
  if (topics.some((t) => (DOCUMENT_TOPICS as readonly string[]).includes(t))) topics = topics.filter((t) => t !== "documents");

  // "Who processes my request and what do staff do?" is answered with the staff-role explanation alone.
  const staff = anyTerm(q, words, STAFF_TERMS);
  if (staff) topics = ["tracking", ...topics.filter((t) => !STAFF_SCOPE.includes(t) && !(DOCUMENT_TOPICS as readonly string[]).includes(t))];

  const hasFee = anyTerm(q, words, ["fee", "fees", "cost", "price", "presyo", "how much", "magkano", "magkno", "bayad", "singil", "libre", "free", "gastos"]);
  const hasReq = anyTerm(q, words, ["requirement", "requirements", "requirment", "requirments", "needed", "kailangan", "kelangan", "dala", "dalhin", "bring", "what do i need", "do i need", "ano ang kailangan"]);
  const hasClaim = anyTerm(q, words, ["claim", "pickup", "pick up", "pick-up", "kuha", "kunin", "makuha", "makukuha", "release", "ready"]);
  const hasStatus = anyTerm(q, words, ["status", "track", "tracking", "subaybayan", "kalagayan", "nasaan na", "approved na ba"]);
  const hasCancel = anyTerm(q, words, ["cancel", "kansel", "kanselahin", "reschedule", "ilipat", "palitan", "move my", "change my appointment"]);
  const hasNav = anyTerm(q, words, ["where", "saan", "navigate", "pindutin", "find", "makikita"]);
  const intent: Intent = hasFee ? "fees" : hasReq ? "requirements" : hasCancel ? "workflow" : hasClaim ? "claiming" : hasStatus ? "status" : hasNav ? "navigation" : "workflow";

  // A short follow-up ("how much?", "what do I need?") continues the previous topic.
  const documentish = topics.some((t) => t === "documents" || t === "payments" || (DOCUMENT_TOPICS as readonly string[]).includes(t));
  if (context !== null && (topics.length === 0 || ((hasFee || hasReq || hasClaim) && !documentish))) topics.unshift(context);
  // A question about a cost, requirement or pickup with no other subject is about documents.
  if ((hasFee || hasReq || hasClaim) && topics.length === 0) topics = ["documents"];
  topics = [...new Set(topics)].slice(0, 4);
  const specific = topics.filter((t) => (DOCUMENT_TOPICS as readonly string[]).includes(t));
  if (specific.length && (intent === "fees" || intent === "requirements" || intent === "claiming")) topics = specific;
  if (hasCancel && topics.length === 0) topics = ["appointments"];

  const filipino = (q.match(/\b(?:paano|pano|panu|ano|anu|magkano|magkno|saan|san|bakit|ako|ko|mo|po|opo|ba|kailangan|kelangan|bayad|magrehistro|rehistro|reklamo|resibo|oras|kuha|kumuha|makakuha|pwede|puwede|pede|paki|pakisuyo|gusto|pumunta|ngayon|bukas|ng|mga|nasaan|kansel|iskedyul)\b/gu) ?? []).length;
  const english = (q.match(/\b(?:how|what|where|when|why|which|who|can|could|does|do|is|are|please|check|find|need|pay|view|status|get|my)\b/gu) ?? []).length;
  const language: Language = filipino === 0 ? "english" : english === 0 ? "filipino" : "mixed_english_filipino";
  const about: About[] = [];
  if (hasCancel) about.push("cancel");
  if (/\b(?:how (?:do|can|to)|paano|pano|panu)\b/u.test(q)) about.push("how");
  if (/kodigo|\bcodes?\b/u.test(q) && !/\b(?:otp|one-time|email)\b/u.test(q)) about.push("barangay_code");
  if (/\b(?:face|facial|ocr|liveness|selfie|mukha)\b/u.test(q)) about.push("face");
  if (/password/u.test(q)) about.push("password");
  return { topics, intent, language, sensitive, about, ...(staff ? { staff } : {}) };
}

// -- Facts ----------------------------------------------------------------------

type Say = { en: string; fil: string; mix: string };
type Fact = { topic: string; say: Say; reference: string; version: string; actions: Action[] };

const WORKFLOW_VERSION = "workflow-2026-12-23";
const pick = (language: Language, s: Say) => (language === "filipino" ? s.fil : language === "mixed_english_filipino" ? s.mix : s.en);
const money = (centavos: number) => `PHP ${(centavos / 100).toFixed(2)}`;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const live = (ref: string, today: string) => ({ reference: `oroconnect-database:${ref}`, version: `live-${today}` });
const workflow = (topic: string) => ({ reference: `oroconnect-workflow:${topic}`, version: WORKFLOW_VERSION });

const FEE_NOTE: Say = {
  en: "Pay in person at the Barangay Hall when you claim it; there is no online payment.",
  fil: "Magbayad nang personal sa Barangay Hall sa pagkuha nito; walang online payment.",
  mix: "Magbayad in person sa Barangay Hall pag kinuha mo na; walang online payment.",
};
const NO_DATA: Say = {
  en: "That information is not available right now. Please contact or visit the barangay office.",
  fil: "Hindi pa available ang impormasyong iyan ngayon. Makipag-ugnayan o pumunta sa barangay office.",
  mix: "Hindi pa available ang information na iyan ngayon. Please contact o pumunta sa barangay office.",
};

function feeSay(d: DocInfo): Say {
  if (d.fee_centavos === null) return {
    en: `${d.name}: no fee has been published yet. Please ask the barangay office.`,
    fil: `${d.name}: wala pang nakatakdang bayad. Magtanong sa barangay office.`,
    mix: `${d.name}: wala pang published na fee. Ask the barangay office.`,
  };
  if (d.fee_centavos === 0) return {
    en: `${d.name} is free (${money(0)}).`, fil: `Libre ang ${d.name} (${money(0)}).`, mix: `Free ang ${d.name} (${money(0)}).`,
  };
  return { en: `${d.name}: ${money(d.fee_centavos)}.`, fil: `${d.name}: ${money(d.fee_centavos)}.`, mix: `${d.name}: ${money(d.fee_centavos)}.` };
}

const join = (parts: Say[], sep = " "): Say => ({
  en: parts.map((p) => p.en).join(sep), fil: parts.map((p) => p.fil).join(sep), mix: parts.map((p) => p.mix).join(sep),
});
const same = (s: string): Say => ({ en: s, fil: s, mix: s });

// Answers are read on a phone: short numbered steps, and only what was asked.
const DOCUMENT_FLOW: Say = {
  en: "1. Open Documents, then choose the document and purpose.\n2. Submit. It is In progress right away; no staff approval is needed.\n3. When it is Ready for pickup, claim it at the Barangay Hall. Bring a valid government ID and pay the fee there, if any.",
  fil: "1. Buksan ang Documents, saka piliin ang dokumento at layunin.\n2. Isumite. Agad itong In progress; hindi kailangan ng approval ng staff.\n3. Kapag Ready for pickup na, kunin ito sa Barangay Hall. Magdala ng valid na government ID at doon magbayad, kung may bayad.",
  mix: "1. Open Documents, then piliin ang document at purpose.\n2. I-submit. In progress agad ito; hindi kailangan ng approval ng staff.\n3. Pag Ready for pickup na, kunin sa Barangay Hall. Magdala ng valid government ID at doon magbayad, kung may fee.",
};
const DOCUMENT_CLAIM: Say = {
  en: "When it is Ready for pickup, claim it at the Barangay Hall. Bring a valid government ID.",
  fil: "Kapag Ready for pickup na, kunin ito sa Barangay Hall. Magdala ng valid na government ID.",
  mix: "Pag Ready for pickup na, kunin ito sa Barangay Hall. Magdala ng valid government ID.",
};
const DOCUMENT_STATUS: Say = {
  en: "Open My Requests to see its status: In progress, Ready for pickup or Released. You get a notice when it is ready.",
  fil: "Buksan ang My Requests para makita ang status: In progress, Ready for pickup o Released. Aabisuhan ka kapag handa na ito.",
  mix: "Open My Requests para makita ang status: In progress, Ready for pickup o Released. May notification ka pag ready na.",
};

const lookupFailed = (topic: string, today: string): Fact => ({ topic, say: NO_DATA, ...live(topic, today), actions: [] });

/** Requirements of several documents, with what they all share said once. */
function allRequirements(docs: DocInfo[]): Say {
  const shared = docs[0].requirements.filter((r) => docs.every((d) => d.requirements.includes(r)));
  const lines = docs.flatMap((d) => {
    const own = d.requirements.filter((r) => !shared.includes(r));
    return own.length ? [`${d.name}: ${own.join("; ")}.`] : [];
  });
  const text = (label: string) => [...(shared.length ? [`${label}: ${shared.join("; ")}.`] : []), ...lines].join("\n");
  return { en: text("For every document"), fil: text("Para sa lahat ng dokumento"), mix: text("Para sa lahat ng documents") };
}

async function documentFacts(u: Understood, src: LiveSources, feeNote = true): Promise<Fact[]> {
  const today = src.today();
  let docs: DocInfo[];
  try { docs = await src.documents(); } catch { return [lookupFailed("document_catalogue", today)]; }
  const source = live("document_types+document_fee_versions", today);
  const wanted = u.topics.filter((t) => (DOCUMENT_TOPICS as readonly string[]).includes(t));
  const reqsOf = (d: DocInfo): Say => ({ en: `Requirements for ${d.name}: ${d.requirements.join("; ")}.`, fil: `Mga kailangan para sa ${d.name}: ${d.requirements.join("; ")}.`, mix: `Requirements para sa ${d.name}: ${d.requirements.join("; ")}.` });

  if (wanted.length === 0) {
    // An overview of every document currently offered.
    if (docs.length === 0) return [{ topic: "documents", say: NO_DATA, ...source, actions: [] }];
    const fees = join(docs.map(feeSay));
    const say =
      u.intent === "fees" ? (feeNote ? join([fees, FEE_NOTE]) : fees)
      : u.intent === "requirements" ? allRequirements(docs)
      : u.intent === "claiming" ? join([DOCUMENT_CLAIM, FEE_NOTE])
      : u.intent === "status" ? DOCUMENT_STATUS
      : u.about?.includes("how") ? DOCUMENT_FLOW : join([DOCUMENT_FLOW, fees], "\n");
    return [{ topic: "documents", say, ...source, actions: ["documents", "requests"] }];
  }

  const facts: Fact[] = [];
  for (const name of wanted) {
    const d = docs.find((x) => x.name === name);
    if (!d) {
      facts.push({ topic: name, ...source, actions: [], say: {
        en: `${name} is not currently offered in OroConnect. Please contact the barangay office.`,
        fil: `Hindi kasalukuyang inaalok ang ${name} sa OroConnect. Makipag-ugnayan sa barangay office.`,
        mix: `Hindi currently offered ang ${name} sa OroConnect. Please contact the barangay office.` } });
      continue;
    }
    const note = d.fee_centavos ? FEE_NOTE : same("");
    const parts: Say[] =
      u.intent === "fees" ? [feeSay(d), note]
      : u.intent === "requirements" ? [reqsOf(d)]
      : u.intent === "claiming" ? [DOCUMENT_CLAIM, feeSay(d), note]
      : u.intent === "status" ? [DOCUMENT_STATUS]
      : [DOCUMENT_FLOW, feeSay(d)];
    const steps = parts[0] === DOCUMENT_FLOW;
    facts.push({ topic: name, say: join(parts.filter((p) => p.en !== ""), steps ? "\n" : " "), ...source, actions: ["documents", "requests"] });
  }
  return facts;
}

const APPOINTMENT_CHANGE: Say = {
  en: "To change the time, cancel it in My Appointments, then book again. Rescheduling is not available.",
  fil: "Para palitan ang oras, kanselahin ito sa My Appointments, saka mag-book muli. Walang direktang reschedule.",
  mix: "Para palitan ang time, i-cancel sa My Appointments, then mag-book ulit. Walang direct reschedule.",
};
const APPOINTMENT_STATUS: Say = {
  en: "Open My Appointments to see its date, time and status.",
  fil: "Buksan ang My Appointments para makita ang petsa, oras at status.",
  mix: "Open My Appointments para makita ang date, time at status.",
};

async function scheduleFact(u: Understood, src: LiveSources): Promise<Fact> {
  const today = src.today();
  const only = u.about?.includes("cancel") ? APPOINTMENT_CHANGE : u.intent === "status" ? APPOINTMENT_STATUS : null;
  if (only) return { topic: "appointments", say: only, ...workflow("appointments"), actions: ["appointment"] };
  const base: Say = {
    en: `1. Open Book Appointment and choose the official, your reason and a date.\n2. OroConnect gives you the earliest free ${APPOINTMENT_SLOT_MINUTES}-minute time from that date and confirms it right away; no staff approval is needed.\n3. See or cancel it in My Appointments.\n`,
    fil: `1. Buksan ang Book Appointment at piliin ang opisyal, dahilan at petsa.\n2. Ibibigay ng OroConnect ang pinakamaagang bakanteng ${APPOINTMENT_SLOT_MINUTES}-minutong oras mula sa petsang iyon at agad itong kumpirmado; hindi kailangan ng approval ng staff.\n3. Makikita o makakansela ito sa My Appointments.\n`,
    mix: `1. Open Book Appointment at piliin ang official, reason at date.\n2. Ibibigay ng OroConnect ang earliest free ${APPOINTMENT_SLOT_MINUTES}-minute time mula sa date na iyon at confirmed agad; hindi kailangan ng approval ng staff.\n3. Makikita o maka-cancel ito sa My Appointments.\n`,
  };
  let hours: Say;
  try {
    const s = await src.schedule(today);
    hours = s.is_unavailable
      ? { en: `Today (${today}) is not open for new appointments${s.note ? `: ${clip(s.note, 120)}` : ""}.`, fil: `Sarado para sa bagong appointment ngayon (${today})${s.note ? `: ${clip(s.note, 120)}` : ""}.`, mix: `Closed for new appointments ngayon (${today})${s.note ? `: ${clip(s.note, 120)}` : ""}.` }
      : { en: `Booking hours today (${today}): ${s.start} to ${s.end}. The office's own hours may differ.`, fil: `Oras ng booking ngayon (${today}): ${s.start} hanggang ${s.end}. Maaaring iba ang oras ng opisina.`, mix: `Booking hours ngayon (${today}): ${s.start} to ${s.end}. Maaaring iba ang office hours.` };
  } catch { hours = { en: "Current appointment hours are unavailable right now; the Book Appointment screen shows them.", fil: "Hindi available ngayon ang oras ng appointment; makikita ito sa Book Appointment.", mix: "Hindi available ngayon ang appointment hours; makikita sa Book Appointment screen." }; }
  return { topic: "appointments", say: join([base, hours], ""), ...live("appointment_working_hours", today), actions: ["appointment"] };
}

async function announcementFact(src: LiveSources): Promise<Fact> {
  const today = src.today();
  let rows: Notice[];
  try { rows = await src.announcements(); } catch { return lookupFailed("announcements", today); }
  const list = rows.slice(0, 3).map((r, i) => `${i + 1}. ${clip(r.title, 80)} — ${clip(r.message, 100)}`).join("\n");
  const say: Say = rows.length === 0
    ? { en: "There are no published announcements right now. New ones appear on the Home screen.", fil: "Walang nakapublish na anunsyo ngayon. Lalabas sa Home screen ang mga bago.", mix: "Walang published announcements ngayon. Lalabas sa Home screen ang mga bago." }
    : { en: `Latest announcements:\n${list}`, fil: `Pinakabagong anunsyo:\n${list}`, mix: `Latest announcements:\n${list}` };
  return { topic: "announcements", say, ...live("announcements", today), actions: ["announcements"] };
}

const REGISTRATION: Say = {
  en: `1. Take a photo of your ID (${SUPPORTED_ID_TYPES.length === 3 ? "National ID, Driver's License or Postal ID" : SUPPORTED_ID_TYPES.join(", ")}). A National ID can also be scanned by its QR code.\n2. Check your details.\n3. Verify your email with the one-time code (OTP), choose a password and submit. Barangay staff review it, then you are told in the app and by email.`,
  fil: "1. Kunan ng larawan ang ID mo (National ID, Driver's License o Postal ID). Puwede ring i-scan ang QR code ng National ID.\n2. Suriin ang mga detalye mo.\n3. I-verify ang email gamit ang one-time code (OTP), pumili ng password at isumite. Susuriin ito ng barangay staff, saka ka aabisuhan sa app at sa email.",
  mix: "1. Mag-take ng photo ng ID mo (National ID, Driver's License o Postal ID). Puwede ring i-scan ang QR code ng National ID.\n2. I-check ang details mo.\n3. I-verify ang email gamit ang one-time code (OTP), pumili ng password at i-submit. Ire-review ito ng barangay staff, then may notice ka sa app at email.",
};
const BARANGAY_CODE: Say = {
  en: `Register in the app as usual and type the verification code from the barangay office in its field. If it is valid and your name and birthdate match, your account is approved automatically. A code lasts ${env.verificationCode.validityDays} days. If it is wrong or expired, barangay staff review your registration instead.`,
  fil: `Magrehistro sa app gaya ng karaniwan at i-type ang verification code mula sa barangay office sa field nito. Kung valid ito at tugma ang pangalan at kaarawan mo, awtomatikong maa-approve ang account mo. ${env.verificationCode.validityDays} araw ang bisa ng code. Kung mali o expired, susuriin ng barangay staff ang rehistro mo.`,
  mix: `Mag-register sa app as usual at i-type ang verification code from the barangay office sa field nito. Kung valid at match ang name at birthdate mo, automatic na approved ang account mo. ${env.verificationCode.validityDays} days ang validity ng code. Kung mali o expired, barangay staff ang magre-review ng registration mo.`,
};
const FACE: Say = {
  en: "OroConnect does not use facial recognition, and does not ask for a face photo when you register. The app can read your ID to fill in the form, but it does not decide if the ID is real. Barangay staff check your ID photo and details.",
  fil: "Hindi gumagamit ang OroConnect ng facial recognition, at hindi humihingi ng larawan ng mukha sa pagrehistro. Kayang basahin ng app ang ID mo para punan ang form, pero hindi nito tinitiyak kung totoo ang ID. Ang barangay staff ang tumitingin sa larawan ng ID at mga detalye mo.",
  mix: "Walang facial recognition ang OroConnect, at hindi kailangan ng face photo sa pag-register. Kayang basahin ng app ang ID mo para ma-fill ang form, pero hindi nito dine-decide kung totoo ang ID. Barangay staff ang tumitingin sa ID photo at details mo.",
};
const PASSWORD: Say = {
  en: "Forgot your password? Use Forgot password on the Sign In screen.",
  fil: "Nakalimutan ang password? Gamitin ang Forgot password sa Sign In screen.",
  mix: "Forgot password? Gamitin ang Forgot password sa Sign In screen.",
};

function registrationSay(u: Understood): Say {
  const about = u.about ?? [];
  const parts: Say[] = [];
  if (about.includes("barangay_code")) parts.push(BARANGAY_CODE);
  if (about.includes("face")) parts.push(FACE);
  if (about.includes("password")) parts.push(PASSWORD);
  return parts.length ? join(parts, "\n") : REGISTRATION;
}

const COMPLAINTS: Say = {
  en: `1. Open Submit Complaint and choose a category: ${COMPLAINT_CATEGORIES.join(", ")}.\n2. Describe what happened. You can add a photo.\n3. It is recorded as Received right away. Staff review it; follow it in My Complaints.\nIn urgent danger, contact the emergency services directly.`,
  fil: `1. Buksan ang Submit Complaint at pumili ng kategorya: ${COMPLAINT_CATEGORIES.join(", ")}.\n2. Ilarawan ang nangyari. Puwedeng maglagay ng larawan.\n3. Agad itong naitatala bilang Received. Susuriin ito ng staff; subaybayan sa My Complaints.\nKung may agarang panganib, direktang tumawag sa emergency services.`,
  mix: `1. Open Submit Complaint at pumili ng category: ${COMPLAINT_CATEGORIES.join(", ")}.\n2. Ilarawan ang nangyari. Puwedeng mag-attach ng photo.\n3. Recorded agad ito as Received. Ire-review ng staff; i-follow sa My Complaints.\nKung may urgent danger, direktang tumawag sa emergency services.`,
};
const COMPLAINT_STATUS: Say = {
  en: "Open My Complaints to see its status and the staff reply: Received, Under review, In progress, Resolved or Closed.",
  fil: "Buksan ang My Complaints para makita ang status at sagot ng staff: Received, Under review, In progress, Resolved o Closed.",
  mix: "Open My Complaints para makita ang status at reply ng staff: Received, Under review, In progress, Resolved o Closed.",
};

const NOTIFICATIONS: Say = {
  en: "You get notices in the app (the bell on Home) when your registration, document request, appointment or complaint changes. Important updates are also sent by email, so check your spam folder. SMS text messages are not offered.",
  fil: "May abiso ka sa app (ang bell sa Home) kapag nagbago ang rehistro, document request, appointment o reklamo mo. Ipinapadala rin sa email ang mahahalagang update, kaya tingnan ang spam folder. Walang SMS text messages.",
  mix: "May notice ka sa app (ang bell sa Home) pag nagbago ang registration, document request, appointment o complaint mo. Naka-email din ang important updates, kaya check ang spam folder. Walang SMS text messages.",
};

const NOTIFICATIONS_WITH_SMS: Say = {
  en: "You get notices in the app (the bell on Home) when your registration, document request, appointment or complaint changes. Important updates also go by SMS to the mobile number in your profile, with a reminder on the day of an appointment. News about your registration is also sent by email.",
  fil: "May abiso ka sa app (ang bell sa Home) kapag nagbago ang rehistro, document request, appointment o reklamo mo. May SMS din sa mobile number na nasa profile mo para sa mahahalagang update, at paalala sa araw ng appointment. Ini-email din ang balita tungkol sa rehistro mo.",
  mix: "May notice ka sa app (ang bell sa Home) pag nagbago ang registration, document request, appointment o complaint mo. May SMS din sa mobile number sa profile mo para sa important updates, at reminder sa araw ng appointment. Naka-email din ang registration updates.",
};

const TRACKING: Say = {
  en: "Open the Requests tab to see your documents, appointments and complaints with their status. Tap one to see more. You also get a notice when staff update it.",
  fil: "Buksan ang Requests tab para makita ang status ng mga dokumento, appointment at reklamo mo. I-tap ang isa para sa detalye. Aabisuhan ka rin kapag in-update ito ng staff.",
  mix: "Open the Requests tab para makita ang status ng documents, appointments at complaints mo. I-tap ang isa para sa details. May notice ka rin pag in-update ng staff.",
};

const STAFF: Say = {
  en: "The barangay staff process document requests, manage the appointment schedule, and review and investigate complaints. Once your account is verified, you do not need approval for each request.",
  fil: "Ang barangay staff ang nagpoproseso ng mga document request, namamahala sa iskedyul ng appointment, at nag-iimbestiga ng mga reklamo. Kapag verified na ang account mo, hindi mo na kailangan ng approval sa bawat request.",
  mix: "Ang barangay staff ang nagpo-process ng document requests, namamahala sa appointment schedule, at nag-iimbestiga ng complaints. Pag verified na ang account mo, hindi mo na kailangan ng approval sa bawat request.",
};

const NAVIGATION: Say = {
  en: "Use the buttons below to open the screen you need. Opening a screen does not submit anything.",
  fil: "Gamitin ang mga button sa ibaba para buksan ang kailangan mong screen. Walang isinusumite kapag nagbukas ng screen.",
  mix: "Gamitin ang buttons sa ibaba para i-open ang screen na kailangan mo. Walang sine-submit pag nag-open ng screen.",
};

const OFFICE: Say = {
  en: "OroConnect does not store the barangay office's contact numbers or office hours. Please visit the Barangay Hall or check the announcements.",
  fil: "Hindi nakatago sa OroConnect ang contact number at oras ng opisina ng barangay. Pumunta sa Barangay Hall o tingnan ang mga anunsyo.",
  mix: "Hindi naka-store sa OroConnect ang contact numbers at office hours ng barangay. Pumunta sa Barangay Hall o check ang announcements.",
};

const PAYMENTS: Say = {
  en: "There is no online payment. Pay in person at the Barangay Hall when you claim the document; staff give you a receipt.",
  fil: "Walang online payment. Magbayad nang personal sa Barangay Hall sa pagkuha ng dokumento; bibigyan ka ng staff ng resibo.",
  mix: "Walang online payment. Magbayad in person sa Barangay Hall pag kinuha mo na ang document; bibigyan ka ng staff ng receipt.",
};

export async function buildFacts(u: Understood, src: LiveSources): Promise<Fact[]> {
  const facts: Fact[] = [];
  const documentsAsked = u.topics.some((t) => t === "documents" || (DOCUMENT_TOPICS as readonly string[]).includes(t));
  if (documentsAsked) facts.push(...(await documentFacts(u, src)));
  const paymentsOnly = !documentsAsked && u.topics.includes("payments");
  // "Where is my complaint status?" is about the complaint; the general tracking answer would repeat it.
  const about = u.topics.some((t) => ["appointments", "complaints"].includes(t)) || documentsAsked;
  for (const topic of u.topics) {
    if (topic === "tracking" && about && !u.staff) continue;
    if (topic === "payments") {
      facts.push({ topic, say: PAYMENTS, ...workflow("payments"), actions: [] });
      if (paymentsOnly) facts.push(...(await documentFacts({ ...u, topics: ["documents"], intent: "fees" }, src, false)));
    } else if (topic === "registration") facts.push({ topic, say: registrationSay(u), ...workflow("registration"), actions: [] });
    else if (topic === "appointments") facts.push(await scheduleFact(u, src));
    else if (topic === "complaints") facts.push({ topic, say: u.intent === "status" ? COMPLAINT_STATUS : COMPLAINTS, ...workflow("complaints"), actions: ["complaint", "requests"] });
    else if (topic === "announcements") facts.push(await announcementFact(src));
    else if (topic === "notifications") facts.push({ topic, say: src.sms ? NOTIFICATIONS_WITH_SMS : NOTIFICATIONS, ...workflow("notifications"), actions: ["notifications"] });
    else if (topic === "tracking") facts.push({ topic, say: u.staff ? STAFF : TRACKING, ...workflow("tracking"), actions: ["requests"] });
    else if (topic === "navigation") facts.push({ topic, say: NAVIGATION, ...workflow("navigation"), actions: [...ACTIONS] });
    else if (topic === "barangay_services") facts.push({ topic, say: OFFICE, ...workflow("barangay_services"), actions: ["announcements"] });
  }
  return facts;
}

// -- Reply ----------------------------------------------------------------------

const BLOCKED: Say = {
  en: "Please ask a general service question. Do not send personal information, ID numbers or photos, passwords, OTPs, verification codes or tokens in chat.",
  fil: "Magtanong ng pangkalahatang tanong tungkol sa serbisyo. Huwag magpadala ng personal na impormasyon, ID number o larawan, password, OTP, verification code o token sa chat.",
  mix: "Magtanong ng general service question. Huwag magpadala ng personal information, ID number o photo, password, OTP, verification code o token sa chat.",
};
const FALLBACK: Say = {
  en: "I can help with documents, fees, registration, appointments, complaints, notifications and announcements. Which one? For anything else, please ask the barangay office.",
  fil: "Matutulungan kita sa dokumento, bayad, pagpaparehistro, appointment, reklamo, abiso at anunsyo. Alin dito? Para sa iba pa, magtanong sa barangay office.",
  mix: "Matutulungan kita sa documents, fees, registration, appointments, complaints, notifications at announcements. Alin dito? Para sa iba pa, magtanong sa barangay office.",
};
const PRIVACY = "Questions are answered from public barangay service information. Nothing you type is stored or sent to any AI service.";

export async function answerQuestion(question: string, context: string | null = null, src: LiveSources = liveSources): Promise<OroBotAnswer & { privacy: string }> {
  const u = understand(question, context);
  if (u.sensitive) {
    return { answer: pick(u.language, BLOCKED), mode: "privacy_blocked", context_service: null, language: u.language, sources: [], actions: [], privacy: PRIVACY };
  }
  const facts = await buildFacts(u, src);
  if (facts.length === 0) {
    return { answer: pick(u.language, FALLBACK), mode: "guide_unavailable", context_service: null, language: u.language, sources: [], actions: [], privacy: PRIVACY };
  }
  const texts = facts.map((f) => pick(u.language, f.say));
  const actions = [...new Set(facts.flatMap((f) => f.actions))].slice(0, ACTIONS.length);
  const known = facts.find((f) => TOPICS.includes(f.topic));
  return {
    answer: texts.join("\n\n"),
    mode: "guide",
    context_service: known?.topic ?? u.topics[0] ?? null,
    language: u.language,
    sources: facts.map((f, i) => ({ reference: f.reference, version: f.version, sha256: sha256Hex(texts[i]) })),
    actions,
    privacy: PRIVACY,
  };
}
