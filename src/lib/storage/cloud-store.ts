import "server-only";

import {
  appStorageSchema,
  type AppStorage,
  type CompanyProfile,
  type SessionRecord,
  type UserProfile,
} from "@/lib/schemas/interview";
import { defaultStorage } from "@/lib/storage/browser-store";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const storageSelect = {
  profiles: "id, display_name, created_at, updated_at",
  personalSlots: "id, name, content, excluded_content, created_at, updated_at",
  companySlots:
    "id, company_name, website_url, recruitment_url, course_name, source_content, research_summary, detailed_notes, jobtrack_catalog_ref, created_at, updated_at",
  sessions:
    "id, company_slot_id, title, started_at, ended_at, explicitly_saved, created_at, updated_at",
  messages: "id, session_id, role, message_type, content, model, created_at",
};

export type CloudStorageSnapshot = {
  storage: AppStorage;
  hasCloudData: boolean;
  importedLocalStorage: boolean;
  /**
   * 保存のたびに変わる印（user_settings の更新時刻）。まだ何も保存していなければ null。
   * 画面は、これが前と同じなら読み直さない。
   */
  revision: string | null;
};

/** 保存で消す行（利用者が削除したスロットと履歴）。 */
export type CloudStorageDeletions = {
  profileIds?: string[];
  companyIds?: string[];
  historyIds?: string[];
};

/** いまの印だけを読む（全体を読むより軽い）。 */
export async function loadCloudStorageRevision(
  userId: string,
): Promise<string | null> {
  const supabase = createSupabaseServiceClient();
  const { data, error } = await supabase
    .from("user_settings")
    .select("updated_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    throw error;
  }
  return toRevision(data);
}

function toRevision(row: unknown): string | null {
  const value =
    row && typeof row === "object"
      ? (row as { updated_at?: unknown }).updated_at
      : null;
  return typeof value === "string" && value ? value : null;
}

export async function loadCloudStorage(
  userId: string,
): Promise<CloudStorageSnapshot> {
  const supabase = createSupabaseServiceClient();
  const [personalSlots, companySlots, sessions, messages, settings, imports] =
    await Promise.all([
      supabase
        .from("personal_slots")
        .select(storageSelect.personalSlots)
        .eq("user_id", userId)
        .order("created_at", { ascending: true }),
      supabase
        .from("company_slots")
        .select(storageSelect.companySlots)
        .eq("user_id", userId)
        .order("created_at", { ascending: true }),
      supabase
        .from("interview_sessions")
        .select(storageSelect.sessions)
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(50),
      supabase
        .from("interview_messages")
        .select(storageSelect.messages)
        .eq("user_id", userId)
        .order("created_at", { ascending: true }),
      supabase
        .from("user_settings")
        .select("settings, updated_at")
        .eq("user_id", userId)
        .maybeSingle(),
      supabase
        .from("local_storage_imports")
        .select("id")
        .eq("user_id", userId)
        .limit(1),
    ]);

  for (const result of [
    personalSlots,
    companySlots,
    sessions,
    messages,
    settings,
    imports,
  ]) {
    if (result.error) {
      throw result.error;
    }
  }

  const parsedSettings = settings.data?.settings as Partial<AppStorage> | null;
  const personalSlotRows = (personalSlots.data ?? []) as unknown as Record<
    string,
    unknown
  >[];
  const companySlotRows = (companySlots.data ?? []) as unknown as Record<
    string,
    unknown
  >[];
  const sessionRows = (sessions.data ?? []) as unknown as Record<
    string,
    unknown
  >[];
  const messageRows = (messages.data ?? []) as unknown as Record<
    string,
    unknown
  >[];
  const profiles = personalSlotRows
    .map((row) => toProfile(row))
    .filter((profile): profile is UserProfile => Boolean(profile));
  const companies = companySlotRows
    .map((row) => toCompany(row))
    .filter((company): company is CompanyProfile => Boolean(company));
  const history = toHistory(sessionRows, messageRows);
  const storage = appStorageSchema.catch(defaultStorage).parse({
    ...defaultStorage,
    ...parsedSettings,
    profiles,
    companies,
    history,
  });

  return {
    storage,
    hasCloudData:
      profiles.length > 0 ||
      companies.length > 0 ||
      history.length > 0 ||
      Boolean(settings.data),
    importedLocalStorage: Boolean(imports.data?.length),
    revision: toRevision(settings.data),
  };
}

/**
 * 保存する。届いた内容のうち、サーバーの内容から変わった行だけを書く。
 *
 * 届いた内容に無いスロットは消さない（古い画面からの保存で、ほかの端末で足したスロットを
 * 消さないため）。消すのは deleted で名指しされた行だけ。以前は消す手段がなく、画面で
 * 削除したスロットや履歴が、次に読み込むと戻っていた。
 */
export async function saveCloudStorage(
  userId: string,
  storage: AppStorage,
  options: {
    allowEmptyOverwrite?: boolean;
    deleted?: CloudStorageDeletions;
  } = {},
): Promise<void> {
  const supabase = createSupabaseServiceClient();
  const parsed = appStorageSchema.parse(storage);
  const existing = options.allowEmptyOverwrite
    ? null
    : await loadCloudStorage(userId);

  // 消すと名指しされても、届いた内容にまだ入っている行は消さない（食い違った指定で
  // 使っているスロットを消さない）。
  const deletedProfileIds = idsToDelete(
    options.deleted?.profileIds,
    parsed.profiles,
    existing?.storage.profiles ?? [],
  );
  const deletedCompanyIds = idsToDelete(
    options.deleted?.companyIds,
    parsed.companies,
    existing?.storage.companies ?? [],
  );
  const deletedHistoryIds = idsToDelete(
    options.deleted?.historyIds,
    parsed.history,
    existing?.storage.history ?? [],
  );

  if (!options.allowEmptyOverwrite && !hasMeaningfulAppStorage(parsed)) {
    // 最後の 1 件を削除して空になるのは正しい操作。削除したぶんを除いても中身が残るのに
    // 空の内容が届いたときだけ、読み込みに失敗した画面からの保存とみなして止める。
    const remaining = existing
      ? withoutDeleted(existing.storage, {
          profileIds: deletedProfileIds,
          companyIds: deletedCompanyIds,
          historyIds: deletedHistoryIds,
        })
      : null;
    if (remaining && hasMeaningfulAppStorage(remaining)) {
      throw new Error(
        "既存のクラウドデータがあるため、空のデータでは上書きしません。",
      );
    }
  }
  assertNoBlankProfileOverwrite(
    existing?.storage ?? null,
    parsed,
    Boolean(options.allowEmptyOverwrite),
  );

  const profilesToWrite = changedItems(
    parsed.profiles,
    existing?.storage.profiles ?? [],
  );
  const companiesToWrite = changedItems(
    parsed.companies,
    existing?.storage.companies ?? [],
  );
  // 履歴は書き換えないので、サーバーにまだ無いものだけを足す。
  const existingHistoryIds = new Set(
    (existing?.storage.history ?? []).map((record) => record.id),
  );
  const historyToWrite = parsed.history.filter(
    (record) => !existingHistoryIds.has(record.id),
  );

  if (options.allowEmptyOverwrite) {
    await deleteUserRows(userId);
  }

  const writes: Array<PromiseLike<{ error: unknown }>> = [
    supabase.from("profiles").upsert(
      {
        user_id: userId,
        display_name:
          parsed.profiles.find(
            (profile) => profile.id === parsed.activeProfileId,
          )?.label ??
          parsed.profiles[0]?.label ??
          "",
      },
      { onConflict: "user_id" },
    ),
  ];

  if (deletedProfileIds.length > 0) {
    writes.push(
      supabase
        .from("personal_slots")
        .delete()
        .eq("user_id", userId)
        .in("id", deletedProfileIds),
    );
  }
  if (deletedCompanyIds.length > 0) {
    writes.push(
      supabase
        .from("company_slots")
        .delete()
        .eq("user_id", userId)
        .in("id", deletedCompanyIds),
    );
  }
  if (deletedHistoryIds.length > 0) {
    writes.push(deleteHistory(userId, deletedHistoryIds));
  }

  if (profilesToWrite.length > 0) {
    writes.push(
      supabase.from("personal_slots").upsert(
        profilesToWrite.map((profile) => ({
          id: profile.id,
          user_id: userId,
          name: profile.label,
          content: profile,
          excluded_content: profile.forbiddenInformation,
          created_at: profile.createdAt,
          updated_at: profile.updatedAt,
        })),
        { onConflict: "id" },
      ),
    );
  }

  if (companiesToWrite.length > 0) {
    writes.push(
      supabase.from("company_slots").upsert(
        companiesToWrite.map((company) => ({
          id: company.id,
          user_id: userId,
          company_name: company.companyName,
          website_url: firstUrl(company.researchInput),
          recruitment_url: company.researchSources[0] ?? "",
          course_name: company.targetRole,
          source_content: company.researchInput,
          research_summary: company.researchSummary,
          jobtrack_catalog_ref: company.jobtrackCatalogRef,
          detailed_notes: { profile: company },
          created_at: company.createdAt,
          updated_at: company.updatedAt,
        })),
        { onConflict: "id" },
      ),
    );
  }

  if (historyToWrite.length > 0) {
    writes.push(writeHistory(userId, historyToWrite));
  }

  for (const result of await Promise.all(writes)) {
    if (result.error) {
      throw result.error;
    }
  }

  // 設定は最後に書く。ここで保存の印（更新時刻）が変わり、ほかの画面が読み直す。
  const { error: settingsError } = await supabase.from("user_settings").upsert(
    {
      user_id: userId,
      settings: {
        activeProfileId: parsed.activeProfileId,
        activeCompanyId: parsed.activeCompanyId,
        selectedProfileIds: parsed.selectedProfileIds,
        selectedCompanyIds: parsed.selectedCompanyIds,
        groupDiscussionSessions: parsed.groupDiscussionSessions,
        learning: parsed.learning,
        learnings: parsed.learnings,
        privacy: parsed.privacy,
      },
    },
    { onConflict: "user_id" },
  );
  if (settingsError) {
    throw settingsError;
  }
}

/** 履歴を消す。本文（interview_messages）を先に消してから、セッションを消す。 */
async function deleteHistory(
  userId: string,
  sessionIds: string[],
): Promise<{ error: unknown }> {
  const supabase = createSupabaseServiceClient();
  const { error: messagesError } = await supabase
    .from("interview_messages")
    .delete()
    .eq("user_id", userId)
    .in("session_id", sessionIds);
  if (messagesError) {
    return { error: messagesError };
  }
  const { error } = await supabase
    .from("interview_sessions")
    .delete()
    .eq("user_id", userId)
    .in("id", sessionIds);
  return { error };
}

/** 履歴を足す。同じ ID の本文が残っていれば入れ直す（本文が二重にならないように）。 */
async function writeHistory(
  userId: string,
  records: SessionRecord[],
): Promise<{ error: unknown }> {
  const supabase = createSupabaseServiceClient();
  const { error: sessionsError } = await supabase
    .from("interview_sessions")
    .upsert(
      records.map((record) => ({
        id: record.id,
        user_id: userId,
        title: record.question.slice(0, 80),
        started_at: record.createdAt,
        ended_at: record.createdAt,
        explicitly_saved: true,
        created_at: record.createdAt,
        updated_at: record.createdAt,
      })),
      { onConflict: "id" },
    );
  if (sessionsError) {
    return { error: sessionsError };
  }

  const { error: deleteMessagesError } = await supabase
    .from("interview_messages")
    .delete()
    .eq("user_id", userId)
    .in(
      "session_id",
      records.map((record) => record.id),
    );
  if (deleteMessagesError) {
    return { error: deleteMessagesError };
  }

  const { error: messagesError } = await supabase
    .from("interview_messages")
    .insert(
      records.flatMap((record) => [
        {
          user_id: userId,
          session_id: record.id,
          role: "user",
          message_type: "question",
          content: record.question,
          created_at: record.createdAt,
        },
        {
          user_id: userId,
          session_id: record.id,
          role: "assistant",
          message_type: "answer",
          content: JSON.stringify({
            answer: record.answer,
            talkingPoints: record.talkingPoints,
            evidenceUsed: record.evidenceUsed,
            mode: record.mode,
          }),
          created_at: record.createdAt,
        },
      ]),
    );
  return { error: messagesError };
}

export async function importLocalStorageOnce({
  userId,
  storage,
  importId,
  migrationVersion,
}: {
  userId: string;
  storage: AppStorage;
  importId: string;
  migrationVersion: string;
}): Promise<{ imported: boolean; storage: AppStorage }> {
  const supabase = createSupabaseServiceClient();
  const existing = await supabase
    .from("local_storage_imports")
    .select("id")
    .eq("user_id", userId)
    .or(`import_id.eq.${importId},migration_version.eq.${migrationVersion}`)
    .limit(1);
  if (existing.error) {
    throw existing.error;
  }
  if (existing.data?.length) {
    const current = await loadCloudStorage(userId);
    return { imported: false, storage: current.storage };
  }

  await saveCloudStorage(userId, storage);
  const { data, error } = await supabase
    .from("local_storage_imports")
    .insert({
      user_id: userId,
      import_id: importId,
      migration_version: migrationVersion,
    })
    .select("id");
  if (error) {
    if ("code" in error && error.code === "23505") {
      const current = await loadCloudStorage(userId);
      return { imported: false, storage: current.storage };
    }
    throw error;
  }
  if (!data?.length) {
    const current = await loadCloudStorage(userId);
    return { imported: false, storage: current.storage };
  }

  return { imported: true, storage };
}

async function deleteUserRows(userId: string) {
  const supabase = createSupabaseServiceClient();
  const results = await Promise.all([
    supabase.from("interview_messages").delete().eq("user_id", userId),
    supabase.from("interview_sessions").delete().eq("user_id", userId),
    supabase.from("company_slots").delete().eq("user_id", userId),
    supabase.from("personal_slots").delete().eq("user_id", userId),
  ]);
  for (const result of results) {
    if (result.error) {
      throw result.error;
    }
  }
}

function toProfile(row: Record<string, unknown>): UserProfile | null {
  const content = row.content;
  return appStorageSchema.shape.profiles.element
    .nullable()
    .catch(null)
    .parse(content);
}

function toCompany(row: Record<string, unknown>): CompanyProfile | null {
  const detailed = row.detailed_notes;
  const maybeProfile =
    detailed && typeof detailed === "object" && "profile" in detailed
      ? (detailed as { profile?: unknown }).profile
      : null;
  return appStorageSchema.shape.companies.element
    .nullable()
    .catch(null)
    .parse(maybeProfile);
}

function toHistory(
  sessions: Record<string, unknown>[],
  messages: Record<string, unknown>[],
): SessionRecord[] {
  return sessions
    .map((session) => {
      const sessionId = String(session.id);
      const question =
        messages.find(
          (message) =>
            message.session_id === sessionId &&
            message.message_type === "question",
        )?.content ?? "";
      const rawAnswer =
        messages.find(
          (message) =>
            message.session_id === sessionId &&
            message.message_type === "answer",
        )?.content ?? "";
      const answerPayload = parseAnswerPayload(String(rawAnswer));
      return {
        id: sessionId,
        mode: answerPayload.mode,
        question: String(question),
        answer: answerPayload.answer,
        talkingPoints: answerPayload.talkingPoints,
        evidenceUsed: answerPayload.evidenceUsed,
        createdAt: String(session.created_at),
      };
    })
    .filter((record) => record.question && record.answer)
    .map((record) => appStorageSchema.shape.history.element.parse(record));
}

function parseAnswerPayload(
  value: string,
): Omit<SessionRecord, "id" | "question" | "createdAt"> {
  try {
    const parsed = JSON.parse(value) as Partial<SessionRecord>;
    return {
      mode: parsed.mode === "practice" ? "practice" : "support",
      answer: String(parsed.answer ?? ""),
      talkingPoints: Array.isArray(parsed.talkingPoints)
        ? parsed.talkingPoints.map(String)
        : [],
      evidenceUsed: Array.isArray(parsed.evidenceUsed)
        ? parsed.evidenceUsed.map(String)
        : [],
    };
  } catch {
    return {
      mode: "support",
      answer: value,
      talkingPoints: [],
      evidenceUsed: [],
    };
  }
}

function firstUrl(text: string): string {
  return text.match(/https?:\/\/[^\s<>"'、。)）]+/)?.[0] ?? "";
}

function hasMeaningfulAppStorage(storage: AppStorage): boolean {
  return (
    storage.profiles.length > 0 ||
    storage.companies.length > 0 ||
    storage.history.length > 0 ||
    storage.groupDiscussionSessions.length > 0 ||
    Boolean(storage.learning)
  );
}

/** サーバーに無いか、サーバーの内容と違う行。 */
function changedItems<T extends { id: string }>(next: T[], existing: T[]): T[] {
  const existingById = new Map(
    existing.map((item) => [item.id, JSON.stringify(item)]),
  );
  return next.filter(
    (item) => existingById.get(item.id) !== JSON.stringify(item),
  );
}

/** 名指しされた行と、消した会社の面接前学習を除いた内容。 */
function withoutDeleted(
  storage: AppStorage,
  deleted: Required<CloudStorageDeletions>,
): AppStorage {
  const profileIds = new Set(deleted.profileIds);
  const companyIds = new Set(deleted.companyIds);
  const historyIds = new Set(deleted.historyIds);
  const ofDeletedCompany = (learning: { companyId: string | null }) =>
    learning.companyId !== null && companyIds.has(learning.companyId);
  return {
    ...storage,
    profiles: storage.profiles.filter((item) => !profileIds.has(item.id)),
    companies: storage.companies.filter((item) => !companyIds.has(item.id)),
    history: storage.history.filter((item) => !historyIds.has(item.id)),
    learning:
      storage.learning && ofDeletedCompany(storage.learning)
        ? null
        : storage.learning,
    learnings: storage.learnings.filter((item) => !ofDeletedCompany(item)),
  };
}

/**
 * 消す行の ID。サーバーにある行だけを対象にし、届いた内容に残っている行は外す。
 */
function idsToDelete<T extends { id: string }>(
  ids: string[] | undefined,
  kept: T[],
  existing: T[],
): string[] {
  const keptIds = new Set(kept.map((item) => item.id));
  const existingIds = new Set(existing.map((item) => item.id));
  return Array.from(new Set(ids ?? [])).filter(
    (id) => existingIds.has(id) && !keptIds.has(id),
  );
}

function assertNoBlankProfileOverwrite(
  existing: AppStorage | null,
  next: AppStorage,
  allowEmptyOverwrite: boolean,
): void {
  if (allowEmptyOverwrite || !existing?.profiles.length) {
    return;
  }
  const nextProfiles = new Map(
    next.profiles.map((profile) => [profile.id, profile]),
  );
  for (const existingProfile of existing.profiles) {
    const nextProfile = nextProfiles.get(existingProfile.id);
    if (!nextProfile) {
      continue;
    }
    if (
      hasMeaningfulProfileContent(existingProfile) &&
      !hasMeaningfulProfileContent(nextProfile)
    ) {
      throw new Error(
        "既存の自分フォルダを空の内容で上書きしないよう停止しました。ページを再読み込みしてください。",
      );
    }
  }
}

function hasMeaningfulProfileContent(profile: UserProfile): boolean {
  return [
    profile.nameOrAlias,
    profile.affiliation,
    profile.currentRole,
    profile.careerSummary,
    profile.workHistory,
    profile.skills,
    profile.strengths,
    profile.weaknesses,
    profile.achievements,
    profile.metrics,
    profile.successStories,
    profile.failureStories,
    profile.managementExperience,
    profile.careerChangeReason,
    profile.motivationMaterials,
    profile.forbiddenInformation,
  ].some((value) => value.trim().length > 0);
}
