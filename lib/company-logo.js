// Company logo validation. The dashboard crops/resizes to a square
// of at most 256px before sending a data URL; the server re-checks
// everything anyway: raster only (PNG/JPEG/WebP, never SVG, which
// can carry script), magic bytes matching the declared type, a
// square image no larger than 256px, and a hard byte cap so the
// stored row stays small.
const crypto = require('crypto');

const MAX_LOGO_BYTES = 256 * 1024;
const MAX_LOGO_DIMENSION = 256;
const LOGO_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
};

function logoError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// Dimensions from the file header, or null when the header is not a
// readable image of the declared kind.
function imageDimensions(kind, buf) {
  if (kind === 'png') {
    // 8-byte signature, then IHDR: length(4) type(4) width height.
    if (buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR') {
      return null;
    }
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (kind === 'jpeg') {
    // Walk segments to a start-of-frame marker (C0/C1/C2), which
    // carries height then width after its length and precision.
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) return null;
      const marker = buf[offset + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return {
          height: buf.readUInt16BE(offset + 5),
          width: buf.readUInt16BE(offset + 7),
        };
      }
      // Standalone markers (SOI/EOI/RSTn/TEM) have no length field.
      if (marker === 0xd8 || marker === 0xd9 ||
          (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        offset += 2;
        continue;
      }
      const length = buf.readUInt16BE(offset + 2);
      if (length < 2) return null;
      offset += 2 + length;
    }
    return null;
  }
  if (kind === 'webp') {
    // RIFF....WEBP then a VP8 / VP8L / VP8X chunk.
    if (buf.length < 21) return null;
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      if (buf.length < 30) return null;
      return {
        width: 1 + buf.readUIntLE(24, 3),
        height: 1 + buf.readUIntLE(27, 3),
      };
    }
    if (chunk === 'VP8L') {
      if (buf.length < 25 || buf[20] !== 0x2f) return null;
      const bits = buf.readUInt32LE(21);
      return {
        width: 1 + (bits & 0x3fff),
        height: 1 + ((bits >> 14) & 0x3fff),
      };
    }
    if (chunk === 'VP8 ') {
      if (buf.length < 30 || buf[23] !== 0x9d || buf[24] !== 0x01 ||
          buf[25] !== 0x2a) return null;
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
    }
    return null;
  }
  return null;
}

function magicMatches(kind, buf) {
  if (kind === 'png') {
    return buf.length >= 8 &&
      buf.subarray(0, 8).equals(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (kind === 'jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 &&
      buf[2] === 0xff;
  }
  if (kind === 'webp') {
    return buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP';
  }
  return false;
}

// Parse and validate a logo data URL. Returns the normalized data
// URL to store (canonical base64, declared type kept) plus facts.
// Throws a 400 with a plain message on anything invalid.
function parseCompanyLogo(image) {
  if (typeof image !== 'string' || !image) {
    throw logoError('Choose a logo image to upload.');
  }
  const match = image.match(
    /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i);
  if (!match) {
    throw logoError('Upload a PNG, JPG, or WebP logo.');
  }
  const contentType = match[1].toLowerCase();
  const kind = LOGO_TYPES[contentType];
  if (!kind) {
    throw logoError('Upload a PNG, JPG, or WebP logo. SVG is not accepted.');
  }
  const base64 = match[2];
  // Reject non-canonical padding/length before decoding so a huge
  // or malformed string never reaches the store.
  if (base64.length % 4 !== 0 ||
      base64.length > Math.ceil(MAX_LOGO_BYTES / 3) * 4 + 4) {
    throw logoError('That logo is too large. Use a smaller image.');
  }
  const buf = Buffer.from(base64, 'base64');
  if (!buf.length || buf.toString('base64') !== base64) {
    throw logoError('That logo could not be read. Try another image.');
  }
  if (buf.length > MAX_LOGO_BYTES) {
    throw logoError('That logo is too large. Use a smaller image.');
  }
  if (!magicMatches(kind, buf)) {
    throw logoError('That file is not a ' +
      (kind === 'jpeg' ? 'JPG' : kind.toUpperCase()) +
      ' image. Upload a PNG, JPG, or WebP logo.');
  }
  const dims = imageDimensions(kind, buf);
  if (!dims || !dims.width || !dims.height) {
    throw logoError('That logo could not be read. Try another image.');
  }
  if (dims.width !== dims.height ||
      dims.width > MAX_LOGO_DIMENSION) {
    throw logoError('Use a square logo up to ' + MAX_LOGO_DIMENSION +
      ' by ' + MAX_LOGO_DIMENSION + ' pixels.');
  }
  return {
    dataUrl: 'data:' + contentType + ';base64,' + base64,
    contentType,
    bytes: buf.length,
    width: dims.width,
    height: dims.height,
  };
}

// Split a stored data URL back into type + bytes for serving.
// Returns null for anything that no longer validates, so a corrupt
// row degrades to the initials tile instead of serving junk.
function decodeCompanyLogo(dataUrl) {
  try {
    const parsed = parseCompanyLogo(dataUrl);
    const base64 = parsed.dataUrl.split(',')[1];
    return {
      contentType: parsed.contentType,
      body: Buffer.from(base64, 'base64'),
    };
  } catch { return null; }
}

// Short version tag for cache-busting the logo URL when it changes.
function companyLogoVersion(dataUrl) {
  if (!dataUrl) return null;
  return crypto.createHash('sha256').update(String(dataUrl))
    .digest('hex').slice(0, 16);
}

module.exports = {
  MAX_LOGO_BYTES,
  MAX_LOGO_DIMENSION,
  parseCompanyLogo,
  decodeCompanyLogo,
  companyLogoVersion,
};
