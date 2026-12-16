import type {
  AnswerDraft,
  QuestionClassification,
} from "@/lib/schemas/interview";

function unescapeJsonString(value: string): string {
  try {
    return JSON.parse(`"${value.replace(/"$/, "")}"`) as string;
  } catch {
    return value
      .replace(/\\"/g, '"')
      .replace(/\\n/g, "\n")
      .replace(/\\\\/g, "\\");
  }
}

function readStringField(buffer: string, key: string): string | undefined {
  const keyIndex = buffer.indexOf(`"${key}"`);
  if (keyIndex < 0) {
    return undefined;
  }
  const colonIndex = buffer.indexOf(":", keyIndex);
  if (colonIndex < 0) {
    return undefined;
  }
  const start = buffer.indexOf('"', colonIndex + 1);
  if (start < 0) {
    return undefined;
  }
  let escaped = false;
  for (let index = start + 1; index < buffer.length; index += 1) {
    const char = buffer[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      return unescapeJsonString(buffer.slice(start + 1, index));
    }
  }
  return unescapeJsonString(buffer.slice(start + 1));
}

function readStringArrayField(
  buffer: string,
  key: string,
): string[] | undefined {
  const keyIndex = buffer.indexOf(`"${key}"`);
  if (keyIndex < 0) {
    return undefined;
  }
  const openIndex = buffer.indexOf("[", keyIndex);
  if (openIndex < 0) {
    return undefined;
  }
  const values: string[] = [];
  let index = openIndex + 1;
  while (index < buffer.length) {
    while (/[\s,]/.test(buffer[index] ?? "")) {
      index += 1;
    }
    if (buffer[index] === "]") {
      return values;
    }
    if (buffer[index] !== '"') {
      return values.length ? values : undefined;
    }
    const start = index + 1;
    let escaped = false;
    for (index = start; index < buffer.length; index += 1) {
      const char = buffer[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"') {
        values.push(unescapeJsonString(buffer.slice(start, index)));
        index += 1;
        break;
      }
    }
    if (index >= buffer.length) {
      return values;
    }
  }
  return values.length ? values : undefined;
}

export function extractPartialAnswer(buffer: string): Partial<AnswerDraft> {
  return {
    question: readStringField(buffer, "question"),
    talkingPoints: readStringArrayField(buffer, "talkingPoints"),
    answer: readStringField(buffer, "answer"),
    evidenceUsed: readStringArrayField(buffer, "evidenceUsed"),
    missingInformation: readStringArrayField(buffer, "missingInformation"),
  };
}

/** 文字列のフィールドが閉じるところまで届いていれば、その値を返す。 */
function readCompleteStringField(
  buffer: string,
  key: string,
): string | undefined {
  const keyIndex = buffer.indexOf(`"${key}"`);
  if (keyIndex < 0) {
    return undefined;
  }
  const colonIndex = buffer.indexOf(":", keyIndex);
  if (colonIndex < 0) {
    return undefined;
  }
  const start = buffer.indexOf('"', colonIndex + 1);
  if (start < 0) {
    return undefined;
  }
  let escaped = false;
  for (let index = start + 1; index < buffer.length; index += 1) {
    const char = buffer[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      return unescapeJsonString(buffer.slice(start + 1, index));
    }
  }
  return undefined;
}

export type QuestionDecision = Pick<
  QuestionClassification,
  "isQuestion" | "question"
>;

/**
 * 質問判定の出力の途中から、質問かどうかと質問の文を読む。両方が出そろうまでは null。
 * 判定の全体（分類や理由）が出終わるのを待たずに、画面に出すかどうかを決めるために使う。
 */
export function extractQuestionDecision(
  buffer: string,
): QuestionDecision | null {
  const isQuestion = /"isQuestion"\s*:\s*(true|false)/.exec(buffer)?.[1];
  if (!isQuestion) {
    return null;
  }
  const question = readCompleteStringField(buffer, "question");
  if (question === undefined) {
    return null;
  }
  return { isQuestion: isQuestion === "true", question };
}
