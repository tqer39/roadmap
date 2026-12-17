// 日付は「1970-01-01 からの日数」の整数で扱う（Python の date の代わり）。
// タイムゾーンに依存しないよう、すべて UTC で計算する。
const DAY_MS = 86_400_000;

export const isoToDay = (iso: string): number => {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
};

export const dayToIso = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** 月曜が 0、日曜が 6（Python の date.weekday() と同じ）。1970-01-01 は木曜。 */
export const weekday = (day: number): number => (((day + 3) % 7) + 7) % 7;

export const ymd = (day: number): { year: number; month: number; day: number } => {
  const d = new Date(day * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
};
