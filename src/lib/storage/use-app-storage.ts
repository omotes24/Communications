"use client";

import { useEffect, useSyncExternalStore } from "react";

import {
  addSessionRecord,
  APP_STORAGE_EVENT,
  clearAppStorage,
  clearLearning,
  defaultStorage,
  deleteGroupDiscussionSession,
  getActiveCompany,
  getActiveCompanies,
  getActiveProfile,
  getActiveProfiles,
  LOCAL_STORAGE_IMPORT_STATUS_KEY,
  removeCompanyLearnings,
  saveAppStorage,
  saveLearning,
  setActiveCompany,
  setActiveProfile,
  setSelectedCompanies,
  setSelectedProfiles,
  toggleSelectedCompany,
  toggleSelectedProfile,
  upsertGroupDiscussionSession,
  upsertCompany,
  upsertProfile,
} from "@/lib/storage/browser-store";
import { STORAGE_REVISION_HEADER } from "@/lib/storage/revision";
import type { GroupDiscussionSessionRecord } from "@/lib/schemas/groupDiscussion";
import type {
  AppStorage,
  CompanyProfile,
  PreInterviewLearning,
  SessionRecord,
  UserProfile,
} from "@/lib/schemas/interview";

/*
 * アカウントのデータ（自分・会社スロット、面接前学習など）は、ページの中で 1 つだけ持つ。
 * 以前は useAppStorage を呼ぶ部品ごとに別々のコピーを持っていて、ある部品で変えた内容が
 * ほかの部品に届かず、古いコピーのまま保存すると新しい内容を上書きしていた（会社スロットを
 * 書き換えたのに、面接前学習の部品だけが前の会社のままで、その会社で学習し直していた）。
 *
 * 保存するときは、サーバーの最新の内容を読み直してから、その上に変更をかけ直して送る。
 * ほかの端末（スマホのグラスの画面など）で変えた内容を、古いコピーで上書きしないため。
 * 続けて加えた変更は、1 回の保存にまとめる。
 *
 * サーバーは、届いた内容に無いスロットや履歴を消さない（古い画面からの保存で、ほかの
 * 端末で足したものを消さないため）。削除は、消す行を名指しして伝える。
 *
 * 画面に戻ったときと、開いている間は一定の間隔で、サーバーの内容を読み直す。内容の印
 * （保存のたびに変わる）が前と同じなら、サーバーは全体を返さない。
 */

type StoreState = {
  storage: AppStorage;
  ready: boolean;
  cloudSyncEnabled: boolean;
};

type StorageUpdate = (current: AppStorage) => AppStorage;

/** サーバーから消す行（利用者が削除したスロットと履歴）。 */
type StorageDeletions = {
  profileIds?: string[];
  companyIds?: string[];
  historyIds?: string[];
};

type StorageChange = { update: StorageUpdate; deleted?: StorageDeletions };

const ACTIVE_COMPANY_SESSION_KEY =
  "jp-interview-assistant:active-company-id:v1";
/**
 * この画面で選び直した会社を、サーバーへの保存が届くまでの間だけ優先する時間。過ぎたら
 * サーバーの内容（ほかの端末で選んだ会社）に従う。
 */
const preferredCompanyTtlMs = 60_000;
/**
 * 開いている画面が、ほかの画面や端末での変更を読み直す間隔。変わっていないときは
 * 印を確かめるだけで済むので、短めにしている。
 */
const refreshIntervalMs = 10_000;
/** 部品を表示したときに読み直すのは、前に読み直してからこの時間がたっているときだけ。 */
const minRefreshGapMs = 2_000;
/**
 * 送れなかった変更を送り直す回数の上限（読み直しのたびに 1 回。開いたままなら約 10 分）。
 * 超えたら変更をあきらめて、サーバーの内容に画面を合わせる。
 */
const maxFailedSaveRounds = 60;

const initialState: StoreState = {
  storage: defaultStorage,
  ready: false,
  cloudSyncEnabled: false,
};

let state: StoreState = initialState;
/** 試験で作り直したときに、前の読み込みや保存の結果を捨てるための世代。 */
let generation = 0;
const listeners = new Set<() => void>();
let loadStarted = false;
let initialLoadCompleted = false;
/** 最初の読み込みが終わる前に加えた変更。読み込んだ内容の上にかけ直して保存する。 */
let pendingUpdates: StorageChange[] = [];
/** まだ保存を始めていない変更。次の保存でまとめて送る。 */
let unsavedChanges: StorageChange[] = [];
/** 変更のたびに増やす。読み直している間に変更があったら、読み直した内容は使わない。 */
let localVersion = 0;
let saveChain: Promise<void> = Promise.resolve();
let savesInFlight = 0;
/** サーバーから最後に読んだ内容の印。分からないとき（自分が保存した直後など）は null。 */
let knownRevision: string | null = null;
/** 続けて送れなかった回数。送れたら 0 に戻す。 */
let failedSaveRounds = 0;
let refreshInFlight: Promise<void> | null = null;
let lastRefreshAt = 0;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let windowListenersAttached = false;

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setState(patch: Partial<StoreState>): void {
  state = { ...state, ...patch };
  emit();
}

function readPreferredActiveCompanyId(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  const raw = window.sessionStorage.getItem(ACTIVE_COMPANY_SESSION_KEY);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as { id?: unknown; at?: unknown };
    if (
      typeof parsed.id === "string" &&
      typeof parsed.at === "number" &&
      Date.now() - parsed.at < preferredCompanyTtlMs
    ) {
      return parsed.id;
    }
  } catch {
    // 以前の形式（会社の ID だけ）は使わない。
  }
  window.sessionStorage.removeItem(ACTIVE_COMPANY_SESSION_KEY);
  return null;
}

function writePreferredActiveCompanyId(id: string | null): void {
  if (typeof window === "undefined") {
    return;
  }
  if (id) {
    window.sessionStorage.setItem(
      ACTIVE_COMPANY_SESSION_KEY,
      JSON.stringify({ id, at: Date.now() }),
    );
    return;
  }
  window.sessionStorage.removeItem(ACTIVE_COMPANY_SESSION_KEY);
}

/** この画面で選んだばかりの会社は、保存がサーバーに届く前の古い内容で戻さない。 */
function preferSessionActiveCompany(storage: AppStorage): AppStorage {
  const preferredCompanyId = readPreferredActiveCompanyId();
  if (!preferredCompanyId || storage.activeCompanyId === preferredCompanyId) {
    return storage;
  }
  if (storage.companies.some((company) => company.id === preferredCompanyId)) {
    return setActiveCompany(storage, preferredCompanyId);
  }
  return storage;
}

type CloudLoad =
  | { ok: true; unchanged: false; storage: AppStorage; revision: string | null }
  | { ok: true; unchanged: true }
  | { ok: false };

/**
 * サーバーの内容を読む。ifChangedFrom に持っている内容の印を渡すと、変わっていない
 * ときは全体を受け取らない。
 */
async function fetchCloudStorage(
  ifChangedFrom: string | null = null,
): Promise<CloudLoad> {
  try {
    const response = await fetch("/api/storage", {
      headers: {
        Accept: "application/json",
        ...(ifChangedFrom ? { [STORAGE_REVISION_HEADER]: ifChangedFrom } : {}),
      },
    });
    if (!response.ok) {
      return { ok: false };
    }
    const data = (await response.json()) as {
      storage?: AppStorage;
      revision?: string | null;
      unchanged?: boolean;
    };
    if (data.unchanged === true && ifChangedFrom) {
      return { ok: true, unchanged: true };
    }
    if (!data.storage) {
      return { ok: false };
    }
    return {
      ok: true,
      unchanged: false,
      storage: data.storage,
      revision: typeof data.revision === "string" ? data.revision : null,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * saved: 保存できた。rejected: サーバーが内容を受け付けなかった（送り直しても同じ）。
 * failed: 通信の失敗やサーバーの一時的なエラー（あとで送り直せば通る見込みがある）。
 */
type SaveResult = "saved" | "rejected" | "failed";

async function putCloudStorage(body: unknown): Promise<SaveResult> {
  try {
    const response = await fetch("/api/storage", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.ok) {
      return "saved";
    }
    return response.status === 408 ||
      response.status === 429 ||
      response.status >= 500
      ? "failed"
      : "rejected";
  } catch {
    return "failed";
  }
}

function applyChanges(base: AppStorage, changes: StorageChange[]): AppStorage {
  return changes.reduce((current, change) => change.update(current), base);
}

/** 変更に付いていた「消す行」をまとめる。無ければ null。 */
function mergeDeletions(changes: StorageChange[]): StorageDeletions | null {
  const merged = {
    profileIds: changes.flatMap((change) => change.deleted?.profileIds ?? []),
    companyIds: changes.flatMap((change) => change.deleted?.companyIds ?? []),
    historyIds: changes.flatMap((change) => change.deleted?.historyIds ?? []),
  };
  return merged.profileIds.length +
    merged.companyIds.length +
    merged.historyIds.length >
    0
    ? merged
    : null;
}

/** 保存で送る本文。消す行があるときだけ、それを添える。 */
function toSaveBody(storage: AppStorage, changes: StorageChange[]): unknown {
  const deleted = mergeDeletions(changes);
  return deleted ? { storage, deleted } : storage;
}

/** 中身が同じなら前のものを使う（変わっていないスロットで、部品を描き直させない）。 */
function shareUnchanged<T>(previous: T, next: T): T {
  if (JSON.stringify(previous) === JSON.stringify(next)) {
    return previous;
  }
  if (Array.isArray(previous) && Array.isArray(next)) {
    const unchanged = new Map(
      previous.map((item: unknown) => [JSON.stringify(item), item]),
    );
    return next.map(
      (item: unknown) => unchanged.get(JSON.stringify(item)) ?? item,
    ) as T;
  }
  return next;
}

/** サーバーから読んだ内容を使う。中身が変わっていなければ、画面を描き直さない。 */
function applyServerStorage(server: AppStorage): void {
  const next = preferSessionActiveCompany(server);
  const previous = state.storage;
  if (JSON.stringify(next) === JSON.stringify(previous)) {
    return;
  }
  const merged = { ...next };
  for (const key of Object.keys(next) as Array<keyof AppStorage>) {
    Object.assign(merged, { [key]: shareUnchanged(previous[key], next[key]) });
  }
  setState({ storage: merged });
}

/** 保存を 1 つずつ順に行う。 */
function enqueueSave(task: (currentGeneration: number) => Promise<void>): void {
  const currentGeneration = generation;
  savesInFlight += 1;
  saveChain = saveChain
    .then(() =>
      currentGeneration === generation ? task(currentGeneration) : undefined,
    )
    .catch(() => undefined)
    .finally(() => {
      savesInFlight -= 1;
    });
}

/**
 * たまっている変更を、サーバーの最新の内容にかけ直して保存する。保存が終わったときに
 * この画面でほかの変更がなければ、保存した内容を画面にも使う。
 *
 * 通信の失敗などで送れなかった変更は捨てずに残し、次の保存か読み直しのときに送り直す
 * （電波が切れている間の操作を、つながったあとで失わないため）。サーバーが受け付けなかった
 * 変更は残さず、サーバーの内容を読み直して画面を合わせる。
 */
function flushUnsavedChanges(): void {
  enqueueSave(async (currentGeneration) => {
    // 前の保存を待っている間に加わった変更も、まとめて送る（先に送られていれば何もしない）。
    const changes = unsavedChanges;
    unsavedChanges = [];
    if (changes.length === 0) {
      return;
    }
    const version = localVersion;
    let result: SaveResult = "failed";
    let saved: AppStorage | null = null;
    for (let attempt = 0; attempt < 2 && result === "failed"; attempt += 1) {
      const latest = await fetchCloudStorage();
      if (currentGeneration !== generation) {
        return;
      }
      // 読めなかったときは、この画面の内容をそのまま送る（以前と同じ）。
      const next =
        latest.ok && !latest.unchanged
          ? applyChanges(preferSessionActiveCompany(latest.storage), changes)
          : state.storage;
      result = await putCloudStorage(toSaveBody(next, changes));
      if (currentGeneration !== generation) {
        return;
      }
      saved = result === "saved" ? next : null;
    }
    // 保存できたときも受け付けられなかったときも、サーバーの内容は読み直して確かめる。
    knownRevision = null;
    if (result === "failed") {
      failedSaveRounds += 1;
      if (failedSaveRounds < maxFailedSaveRounds) {
        unsavedChanges = [...changes, ...unsavedChanges];
        return;
      }
    }
    failedSaveRounds = 0;
    if (saved && localVersion === version) {
      applyServerStorage(saved);
    }
    if (result !== "saved") {
      void refreshFromCloud();
    }
  });
}

function queueCloudSave(change: StorageChange): void {
  unsavedChanges.push(change);
  flushUnsavedChanges();
}

async function loadInitialStorage(): Promise<void> {
  const currentGeneration = generation;
  const loaded = await fetchCloudStorage();
  if (currentGeneration !== generation) {
    return;
  }
  const updates = pendingUpdates;
  pendingUpdates = [];
  if (loaded.ok && !loaded.unchanged) {
    const base = preferSessionActiveCompany(loaded.storage);
    if (updates.length > 0) {
      // 読み込みの前に加えた変更は、読み込んだ内容の上にかけ直して保存する。
      const next = applyChanges(base, updates);
      setState({ storage: next, cloudSyncEnabled: true });
      // 読み込んだばかりの内容にかけ直してあるので、読み直さずにそのまま送る。
      // 送れなかったら、あとで送り直す変更として残す。
      enqueueSave(async (saveGeneration) => {
        const result = await putCloudStorage(toSaveBody(next, updates));
        if (saveGeneration !== generation) {
          return;
        }
        if (result === "failed") {
          unsavedChanges = [...updates, ...unsavedChanges];
        }
      });
    } else {
      knownRevision = loaded.revision;
      setState({ storage: base, cloudSyncEnabled: true });
    }
  } else {
    setState({
      ...(updates.length > 0 ? {} : { storage: defaultStorage }),
      cloudSyncEnabled: false,
    });
  }
  initialLoadCompleted = true;
  lastRefreshAt = Date.now();
  setState({ ready: true });
}

/** サーバーの内容を読み直す（ほかの画面や端末での変更を取り込む）。 */
function refreshFromCloud(): Promise<void> {
  if (!initialLoadCompleted) {
    return Promise.resolve();
  }
  if (refreshInFlight) {
    return refreshInFlight;
  }
  const currentGeneration = generation;
  const run = async () => {
    if (!state.cloudSyncEnabled) {
      // 最初の読み込みに失敗したまま（電波が悪いときに開いたなど）。この画面でまだ何も
      // 変えていなければ、読み込みをやり直す。
      if (localVersion !== 0) {
        return;
      }
      const loaded = await fetchCloudStorage();
      if (
        currentGeneration !== generation ||
        !loaded.ok ||
        loaded.unchanged ||
        localVersion !== 0
      ) {
        return;
      }
      knownRevision = loaded.revision;
      setState({
        storage: preferSessionActiveCompany(loaded.storage),
        cloudSyncEnabled: true,
      });
      return;
    }
    if (unsavedChanges.length > 0) {
      // 送れずに残っている変更がある。サーバーの内容で戻す前に、送り直す。
      flushUnsavedChanges();
    }
    // 送っている途中の保存があれば、それが届いてから読む（古い内容で戻さない）。
    await saveChain;
    if (unsavedChanges.length > 0) {
      return;
    }
    const version = localVersion;
    const loaded = await fetchCloudStorage(knownRevision);
    if (
      currentGeneration !== generation ||
      !loaded.ok ||
      loaded.unchanged ||
      localVersion !== version ||
      savesInFlight > 0
    ) {
      return;
    }
    knownRevision = loaded.revision;
    applyServerStorage(loaded.storage);
  };
  const promise = run().finally(() => {
    lastRefreshAt = Date.now();
    if (refreshInFlight === promise) {
      refreshInFlight = null;
    }
  });
  refreshInFlight = promise;
  return promise;
}

function ensureLoaded(): void {
  if (!loadStarted) {
    loadStarted = true;
    void loadInitialStorage();
    return;
  }
  if (Date.now() - lastRefreshAt >= minRefreshGapMs) {
    void refreshFromCloud();
  }
}

function handleVisibilityChange(): void {
  if (document.visibilityState === "visible") {
    void refreshFromCloud();
  }
}

function handleFocus(): void {
  void refreshFromCloud();
}

function handleStorageEvent(): void {
  void refreshFromCloud();
}

function attachWindowListeners(): void {
  if (windowListenersAttached || typeof window === "undefined") {
    return;
  }
  windowListenersAttached = true;
  window.addEventListener(APP_STORAGE_EVENT, handleStorageEvent);
  window.addEventListener("focus", handleFocus);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  refreshTimer = setInterval(() => {
    if (document.visibilityState === "visible") {
      void refreshFromCloud();
    }
  }, refreshIntervalMs);
}

function detachWindowListeners(): void {
  if (!windowListenersAttached || typeof window === "undefined") {
    return;
  }
  windowListenersAttached = false;
  window.removeEventListener(APP_STORAGE_EVENT, handleStorageEvent);
  window.removeEventListener("focus", handleFocus);
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  if (refreshTimer !== null) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  attachWindowListeners();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      detachWindowListeners();
    }
  };
}

function getSnapshot(): StoreState {
  return state;
}

function getServerSnapshot(): StoreState {
  return initialState;
}

function commit(update: StorageUpdate, deleted?: StorageDeletions): void {
  const previous = state.storage;
  const next = update(previous);
  const change: StorageChange = { update, deleted };
  localVersion += 1;
  if (next.activeCompanyId !== previous.activeCompanyId) {
    writePreferredActiveCompanyId(next.activeCompanyId);
  }
  setState({ storage: next });
  if (!initialLoadCompleted) {
    pendingUpdates.push(change);
    saveAppStorage(next);
    return;
  }
  if (!state.cloudSyncEnabled) {
    saveAppStorage(next);
    return;
  }
  queueCloudSave(change);
}

const actions = {
  saveProfile(profile: UserProfile) {
    commit((current) => upsertProfile(current, profile));
  },
  deleteProfile(id: string) {
    commit(
      (current) => {
        const profiles = current.profiles.filter((item) => item.id !== id);
        const selectedProfileIds = current.selectedProfileIds.filter(
          (item) => item !== id,
        );
        const activeProfileId =
          selectedProfileIds[0] ??
          (current.activeProfileId &&
          profiles.some((item) => item.id === current.activeProfileId)
            ? current.activeProfileId
            : profiles[0]?.id) ??
          null;
        return {
          ...current,
          profiles,
          selectedProfileIds:
            selectedProfileIds.length > 0
              ? selectedProfileIds
              : activeProfileId
                ? [activeProfileId]
                : [],
          activeProfileId,
        };
      },
      { profileIds: [id] },
    );
  },
  setActiveProfile(id: string | null) {
    commit((current) => setActiveProfile(current, id));
  },
  setSelectedProfiles(ids: string[]) {
    commit((current) => setSelectedProfiles(current, ids));
  },
  toggleSelectedProfile(id: string) {
    commit((current) => toggleSelectedProfile(current, id));
  },
  saveCompany(company: CompanyProfile) {
    commit((current) => upsertCompany(current, company));
  },
  setActiveCompany(id: string | null) {
    commit((current) => setActiveCompany(current, id));
  },
  setSelectedCompanies(ids: string[]) {
    commit((current) => setSelectedCompanies(current, ids));
  },
  toggleSelectedCompany(id: string) {
    commit((current) => toggleSelectedCompany(current, id));
  },
  deleteCompany(id: string) {
    commit(
      (current) => ({
        ...current,
        companies: current.companies.filter((item) => item.id !== id),
        selectedCompanyIds: current.selectedCompanyIds.filter(
          (item) => item !== id,
        ),
        activeCompanyId:
          current.activeCompanyId === id
            ? (current.companies.find((item) => item.id !== id)?.id ?? null)
            : current.activeCompanyId,
        ...removeCompanyLearnings(current, id),
      }),
      { companyIds: [id] },
    );
  },
  saveSession(record: SessionRecord) {
    commit((current) => addSessionRecord(current, record));
  },
  saveGroupDiscussionSession(session: GroupDiscussionSessionRecord) {
    commit((current) => upsertGroupDiscussionSession(current, session));
  },
  deleteGroupDiscussionSession(id: string) {
    commit((current) => deleteGroupDiscussionSession(current, id));
  },
  saveLearning(learning: PreInterviewLearning) {
    commit((current) => saveLearning(current, learning));
  },
  /** 会社と言語を指定すると、その会社の学習を消す（指定がなければ、いま使っている学習）。 */
  clearLearning(
    companyId?: string | null,
    language?: PreInterviewLearning["language"],
  ) {
    commit((current) => clearLearning(current, companyId, language));
  },
  deleteSession(id: string) {
    commit(
      (current) => ({
        ...current,
        history: current.history.filter((item) => item.id !== id),
      }),
      { historyIds: [id] },
    );
  },
  setSaveHistoryByDefault(saveHistoryByDefault: boolean) {
    commit((current) => ({
      ...current,
      privacy: { ...current.privacy, saveHistoryByDefault },
    }));
  },
  /** サーバーの内容をいま読み直す（ほかの端末での変更をすぐ取り込みたいとき）。 */
  refresh(): Promise<void> {
    return refreshFromCloud();
  },
  clearAll() {
    clearAppStorage();
    writePreferredActiveCompanyId(null);
    window.localStorage.setItem(LOCAL_STORAGE_IMPORT_STATUS_KEY, "declined");
    localVersion += 1;
    pendingUpdates = [];
    unsavedChanges = [];
    knownRevision = null;
    setState({ storage: defaultStorage });
    if (state.cloudSyncEnabled) {
      enqueueSave(async () => {
        await putCloudStorage({
          storage: defaultStorage,
          allowEmptyOverwrite: true,
        });
      });
    }
  },
};

/** 試験ごとに、ページを開き直したのと同じ状態に戻す。 */
export function resetAppStorageStoreForTests(): void {
  generation += 1;
  detachWindowListeners();
  state = initialState;
  loadStarted = false;
  initialLoadCompleted = false;
  pendingUpdates = [];
  unsavedChanges = [];
  knownRevision = null;
  failedSaveRounds = 0;
  localVersion = 0;
  saveChain = Promise.resolve();
  savesInFlight = 0;
  refreshInFlight = null;
  lastRefreshAt = 0;
  if (listeners.size > 0) {
    attachWindowListeners();
  }
}

export function useAppStorage() {
  const { storage, ready, cloudSyncEnabled } = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );

  useEffect(() => {
    ensureLoaded();
  }, []);

  return {
    ready,
    storage,
    cloudSyncEnabled,
    activeCompany: getActiveCompany(storage),
    activeCompanies: getActiveCompanies(storage),
    activeProfile: getActiveProfile(storage),
    activeProfiles: getActiveProfiles(storage),
    actions,
  };
}
