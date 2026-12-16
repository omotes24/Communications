import {
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GlassesInterviewScreen } from "@/components/glasses/GlassesInterviewScreen";
import { HUD_BODY_LINES } from "@/lib/glasses/hud-view";
import {
  createEmptyCompanyProfile,
  createEmptyUserProfile,
} from "@/lib/schemas/interview";
import {
  defaultStorage,
  saveLearning,
  setActiveCompany,
  setSelectedProfiles,
  upsertCompany,
  upsertProfile,
} from "@/lib/storage/browser-store";

vi.mock("@/lib/audio/media", () => ({
  stopMediaStream: () => undefined,
  requestMicrophone: async () => ({
    getAudioTracks: () => [],
    getTracks: () => [],
  }),
}));

const answer =
  "私が学生時代に最も力を入れたのは、野生動物の出没を検知するシステムの社会実装です。山形県鶴岡市の自治体所有地で、現地の方へのヒアリングから始め、設置の許可調整、端末内で完結する推論の実装、画像の整理と運用の改善までを一貫して担当しました。特に意識したのは、精度の高い仕組みを作って終わりにせず、現場の方が判断に使える状態まで持っていくことです。この経験で培った、課題を聞き取り形にする力を、御社でも活かしたいと考えています。";

const draft = {
  question: "学生時代に力を入れたことを教えてください。",
  talkingPoints: ["結論", "経緯", "入社後"],
  answer,
  evidenceUsed: [],
  missingInformation: [],
  caution: null,
};

function buildStorage() {
  let storage = defaultStorage;
  storage = upsertProfile(storage, {
    ...createEmptyUserProfile(),
    id: "profile-a",
    label: "信託銀行向け",
  });
  storage = upsertProfile(storage, {
    ...createEmptyUserProfile(),
    id: "profile-b",
    label: "起業のこと",
  });
  // 学習（12/13 10:00）より前に保存した会社スロット。
  storage = upsertCompany(storage, {
    ...createEmptyCompanyProfile(),
    id: "company-a",
    companyName: "三井住友信託銀行",
    updatedAt: "2026-12-13T09:00:00.000Z",
  });
  storage = upsertCompany(storage, {
    ...createEmptyCompanyProfile(),
    id: "company-b",
    companyName: "ベイカレント",
  });
  storage = setSelectedProfiles(storage, ["profile-a"]);
  storage = setActiveCompany(storage, "company-a");
  return saveLearning(storage, {
    brief: "結論から話す。",
    keyPoints: ["信託ならではの長期の関わり", "現場の課題を形にした経験"],
    caution: null,
    learnedAt: "2026-12-13T10:00:00.000Z",
    companyId: "company-a",
    language: "ja",
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(events: Array<[string, unknown]>): Response {
  return new Response(
    events
      .map(
        ([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      )
      .join(""),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

function hudText(key: "status" | "body" | "footer"): string {
  const index = { status: 0, body: 1, footer: 2 }[key];
  const hud = screen.getByLabelText("グラスの表示");
  return hud.querySelectorAll("pre")[index]?.textContent ?? "";
}

// 実時間のタイマーで動かす試験。CI の遅い実行環境でも待ち切れるよう、waitFor の上限を
// 既定の 1 秒から延ばす（条件が揃えばすぐ返るので、通るときにかかる時間は変わらない）。
configure({ asyncUtilTimeout: 5000 });

describe("glasses interview screen", { retry: 2 }, () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/storage") {
        return init?.method === "PUT"
          ? jsonResponse({ ok: true })
          : jsonResponse({ storage: buildStorage() });
      }
      if (url === "/api/realtime-session") {
        return jsonResponse({ value: "mock-token", reservationSeconds: 180 });
      }
      if (url === "/api/classify-question") {
        return jsonResponse({
          isQuestion: true,
          confidence: 0.9,
          question: draft.question,
          category: "experience",
          requiresPersonalExample: true,
          reason: "",
        });
      }
      if (url === "/api/generate-answer") {
        return sseResponse([
          ["status", { message: "回答案を生成しています" }],
          ["partial", { answer: answer.slice(0, 40) }],
          ["done", { draft }],
        ]);
      }
      return jsonResponse({});
    });
  });

  it("sets up from saved slots with checkboxes", async () => {
    render(<GlassesInterviewScreen />);

    const first = await screen.findByRole("checkbox", { name: "信託銀行向け" });
    const second = screen.getByRole("checkbox", { name: "起業のこと" });
    expect(first).toBeChecked();
    expect(second).not.toBeChecked();
    const company = screen.getByRole("radio", { name: /三井住友信託銀行/ });
    expect(company).toBeChecked();
    expect(
      within(company.closest("label") as HTMLElement).getByText("学習済み"),
    ).toBeInTheDocument();
    expect(screen.getByText(/準備できました/)).toBeInTheDocument();

    // 自分は複数選べる。最後の 1 つは外せない。
    fireEvent.click(second);
    await waitFor(() => expect(second).toBeChecked());
    fireEvent.click(first);
    await waitFor(() => expect(first).not.toBeChecked());
    fireEvent.click(second);
    expect(second).toBeChecked();

    // 会社を替えると、その会社の学習の有無に表示が切り替わる。
    fireEvent.click(screen.getByRole("radio", { name: /ベイカレント/ }));
    await waitFor(() => expect(screen.getByText("未学習")).toBeInTheDocument());
    expect(
      screen.getByRole("button", { name: "事前学習する" }),
    ).toBeInTheDocument();
  });

  it("reads the slots again on request, without reloading the page", async () => {
    let cloud = buildStorage();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === "/api/storage" && init?.method !== "PUT") {
        return jsonResponse({ storage: cloud });
      }
      return jsonResponse({ ok: true });
    });
    render(<GlassesInterviewScreen />);
    await screen.findByRole("radio", { name: /三井住友信託銀行/ });
    expect(screen.queryByRole("radio", { name: /VRAIN Solution/ })).toBeNull();

    // PC で会社スロットを足した。
    cloud = {
      ...cloud,
      companies: [
        ...cloud.companies,
        {
          ...createEmptyCompanyProfile(),
          id: "company-c",
          companyName: "VRAIN Solution",
        },
      ],
    };
    fireEvent.click(screen.getByRole("button", { name: "最新を読み込む" }));
    expect(
      await screen.findByRole("radio", { name: /VRAIN Solution/ }),
    ).toBeInTheDocument();
    // 読み込みが終わると、ボタンは元に戻る。
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "最新を読み込む" }),
      ).toBeEnabled(),
    );
  });

  it("shows the answer as a script and pages it with one overlapping line", async () => {
    render(<GlassesInterviewScreen />);
    await screen.findByRole("checkbox", { name: "信託銀行向け" });
    // グラスの有無は少し待って確かめるので、ボタンが押せるまでに間がある。
    await waitFor(
      () => expect(screen.getByRole("button", { name: "開始" })).toBeEnabled(),
      { timeout: 5000 },
    );

    // 待機中は会社のカンペだけで、文字起こしは出さない。
    fireEvent.click(screen.getByRole("button", { name: "開始" }));
    await waitFor(() => expect(hudText("status")).toContain("聞き取り中"));
    expect(hudText("body")).toContain("■ 三井住友信託銀行");
    expect(hudText("body")).not.toContain("モックモード");

    fireEvent.change(screen.getByPlaceholderText(/学生時代に力を入れたこと/), {
      target: { value: draft.question },
    });
    fireEvent.click(screen.getByRole("button", { name: "回答案を作る" }));

    await waitFor(() => expect(hudText("footer")).toContain("全文 1/2"));
    const firstPage = hudText("body").split("\n");
    expect(firstPage).toHaveLength(HUD_BODY_LINES);
    expect(firstPage[0]).toBe(`Q ${draft.question}`);
    expect(firstPage[1].startsWith("私が学生時代に")).toBe(true);

    // 手で送ると、前のページの最下行が最上行に来る。
    fireEvent.click(screen.getByRole("button", { name: "▼ 次" }));
    await waitFor(() => expect(hudText("footer")).toContain("全文 2/2"));
    const secondPage = hudText("body").split("\n");
    expect(secondPage[0]).toBe(firstPage[HUD_BODY_LINES - 1]);
    expect(secondPage.join("")).toContain("活かしたいと考えています。");

    // その先は会社のカンペ。戻ると回答案の先頭に戻る。
    fireEvent.click(screen.getByRole("button", { name: "▼ 次" }));
    await waitFor(() => expect(hudText("footer")).toContain("会社"));
    fireEvent.click(screen.getByRole("button", { name: "▼ 次" }));
    await waitFor(() => expect(hudText("footer")).toContain("全文 1/2"));

    fireEvent.click(screen.getByRole("button", { name: "終了" }));
    await waitFor(() => expect(hudText("status")).toContain("待機中"));
  });
});
