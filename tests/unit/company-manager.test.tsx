import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CompanyManager } from "@/components/forms/CompanyManager";
import {
  createEmptyCompanyProfile,
  createEmptyUserProfile,
  type AppStorage,
  type CompanyProfile,
} from "@/lib/schemas/interview";
import {
  defaultStorage,
  upsertCompany,
  upsertProfile,
} from "@/lib/storage/browser-store";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const profile = {
  ...createEmptyUserProfile(),
  id: "profile-a",
  label: "MS_VRAIN",
  careerSummary: "検知システムを現地に実装した。",
};

const vrain: CompanyProfile = {
  ...createEmptyCompanyProfile(),
  id: "company-vrain",
  label: "VRAIN Solution 調査メモ",
  companyName: "VRAIN Solution",
  targetRole: "AIエンジニア",
  researchInstruction: "AIエンジニア",
  researchSummary: "製造業向けの外観検査AIを開発している。",
  researchInput:
    "会社名: VRAIN Solution\n社風・採用情報・URL・特筆事項など(詳細): 製造業の現場に入り込む。\n志望コース: AIエンジニア\nその他: ",
  createdAt: "2026-12-14T02:55:00.000Z",
  updatedAt: "2026-12-14T02:55:00.000Z",
};

let cloud: AppStorage = defaultStorage;
let researchRequests: Array<Record<string, string>>;

describe("company slots page", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    cloud = upsertCompany(upsertProfile(defaultStorage, profile), vrain);
    researchRequests = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/research-company") {
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        researchRequests.push(body);
        return jsonResponse({
          ...createEmptyCompanyProfile(),
          id: `researched-${researchRequests.length}`,
          label: `${body.companyName} 調査メモ`,
          companyName: body.companyName,
          targetRole: body.desiredCourse,
          researchSummary: `${body.companyName} を調べた結果。`,
        });
      }
      if (url !== "/api/storage") {
        return jsonResponse({});
      }
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as
          | AppStorage
          | { storage: AppStorage };
        cloud = "profiles" in body ? body : body.storage;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ storage: cloud });
    });
  });

  /** ページを開くと、使用中の会社スロットが入力欄に入る。 */
  async function openPage(): Promise<HTMLInputElement> {
    render(<CompanyManager />);
    const nameInput = screen.getByLabelText<HTMLInputElement>("会社名");
    await waitFor(() => expect(nameInput.value).toBe("VRAIN Solution"));
    await waitFor(() =>
      expect(
        screen.getByPlaceholderText<HTMLTextAreaElement>(/サークルで部長/)
          .value,
      ).toContain("検知システム"),
    );
    return nameInput;
  }

  it("makes a new slot, and keeps the open one, when another company is typed in", async () => {
    const nameInput = await openPage();

    fireEvent.change(nameInput, { target: { value: "CO_三井住友信託銀行" } });
    fireEvent.change(screen.getByLabelText("志望コース"), {
      target: { value: "全国転勤型" },
    });
    expect(
      screen.getByText(/新しいスロットとして作成します/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "学習用スロット作成" }));

    expect(
      await screen.findByText("新しい会社スロットとして保存しました。"),
    ).toBeInTheDocument();
    await waitFor(() => expect(cloud.companies).toHaveLength(2));
    // 開いていた VRAIN Solution のスロットは、そのまま残っている。
    expect(cloud.companies[0]).toEqual(vrain);
    expect(cloud.companies[1]).toMatchObject({
      id: "researched-1",
      companyName: "CO_三井住友信託銀行",
    });
    expect(cloud.activeCompanyId).toBe("researched-1");
  });

  it("updates the open slot when the company name is the same", async () => {
    await openPage();

    expect(screen.getByText(/調べ直した内容に更新します/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "このスロットを更新" }));

    expect(
      await screen.findByText("会社スロットを更新しました。"),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(cloud.companies[0]?.researchSummary).toBe(
        "VRAIN Solution を調べた結果。",
      ),
    );
    expect(cloud.companies).toHaveLength(1);
    expect(cloud.companies[0]).toMatchObject({
      id: "company-vrain",
      createdAt: vrain.createdAt,
    });
  });

  it("treats spacing and letter width as the same company name", async () => {
    const nameInput = await openPage();

    fireEvent.change(nameInput, {
      target: { value: " ＶＲＡＩＮ　solution " },
    });
    expect(
      screen.getByRole("button", { name: "このスロットを更新" }),
    ).toBeInTheDocument();
  });

  it("makes a new slot after 新規", async () => {
    const nameInput = await openPage();

    fireEvent.click(screen.getByRole("button", { name: "新規" }));
    expect(nameInput.value).toBe("");
    fireEvent.change(nameInput, { target: { value: "VRAIN Solution" } });
    fireEvent.change(
      screen.getByLabelText("社風・採用情報・URL・特筆事項など(詳細)"),
      { target: { value: "二次面接に向けて調べ直す。" } },
    );
    fireEvent.change(screen.getByLabelText("志望コース"), {
      target: { value: "AIエンジニア" },
    });
    // スロットを開いていないので、同じ会社名でも上書きしない。
    fireEvent.click(screen.getByRole("button", { name: "学習用スロット作成" }));

    await waitFor(() => expect(cloud.companies).toHaveLength(2));
    expect(cloud.companies[0]).toEqual(vrain);
  });
});
