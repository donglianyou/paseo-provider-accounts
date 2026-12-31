const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i;
}

export function utf8Encode(text: string): Uint8Array<ArrayBuffer> {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

export function utf8Decode(bytes: Uint8Array): string {
  const parts: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      parts.push(String.fromCharCode(b0));
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      parts.push(String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f)));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      parts.push(String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f)));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      const cp =
        (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) -
        0x10000;
      parts.push(String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)));
    } else {
      parts.push("\ufffd");
    }
  }
  return parts.join("");
}

export function utf8ToBase64(text: string): string {
  const bytes = utf8Encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const hasB = i + 1 < bytes.length;
    const hasC = i + 2 < bytes.length;
    const b = hasB ? bytes[i + 1]! : 0;
    const c = hasC ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64_ALPHABET[(triple >> 18) & 0x3f];
    out += BASE64_ALPHABET[(triple >> 12) & 0x3f];
    out += hasB ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : "=";
    out += hasC ? BASE64_ALPHABET[triple & 0x3f] : "=";
  }
  return out;
}

export function base64ToUtf8(base64: string): string {
  return utf8Decode(base64ToBytes(base64));
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const cleaned = base64.replace(/[^A-Za-z0-9+/=]/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const c3 = cleaned.charCodeAt(i + 3);
    const v0 = c0 < 128 ? BASE64_LOOKUP[c0]! : 255;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1]! : 255;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2]! : 255;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3]! : 255;
    if (v0 === 255 || v1 === 255 || v2 === 255 || v3 === 255) continue;
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    bytes.push((triple >> 16) & 0xff);
    if (!Number.isNaN(c2) && c2 !== 61) bytes.push((triple >> 8) & 0xff);
    if (!Number.isNaN(c3) && c3 !== 61) bytes.push(triple & 0xff);
  }
  return new Uint8Array(bytes);
}

export function chunkBase64Lines(base64: string, width = 180): string[] {
  if (!base64) return [];
  const chunks: string[] = [];
  for (let i = 0; i < base64.length; i += width) {
    chunks.push(base64.slice(i, i + width));
  }
  return chunks;
}

export function extractLastFramedBase64(
  lines: readonly string[],
  beginMarker: string,
  endMarker: string,
): string | null {
  const joined = lines.join("");
  const endIdx = joined.lastIndexOf(endMarker);
  if (endIdx < 0) return null;
  const beginIdx = joined.lastIndexOf(beginMarker, endIdx);
  if (beginIdx < 0) return null;
  return joined.slice(beginIdx + beginMarker.length, endIdx).replace(/\s+/g, "");
}

export function extractLastFramedJson<T>(
  lines: readonly string[],
  beginMarker: string,
  endMarker: string,
): T | null {
  const encoded = extractLastFramedBase64(lines, beginMarker, endMarker);
  if (encoded === null) return null;
  return JSON.parse(base64ToUtf8(encoded)) as T;
}
