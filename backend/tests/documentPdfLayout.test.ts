import assert from "node:assert/strict";
import { test } from "node:test";
import { fitText, LayoutError, normalizePurok, renderOnTemplate } from "../src/services/documentPdfService.ts";

// Rendering uses only the installed templates and synthetic values; nothing is read from or written to the database.

test("a leading 'Purok' label is dropped because the form already prints it", () => {
  assert.equal(normalizePurok("Purok 3"), "3");
  assert.equal(normalizePurok("PUROK: Sampaguita"), "Sampaguita");
  assert.equal(normalizePurok("purok no. 5"), "5");
  assert.equal(normalizePurok("  Rosal   Norte "), "Rosal Norte");
  assert.equal(normalizePurok("Purok"), "Purok", "a value that is only the label is printed as stored");
  assert.equal(normalizePurok("Purokan"), "Purokan", "only the label is removed, not part of a name");
});

test("fitText keeps legacy behaviour for fields without a minimum size, shrinks first when allowed", () => {
  const w = (size: number) => size * 10; // 10 em wide
  assert.deepEqual(fitText(w, { size: 10, max: 100 }), { size: 10, squeeze: 100 });
  assert.deepEqual(fitText(w, { size: 10, max: 60 }), { size: 10, squeeze: 60 });
  assert.equal(fitText(w, { size: 10, max: 50 }), null, "below 55% a plain field is refused, as before");
  const small = fitText(w, { size: 10, max: 60, minSize: 6 });
  assert.ok(small && small.size === 7 && small.squeeze === 85.71, "a shrinkable field gets smaller type before it is condensed");
  assert.deepEqual(fitText(w, { size: 10, max: 60, minSize: 7.5 }), { size: 7.5, squeeze: 80 }, "at the smallest size it condenses");
  assert.equal(fitText(w, { size: 10, max: 20, minSize: 6 }), null);
  assert.equal(fitText(w, { size: 10, max: 50, minSize: 6, overflow: { y: 0, size: 8, right: 100, maxWidth: 50 } }), null, "a field with an overflow position moves there instead of being condensed");
});

const base = { full_name: "Synthetic Resident Test", age: "36", house_no: "12", purpose: "Employment Requirement", issue_day: "21", issue_month: "December" };

test("Certification and Indigency print realistic Purok values without refusing", async () => {
  for (const purok of ["3", "Purok 3", "Rosal", "Mabini", "Orchid", "Sampaguita", "Purok Sampaguita Heights"]) {
    for (const kind of ["certification", "indigency"] as const) {
      const out = await renderOnTemplate(kind, { ...base, purok }, { issuedOn: "2026-12-21", official: true });
      assert.equal(new TextDecoder().decode(out.bytes.slice(0, 5)), "%PDF-");
    }
  }
});

test("a Purok that cannot be made to fit its blank is refused rather than printed over the form", async () => {
  await assert.rejects(
    renderOnTemplate("certification", { ...base, purok: "Sampaguita Heights Extension Annex Purok Eleven Norte" }, { issuedOn: "2026-12-21", official: true }),
    (e: unknown) => e instanceof LayoutError && e.field === "purok",
  );
});

test("Business Clearance prints the New / Renewal mark", async () => {
  const biz = { business_name: "SYNTHETIC Store", business_location: "Purok Test", owner_manager: "Synthetic Owner", postal_address: "SYNTHETIC", issue_day: "21", issue_month: "December" };
  for (const mark of [{ new_mark: "X", renewal_mark: "" }, { new_mark: "", renewal_mark: "X" }]) {
    const out = await renderOnTemplate("business_clearance", { ...biz, ...mark }, { issuedOn: "2026-12-21", official: true });
    assert.equal(new TextDecoder().decode(out.bytes.slice(0, 5)), "%PDF-");
  }
});
