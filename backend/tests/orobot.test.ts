import assert from "node:assert/strict";
import { test } from "node:test";
import { answerQuestion, OroBotInputError, understand, type LiveSources } from "../src/services/orobotService.ts";

// Synthetic stand-ins for the live Neon data. Changing them changes the answers: nothing is hardcoded in the engine.
function sources(over: Partial<LiveSources> = {}, fees = { cert: 7000 as number | null, biz: 15000 as number | null, ind: 0 as number | null }): LiveSources {
  return {
    today: () => "2030-03-04",
    documents: async () => [
      { name: "Barangay Business Clearance", fee_centavos: fees.biz, requirements: ["A verified OroConnect resident account", "Business name (SYNTHETIC)"] },
      { name: "Barangay Certification", fee_centavos: fees.cert, requirements: ["A verified OroConnect resident account", "A stated purpose for the certification"] },
      { name: "Certificate of Indigency", fee_centavos: fees.ind, requirements: ["A verified OroConnect resident account", "A stated purpose for the certificate"] },
    ],
    schedule: async () => ({ start: "08:00", end: "17:00", is_unavailable: false, note: "" }),
    announcements: async () => [{ title: "Synthetic clean-up drive", message: "Saturday morning at the covered court." }],
    ...over,
  };
}
const ask = (q: string, ctx: string | null = null, src = sources()) => answerQuestion(q, ctx, src);

test("English, Filipino and Taglish are recognised and answered in kind", async () => {
  assert.equal(understand("How much is the barangay certification?", null).language, "english");
  assert.equal(understand("Magkano ang sertipikasyon?", null).language, "filipino");
  assert.equal(understand("Paano mag-book ng appointment? Can I cancel it?", null).language, "mixed_english_filipino");
  const en = await ask("How much is the Barangay Certification?");
  const fil = await ask("Magkano ang Barangay Certification?");
  const mix = await ask("Magkano ang fee ng Barangay Certification, how do I pay?");
  assert.match(en.answer, /Barangay Certification: PHP 70\.00/);
  assert.match(fil.answer, /Barangay Certification: PHP 70\.00/);
  assert.match(fil.answer, /Magbayad nang personal/);
  assert.match(mix.answer, /Magbayad in person/);
  assert.equal(en.mode, "guide");
  assert.equal(en.context_service, "Barangay Certification");
});

test("common spelling mistakes still reach the right topic", async () => {
  for (const [q, topic] of [
    ["how much is the certfication", "Barangay Certification"],
    ["magkno ang indigensi", "Certificate of Indigency"],
    ["requirments for bussiness clearence", "Barangay Business Clearance"],
    ["how do i make an apointment", "appointments"],
    ["paano magrehistro", "registration"],
    ["how to regestration", "registration"],
    ["any anunsyo today", "announcements"],
    ["where is my reklamo status", "complaints"],
  ] as const) {
    const a = await ask(q);
    assert.equal(a.mode, "guide", q);
    assert.ok(understand(q, null).topics.includes(topic), `${q} -> ${understand(q, null).topics}`);
  }
});

test("fees and requirements come from the live data, so changing the data changes the answer", async () => {
  const a = await ask("How much is the Barangay Certification?", null, sources({}, { cert: 12345, biz: 1, ind: 0 }));
  assert.match(a.answer, /PHP 123\.45/);
  const free = await ask("magkano ang Certificate of Indigency", null);
  assert.match(free.answer, /Libre ang Certificate of Indigency \(PHP 0\.00\)/);
  const none = await ask("how much is the barangay certification", null, sources({}, { cert: null, biz: null, ind: null }));
  assert.match(none.answer, /no fee has been published yet/);
  assert.doesNotMatch(none.answer, /PHP \d/);
  const req = await ask("What are the requirements for the Barangay Business Clearance?");
  assert.match(req.answer, /Business name \(SYNTHETIC\)/);
  assert.ok(req.sources.every((s) => /^[a-f0-9]{64}$/.test(s.sha256) && s.reference && s.version));
  assert.match(req.sources[0].reference, /^oroconnect-database:/);
});

test("when live data is unavailable the answer says so and sends the resident to the barangay office", async () => {
  const broken = sources({ documents: async () => { throw new Error("db down"); }, announcements: async () => { throw new Error("db down"); } });
  const fee = await ask("how much is the certification", null, broken);
  assert.match(fee.answer, /not available right now.*barangay office/i);
  assert.doesNotMatch(fee.answer, /PHP/);
  const notice = await ask("any announcements?", null, broken);
  assert.match(notice.answer, /barangay office/i);
});

test("published announcements are listed; an empty list is stated plainly", async () => {
  const a = await ask("What are the latest announcements?");
  assert.match(a.answer, /Synthetic clean-up drive/);
  assert.deepEqual(a.actions, ["announcements"]);
  const none = await ask("announcements", null, sources({ announcements: async () => [] }));
  assert.match(none.answer, /no published announcements/);
});

test("appointment guidance: same-day assignment, cancel and rebook, no direct rescheduling, scheduling hours from the data", async () => {
  const a = await ask("How do I book an appointment?");
  assert.match(a.answer, /gives you the earliest free 30-minute time/);
  assert.match(a.answer, /confirms it right away; no staff approval is needed/);
  assert.match(a.answer, /2030-03-04\): 08:00 to 17:00/);
  assert.match(a.answer, /office's own hours may differ/);
  assert.deepEqual(a.actions, ["appointment"]);
  const closed = await ask("appointment", null, sources({ schedule: async () => ({ start: "08:00", end: "17:00", is_unavailable: true, note: "Sunday is closed." }) }));
  assert.match(closed.answer, /not open for new appointments: Sunday is closed/);
  const resched = await ask("Can I reschedule my appointment?");
  assert.equal(resched.answer, "To change the time, cancel it in My Appointments, then book again. Rescheduling is not available.");
});

test("registration guidance covers OTP, accepted IDs, the barangay code and manual review, and claims no face check, liveness or proof that an ID is real", async () => {
  const a = await ask("How do I register?");
  for (const re of [/one-time code \(OTP\)/, /National ID, Driver's License or Postal ID/, /Barangay staff review/, /by email/]) assert.match(a.answer, re);
  assert.doesNotMatch(a.answer, /liveness|OCR/i);
  const code = await ask("How do I use my verification code?");
  for (const re of [/verification code/, /approved automatically/, /14 days/, /staff review/]) assert.match(code.answer, re);
  const expired = await ask("What happens if my code expired?");
  assert.match(expired.answer, /expired, barangay staff review your registration/);
  assert.match((await ask("I forgot my password")).answer, /Use Forgot password on the Sign In screen/);
  const face = await ask("Do you use face recognition or OCR?");
  assert.match(face.answer, /does not use facial recognition,/); assert.match(face.answer, /does not decide if the ID is real/); assert.match(face.answer, /does not ask for a face photo/); assert.doesNotMatch(a.answer, /yourself/);
});

test("document guidance: in progress at submission, staff prepare it, tracking and in-person claiming, no online payment", async () => {
  const a = await ask("How do I request a document?");
  assert.match(a.answer, /In progress right away; no staff approval is needed/);
  assert.doesNotMatch(a.answer, /PHP/, "fees are for a question about fees");
  assert.match((await ask("Where is my document status?")).answer, /My Requests to see its status: In progress, Ready for pickup or Released/);
  assert.doesNotMatch(a.answer, /Pending/);
  assert.match(a.answer, /Ready for pickup/);
  assert.match(a.answer, /pay the fee there/);
  assert.doesNotMatch(a.answer, /automatic(ally)? approv/i);
  const pay = await ask("Can I pay online with GCash?");
  assert.match(pay.answer, /no online payment/i);
  assert.match(pay.answer, /PHP 70\.00/);
  const claim = await ask("How do I claim my certificate?");
  assert.match(claim.answer, /claim it at the Barangay Hall/);
});

test("complaint and notification guidance; SMS is not offered", async () => {
  const c = await ask("How do I file a complaint with a photo?");
  assert.match(c.answer, /Infrastructure, Public Safety, Sanitation, Noise, Others/);
  assert.match(c.answer, /You can add a photo/);
  assert.match(c.answer, /recorded as Received right away/);
  assert.match(c.answer, /Staff review it/);
  const n = await ask("Will I get an SMS or email notification?");
  assert.match(n.answer, /SMS text messages are not offered/);
  assert.match(n.answer, /sent by email/);
  assert.doesNotMatch(n.answer, /SMS (alerts? )?(are|is) (available|sent)/i);
});

test("answers stay short enough to read on a phone, in all three languages", async () => {
  for (const q of [
    "How do I request a document?", "Paano mag-request ng dokumento?", "Paano mag-request ng document, can I?", "How do I get a Barangay Certification?", "documents",
    "What are the requirements?", "How do I book an appointment?", "Paano magpa-appointment?", "Paano mag-book ng appointment, can I?", "Can I cancel my appointment?",
    "How do I register?", "Paano magrehistro?", "Paano mag-register, can I?", "How do I use my verification code?", "Paano gamitin ang verification code?",
    "How do I file a complaint?", "Paano magreklamo?", "Will I get an SMS notification?", "How do I track my request?", "What do barangay staff do with my request?", "Can I pay online?", "hello",
  ]) {
    const { answer } = await ask(q);
    assert.ok(answer.length <= 400, `${answer.length} characters: ${q}`);
    assert.doesNotMatch(answer, / \n|\n |undefined/, q);
  }
});

test("a follow-up continues the previous topic", async () => {
  const a = await ask("how much?", "Barangay Business Clearance");
  assert.match(a.answer, /Barangay Business Clearance: PHP 150\.00/);
  assert.equal(a.context_service, "Barangay Business Clearance");
  const r = await ask("what do I need?", "Certificate of Indigency");
  assert.match(r.answer, /stated purpose for the certificate/);
});

test("unsupported questions get a helpful fallback and never an invented answer", async () => {
  const a = await ask("What is the weather tomorrow and who won the game?");
  assert.equal(a.mode, "guide_unavailable");
  assert.match(a.answer, /barangay office/);
  assert.deepEqual(a.sources, []);
  const office = await ask("What is the barangay office phone number and opening hours?");
  assert.match(office.answer, /does not store the barangay office's contact numbers or office hours/);
  assert.doesNotMatch(office.answer, /\d{3}[- ]\d{4}/);
});

test("privacy: personal data, secrets and verification codes are refused before any lookup", async () => {
  let looked = 0;
  const spy = sources({ documents: async () => { looked++; return []; } });
  for (const q of [
    "my email is juan@example.invalid",
    "call me at 09171234567",
    "my password is hunter22",
    "OTP: 123456 for my account",
    "my verification code is K7M4X9QP2T",
    "use code K7M4-X9QP-2T please",
    "code: abcd1234",
    "pangalan ko si Juan",
    "see https://example.invalid/me",
    "my api key is sk-abcdefghijklmnop12",
  ]) {
    const a = await answerQuestion(q, null, spy);
    assert.equal(a.mode, "privacy_blocked", q);
    assert.deepEqual(a.sources, []);
    assert.doesNotMatch(a.answer, /hunter22|K7M4|09171234567|juan@/);
  }
  assert.equal(looked, 0);
});

test("empty, oversized, control-character and unknown-context requests are rejected", async () => {
  for (const q of ["", "   ", "x".repeat(501), "hello\u0000world"]) await assert.rejects(ask(q), OroBotInputError);
  await assert.rejects(ask("hello", "not-a-topic"), OroBotInputError);
  assert.equal((await ask("a".repeat(500) + "")).mode, "guide_unavailable");
});

test("answers are read-only: the engine only ever calls the read functions it is given", async () => {
  const calls: string[] = [];
  const spy: LiveSources = {
    today: () => "2030-03-04",
    documents: async () => { calls.push("documents"); return []; },
    schedule: async () => { calls.push("schedule"); return { start: "08:00", end: "17:00", is_unavailable: false, note: "" }; },
    announcements: async () => { calls.push("announcements"); return []; },
  };
  await answerQuestion("book an appointment, cancel it, request a document and file a complaint", null, spy);
  assert.ok(calls.every((c) => ["documents", "schedule", "announcements"].includes(c)));
});

test("staff-role questions get the staff explanation alone, in English, Filipino and Taglish", async () => {
  const cases: [string, RegExp][] = [
    ["Who processes my request and what do staff do?", /barangay staff process document requests[\s\S]*manage the appointment schedule[\s\S]*investigate complaints[\s\S]*do not need approval for each request/],
    ["What do barangay staff do with my request?", /barangay staff process document requests/],
    ["Who handles my appointment, document and complaint?", /barangay staff process document requests/],
    ["Sino ang nagpoproseso ng request ko at ano ang ginagawa ng staff?", /barangay staff ang nagpoproseso[\s\S]*namamahala sa iskedyul[\s\S]*nag-iimbestiga[\s\S]*hindi mo na kailangan ng approval/],
    ["Sino ang nagpo-process ng document request ko and what do staff do?", /nagpo-process ng document requests[\s\S]*nag-iimbestiga ng complaints[\s\S]*hindi mo na kailangan ng approval/],
  ];
  for (const [q, expected] of cases) {
    const a = await ask(q);
    assert.match(a.answer, expected, q);
    assert.equal(a.context_service, "tracking", q);
    assert.doesNotMatch(a.answer, /PHP \d|Barangay Certification:|Registration:|Pagpaparehistro:/, `${q} must not drag in fees or registration`);
    assert.equal(a.mode, "guide", q);
  }
  // The staff phrasing is a topic of its own: an ordinary status question still gets the plain tracking answer.
  const status = await ask("How do I track my request?");
  assert.doesNotMatch(status.answer, /staff process document requests/);
});

test("registration with a barangay verification code is answered without unrelated document fees", async () => {
  for (const [q, marker] of [
    ["How do I register with a barangay verification code?", /approved automatically/],
    ["I have a barangay verification code. How can I register?", /approved automatically/],
    ["Paano magrehistro gamit ang barangay verification code?", /awtomatikong maa-approve/],
    ["Paano mag-register using the barangay verification code, can I?", /automatic na approved/],
    ["Saan ilalagay ang verification code kapag magrehistro?", /awtomatikong maa-approve|automatic na approved/],
  ] as [string, RegExp][]) {
    const u = understand(q, null);
    assert.deepEqual(u.topics, ["registration"], `${q} -> ${u.topics}`);
    const a = await ask(q);
    assert.match(a.answer, marker, q);
    assert.match(a.answer, /14|14 araw|14 days/, q);
    assert.doesNotMatch(a.answer, /PHP|Barangay Certification|Certificate of Indigency|Business Clearance|fee/i, `${q} must not include document information`);
    assert.equal(a.context_service, "registration", q);
  }
  // Typo tolerance still works for real typos, but a different known word is not "corrected" into a document.
  assert.ok(understand("how much is the certfication", null).topics.includes("Barangay Certification"));
  assert.ok(!understand("verification", null).topics.includes("Barangay Certification"));
});
