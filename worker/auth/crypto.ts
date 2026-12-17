// 乱数のトークン、ハッシュ、署名（Web Crypto だけを使う）。
const enc = new TextEncoder();

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** 推測できない値（32 バイト）。 */
export function randomToken(prefix = ""): string {
  return prefix + base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256(text: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error("COOKIE_SECRET がありません");
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

/** value に署名を付ける（value.署名）。 */
export async function sign(value: string, secret: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(value));
  return `${value}.${base64url(sig)}`;
}

/** 署名を確かめて value を返す。違えば null。 */
export async function unsign(signed: string, secret: string): Promise<string | null> {
  const i = signed.lastIndexOf(".");
  if (i < 0) return null;
  const value = signed.slice(0, i);
  const expected = await sign(value, secret);
  // 長さの違いで早く抜けても、署名の中身は漏れない（比べるのは HMAC の結果どうし）。
  if (expected.length !== signed.length) return null;
  let diff = 0;
  for (let n = 0; n < expected.length; n++) diff |= expected.charCodeAt(n) ^ signed.charCodeAt(n);
  return diff === 0 ? value : null;
}
