// Lexy error & user feedback reporting backend (Snapback 6).
//
// Access & privacy model:
// - Anonymous Lexy installs authenticate via `POST /auth/guest` and submit
//   reports via `POST /v1/op/submitReport` with a persistent anonymous
//   `device_id`.
// - Every report row carries `actor_id` (the submitting device's guest actor)
//   and `admin_actor` (stamped server-side from the immutable `admin_seat`
//   singleton claimed once after deployment by the developer's password
//   account).
// - `visibleToActorFields: ["actor_id", "admin_actor"]` guarantees in Rust
//   that no device can ever read another device's reports, while the admin
//   account can query, filter, search (FTS5), and triage reports across all
//   devices.
import {
  collection,
  defineEnum,
  defineQuery,
  defineSchema,
  f,
  group,
} from "@expo/snapback6/schema";

export const app = defineSchema({
  releaseId: 1,
  allowGuests: true,
  opsOnly: true,
  autoIndexes: true,
  enums: {
    Trigger: defineEnum(["auto", "user"]),
    TriageStatus: defineEnum(["open", "triaged", "resolved", "ignored"]),
  },
  appReasons: {
    1001: "ADMIN_ALREADY_CLAIMED",
    1002: "ADMIN_NOT_INITIALIZED",
    1003: "DUPLICATE_REPORT",
    1004: "REPORT_NOT_FOUND",
  },
  groups: {
    reports: group({
      audience: "Everyone",
      opsOnly: true,
      collections: {
        admin_seat: collection({
          visibleToActorFields: ["admin_actor"],
          immutableWhen: { claimed: true, code: "ADMIN_ALREADY_CLAIMED" },
          fields: {
            admin_actor: f.account({ required: true }),
            claimed: f.bool({ required: true }),
            claimed_at: f.int({ default: "nowMs" }),
          },
        }),
        reports: collection({
          visibleToActorFields: ["actor_id", "admin_actor"],
          lazy: { holdNewest: 2, maxRows: 500 },
          fields: {
            actor_id: f.account({ required: true }),
            admin_actor: f.account({ required: true }),
            device_id: f.text({ minChars: 8, maxLen: 64, required: true }),
            trigger: f.enum("Trigger", { required: true }),
            category: f.text({ minChars: 1, maxLen: 64, required: true }),
            fingerprint: f.text({ minChars: 1, maxLen: 160, required: true }),
            user_note: f.text({ maxLen: 4000 }),
            user_car: f.text({ maxLen: 200 }),
            vehicle_summary: f.text({ maxLen: 256 }),
            app_version: f.text({ minChars: 1, maxLen: 64, required: true }),
            error_summary: f.text({ maxLen: 1000 }),
            meta_json: f.text({ maxLen: 30000 }),
            trace_json: f.text({ maxLen: 30000 }),
            snapshots_json: f.text({ maxLen: 30000 }),
            triage_status: f.enum("TriageStatus", { required: true }),
            created_at: f.int({ default: "nowMs", required: true }),
          },
          indexes: [
            ["created_at"],
            ["device_id", "created_at"],
            ["trigger", "created_at"],
            ["fingerprint", "created_at"],
            ["triage_status", "created_at"],
          ],
          ftsIndexes: [
            {
              fields: [
                "user_note",
                "user_car",
                "vehicle_summary",
                "error_summary",
                "category",
              ],
              tokenizer: "porter",
            },
          ],
        }),
      },
    }),
  },
  queries: {
    listReports: defineQuery({
      audience: "Authenticated",
      readsGroups: ["reports"],
      params: {
        trigger: f.enumRef("Trigger"),
        triage_status: f.enumRef("TriageStatus"),
        device_id: "Text",
        fingerprint: "Text",
      },
      plan: {
        collection: "reports",
        filters: [
          { field: "trigger", op: "Eq", param: "trigger", optional: true },
          { field: "triage_status", op: "Eq", param: "triage_status", optional: true },
          { field: "device_id", op: "Eq", param: "device_id", optional: true },
          { field: "fingerprint", op: "Eq", param: "fingerprint", optional: true },
        ],
        orderBy: [{ field: "created_at", descending: true }],
        defaultLimit: 50,
        maxLimit: 200,
      },
    }),
    searchReports: defineQuery({
      audience: "Authenticated",
      readsGroups: ["reports"],
      params: {
        q: "Text",
        trigger: f.enumRef("Trigger"),
        triage_status: f.enumRef("TriageStatus"),
      },
      plan: {
        collection: "reports",
        filters: [
          {
            fields: [
              "user_note",
              "user_car",
              "vehicle_summary",
              "error_summary",
              "category",
            ],
            op: "WordsPrefix",
            param: "q",
            optional: true,
          },
          { field: "trigger", op: "Eq", param: "trigger", optional: true },
          { field: "triage_status", op: "Eq", param: "triage_status", optional: true },
        ],
        orderBy: [{ field: "created_at", descending: true }],
        defaultLimit: 50,
        maxLimit: 200,
      },
    }),
    getReport: defineQuery({
      audience: "Authenticated",
      readsGroups: ["reports"],
      params: { id: "Text" },
      plan: {
        collection: "reports",
        keyParam: "id",
        filters: [],
        single: true,
      },
    }),
  },
  rateLimits: {
    auth: { perIp: { max: 10, windowSecs: 60, burst: 5 } },
    ops: {
      submitReport: {
        perAccount: { max: 15, windowSecs: 3600, burst: 5 },
        perIp: { max: 40, windowSecs: 3600, burst: 10 },
      },
      claimAdmin: { perIp: { max: 3, windowSecs: 3600 } },
      setTriageStatus: { perAccount: { max: 120, windowSecs: 60 } },
    },
    queries: {
      listReports: { perAccount: { max: 120, windowSecs: 60 } },
      searchReports: { perAccount: { max: 120, windowSecs: 60 } },
      getReport: { perAccount: { max: 240, windowSecs: 60 } },
    },
  },
});

app.suppressAudit({
  code: "SB6-A008",
  target: "admin_seat",
  reason: "Single-row immutable admin seat lookup",
});

// Claim the singleton admin seat once after deployment (non-guest accounts only).
app
  .op("claimAdmin", {
    allowGuests: false,
    sharedWrite: true,
    params: {},
  })
  .reads((r) => [
    r.freshRow("seat", {
      collection: "admin_seat",
      key: "singleton",
      mustBeAbsent: "ADMIN_ALREADY_CLAIMED",
    }),
  ])
  .writes((w, { actor, nowMs }) => [
    w.put("seat", {
      admin_actor: actor,
      claimed: true,
      claimed_at: nowMs,
    }),
  ])
  .build();

// Submit an automatic or user-initiated diagnostic report (guests allowed).
app
  .op("submitReport", {
    allowGuests: true,
    sharedWrite: true,
    params: {
      id: "Text",
      device_id: "Text",
      trigger: { type: "Enum", enum: "Trigger" },
      category: "Text",
      fingerprint: "Text",
      user_note: "Text?",
      user_car: "Text?",
      vehicle_summary: "Text?",
      app_version: "Text",
      error_summary: "Text?",
      meta_json: "Text?",
      trace_json: "Text?",
      snapshots_json: "Text?",
    },
  })
  .reads((r, p) => [
    r.row("seat", {
      collection: "admin_seat",
      key: "singleton",
      mustExist: "ADMIN_NOT_INITIALIZED",
    }),
    r.freshRow("report", {
      collection: "reports",
      key: p.id,
      mustBeAbsent: "DUPLICATE_REPORT",
    }),
  ])
  .writes((w, { actor, nowMs, rows, params }) => [
    w.put("report", {
      actor_id: actor,
      admin_actor: rows.seat.admin_actor,
      device_id: params.device_id,
      trigger: params.trigger,
      category: params.category,
      fingerprint: params.fingerprint,
      user_note: params.user_note,
      user_car: params.user_car,
      vehicle_summary: params.vehicle_summary,
      app_version: params.app_version,
      error_summary: params.error_summary,
      meta_json: params.meta_json,
      trace_json: params.trace_json,
      snapshots_json: params.snapshots_json,
      triage_status: "open",
      created_at: nowMs,
    }),
  ])
  .build();

// Update triage status (admin only).
app
  .op("setTriageStatus", {
    allowGuests: false,
    sharedWrite: true,
    params: {
      id: "Text",
      triage_status: { type: "Enum", enum: "TriageStatus" },
    },
  })
  .reads((r, p) => [
    r.row("seat", {
      collection: "admin_seat",
      key: "singleton",
      mustExist: "ADMIN_NOT_INITIALIZED",
    }),
    r.row("report", {
      collection: "reports",
      key: p.id,
      mustExist: "REPORT_NOT_FOUND",
    }),
  ])
  .guards((_, { actor, rows }) => [[actor.eq(rows.seat.admin_actor), "FORBIDDEN"]])
  .writes((w, { params }) => [
    w.set("report", {
      triage_status: params.triage_status,
    }),
  ])
  .build();

export default app;
if (import.meta.main) console.log(app.toManifestJson());
