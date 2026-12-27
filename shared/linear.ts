// Linear から写したタスクの見分け。印（notes の「同期元: linear:」）は同期だけが付ける。
import type { Task } from "./types";

// 番号は印のすぐ次の行だけを読む。人のメモにも「Linear …」で始まる行がありうる。
// src/roadmap/sync.py の LINEAR_RE と揃える（改行は LF と CRLF の両方）。
const MARK = /^同期元: linear:(\S+)\r?(?:\nLinear ([A-Za-z0-9]+-[0-9]+)\r?)?$/m;

/** Issue の ID。Linear のタスクでなければ null。 */
export const linearId = (notes: string | null | undefined): string | null => MARK.exec(notes ?? "")?.[1] ?? null;

/** 直す先の Issue。リンクは後から足せるので、番号が印と同じものだけを Issue の URL として扱う。 */
export function linearIssue(t: Pick<Task, "notes" | "links">): { key: string | null; url: string | null } | null {
  const mark = MARK.exec(t.notes ?? "");
  if (!mark) return null;
  const key = mark[2] ?? null;
  const url = t.links.find((u) => {
    const m = /^https:\/\/linear\.app\/[^/]+\/issue\/([^/?#]+)/.exec(u);
    return key !== null && m?.[1].toLowerCase() === key.toLowerCase();
  });
  return { key, url: url ?? null };
}
