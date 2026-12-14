import { describe, expect, it } from "vitest";

import {
  appStorageSchema,
  createEmptyCompanyProfile,
  type AppStorage,
  type PreInterviewLearning,
} from "@/lib/schemas/interview";
import {
  clearLearning,
  defaultStorage,
  findLearning,
  removeCompanyLearnings,
  saveLearning,
  setActiveCompany,
} from "@/lib/storage/browser-store";

function company(id: string, name: string) {
  return { ...createEmptyCompanyProfile(), id, label: name, companyName: name };
}

function learning(
  companyId: string | null,
  brief: string,
  language: "ja" | "en" = "ja",
): PreInterviewLearning {
  return {
    brief,
    keyPoints: [`${brief}の要点`],
    caution: null,
    learnedAt: "2026-12-13T09:00:00.000Z",
    companyId,
    language,
  };
}

const base: AppStorage = {
  ...defaultStorage,
  companies: [company("a", "A社"), company("b", "B社")],
  activeCompanyId: "a",
  selectedCompanyIds: ["a"],
};

describe("company learnings", () => {
  it("keeps one learning per company and language", () => {
    let storage = saveLearning(base, learning("a", "A社メモ"));
    storage = saveLearning(storage, learning("b", "B社メモ"));
    storage = saveLearning(storage, learning("a", "A社メモ改"));
    storage = saveLearning(storage, learning("a", "A memo", "en"));

    expect(storage.learnings).toHaveLength(3);
    expect(findLearning(storage, "a")?.brief).toBe("A社メモ改");
    expect(findLearning(storage, "a", "en")?.brief).toBe("A memo");
    expect(findLearning(storage, "b")?.brief).toBe("B社メモ");
    expect(findLearning(storage, "c")).toBeNull();
    expect(findLearning(storage, null)).toBeNull();
  });

  it("recalls the stored learning when the active company changes", () => {
    let storage = saveLearning(base, learning("a", "A社メモ"));
    storage = setActiveCompany(storage, "b");
    // B社はまだ学習していないので、直前の learning がそのまま残る。
    expect(storage.learning?.companyId).toBe("a");
    expect(findLearning(storage, "b")).toBeNull();

    storage = saveLearning(storage, learning("b", "B社メモ"));
    expect(storage.learning?.brief).toBe("B社メモ");

    storage = setActiveCompany(storage, "a");
    expect(storage.learning?.brief).toBe("A社メモ");
    storage = setActiveCompany(storage, "b");
    expect(storage.learning?.brief).toBe("B社メモ");
  });

  it("prefers the language of the current learning when recalling", () => {
    let storage = saveLearning(base, learning("a", "A社メモ"));
    storage = saveLearning(storage, learning("a", "A memo", "en"));
    storage = saveLearning(storage, learning("b", "B memo", "en"));
    expect(setActiveCompany(storage, "a").learning?.brief).toBe("A memo");
  });

  it("carries over data saved before learnings existed", () => {
    const legacy = appStorageSchema.parse({
      profiles: [],
      companies: base.companies,
      activeCompanyId: "a",
      history: [],
      learning: learning("a", "以前のメモ"),
      privacy: { saveHistoryByDefault: false },
    });
    expect(legacy.learnings).toEqual([]);
    expect(findLearning(legacy, "a")?.brief).toBe("以前のメモ");

    // 別の会社を学習しても、以前の 1 件は会社ごとの一覧に残る。
    const next = saveLearning(legacy, learning("b", "B社メモ"));
    expect(findLearning(next, "a")?.brief).toBe("以前のメモ");
    expect(findLearning(next, "b")?.brief).toBe("B社メモ");
    expect(setActiveCompany(legacy, "b").learnings).toHaveLength(1);
  });

  it("does not archive a learning that is not tied to a company", () => {
    const storage = saveLearning(base, learning(null, "会社なし"));
    expect(storage.learning?.brief).toBe("会社なし");
    expect(storage.learnings).toEqual([]);
  });

  it("clears the current learning from the archive as well", () => {
    let storage = saveLearning(base, learning("a", "A社メモ"));
    storage = saveLearning(storage, learning("b", "B社メモ"));
    storage = clearLearning(storage);
    expect(storage.learning).toBeNull();
    expect(findLearning(storage, "b")).toBeNull();
    expect(findLearning(storage, "a")?.brief).toBe("A社メモ");
    expect(clearLearning(defaultStorage).learnings).toEqual([]);
  });

  it("drops learnings of a deleted company", () => {
    let storage = saveLearning(base, learning("a", "A社メモ"));
    storage = saveLearning(storage, learning("b", "B社メモ"));
    const afterB = removeCompanyLearnings(storage, "b");
    expect(afterB.learning).toBeNull();
    expect(afterB.learnings.map((item) => item.companyId)).toEqual(["a"]);
    const afterA = removeCompanyLearnings(storage, "a");
    expect(afterA.learning?.companyId).toBe("b");
    expect(afterA.learnings.map((item) => item.companyId)).toEqual(["b"]);
  });
});
