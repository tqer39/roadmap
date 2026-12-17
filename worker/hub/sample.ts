// 架空のサンプル（sample/seed.sql）を流す文。?raw でファイルの中身を文字列として読む。
// seed.sql は取り組みとタスクが空のときだけ入り、データがあれば何も変えない。
import seed from "../../sample/seed.sql?raw";

export function sampleStatements(db: D1Database): D1PreparedStatement[] {
  return seed
    .split(/;\s*\n/)
    .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean)
    .map((s) => db.prepare(s));
}
