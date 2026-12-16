import { beforeEach, describe, expect, it, vi } from "vitest";

import { defaultStorage } from "@/lib/storage/browser-store";

const storageMocks = vi.hoisted(() => ({
  loadCloudStorage: vi.fn(),
  loadCloudStorageRevision: vi.fn(),
  saveCloudStorage: vi.fn(),
}));

vi.mock("@/lib/storage/cloud-store", () => ({
  loadCloudStorage: storageMocks.loadCloudStorage,
  loadCloudStorageRevision: storageMocks.loadCloudStorageRevision,
  saveCloudStorage: storageMocks.saveCloudStorage,
}));

import { GET, PUT } from "@/app/api/storage/route";

const testUserId = "00000000-0000-4000-8000-000000000003";

describe("storage route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TEST_AUTH_USER_ID = testUserId;
    storageMocks.loadCloudStorage.mockResolvedValue({
      storage: defaultStorage,
      hasCloudData: false,
      importedLocalStorage: false,
      revision: "2026-12-16T01:00:00.000000+00:00",
    });
    storageMocks.loadCloudStorageRevision.mockResolvedValue(
      "2026-12-16T01:00:00.000000+00:00",
    );
    storageMocks.saveCloudStorage.mockResolvedValue(undefined);
  });

  it("loads the current user's cloud storage", async () => {
    const response = await GET(new Request("http://localhost/api/storage"));

    expect(response.status).toBe(200);
    expect(storageMocks.loadCloudStorage).toHaveBeenCalledWith(testUserId);
    expect(storageMocks.loadCloudStorageRevision).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      storage: defaultStorage,
      hasCloudData: false,
      revision: "2026-12-16T01:00:00.000000+00:00",
    });
  });

  it("answers without the data when the caller already has the current revision", async () => {
    const response = await GET(
      new Request("http://localhost/api/storage", {
        headers: { "x-storage-revision": "2026-12-16T01:00:00.000000+00:00" },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      unchanged: true,
      revision: "2026-12-16T01:00:00.000000+00:00",
    });
    expect(storageMocks.loadCloudStorage).not.toHaveBeenCalled();
  });

  it("sends the data when the caller's revision is out of date", async () => {
    const response = await GET(
      new Request("http://localhost/api/storage", {
        headers: { "x-storage-revision": "2026-12-15T05:38:37.000000+00:00" },
      }),
    );

    await expect(response.json()).resolves.toMatchObject({
      storage: defaultStorage,
      revision: "2026-12-16T01:00:00.000000+00:00",
    });
    expect(storageMocks.loadCloudStorage).toHaveBeenCalledWith(testUserId);
  });

  it("passes on the rows the user deleted", async () => {
    const response = await PUT(
      new Request("http://localhost/api/storage", {
        method: "PUT",
        body: JSON.stringify({
          storage: defaultStorage,
          deleted: { companyIds: ["company-1"], historyIds: ["history-1"] },
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(storageMocks.saveCloudStorage).toHaveBeenCalledWith(
      testUserId,
      defaultStorage,
      {
        allowEmptyOverwrite: false,
        deleted: { companyIds: ["company-1"], historyIds: ["history-1"] },
      },
    );
  });

  it("treats legacy storage PUT requests as protected from empty overwrites", async () => {
    const response = await PUT(
      new Request("http://localhost/api/storage", {
        method: "PUT",
        body: JSON.stringify(defaultStorage),
      }),
    );

    expect(response.status).toBe(200);
    expect(storageMocks.saveCloudStorage).toHaveBeenCalledWith(
      testUserId,
      defaultStorage,
      { allowEmptyOverwrite: false, deleted: undefined },
    );
  });

  it("allows explicit account data clearing to overwrite with empty storage", async () => {
    const response = await PUT(
      new Request("http://localhost/api/storage", {
        method: "PUT",
        body: JSON.stringify({
          storage: defaultStorage,
          allowEmptyOverwrite: true,
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(storageMocks.saveCloudStorage).toHaveBeenCalledWith(
      testUserId,
      defaultStorage,
      { allowEmptyOverwrite: true, deleted: undefined },
    );
  });
});
