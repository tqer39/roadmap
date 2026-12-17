/// <reference types="vite/client" />
// テストで使う ?raw の読み込み（Vite がファイルの中身を文字列にする）
declare module "*?raw" {
  const text: string;
  export default text;
}

/**
 * 手元でだけ置く値（.dev.vars）。wrangler types は .dev.vars があるときだけ Env に足すので、
 * 有る無しで型が変わらないよう、Env とは別に持つ。
 */
type OptionalVars = {
  /** 手元（localhost）だけで、GitHub を通さずにこの名前でサインインする（本番には置かない） */
  DEV_LOGIN?: string;
  /** GitHub の OAuth と API の置き場所。テストで偽の認可サーバーに向けるときだけ置く */
  GITHUB_OAUTH_URL?: string;
  GITHUB_API_URL?: string;
  /** 完了日などの「今日」を決める時間帯（IANA の名前）。無ければ UTC */
  TIME_ZONE?: string;
};
