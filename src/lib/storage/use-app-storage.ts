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
 * 画面に戻ったときと、開いている間は一定の間隔で、サーバーの内容を読み直す。
 */

type StoreState = {
  storage: AppStorage;
  ready: boolean;
  cloudSyncEnabled: boolean;
};

type StorageUpdate = (current: AppStorage) => AppStorage;

const ACTIVE_COMPANY_SESSION_KEY =
  "jp-interview-assistant:active-company-id:v1";
/**
 * この画面で選び直した会社を、サーバーへの保存が届くまでの間だけ優先する時間。過ぎたら
 * サーバーの内容（ほかの端末で選んだ会社）に従う。
 */
const preferredCompanyTtlMs = 60_000;
/** 開いている画面が、ほかの画面や端末での変更を読み直す間隔。 */
const refreshIntervalMs = 15_000;
/** 部品を表示したときに読み直すのは、前に読み直してからこの時間がたっているときだけ。 */
const minRefreshGapMs = 2_000;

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
let pendingUpdates: StorageUpdate[] = [];
/** 変更のたびに増やす。読み直している間に変更があったら、読み直した内容は使わない。 */
let localVersion = 0;
let saveChain: Promise<void> = Promise.resolve();
let savesInFlight = 0;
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

type CloudLoad = { ok: true; storage: AppStorage } | { ok: false };

async function fetchCloudStorage(): Promise<CloudLoad> {
  try {
    const response = await fetch("/api/storage", {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      return { ok: false };
    }
    const data = (await response.json()) as { storage: AppStorage };
    return { ok: true, storage: data.storage };
  } catch {
    return { ok: false };
  }
}

async function putCloudStorage(body: unknown): Promise<boolean> {
  try {
    const response = await fetch("/api/storage", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.ok;
  } catch {
    return false;
  }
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
 * 変更を、サーバーの最新の内容にかけ直して保存する。失敗したら 1 回だけやり直す。
 * 保存が終わったときにこの画面でほかの変更がなければ、保存した内容を画面にも使う。
 */
function queueCloudSave(update: StorageUpdate, version: number): void {
  enqueueSave(async (currentGeneration) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const latest = await fetchCloudStorage();
      if (currentGeneration !== generation) {
        return;
      }
      // 読めなかったときは、この画面の内容をそのまま送る（以前と同じ）。
      const next = latest.ok
        ? update(preferSessionActiveCompany(latest.storage))
        : state.storage;
      if (await putCloudStorage(next)) {
        if (currentGeneration === generation && localVersion === version) {
          applyServerStorage(next);
        }
        return;
      }
      if (currentGeneration !== generation) {
        return;
      }
    }
  });
}

async function loadInitialStorage(): Promise<void> {
  const currentGeneration = generation;
  const loaded = await fetchCloudStorage();
  if (currentGeneration !== generation) {
    return;
  }
  const updates = pendingUpdates;
  pendingUpdates = [];
  if (loaded.ok) {
    const base = preferSessionActiveCompany(loaded.storage);
    if (updates.length > 0) {
      // 読み込みの前に加えた変更は、読み込んだ内容の上にかけ直して保存する。
      const next = updates.reduce((current, update) => update(current), base);
      setState({ storage: next, cloudSyncEnabled: true });
      enqueueSave(async () => {
        await putCloudStorage(next);
      });
    } else {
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
  if (!initialLoadCompleted || !state.cloudSyncEnabled) {
    return Promise.resolve();
  }
  if (refreshInFlight) {
    return refreshInFlight;
  }
  const currentGeneration = generation;
  const run = async () => {
    // 送っている途中の保存があれば、それが届いてから読む（古い内容で戻さない）。
    await saveChain;
    const version = localVersion;
    const loaded = await fetchCloudStorage();
    if (
      currentGeneration !== generation ||
      !loaded.ok ||
      localVersion !== version ||
      savesInFlight > 0
    ) {
      return;
    }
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

function commit(update: StorageUpdate): void {
  const previous = state.storage;
  const next = update(previous);
  localVersion += 1;
  const version = localVersion;
  if (next.activeCompanyId !== previous.activeCompanyId) {
    writePreferredActiveCompanyId(next.activeCompanyId);
  }
  setState({ storage: next });
  if (!initialLoadCompleted) {
    pendingUpdates.push(update);
    saveAppStorage(next);
    return;
  }
  if (!state.cloudSyncEnabled) {
    saveAppStorage(next);
    return;
  }
  queueCloudSave(update, version);
}

const actions = {
  saveProfile(profile: UserProfile) {
    commit((current) => upsertProfile(current, profile));
  },
  deleteProfile(id: string) {
    commit((current) => {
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
    });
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
    commit((current) => ({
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
    }));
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
    commit((current) => ({
      ...current,
      history: current.history.filter((item) => item.id !== id),
    }));
  },
  setSaveHistoryByDefault(saveHistoryByDefault: boolean) {
    commit((current) => ({
      ...current,
      privacy: { ...current.privacy, saveHistoryByDefault },
    }));
  },
  clearAll() {
    clearAppStorage();
    writePreferredActiveCompanyId(null);
    window.localStorage.setItem(LOCAL_STORAGE_IMPORT_STATUS_KEY, "declined");
    localVersion += 1;
    pendingUpdates = [];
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
