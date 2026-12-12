// Ibex provides Headers, URL and UTF-8 codecs. Lexy only reads buffered JSON and text.
export function bufferedResponse(status: number, body: string, headers: Record<string, string>): Response {
  let consumed = false;
  async function text(): Promise<string> {
    if (consumed) {
      throw new TypeError('The response body has already been read. Reuse the decoded value.');
    }
    consumed = true;
    return body;
  }
  return {
    status,
    headers: new Headers(headers),
    ok: status >= 200 && status < 300,
    text,
    async json(): Promise<unknown> {
      return JSON.parse(await text());
    },
  } as Response;
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function encodeBytes(binary: string): string {
  let output = '';
  let remaining = 0;
  let bits = 0;
  for (let i = 0; i < binary.length; i++) {
    const byte = binary.charCodeAt(i);
    if (byte > 255) {
      throw new TypeError('Base64 expects bytes. Encode Unicode text as UTF-8 first.');
    }
    bits = (bits << 8) | byte;
    remaining += 8;
    while (remaining >= 6) {
      remaining -= 6;
      output += alphabet.charAt((bits >>> remaining) & 63);
    }
  }
  if (remaining) {
    output += alphabet.charAt((bits << (6 - remaining)) & 63);
  }
  return output.padEnd(Math.ceil(output.length / 4) * 4, '=');
}

export function decodeBytes(encoded: string): string {
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new TypeError('Invalid Base64. Check the alphabet and padding.');
  }
  let output = '';
  let remaining = 0;
  let bits = 0;
  for (const letter of encoded) {
    if (letter === '=') {
      break;
    }
    bits = (bits << 6) | alphabet.indexOf(letter);
    remaining += 6;
    if (remaining >= 8) {
      remaining -= 8;
      output += String.fromCharCode((bits >>> remaining) & 255);
    }
  }
  return output;
}
