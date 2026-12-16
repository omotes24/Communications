const gpt56LunaModel = "gpt-5.6-luna";
const gpt56TerraModel = "gpt-5.6-terra";
const gpt54NanoModel = "gpt-5.4-nano";
// GPT-6 の各モデル。見積もりの基準（gpt-5.6-sol）に対する料金の比で予約を減らす。
// gpt-6-luna と gpt-6.1-terra は回答案で Fast モード（料金 2 倍）を使うので、その料金で比べる。
const gpt6ReservationRatios: Array<[model: string, ratio: number]> = [
  ["gpt-6-luna", 0.04],
  ["gpt-6.1-terra", 0.4],
  ["gpt-6.2-sol", 0.4],
  ["gpt-6.3-astra", 1.6],
];

function matchesModel(model: string, candidate: string): boolean {
  const normalized = model.trim().toLowerCase();
  return normalized === candidate || normalized.startsWith(`${candidate}-`);
}

export function adjustTextReservationForModel(
  model: string,
  estimatedAmount: number,
): number {
  const gpt6 = gpt6ReservationRatios.find(([candidate]) =>
    matchesModel(model, candidate),
  );
  if (gpt6) {
    return Math.max(1, Math.ceil(estimatedAmount * gpt6[1]));
  }

  if (matchesModel(model, gpt56LunaModel)) {
    return Math.max(1, Math.ceil(estimatedAmount * 0.2));
  }

  if (matchesModel(model, gpt56TerraModel)) {
    return Math.max(1, Math.ceil(estimatedAmount * 0.5));
  }

  if (matchesModel(model, gpt54NanoModel)) {
    // Output is the slightly more expensive dimension (1/24 of Sol), so use
    // that ratio to keep the reservation conservative for mixed input/output.
    return Math.max(1, Math.ceil(estimatedAmount / 24));
  }

  return estimatedAmount;
}
