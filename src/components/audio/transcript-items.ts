import type { TranscriptItem } from "@/components/audio/use-realtime-transcription";
import {
  buildHeardContext,
  normalizeCommonTranscriptErrors,
  normalizeTranscriptForSubmit,
} from "@/components/audio/transcript-auto-submit";

const mergeWindowMs = 45_000;
const repeatedJapanesePhrasePattern = /([\u3040-\u30ff\u3400-\u9fff]{2,6})\1/g;

function normalizeMergedTranscript(text: string): string {
  return normalizeTranscriptForSubmit(
    normalizeCommonTranscriptErrors(
      text.replace(repeatedJapanesePhrasePattern, "$1"),
    ),
  );
}

function joinTranscriptText(previous: string, next: string): string {
  const previousText = normalizeMergedTranscript(previous);
  const previousCompactText = normalizeTranscriptForSubmit(previous);
  const nextText = normalizeTranscriptForSubmit(next);
  const maxOverlap = Math.min(previousCompactText.length, nextText.length, 16);
  let overlap = 0;
  for (let length = maxOverlap; length >= 2; length -= 1) {
    if (previousCompactText.endsWith(nextText.slice(0, length))) {
      overlap = length;
      break;
    }
  }
  const separator = overlap > 0 ? "" : " ";
  return normalizeMergedTranscript(
    `${previousText}${separator}${nextText.slice(overlap)}`,
  );
}

function shouldMergeTranscriptItems(
  previous: TranscriptItem,
  next: TranscriptItem,
): boolean {
  if (previous.source !== next.source) {
    return false;
  }
  if (!previous.final || !next.final) {
    return false;
  }
  if (!previous.text.trim() || !next.text.trim()) {
    return false;
  }
  if (next.createdAt - previous.createdAt > mergeWindowMs) {
    return false;
  }
  return true;
}

export function mergeTranscriptItemsForReading(
  items: TranscriptItem[],
): TranscriptItem[] {
  const chronologicalItems = items
    .slice()
    .sort((left, right) => left.createdAt - right.createdAt);
  const mergedItems: TranscriptItem[] = [];

  for (const item of chronologicalItems) {
    const previous = mergedItems.at(-1);
    if (previous && shouldMergeTranscriptItems(previous, item)) {
      mergedItems[mergedItems.length - 1] = {
        ...previous,
        id: `${previous.id}:${item.id}`,
        text: joinTranscriptText(previous.text, item.text),
        final: previous.final && item.final,
      };
      continue;
    }
    mergedItems.push(item);
  }

  return mergedItems;
}

/**
 * 質問に添える「質問を含む発話」（buildHeardContext）を、読みやすくまとめた項目から作る。
 *
 * まとめた項目は、45 秒以内の同じ話者の発話をつないでいるので、前の質問まで入っている
 * ことがある。前の質問を回答案の生成に見せないよう、まとめる前の発話を新しいほうから
 * 足していき、質問が収まったところまでの発話だけから作る（ふつうは最後の発話 1 つ）。
 * まとめる前の発話が見つからないときは、まとめた文から作る。
 */
export function heardContextFor(
  mergedItem: TranscriptItem,
  rawItems: TranscriptItem[],
  question: string,
): string {
  const normalizedQuestion = normalizeTranscriptForSubmit(question);
  // まとめた項目の id は、元の発話の id を ":" でつないだもの。
  const ids = new Set(mergedItem.id.split(":"));
  const utterances = rawItems
    .filter(
      (item) =>
        ids.has(item.id) &&
        item.source === mergedItem.source &&
        item.text.trim(),
    )
    .sort((left, right) => left.createdAt - right.createdAt);
  let joined = "";
  for (let index = utterances.length - 1; index >= 0; index -= 1) {
    joined = joined
      ? joinTranscriptText(utterances[index].text, joined)
      : utterances[index].text;
    if (normalizeTranscriptForSubmit(joined).includes(normalizedQuestion)) {
      return buildHeardContext(joined, question);
    }
  }
  return buildHeardContext(mergedItem.text, question);
}

export function formatTranscriptItemsForReading(
  items: TranscriptItem[],
): string {
  return mergeTranscriptItemsForReading(items)
    .map((item) => item.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
