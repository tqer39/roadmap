export type Session = { kind: string; scope: string; admin: boolean; csrf: string | null };
export type PersonalToken = {
  id: number;
  login: string;
  name: string;
  scope: "read" | "write";
  created_at: string;
  revoked_at: string | null;
};

export const canManageTokens = (session: Session) =>
  session.kind === "cookie" && session.admin && session.scope === "write";

// エラー本文や例外には値が混ざり得るため、トークン画面には固定の案内だけを返す。
export class TokenRequestError extends Error {
  constructor(readonly status?: number) {
    super(
      status === 401 || status === 403
        ? "管理者でサインインし直してください。"
        : status === 400
          ? "名前と権限を確認してください。"
          : status === 404
            ? "対象が見つかりません。一覧を読み直してください。"
            : "操作を確認できませんでした。一覧を読み直してください。発行は自動で再送されません。",
    );
  }
}

export async function tokenRequest<T = unknown>(
  path: string,
  options: RequestInit = {},
  send: typeof fetch = fetch,
): Promise<T> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 30_000);
  try {
    const signal = AbortSignal.any([timeout.signal, ...(options.signal ? [options.signal] : [])]);
    const response = await send(path, { ...options, signal, credentials: "same-origin", cache: "no-store" });
    if (!response.ok) throw new TokenRequestError(response.status);
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof TokenRequestError) throw error;
    // 通信例外の本文も表示しない。
  } finally {
    clearTimeout(timer);
  }
  throw new TokenRequestError();
}

export async function tokenMutation<T = unknown>(
  path: string,
  method: "POST" | "DELETE",
  signal: AbortSignal,
  body?: { name: string; scope: "read" | "write" },
  send: typeof fetch = fetch,
): Promise<T> {
  const session = await tokenRequest<Session>("/api/session", { signal }, send);
  if (!canManageTokens(session) || !session.csrf) throw new TokenRequestError(403);
  return tokenRequest<T>(
    path,
    {
      method,
      signal,
      headers: { "content-type": "application/json", "x-csrf-token": session.csrf },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
    send,
  );
}
