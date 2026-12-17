import { useEffect, useRef, useState } from "react";
import { type Board, LIVE_SIGNED_OUT } from "../../shared/types";

export type Live = "connecting" | "open" | "closed";
export type BoardState = {
  board: Board | null;
  loadedAt: Date | null;
  error: string | null;
  signedOut: boolean;
  live: Live;
};

const BACKOFF_MIN = 1000;
const BACKOFF_MAX = 30_000;

/**
 * /api/board を読み、/api/live の通知（changed）で取り直す。
 * 通知が続けて来ても取得は 1 本ずつにまとめ、取得中に来た分は終わった後の 1 回で済ませる。
 * 切れたら間隔を倍々にしてつなぎ直し、つなぎ直したときは全体を取り直す（落とした通知に追いつく）。
 * つなぎ直しが断られても、ブラウザには理由（401 など）が見えない。そこで切れるたびに HTTP でも取り直し、
 * 401 ならサインインが切れたとしてつなぎ直しをやめる。
 */
export function useBoard(): BoardState & { refresh: () => void } {
  const reload = useRef<() => void>(() => {});
  const [state, setState] = useState<BoardState>({
    board: null,
    loadedAt: null,
    error: null,
    signedOut: false,
    live: "connecting",
  });

  useEffect(() => {
    let disposed = false;
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = BACKOFF_MIN;
    let inflight = false;
    let again = false;
    let signedOut = false;
    const patch = (p: Partial<BoardState>) => !disposed && setState((s) => ({ ...s, ...p }));

    const signOut = () => {
      signedOut = true;
      clearTimeout(timer);
      ws?.close();
      patch({ signedOut: true, live: "closed" });
    };

    const load = async () => {
      if (inflight) {
        again = true;
        return;
      }
      inflight = true;
      try {
        const res = await fetch("/api/board", { credentials: "same-origin" });
        if (res.status === 401) return signOut();
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          if (res.status === 503 && body?.error === "configuration_error" && typeof body.message === "string") {
            throw new Error(body.message);
          }
          throw new Error(`HTTP ${res.status}`);
        }
        patch({ board: (await res.json()) as Board, loadedAt: new Date(), error: null });
      } catch (e) {
        patch({ error: (e as Error).message });
      } finally {
        inflight = false;
        if (again && !disposed && !signedOut) {
          again = false;
          void load();
        }
      }
    };

    const connect = () => {
      if (disposed || signedOut) return;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const sock = new WebSocket(`${proto}//${location.host}/api/live`);
      ws = sock;
      sock.onopen = () => {
        delay = BACKOFF_MIN;
        patch({ live: "open" });
        void load();
      };
      sock.onmessage = (ev) => {
        try {
          if (JSON.parse(String(ev.data))?.type === "changed") void load();
        } catch {
          // 形の違う通知は無視する
        }
      };
      sock.onclose = (ev) => {
        if (disposed || ws !== sock) return;
        if (ev.code === LIVE_SIGNED_OUT) return signOut();
        patch({ live: "closed" });
        void load();
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, BACKOFF_MAX);
      };
    };

    reload.current = () => void load();
    void load();
    connect();
    return () => {
      disposed = true;
      reload.current = () => {};
      clearTimeout(timer);
      ws?.close();
    };
  }, []);

  return { ...state, refresh: () => reload.current() };
}
