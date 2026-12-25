// 項目ごとの値の検証（schema/roadmap.schema.json と揃える）。違えば OpError（400）を投げる。
import { ENVIRONMENT_MAX_LENGTH, INITIATIVE_STATUSES, PHASES, STATUSES, type Status } from "../../shared/types";

/** 操作の失敗。status は HTTP の状態コード。 */
export class OpError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 503,
    message: string,
    readonly code = status === 409 ? "conflict" : status === 404 ? "not_found" : "invalid",
    /** 直す先など、画面がリンクにして示す URL。 */
    readonly url: string | null = null,
  ) {
    super(message);
  }
}

export const DATE_MIN = "2000-01-01";
export const DATE_MAX = "2099-12-31";
const TASK_ID = /^T-[1-9][0-9]*$/;
const MILESTONE_ID = /^M-[1-9][0-9]*$/;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;

const bad = (msg: string): never => {
  throw new OpError(400, msg);
};

export function text(v: unknown, key: string): string {
  if (typeof v !== "string" || v.trim() === "") return bad(`${key} は空でない文字列にしてください`);
  return v;
}

export function optText(v: unknown, key: string): string | null {
  return v == null ? null : text(v, key);
}

export function taskId(v: unknown, key = "id"): string {
  if (typeof v !== "string" || !TASK_ID.test(v)) return bad(`${key} は T-<番号> にしてください`);
  return v;
}

export function milestoneId(v: unknown): string {
  if (typeof v !== "string" || !MILESTONE_ID.test(v)) return bad("id は M-<番号> にしてください");
  return v;
}

export function slug(v: unknown, key = "initiative"): string {
  if (typeof v !== "string" || !SLUG.test(v)) return bad(`${key} は小文字英数字とハイフンにしてください`);
  return v;
}

function oneOf<T extends string>(list: readonly T[], v: unknown, key: string): T {
  if (!list.includes(v as T)) return bad(`${key} は ${list.join("・")} のどれかにしてください`);
  return v as T;
}

export const status = (v: unknown): Status => oneOf(STATUSES, v, "status");
export const initiativeStatus = (v: unknown) => oneOf(INITIATIVE_STATUSES, v, "status");
export const phase = (v: unknown) => (v == null ? null : oneOf(PHASES, v, "phase"));
export function environment(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v !== "string" || !v.trim() || [...v].length > ENVIRONMENT_MAX_LENGTH || /\p{Cc}/u.test(v)) {
    return bad(`environment は空白だけにせず、制御文字を含まない 1〜${ENVIRONMENT_MAX_LENGTH} 文字にしてください`);
  }
  return v;
}

/** 実在する日付で、日程の計算があふれない実用の範囲（2000〜2099 年）。 */
export function date(v: unknown, key: string): string | null {
  if (v == null) return null;
  // 2026-02-30 のような日付は Date が翌月へ繰り越すので、戻した文字列と比べて拒否する。
  const s = typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "";
  const ms = s ? Date.parse(`${s}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(ms) || !new Date(ms).toISOString().startsWith(s)) {
    return bad(`${key}（${String(v)}）は実在する日付 YYYY-MM-DD にしてください`);
  }
  if (s < DATE_MIN || s > DATE_MAX) return bad(`${key}（${s}）は ${DATE_MIN}〜${DATE_MAX} にしてください`);
  return s;
}

export function estimate(v: unknown): number | null {
  if (v == null) return null;
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 365) {
    return bad("estimate は 1〜365 の整数にしてください");
  }
  return v as number;
}

export function url(v: unknown): string {
  if (typeof v !== "string" || !/^https?:\/\/\S+$/.test(v)) return bad("リンクは http(s):// の URL にしてください");
  return v;
}

export function list<T>(v: unknown, key: string, each: (x: unknown) => T): T[] {
  if (v == null) return [];
  if (!Array.isArray(v)) return bad(`${key} は配列にしてください`);
  return v.map(each);
}

export function version(v: unknown): number | null {
  if (v == null) return null;
  if (!Number.isInteger(v) || (v as number) < 1) return bad("version は 1 以上の整数にしてください");
  return v as number;
}

export function object(v: unknown, key: string): Record<string, unknown> {
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v)) return bad(`${key} はオブジェクトにしてください`);
  return v as Record<string, unknown>;
}

/** 知らない項目があれば断る（受け付けたように見せて保存しない、を避ける）。 */
export function keys(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length) bad(`${where} は ${extra.join("・")} を受け付けません（使えるのは ${allowed.join("・")}）`);
}
