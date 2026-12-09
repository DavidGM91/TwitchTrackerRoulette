/**
 * Lightweight zero-dependency LZW + UTF-8 Base64URL compression codec
 * so tracked channel state stays compact inside browser cookies.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function bytesToBase64Url(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Compress a UTF-8 string using 16-bit code-unit LZW into a Base64URL string
 * when it yields a smaller payload than raw Base64URL.
 */
export function encodeCompactPayload(input) {
  const rawBytes = textEncoder.encode(input);
  const rawB64 = 'r:' + bytesToBase64Url(rawBytes);

  if (rawBytes.length < 48) {
    return rawB64;
  }

  // Byte-level LZW capped at 4096 dictionary entries (12-bit codes packed into bytes)
  const dict = new Map();
  for (let i = 0; i < 256; i += 1) {
    dict.set(String.fromCharCode(i), i);
  }

  let nextCode = 256;
  let phrase = String.fromCharCode(rawBytes[0]);
  const codes = [];

  for (let i = 1; i < rawBytes.length; i += 1) {
    const ch = String.fromCharCode(rawBytes[i]);
    const combined = phrase + ch;
    if (dict.has(combined)) {
      phrase = combined;
    } else {
      codes.push(dict.get(phrase));
      if (nextCode < 4096) {
        dict.set(combined, nextCode);
        nextCode += 1;
      }
      phrase = ch;
    }
  }
  codes.push(dict.get(phrase));

  // Pack 12-bit codes cleanly into a Uint8Array
  const byteCount = Math.ceil((codes.length * 12) / 8);
  const packed = new Uint8Array(byteCount + 1);
  // First byte stores parity flag (0 = even number of 12-bit codes, 1 = odd)
  packed[0] = codes.length & 1;

  let outIdx = 1;
  for (let i = 0; i < codes.length; i += 2) {
    const a = codes[i];
    if (i + 1 < codes.length) {
      const b = codes[i + 1];
      packed[outIdx++] = (a >> 4) & 0xff;
      packed[outIdx++] = ((a & 0x0f) << 4) | ((b >> 8) & 0x0f);
      packed[outIdx++] = b & 0xff;
    } else {
      packed[outIdx++] = (a >> 4) & 0xff;
      packed[outIdx++] = (a & 0x0f) << 4;
    }
  }

  const lzwB64 = 'z:' + bytesToBase64Url(packed.subarray(0, outIdx));
  return lzwB64.length < rawB64.length ? lzwB64 : rawB64;
}

async function runByteTransformStream(bytes, StreamCtor) {
  const stream = new StreamCtor('gzip');
  const readPromise = new Response(stream.readable).arrayBuffer();
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close());
  const [buf] = await Promise.all([readPromise, writePromise]);
  return new Uint8Array(buf);
}

/**
 * Compress a UTF-8 string using native gzip (`CompressionStream`) when available and smaller
 * than LZW/raw Base64URL, returning `g:<base64url>`, `z:<base64url>`, or `r:<base64url>`.
 */
export async function encodeCompactPayloadAsync(input) {
  const syncEncoded = encodeCompactPayload(input);
  if (typeof CompressionStream !== 'function' || input.length < 32) {
    return syncEncoded;
  }
  try {
    const rawBytes = textEncoder.encode(input);
    const gzBytes = await runByteTransformStream(rawBytes, CompressionStream);
    const gzB64 = 'g:' + bytesToBase64Url(gzBytes);
    return gzB64.length < syncEncoded.length ? gzB64 : syncEncoded;
  } catch {
    return syncEncoded;
  }
}

/**
 * Decode a compact payload produced by encodeCompactPayload() or encodeCompactPayloadAsync().
 */
export async function decodeCompactPayloadAsync(encoded) {
  if (typeof encoded !== 'string' || encoded.length < 2) {
    throw new Error('Malformed compact payload');
  }
  const prefix = encoded.slice(0, 2);
  if (prefix !== 'g:') {
    return decodeCompactPayload(encoded);
  }
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Gzip DecompressionStream is unavailable in this environment');
  }
  const gzBytes = base64UrlToBytes(encoded.slice(2));
  const outBytes = await runByteTransformStream(gzBytes, DecompressionStream);
  return textDecoder.decode(outBytes);
}

/**
 * Decode a compact payload produced by encodeCompactPayload().
 */
export function decodeCompactPayload(encoded) {
  if (typeof encoded !== 'string' || encoded.length < 2) {
    throw new Error('Malformed compact payload');
  }

  const prefix = encoded.slice(0, 2);
  const body = encoded.slice(2);

  if (prefix === 'r:') {
    return textDecoder.decode(base64UrlToBytes(body));
  }

  if (prefix !== 'z:') {
    throw new Error(`Unsupported payload prefix: ${prefix}`);
  }

  const packed = base64UrlToBytes(body);
  if (packed.length < 2) {
    throw new Error('Truncated LZW payload');
  }

  const isOdd = packed[0] === 1;
  const codes = [];
  let i = 1;

  while (i < packed.length) {
    if (i + 2 < packed.length) {
      const b0 = packed[i++];
      const b1 = packed[i++];
      const b2 = packed[i++];
      codes.push((b0 << 4) | (b1 >> 4));
      codes.push(((b1 & 0x0f) << 8) | b2);
    } else if (i + 1 < packed.length) {
      const b0 = packed[i++];
      const b1 = packed[i++];
      codes.push((b0 << 4) | (b1 >> 4));
      if (!isOdd) {
        throw new Error('Invalid trailing 12-bit code padding');
      }
    } else {
      throw new Error('Corrupt LZW byte length');
    }
  }

  if (codes.length === 0) {
    return '';
  }

  const dict = new Array(4096);
  for (let c = 0; c < 256; c += 1) {
    dict[c] = String.fromCharCode(c);
  }

  let nextCode = 256;
  let prev = dict[codes[0]];
  if (prev === undefined) {
    throw new Error('Invalid initial LZW code');
  }

  const pieces = [prev];
  for (let idx = 1; idx < codes.length; idx += 1) {
    const code = codes[idx];
    let entry;
    if (dict[code] !== undefined) {
      entry = dict[code];
    } else if (code === nextCode) {
      entry = prev + prev[0];
    } else {
      throw new Error(`Invalid LZW dictionary code: ${code}`);
    }
    pieces.push(entry);
    if (nextCode < 4096) {
      dict[nextCode] = prev + entry[0];
      nextCode += 1;
    }
    prev = entry;
  }

  const latin1 = pieces.join('');
  const outBytes = new Uint8Array(latin1.length);
  for (let j = 0; j < latin1.length; j += 1) {
    outBytes[j] = latin1.charCodeAt(j);
  }
  return textDecoder.decode(outBytes);
}
