/**
 * API の応答を JSON として読む（ブラウザ側）。
 *
 * 失敗の応答は { error } の JSON で返る約束だが、処理が時間切れになったときなどは、
 * ホスティング側のエラーページ（JSON ではない本文）が返ることがある。そのまま
 * response.json() を呼ぶと「Unexpected token ...」のような内部の文言が画面に出るので、
 * ここで利用者に見せられる文言の Error に直す。
 */

export class ApiResponseError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiResponseError";
    this.status = status;
  }
}

const unreadableMessage =
  "サーバーの応答を読み取れませんでした。もう一度お試しください。";

function statusMessage(status: number): string | null {
  if (status === 504 || status === 408) {
    return "サーバーの処理が時間内に終わりませんでした。少し待ってから、もう一度お試しください。";
  }
  if (status === 502 || status === 503) {
    return "サーバーが一時的に応答できません。少し待ってから、もう一度お試しください。";
  }
  if (status === 413) {
    return "送る内容が大きすぎます。内容を減らして、もう一度お試しください。";
  }
  return null;
}

function readErrorField(data: unknown): string {
  if (data && typeof data === "object" && "error" in data) {
    const message = (data as { error?: unknown }).error;
    return typeof message === "string" ? message.trim() : "";
  }
  return "";
}

/**
 * 成功の応答なら本文の JSON を返す。失敗の応答や、JSON でない本文なら ApiResponseError を投げる。
 * fallbackMessage は、サーバーが理由を返さなかったときに見せる文言。
 */
export async function readApiJson(
  response: Response,
  fallbackMessage: string,
): Promise<unknown> {
  const text = await response.text().catch(() => "");
  let data: unknown = null;
  let readable = false;
  try {
    data = JSON.parse(text);
    readable = true;
  } catch {
    readable = false;
  }

  if (!response.ok) {
    throw new ApiResponseError(
      (readable ? readErrorField(data) : "") ||
        statusMessage(response.status) ||
        fallbackMessage,
      response.status,
    );
  }
  if (!readable) {
    throw new ApiResponseError(unreadableMessage, response.status);
  }
  return data;
}

// fetch が通信の失敗で投げる TypeError の文言（Chrome、Safari、Firefox、React Native）。
const networkFailurePattern =
  /failed to fetch|load failed|networkerror|network request failed/i;

/** 画面に出すエラーの文言。通信の失敗や JSON の解析の失敗は、内部の文言を見せない。 */
export function toClientErrorMessage(
  error: unknown,
  fallbackMessage: string,
): string {
  if (error instanceof SyntaxError) {
    return unreadableMessage;
  }
  if (error instanceof TypeError && networkFailurePattern.test(error.message)) {
    return "サーバーに接続できませんでした。通信状況を確認して、もう一度お試しください。";
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return fallbackMessage;
}
