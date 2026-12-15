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
  findCurrentLearning,
  findLearning,
  isLearningUpToDate,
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

  it("clears the learning of the company asked for", () => {
    let storage = saveLearning(base, learning("a", "A社メモ"));
    storage = saveLearning(storage, learning("b", "B社メモ"));
    // いま使っている学習（B 社）ではなく、画面で選んでいる A 社の学習を消す。
    storage = clearLearning(storage, "a", "ja");
    expect(findLearning(storage, "a")).toBeNull();
    expect(findLearning(storage, "b")?.brief).toBe("B社メモ");
    expect(storage.learning?.companyId).toBe("b");
  });

  it("does not use a learning made before the company slot was rewritten", () => {
    const rewritten = {
      ...company("a", "CO_三井住友信託銀行"),
      updatedAt: "2026-12-15T05:38:00.000Z",
    };
    const storage = saveLearning(
      { ...base, companies: [rewritten, company("b", "B社")] },
      learning("a", "VRAIN Solution の理解メモ"),
    );
    // 学習（12/13 09:00）のあとに、同じスロットを別の会社に書き換えた。
    expect(isLearningUpToDate(storage.learning!, rewritten)).toBe(false);
    expect(findLearning(storage, "a")).not.toBeNull();
    expect(findCurrentLearning(storage, rewritten)).toBeNull();
    // 書き換えたあとに学習し直したものは使う。
    const relearned = saveLearning(storage, {
      ...learning("a", "三井住友信託銀行の理解メモ"),
      learnedAt: "2026-12-15T05:45:00.000Z",
    });
    expect(findCurrentLearning(relearned, rewritten)?.brief).toBe(
      "三井住友信託銀行の理解メモ",
    );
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
