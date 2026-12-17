// sample/seed.sql をテストの D1 に流す（Hub を通さない下ごしらえ）。
import { sampleStatements } from "../hub/sample";

export async function loadSample(db: D1Database): Promise<void> {
  await db.batch(sampleStatements(db));
}
