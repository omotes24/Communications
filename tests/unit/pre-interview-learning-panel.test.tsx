import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PreInterviewLearningPanel } from "@/components/answer/PreInterviewLearningPanel";
import {
  createEmptyCompanyProfile,
  type AppStorage,
} from "@/lib/schemas/interview";
import {
  defaultStorage,
  findLearning,
  saveLearning,
  upsertCompany,
} from "@/lib/storage/browser-store";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const sumitomo = {
  ...createEmptyCompanyProfile(),
  id: "company-s",
  label: "三井住友信託銀行 調査メモ",
  companyName: "三井住友信託銀行",
  updatedAt: "2026-12-13T10:05:00.000Z",
};

// VRAIN Solution のスロットを、学習したあとに三井住友信託銀行に書き換えたもの。
const rewritten = {
  ...createEmptyCompanyProfile(),
  id: "company-v",
  label: "CO_三井住友信託銀行 調査メモ",
  companyName: "CO_三井住友信託銀行",
  updatedAt: "2026-12-15T05:38:00.000Z",
};

function buildStorage(activeCompanyId: string): AppStorage {
  let storage = upsertCompany(
    upsertCompany(defaultStorage, sumitomo),
    rewritten,
  );
  storage = saveLearning(storage, {
    brief: "三井住友信託銀行の理解メモ",
    keyPoints: [],
    caution: null,
    learnedAt: "2026-12-13T12:41:00.000Z",
    companyId: "company-s",
    language: "ja",
  });
  storage = saveLearning(storage, {
    brief: "VRAIN Solutionの理解メモ",
    keyPoints: [],
    caution: null,
    learnedAt: "2026-12-15T05:31:00.000Z",
    companyId: "company-v",
    language: "ja",
  });
  // 「いま使っている学習」は、選んでいる会社とは別の会社のもの。
  return {
    ...storage,
    activeCompanyId,
    learning: findLearning(storage, "company-s"),
  };
}

let cloud: AppStorage = defaultStorage;

describe("pre-interview learning panel", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) !== "/api/storage") {
        return jsonResponse({});
      }
      if (init?.method === "PUT") {
        cloud = JSON.parse(String(init.body)) as AppStorage;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ storage: cloud });
    });
  });

  it("shows the learning of the company that is selected", async () => {
    cloud = buildStorage("company-s");
    render(<PreInterviewLearningPanel />);
    expect(await screen.findByText("三井住友信託銀行の理解メモ")).toBeVisible();
    expect(screen.getByText("学習済み")).toBeInTheDocument();
    expect(screen.getByText("三井住友信託銀行")).toBeInTheDocument();
  });

  it("asks to learn again when the company slot was rewritten after learning", async () => {
    cloud = buildStorage("company-v");
    render(<PreInterviewLearningPanel />);
    expect(await screen.findByText("再学習が必要")).toBeInTheDocument();
    expect(
      screen.getByText(/会社スロットが書き換えられています/),
    ).toBeInTheDocument();
    // 前の会社（VRAIN Solution）の内容の学習も、ほかの会社の学習も出さない。
    expect(screen.queryByText("VRAIN Solutionの理解メモ")).toBeNull();
    expect(screen.queryByText("三井住友信託銀行の理解メモ")).toBeNull();
    expect(screen.queryByText("LLM学習済み")).toBeNull();

    // 解除すると、選んでいる会社の学習だけを消す。
    fireEvent.click(screen.getByRole("button", { name: /解除/ }));
    await waitFor(() => expect(findLearning(cloud, "company-v")).toBeNull());
    expect(findLearning(cloud, "company-s")?.brief).toBe(
      "三井住友信託銀行の理解メモ",
    );
    expect(await screen.findByText("未学習")).toBeInTheDocument();
  });
});
