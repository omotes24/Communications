export const japaneseInterviewTranscriptionPrompt = [
  "日本語のWeb面接の音声です。",
  "面接官の質問を正確に文字起こししてください。",
  "頻出語: 自己紹介、自己PR、志望動機、ガクチカ、学生時代に力を入れたこと、強み、弱み、研究、チーム、リーダー、困難、挫折、当社、弊社、職種、コース、フェルミ推定、市場規模、売上、人数、個数、店舗数、確率。",
  "不自然な繰り返しやフィラーは増やさず、質問文の語尾を自然に保ってください。",
].join("\n");

/**
 * 面接でよく出る言葉。gpt-transcribe / gpt-live-transcribe は keywords に渡した言葉を
 * 聞き取りやすくなる（BGM のある面接動画で「志望動機」が「仕事名」になっていたのが、
 * これで正しく取れた）。言っていない言葉が出ることもあるので、面接の定番の語だけにする。
 */
export const interviewTranscriptionKeywords = [
  "自己紹介",
  "自己PR",
  "志望動機",
  "志望理由",
  "ガクチカ",
  "学生時代",
  "逆質問",
  "御社",
  "弊社",
  "当社",
  "同業他社",
  "就活の軸",
  "強み",
  "弱み",
  "長所",
  "短所",
  "挫折",
  "キャリア",
];

function normalizeModel(model: string): string {
  return model.trim().toLowerCase();
}

/** 言語を languages（複数形）で受け、keywords を受け付ける文字起こしモデル。 */
function usesTranscriptionKeywords(model: string): boolean {
  return /^gpt-(?:live-)?transcribe(?:$|-)/.test(normalizeModel(model));
}

/** リアルタイムの文字起こし専用のモデル（ファイルの文字起こしには使えない）。 */
function isRealtimeOnlyTranscriptionModel(model: string): boolean {
  return /^(?:gpt-realtime-whisper|gpt-live-transcribe)(?:$|-)/.test(
    normalizeModel(model),
  );
}

/** 文字起こしの待ち（delay）を受け付けるモデル。 */
export function acceptsTranscriptionDelay(model: string): boolean {
  return isRealtimeOnlyTranscriptionModel(model);
}

/** モデルに合わせた言語の指定（と、受け付けるモデルなら面接の頻出語）。 */
export function transcriptionLanguageOptions(
  model: string,
): { languages: string[]; keywords: string[] } | { language: string } {
  return usesTranscriptionKeywords(model)
    ? { languages: ["ja"], keywords: interviewTranscriptionKeywords }
    : { language: "ja" };
}

/** 音声ファイルの文字起こしに使うモデル。リアルタイム専用のモデルなら gpt-transcribe にする。 */
export function fileTranscriptionModel(model: string): string {
  return isRealtimeOnlyTranscriptionModel(model) ? "gpt-transcribe" : model;
}
