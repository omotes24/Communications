import { beforeEach, describe, expect, it, vi } from "vitest";

const supabaseMocks = vi.hoisted(() => ({
  createSupabaseServiceClient: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: supabaseMocks.createSupabaseServiceClient,
}));

import {
  createEmptyCompanyProfile,
  createEmptyUserProfile,
  type AppStorage,
  type SessionRecord,
} from "@/lib/schemas/interview";
import {
  loadCloudStorage,
  loadCloudStorageRevision,
  saveCloudStorage,
} from "@/lib/storage/cloud-store";
import {
  addSessionRecord,
  defaultStorage,
  saveLearning,
  upsertCompany,
  upsertProfile,
} from "@/lib/storage/browser-store";
import { FakeSupabase } from "../fixtures/fake-supabase";

const testUserId = "00000000-0000-4000-8000-000000000004";
const otherUserId = "00000000-0000-4000-8000-000000000005";

const profileA = {
  ...createEmptyUserProfile(),
  id: "profile-a",
  label: "MS_VRAIN",
  careerSummary: "検知システムを現地に実装した。",
};
const profileB = {
  ...createEmptyUserProfile(),
  id: "profile-b",
  label: "起業のこと",
  careerSummary: "学内で事業を立ち上げた。",
};
const companyA = {
  ...createEmptyCompanyProfile(),
  id: "company-a",
  label: "VRAIN Solution 調査メモ",
  companyName: "VRAIN Solution",
};
const companyB = {
  ...createEmptyCompanyProfile(),
  id: "company-b",
  label: "三井住友信託銀行 調査メモ",
  companyName: "三井住友信託銀行",
};

function record(id: string, minute: number): SessionRecord {
  return {
    id,
    mode: "practice",
    question: `質問 ${id}`,
    answer: `回答 ${id}`,
    talkingPoints: ["結論", "根拠", "入社後"],
    evidenceUsed: [],
    createdAt: `2026-12-15T05:${String(minute).padStart(2, "0")}:00.000Z`,
  };
}

function fullStorage(): AppStorage {
  let storage = upsertProfile(
    upsertProfile(defaultStorage, profileA),
    profileB,
  );
  storage = upsertCompany(upsertCompany(storage, companyA), companyB);
  storage = addSessionRecord(storage, record("history-1", 1));
  storage = addSessionRecord(storage, record("history-2", 2));
  return saveLearning(storage, {
    brief: "結論から話す。",
    keyPoints: [],
    caution: null,
    learnedAt: "2026-12-15T05:40:00.000Z",
    companyId: "company-b",
    language: "ja",
  });
}

describe("cloud storage persistence", () => {
  let db: FakeSupabase;

  beforeEach(() => {
    vi.clearAllMocks();
    db = new FakeSupabase();
    supabaseMocks.createSupabaseServiceClient.mockReturnValue(db);
  });

  it("gives back what was saved", async () => {
    const storage = fullStorage();
    await saveCloudStorage(testUserId, storage);

    const loaded = await loadCloudStorage(testUserId);
    expect(loaded.storage).toEqual(storage);
    expect(loaded.hasCloudData).toBe(true);
    expect(loaded.revision).toEqual(expect.any(String));
  });

  it("rejects accidental empty overwrites when existing cloud slots are present", async () => {
    await saveCloudStorage(testUserId, fullStorage());
    db.clearCalls();

    await expect(saveCloudStorage(testUserId, defaultStorage)).rejects.toThrow(
      "空のデータでは上書きしません",
    );
    expect(db.writes()).toEqual([]);
  });

  it("keeps slots that are missing from what was sent", async () => {
    await saveCloudStorage(testUserId, fullStorage());

    // 古い画面からの保存（ほかの端末で足したスロットを知らない）。
    const stale = upsertCompany(
      upsertProfile(defaultStorage, profileA),
      companyA,
    );
    await saveCloudStorage(testUserId, stale);

    const loaded = await loadCloudStorage(testUserId);
    expect(loaded.storage.profiles.map((item) => item.id)).toEqual([
      "profile-a",
      "profile-b",
    ]);
    expect(loaded.storage.companies.map((item) => item.id)).toEqual([
      "company-a",
      "company-b",
    ]);
    expect(loaded.storage.history).toHaveLength(2);
  });

  it("removes the slots and history the user deleted", async () => {
    const storage = fullStorage();
    await saveCloudStorage(testUserId, storage);

    const next: AppStorage = {
      ...storage,
      profiles: storage.profiles.filter((item) => item.id !== "profile-b"),
      companies: storage.companies.filter((item) => item.id !== "company-a"),
      history: storage.history.filter((item) => item.id !== "history-1"),
      selectedProfileIds: ["profile-a"],
      selectedCompanyIds: ["company-b"],
      activeProfileId: "profile-a",
      activeCompanyId: "company-b",
    };
    await saveCloudStorage(testUserId, next, {
      deleted: {
        profileIds: ["profile-b"],
        companyIds: ["company-a"],
        historyIds: ["history-1"],
      },
    });

    const loaded = await loadCloudStorage(testUserId);
    expect(loaded.storage.profiles.map((item) => item.id)).toEqual([
      "profile-a",
    ]);
    expect(loaded.storage.companies.map((item) => item.id)).toEqual([
      "company-b",
    ]);
    expect(loaded.storage.history.map((item) => item.id)).toEqual([
      "history-2",
    ]);
    // 消した履歴の本文も残っていない。
    expect(db.rows("interview_messages").map((row) => row.session_id)).toEqual([
      "history-2",
      "history-2",
    ]);
  });

  it("does not delete a slot that is still in what was sent", async () => {
    const storage = fullStorage();
    await saveCloudStorage(testUserId, storage);

    await saveCloudStorage(testUserId, storage, {
      deleted: { companyIds: ["company-a", "not-there"] },
    });

    const loaded = await loadCloudStorage(testUserId);
    expect(loaded.storage.companies).toHaveLength(2);
  });

  it("never touches another user's rows", async () => {
    await saveCloudStorage(otherUserId, fullStorage());
    await saveCloudStorage(
      testUserId,
      upsertProfile(defaultStorage, {
        ...profileA,
        id: "profile-mine",
      }),
    );

    await saveCloudStorage(testUserId, defaultStorage, {
      deleted: {
        profileIds: ["profile-mine", "profile-a"],
        companyIds: ["company-a"],
        historyIds: ["history-1"],
      },
    });

    expect((await loadCloudStorage(testUserId)).storage.profiles).toEqual([]);
    expect((await loadCloudStorage(otherUserId)).storage).toEqual(
      fullStorage(),
    );
  });

  it("lets the user delete the last slot", async () => {
    const storage = saveLearning(upsertCompany(defaultStorage, companyA), {
      brief: "結論から話す。",
      keyPoints: [],
      caution: null,
      learnedAt: "2026-12-15T05:40:00.000Z",
      companyId: "company-a",
      language: "ja",
    });
    await saveCloudStorage(testUserId, storage);

    await saveCloudStorage(testUserId, defaultStorage, {
      deleted: { companyIds: ["company-a"] },
    });

    const loaded = await loadCloudStorage(testUserId);
    expect(loaded.storage.companies).toEqual([]);
    expect(loaded.storage.learnings).toEqual([]);
  });

  it("writes only the rows that changed", async () => {
    const storage = fullStorage();
    await saveCloudStorage(testUserId, storage);
    db.clearCalls();

    // 使う会社を選び直しただけ。
    await saveCloudStorage(testUserId, {
      ...storage,
      activeCompanyId: "company-a",
    });
    expect(db.writes()).toEqual([
      { table: "profiles", operation: "upsert", rows: 1 },
      { table: "user_settings", operation: "upsert", rows: 1 },
    ]);
    db.clearCalls();

    // 会社スロットを 1 つ書き換えて、履歴を 1 件足した。
    const edited = addSessionRecord(
      upsertCompany(storage, { ...companyB, business: "信託と銀行。" }),
      record("history-3", 3),
    );
    await saveCloudStorage(testUserId, edited);
    expect(db.writes()).toEqual(
      expect.arrayContaining([
        { table: "company_slots", operation: "upsert", rows: 1 },
        { table: "interview_sessions", operation: "upsert", rows: 1 },
        { table: "interview_messages", operation: "insert", rows: 2 },
        { table: "user_settings", operation: "upsert", rows: 1 },
      ]),
    );
    expect(db.writes().some((call) => call.table === "personal_slots")).toBe(
      false,
    );

    const loaded = await loadCloudStorage(testUserId);
    expect(loaded.storage).toEqual(edited);
    // 履歴の本文は、1 件につき質問と回答の 2 行だけ。
    expect(db.rows("interview_messages")).toHaveLength(6);
  });

  it("changes the revision on every save, and only then", async () => {
    expect(await loadCloudStorageRevision(testUserId)).toBeNull();

    const storage = fullStorage();
    await saveCloudStorage(testUserId, storage);
    const first = await loadCloudStorageRevision(testUserId);
    expect(first).toEqual(expect.any(String));
    expect((await loadCloudStorage(testUserId)).revision).toBe(first);
    expect(await loadCloudStorageRevision(testUserId)).toBe(first);

    await saveCloudStorage(testUserId, {
      ...storage,
      activeCompanyId: "company-a",
    });
    const second = await loadCloudStorageRevision(testUserId);
    expect(second).not.toBe(first);
    expect((await loadCloudStorage(testUserId)).revision).toBe(second);
  });

  it("replaces everything when the user clears the account data", async () => {
    await saveCloudStorage(testUserId, fullStorage());

    await saveCloudStorage(testUserId, defaultStorage, {
      allowEmptyOverwrite: true,
    });

    const loaded = await loadCloudStorage(testUserId);
    expect(loaded.storage).toEqual(defaultStorage);
    expect(db.rows("interview_messages")).toEqual([]);
  });
});
