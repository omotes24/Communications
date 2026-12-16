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

type Deleted = {
  profileIds?: string[];
  companyIds?: string[];
  historyIds?: string[];
};

function mergeKept<T extends { id: string }>(
  sent: T[],
  existing: T[],
  deletedIds: string[] = [],
): T[] {
  const sentIds = new Set(sent.map((item) => item.id));
  return [
    ...sent,
    ...existing.filter(
      (item) => !sentIds.has(item.id) && !deletedIds.includes(item.id),
    ),
  ];
}

/**
 * サーバーの代わり。本物と同じく、届いた内容に無いスロットや履歴は消さず（消すのは名指し
 * された行だけ）、保存のたびに内容の印（revision）を変える。印が同じ読み直しには、
 * 全体を返さない。
 */
function createCloud(initial: AppStorage) {
  let current = initial;
  let revision = 1;
  let putStatus = 200;
  let online = true;
  const puts: Array<{ storage: AppStorage; deleted?: Deleted }> = [];
  const gets: Array<{ knownRevision: string | null; full: boolean }> = [];
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      if (String(input) !== "/api/storage") {
        return jsonResponse({});
      }
      if (!online) {
        throw new TypeError("Failed to fetch");
      }
      if (init?.method === "PUT") {
        if (putStatus !== 200) {
          return jsonResponse(
            { error: "保存できません" },
            { status: putStatus },
          );
        }
        const body = JSON.parse(String(init.body)) as
          | AppStorage
          | { storage: AppStorage; deleted?: Deleted };
        const sent = "profiles" in body ? { storage: body } : body;
        puts.push(sent);
        current = {
          ...sent.storage,
          profiles: mergeKept(
            sent.storage.profiles,
            current.profiles,
            sent.deleted?.profileIds,
          ),
          companies: mergeKept(
            sent.storage.companies,
            current.companies,
            sent.deleted?.companyIds,
          ),
          history: mergeKept(
            sent.storage.history,
            current.history,
            sent.deleted?.historyIds,
          ),
        };
        revision += 1;
        return jsonResponse({ ok: true });
      }
      const knownRevision = new Headers(init?.headers).get(
        "x-storage-revision",
      );
      const unchanged = knownRevision === `r${revision}`;
      gets.push({ knownRevision, full: !unchanged });
      if (unchanged) {
        return jsonResponse({ unchanged: true, revision: `r${revision}` });
      }
      return jsonResponse({
        storage: current,
        hasCloudData: true,
        importedLocalStorage: false,
        revision: `r${revision}`,
      });
    });
  return {
    get: () => current,
    /** ほかの端末からの保存。 */
    set: (next: AppStorage) => {
      current = next;
      revision += 1;
    },
    setPutStatus: (status: number) => {
      putStatus = status;
    },
    setOnline: (value: boolean) => {
      online = value;
    },
    puts,
    gets,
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

  it("tells the server which slot was deleted, so it does not come back", async () => {
    const other = {
      ...createEmptyCompanyProfile(),
      id: "company-b",
      companyName: "三井住友信託銀行",
    };
    const cloud = createCloud(
      upsertCompany(upsertCompany(defaultStorage, vrainSlot), other),
    );
    const { result } = renderHook(() => useAppStorage());
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => {
      result.current.actions.deleteCompany("company-a");
    });
    await waitFor(() => expect(cloud.puts).toHaveLength(1));
    expect(cloud.puts[0].deleted).toEqual({
      profileIds: [],
      companyIds: ["company-a"],
      historyIds: [],
    });
    expect(cloud.get().companies.map((item) => item.id)).toEqual(["company-b"]);

    // 読み直しても、消したスロットは戻らない。
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(cloud.gets.length).toBeGreaterThanOrEqual(3));
    expect(result.current.storage.companies.map((item) => item.id)).toEqual([
      "company-b",
    ]);
  });

  it("tells the server which profile and history record were deleted", async () => {
    const profile = {
      ...createEmptyUserProfile(),
      id: "profile-a",
      label: "MS_VRAIN",
    };
    const keep = {
      ...createEmptyUserProfile(),
      id: "profile-b",
      label: "残す",
    };
    const cloud = createCloud({
      ...upsertProfile(upsertProfile(defaultStorage, profile), keep),
      history: [
        {
          id: "history-1",
          mode: "practice",
          question: "志望理由を教えてください。",
          answer: "長く顧客に向き合えるからです。",
          talkingPoints: [],
          evidenceUsed: [],
          createdAt: "2026-12-15T05:00:00.000Z",
        },
      ],
    });
    const { result } = renderHook(() => useAppStorage());
    await waitFor(() => expect(result.current.ready).toBe(true));

    // 続けて行った 2 つの削除は、1 回の保存にまとまる。
    act(() => {
      result.current.actions.deleteProfile("profile-a");
      result.current.actions.deleteSession("history-1");
    });
    await waitFor(() => expect(cloud.puts).toHaveLength(1));
    expect(cloud.puts[0].deleted).toEqual({
      profileIds: ["profile-a"],
      companyIds: [],
      historyIds: ["history-1"],
    });
    expect(cloud.get().profiles.map((item) => item.id)).toEqual(["profile-b"]);
    expect(cloud.get().history).toEqual([]);
  });

  it("sends changes made one after another in a single save", async () => {
    const profiles = ["a", "b", "c"].map((name) => ({
      ...createEmptyUserProfile(),
      id: `profile-${name}`,
      label: `SLOT ${name}`,
    }));
    const cloud = createCloud(
      profiles.reduce(
        (storage, profile) => upsertProfile(storage, profile),
        defaultStorage,
      ),
    );
    const { result } = renderHook(() => useAppStorage());
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => {
      result.current.actions.setSelectedProfiles(["profile-a"]);
      result.current.actions.toggleSelectedProfile("profile-b");
      result.current.actions.toggleSelectedProfile("profile-c");
    });
    await waitFor(() => expect(cloud.puts).toHaveLength(1));
    expect(cloud.get().selectedProfileIds).toEqual([
      "profile-a",
      "profile-b",
      "profile-c",
    ]);
    // 送り終わったあとに、余分な保存をしない。
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(cloud.puts).toHaveLength(1);
  });

  it("asks only whether anything changed once it has the current data", async () => {
    const cloud = createCloud(upsertCompany(defaultStorage, vrainSlot));
    const { result } = renderHook(() => useAppStorage());
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(cloud.gets).toEqual([{ knownRevision: null, full: true }]);
    const before = result.current.storage;

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(cloud.gets).toHaveLength(2));
    // 変わっていないので、全体は受け取らない。
    expect(cloud.gets[1]).toEqual({ knownRevision: "r1", full: false });
    expect(result.current.storage).toBe(before);

    // ほかの端末で保存されたら、全体を受け取る。
    cloud.set(
      upsertCompany(cloud.get(), { ...vrainSlot, business: "外観検査のAI。" }),
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(result.current.storage.companies[0]?.business).toBe(
        "外観検査のAI。",
      ),
    );
    expect(cloud.gets[2]).toEqual({ knownRevision: "r1", full: true });
  });

  it("keeps a change that could not be sent, and sends it when the connection is back", async () => {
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

    // 電波が切れている間に、会社を選び直した。
    cloud.setOnline(false);
    act(() => {
      result.current.actions.setActiveCompany("company-b");
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cloud.puts).toHaveLength(0);
    expect(result.current.activeCompany?.id).toBe("company-b");

    // つながったら、読み直しのときに送り直す。サーバーの古い内容では戻さない。
    cloud.setOnline(true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(cloud.puts).toHaveLength(1));
    expect(cloud.get().activeCompanyId).toBe("company-b");
    expect(result.current.activeCompany?.id).toBe("company-b");
  });

  it("shows the server's data again when the server refuses a change", async () => {
    const cloud = createCloud(upsertCompany(defaultStorage, vrainSlot));
    const { result } = renderHook(() => useAppStorage());
    await waitFor(() => expect(result.current.ready).toBe(true));

    cloud.setPutStatus(400);
    act(() => {
      result.current.actions.saveCompany({
        ...vrainSlot,
        companyName: "受け付けられない変更",
      });
    });
    expect(result.current.activeCompany?.companyName).toBe(
      "受け付けられない変更",
    );
    await waitFor(() =>
      expect(result.current.activeCompany?.companyName).toBe("VRAIN Solution"),
    );
  });

  it("connects by itself when the first load failed", async () => {
    const cloud = createCloud(upsertCompany(defaultStorage, vrainSlot));
    cloud.setOnline(false);
    const { result } = renderHook(() => useAppStorage());
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.cloudSyncEnabled).toBe(false);
    expect(result.current.storage.companies).toEqual([]);

    cloud.setOnline(true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(result.current.cloudSyncEnabled).toBe(true));
    expect(result.current.activeCompany?.companyName).toBe("VRAIN Solution");
  });
});
