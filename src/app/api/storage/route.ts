import { requireApiUser } from "@/lib/auth/server";
import { jsonError, toPublicError } from "@/lib/privacy/logging";
import { appStorageSchema, type AppStorage } from "@/lib/schemas/interview";
import { defaultStorage } from "@/lib/storage/browser-store";
import {
  loadCloudStorage,
  loadCloudStorageRevision,
  saveCloudStorage,
} from "@/lib/storage/cloud-store";
import { STORAGE_REVISION_HEADER } from "@/lib/storage/revision";
import { z } from "zod";

export const dynamic = "force-dynamic";

const deletedIdsSchema = z.array(z.string().min(1)).max(500).optional();

const storagePutRequestSchema = z.union([
  appStorageSchema.transform((storage) => ({
    storage,
    allowEmptyOverwrite: false,
    deleted: undefined,
  })),
  z.object({
    storage: appStorageSchema,
    allowEmptyOverwrite: z.boolean().optional().default(false),
    // 利用者が削除したスロットと履歴。ここに無い行は、届いた内容に無くても消さない。
    deleted: z
      .object({
        profileIds: deletedIdsSchema,
        companyIds: deletedIdsSchema,
        historyIds: deletedIdsSchema,
      })
      .optional(),
  }),
]);

type E2EStorageGlobal = typeof globalThis & {
  __YFY_E2E_APP_STORAGE__?: Map<string, AppStorage>;
};

function shouldUseE2EStorage(): boolean {
  return (
    process.env.NODE_ENV === "development" &&
    process.env.E2E_TEST_AUTH === "true" &&
    process.env.AI_MOCK_MODE === "true"
  );
}

function getE2EStorage(): Map<string, AppStorage> {
  const globalStore = globalThis as E2EStorageGlobal;
  globalStore.__YFY_E2E_APP_STORAGE__ ??= new Map<string, AppStorage>();
  return globalStore.__YFY_E2E_APP_STORAGE__;
}

export async function GET(request: Request): Promise<Response> {
  const auth = await requireApiUser();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    if (shouldUseE2EStorage()) {
      const storage = getE2EStorage().get(auth.user.id) ?? defaultStorage;
      return Response.json({
        storage,
        hasCloudData: storage !== defaultStorage,
        importedLocalStorage: false,
        revision: null,
      });
    }
    // 画面が持っている内容の印が届いたら、変わっていないかだけを先に確かめる。開いている
    // 画面は一定の間隔で読み直すので、変わっていないときに全体を読んで返すのを省く。
    const knownRevision = request.headers.get(STORAGE_REVISION_HEADER);
    if (knownRevision) {
      const revision = await loadCloudStorageRevision(auth.user.id);
      if (revision === knownRevision) {
        return Response.json({ unchanged: true, revision });
      }
    }
    return Response.json(await loadCloudStorage(auth.user.id));
  } catch (error) {
    return jsonError(toPublicError(error), 400);
  }
}

export async function PUT(request: Request): Promise<Response> {
  const auth = await requireApiUser();
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const body = storagePutRequestSchema.parse(await request.json());
    if (shouldUseE2EStorage()) {
      getE2EStorage().set(auth.user.id, body.storage);
      return Response.json({ ok: true });
    }
    await saveCloudStorage(auth.user.id, body.storage, {
      allowEmptyOverwrite: body.allowEmptyOverwrite,
      deleted: body.deleted,
    });
    return Response.json({ ok: true });
  } catch (error) {
    return jsonError(toPublicError(error), 400);
  }
}
