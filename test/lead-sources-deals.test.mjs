// Lead Sources: opportunities and sales per lead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dealOutcomes, attachOutcomes } from "../netlify/functions/lead-sources.mjs";
import { STAGES } from "../netlify/functions/sales-funnel-data.mjs";

const at = (sid, d) => ({ [`hs_v2_date_entered_${sid}`]: d });
const deal = (id, props) => ({ id, properties: { dealname: `Deal ${id}`, ...props } });

test("a deal that reached Deposit Paid is a sale, dated when it got there", () => {
  const out = dealOutcomes([deal("1", { pd_program: "Fall Semester", ...at(STAGES.af[0], "2026-08-01T00:00:00Z"), ...at(STAGES.dp[0], "2026-09-10T00:00:00Z") })], new Map([["1", "c1"]]));
  assert.deepEqual(out.get("c1"), { stage: "sale", at: "2026-09-10T00:00:00Z", name: "Fall Semester" });
});

test("Closed Won without Deposit Paid is still a sale; opportunity-only is an opp", () => {
  const out = dealOutcomes([
    deal("1", at(STAGES.cw[2], "2026-10-01T00:00:00Z")),
    deal("2", at(STAGES.af[1], "2026-10-05T00:00:00Z")),
  ], new Map([["1", "c1"], ["2", "c2"]]));
  assert.equal(out.get("c1").stage, "sale");
  assert.equal(out.get("c2").stage, "opp");
});

test("a lead with two deals gets the furthest one", () => {
  const out = dealOutcomes([
    deal("1", at(STAGES.af[0], "2026-07-01T00:00:00Z")),
    deal("2", at(STAGES.dp[1], "2026-11-01T00:00:00Z")),
    deal("3", at(STAGES.af[0], "2026-06-01T00:00:00Z")),
  ], new Map([["1", "c1"], ["2", "c1"], ["3", "c1"]]));
  assert.equal(out.get("c1").stage, "sale");
});

test("deals with no student contact, or no opp/sale stage, are ignored", () => {
  const out = dealOutcomes([deal("1", at(STAGES.dp[0], "2026-07-01T00:00:00Z")), deal("2", {})], new Map([["2", "c2"]]));
  assert.equal(out.size, 0);
});

test("attachOutcomes marks only leads whose contact owns the deal", () => {
  const leads = attachOutcomes([{ id: "c1" }, { id: "c9" }, { id: null }], new Map([["c1", { stage: "sale", at: "2026-09-10T00:00:00Z", name: "Fall Semester" }]]));
  assert.deepEqual(leads.map((l) => l.deal), ["sale", "", ""]);
  assert.equal(leads[0].dealName, "Fall Semester");
});
