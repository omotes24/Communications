import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  defaultStorage,
  findLearning,
  saveAppStorage,
  setActiveCompany,
  upsertCompany,
  upsertProfile,
} from "@/lib/storage/browser-store";
import { useAppStorage } from "@/lib/storage/use-app-storage";
import {
  createEmptyCompanyProfile,
  createEmptyUserProfile,
  type AppStorage,
} from "@/lib/schemas/interview";

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** サーバー（Supabase）の代わり。PUT で受け取った内容を、次の GET で返す。 */
function createCloud(initial: AppStorage) {
  let current = initial;
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      if (String(input) !== "/api/storage") {
        return jsonResponse({});
      }
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as
          | AppStorage
          | { storage: AppStorage };
        current = "profiles" in body ? body : body.storage;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({
        storage: current,
        hasCloudData: true,
        importedLocalStorage: false,
      });
    });
  return {
    get: () => current,
    set: (next: AppStorage) => {
      current = next;
    },
    fetchMock,
  };
}

const vrainSlot = {
  ...createEmptyCompanyProfile(),
  id: "company-a",
  label: "VRAIN Solution 調査メモ",
  companyName: "VRAIN Solution",
  updatedAt: "2026-12-14T02:55:00.000Z",
};

describe("useAppStorage", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("does not hydrate account storage from legacy localStorage", async () => {
    const legacyProfile = {
      ...createEmptyUserProfile(),
      id: "legacy-profile",
      label: "前のブラウザデータ",
    };
    saveAppStorage(upsertProfile(defaultStorage, legacyProfile));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ error: "ログインが必要です。" }, { status: 401 }),
    );

    const { result } = renderHook(() => useAppStorage());

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.storage.profiles).toEqual([]);
  });

  it("uses the authenticated cloud storage instead of browser cache", async () => {
    const legacyProfile = {
      ...createEmptyUserProfile(),
      id: "legacy-profile",
      label: "前のブラウザデータ",
    };
    const cloudProfile = {
      ...createEmptyUserProfile(),
      id: "cloud-profile",
      label: "アカウントのデータ",
    };
    saveAppStorage(upsertProfile(defaultStorage, legacyProfile));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        storage: upsertProfile(defaultStorage, cloudProfile),
        hasCloudData: true,
        importedLocalStorage: false,
      }),
    );

    const { result } = renderHook(() => useAppStorage());

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.storage.profiles).toHaveLength(1);
    expect(result.current.storage.profiles[0]?.id).toBe("cloud-profile");
  });

  it("keeps a save made before initial cloud storage finishes loading", async () => {
    const profile = {
      ...createEmptyUserProfile(),
      id: "new-profile",
      label: "入力中の保存",
    };
    let resolveCloudLoad!: (response: Response) => void;
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((_input, init) => {
        if (init?.method === "PUT") {
          return Promise.resolve(jsonResponse({ ok: true }));
        }
        return new Promise<Response>((resolve) => {
          resolveCloudLoad = resolve;
        });
      });

    const { result } = renderHook(() => useAppStorage());

    act(() => {
      result.current.actions.saveProfile(profile);
    });

    expect(result.current.storage.profiles[0]?.id).toBe("new-profile");

    act(() => {
      resolveCloudLoad(
        jsonResponse({
          storage: defaultStorage,
          hasCloudData: false,
          importedLocalStorage: false,
        }),
      );
    });

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.storage.profiles[0]?.id).toBe("new-profile");
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/storage",
        expect.objectContaining({ method: "PUT" }),
      ),
    );
  });

  it("keeps the newly selected company active during same-session navigation", async () => {
    const companyA = {
      ...createEmptyCompanyProfile(),
      id: "company-a",
      companyName: "MRI",
    };
    const companyB = {
      ...createEmptyCompanyProfile(),
      id: "company-b",
      companyName: "三菱UFJ銀行",
    };
    const cloudStorage = upsertCompany(
      upsertCompany(defaultStorage, companyA),
      companyB,
    );
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        storage: cloudStorage,
        hasCloudData: true,
        importedLocalStorage: false,
      }),
    );

    const firstHook = renderHook(() => useAppStorage());
    await waitFor(() => expect(firstHook.result.current.ready).toBe(true));

    act(() => {
      firstHook.result.current.actions.setActiveCompany("company-b");
    });

    fetchMock.mockResolvedValue(
      jsonResponse({
        storage: { ...cloudStorage, activeCompanyId: "company-a" },
        hasCloudData: true,
        importedLocalStorage: false,
      }),
    );

    const secondHook = renderHook(() => useAppStorage());
    await waitFor(() => expect(secondHook.result.current.ready).toBe(true));

    expect(secondHook.result.current.activeCompany?.id).toBe("company-b");
    expect(secondHook.result.current.activeCompany?.companyName).toBe(
      "三菱UFJ銀行",
    );
  });

  it("shares one copy of the data with every part of the page", async () => {
    createCloud(upsertCompany(defaultStorage, vrainSlot));
    const header = renderHook(() => useAppStorage());
    const panel = renderHook(() => useAppStorage());
    await waitFor(() => expect(panel.result.current.ready).toBe(true));

    // 会社スロットを書き換えると、同じページのほかの部品にもすぐ届く。
    act(() => {
      header.result.current.actions.saveCompany({
        ...vrainSlot,
        label: "CO_三井住友信託銀行",
        companyName: "CO_三井住友信託銀行",
      });
    });
    expect(panel.result.current.activeCompany?.companyName).toBe(
      "CO_三井住友信託銀行",
    );
  });

  it("saves a change on top of newer data saved from another device", async () => {
    const cloud = createCloud(upsertCompany(defaultStorage, vrainSlot));
    const { result } = renderHook(() => useAppStorage());
    await waitFor(() => expect(result.current.ready).toBe(true));

    // 別の画面（別の端末）で、同じ会社スロットを三井住友信託銀行に書き換えた。
    cloud.set(
      upsertCompany(cloud.get(), {
        ...vrainSlot,
        label: "CO_三井住友信託銀行",
        companyName: "CO_三井住友信託銀行",
        updatedAt: "2026-12-15T05:38:00.000Z",
      }),
    );
    // この画面は書き換える前のコピーのまま、学習を保存する。
    act(() => {
      result.current.actions.saveLearning({
        brief: "結論から話す。",
        keyPoints: [],
        caution: null,
        learnedAt: "2026-12-15T05:40:00.000Z",
        companyId: "company-a",
        language: "ja",
      });
    });

    // 古いコピーで書き戻さず、新しい内容の上に学習を足して保存する。
    await waitFor(() =>
      expect(result.current.activeCompany?.companyName).toBe(
        "CO_三井住友信託銀行",
      ),
    );
    expect(cloud.get().companies[0]?.companyName).toBe("CO_三井住友信託銀行");
    expect(findLearning(cloud.get(), "company-a")?.brief).toBe(
      "結論から話す。",
    );
  });

  it("picks up a change made on another device when the page is shown again", async () => {
    const other = {
      ...createEmptyCompanyProfile(),
      id: "company-b",
      companyName: "三井住友信託銀行",
    };
    const cloud = createCloud(
      setActiveCompany(
        upsertCompany(upsertCompany(defaultStorage, vrainSlot), other),
        "company-a",
      ),
    );
    const { result } = renderHook(() => useAppStorage());
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.activeCompany?.id).toBe("company-a");

    // スマホ（グラスの画面）で会社を選び直した。
    cloud.set(setActiveCompany(cloud.get(), "company-b"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(result.current.activeCompany?.id).toBe("company-b"),
    );
  });
});
