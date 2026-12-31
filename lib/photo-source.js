// Local photo-source signals: internal reuse fingerprints, EXIF/XMP
// camera metadata, and screenshot tells. Everything in this module is
// computed locally from the submitted bytes; Google web matching lives
// in lib/google-vision.js. No photo retention: the only durable artifact is a small
// fingerprint (exact-file hash plus coarse perceptual hashes) stored
// beside the check so a later claim can be matched against earlier ones.
//
// Conservative by design, because these signals sit next to a refund
// decision:
// - Missing EXIF proves nothing. Helpdesks, phones, and social apps
//   strip it from genuine photos every day, so it never raises risk.
// - Camera EXIF is supporting evidence only. It can be copied or forged,
//   so it never lowers risk or clears a photo.
// - A screenshot is not fraud. Customers screenshot genuine photos too.
//   It only means the file is not the original camera file.
// - Reuse matching is exact-file first, then near-duplicate perceptual
//   matching with tight thresholds so two different photos of the same
//   product on a white background do not collide.
const crypto = require('crypto');

let sharpLib = null;
function loadSharp() {
  if (sharpLib === null) {
    try {
      sharpLib = require('sharp');
      sharpLib.cache(false);
      sharpLib.concurrency(1);
    } catch {
      sharpLib = false;
    }
  }
  return sharpLib || null;
}

const cleanText = (value, max = 80) => String(value || '')
  .replace(/[^\x20-\x7e]+/g, ' ')
  .replace(/[<>]/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max);

function sniffFormat(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'jpeg';
  if (buffer.subarray(0, 8).equals(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  const head6 = buffer.subarray(0, 6).toString('latin1');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif';
  if (buffer.subarray(4, 8).toString('latin1') === 'ftyp') return 'bmff';
  return null;
}

// Exact-file fingerprint. HMAC when a server secret is available so a
// leaked fingerprint table cannot be matched against candidate files by
// anyone who does not hold the secret. Perceptual hashes cannot be
// HMACed (they must stay comparable), which is why they are coarse.
function exactHash(buffer) {
  const secret = process.env.PHOTO_FINGERPRINT_SECRET ||
    process.env.INTEGRATION_SECRET_KEY || process.env.SESSION_SECRET || '';
  if (secret) {
    return crypto.createHmac('sha256', secret)
      .update('nautilus-photo-v1\0').update(buffer).digest('hex');
  }
  return crypto.createHash('sha256')
    .update('nautilus-photo-v1\0').update(buffer).digest('hex');
}

function bitsToHex(bits) {
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    let nibble = 0;
    for (let j = 0; j < 4; j++) nibble = (nibble << 1) | (bits[i + j] ? 1 : 0);
    hex += nibble.toString(16);
  }
  return hex;
}

function hammingHex(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (!left || left.length !== right.length) return null;
  let distance = 0;
  for (let i = 0; i < left.length; i++) {
    let x = parseInt(left[i], 16) ^ parseInt(right[i], 16);
    if (!Number.isFinite(x)) return null;
    while (x) { distance += x & 1; x >>= 1; }
  }
  return distance;
}

// Mean absolute difference between two quantized color grids, in
// 4-bit channel steps (0 identical, 15 opposite).
function colorDistance(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (!left || left.length !== right.length) return null;
  let total = 0;
  for (let i = 0; i < left.length; i++) {
    total += Math.abs(parseInt(left[i], 16) - parseInt(right[i], 16));
  }
  return total / left.length;
}

async function perceptualHashes(sharp, buffer) {
  // Sequential pipelines: one libvips job at a time keeps peak memory
  // predictable on the small host, same as the text-audit crops.
  const dRaw = await sharp(buffer).rotate().grayscale()
    .resize(9, 8, { fit: 'fill' }).raw().toBuffer();
  const dBits = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      dBits.push(dRaw[y * 9 + x] > dRaw[y * 9 + x + 1] ? 1 : 0);
    }
  }
  const tRaw = await sharp(buffer).rotate().grayscale()
    .resize(16, 16, { fit: 'fill' }).raw().toBuffer();
  const sorted = [...tRaw].sort((a, b) => a - b);
  const median = (sorted[127] + sorted[128]) / 2;
  const tBits = [...tRaw].map((v) => (v > median ? 1 : 0));
  const cRaw = await sharp(buffer).rotate().removeAlpha()
    .resize(4, 4, { fit: 'fill' }).raw().toBuffer();
  let colorHash = '';
  for (let i = 0; i + 2 < cRaw.length; i += 3) {
    for (let channel = 0; channel < 3; channel++) {
      colorHash += Math.min(15, Math.floor(cRaw[i + channel] / 16)).toString(16);
    }
  }
  return {
    dHash: bitsToHex(dBits),
    thumbnailHash: bitsToHex(tBits),
    colorHash,
  };
}

// Compare two fingerprints. Exact means the same file bytes. Near means
// the same photo after resize/recompress/light crop, held to tight
// thresholds on three independent hashes. Possible is looser and is
// reported as a maybe, never as a match.
function compareFingerprints(a, b) {
  if (!a || !b) return { match: 'none' };
  if (a.exactHash && b.exactHash && a.exactHash === b.exactHash) {
    return { match: 'exact', exact: true, dHashDistance: 0,
      thumbnailDistance: 0, colorDistance: 0 };
  }
  const d = hammingHex(a.dHash, b.dHash);
  const t = hammingHex(a.thumbnailHash, b.thumbnailHash);
  const c = colorDistance(a.colorHash, b.colorHash);
  if (d == null || t == null || c == null) return { match: 'none' };
  let aspectDifference = null;
  if (a.width && a.height && b.width && b.height) {
    const left = a.width / a.height;
    const right = b.width / b.height;
    aspectDifference = Math.abs(left - right) / Math.max(left, right);
  }
  let match = 'none';
  if (d <= 6 && t <= 36 && c <= 2.2) match = 'near';
  else if (d <= 10 && t <= 56 && c <= 3.2) match = 'possible';
  // Mostly blank frames (white-background product shots, solid screens)
  // hash alike even when the product differs, so they must agree much
  // more tightly before counting as the same photo.
  const popcount = (hex) => [...String(hex || '')]
    .reduce((sum, ch) => sum + (parseInt(ch, 16).toString(2)
      .split('1').length - 1), 0);
  const blankish = [a.thumbnailHash, b.thumbnailHash].some((hash) => {
    const ones = popcount(hash);
    return ones < 32 || ones > 224;
  });
  if (blankish && match === 'near' && !(d <= 3 && t <= 20 && c <= 1.5)) {
    match = 'possible';
  }
  if (blankish && match === 'possible' && !(d <= 6 && t <= 36 && c <= 2.2)) {
    match = 'none';
  }
  // A big aspect change means a heavy crop or a different photo. Only a
  // very tight hash agreement survives it, and only as a possible.
  if (aspectDifference != null && aspectDifference > 0.18) {
    if (match === 'near' && !(d <= 3 && t <= 24)) match = 'possible';
    if (aspectDifference > 0.35 && !(d <= 3 && t <= 24)) match = 'none';
  }
  return {
    match,
    exact: false,
    dHashDistance: d,
    thumbnailDistance: t,
    colorDistance: Math.round(c * 100) / 100,
    aspectDifference: aspectDifference == null
      ? null : Math.round(aspectDifference * 1000) / 1000,
  };
}

// ---------- EXIF (TIFF) parsing ----------

const TIFF_TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1,
  8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };

const EXIF_TAGS = {
  0x010f: 'make',
  0x0110: 'model',
  0x0131: 'software',
  0x0132: 'modifiedAt',
  0x9003: 'capturedAt',
  0x9004: 'createdAt',
  0x9011: 'offsetTimeOriginal',
  0xa002: 'pixelWidth',
  0xa003: 'pixelHeight',
  0xa405: 'lensMake',
  0xa434: 'lensModel',
  0xa433: 'lensMakeAlt',
};

// Reads only the fields photo-source needs. GPS coordinates, serial
// numbers, artist, and copyright are deliberately never extracted: the
// merchant already has the photo, and Nautilus does not need a second
// copy of where their customer lives.
function parseExif(data) {
  const fields = {};
  try {
    if (!data || data.length < 8) return fields;
    let tiff = data;
    if (data.subarray(0, 6).toString('latin1') === 'Exif\0\0') {
      tiff = data.subarray(6);
    }
    if (tiff.length < 8) return fields;
    const little = tiff.subarray(0, 2).toString('latin1') === 'II';
    if (!little && tiff.subarray(0, 2).toString('latin1') !== 'MM') return fields;
    const u16 = (o) => (little ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
    const u32 = (o) => (little ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
    if (u16(2) !== 42) return fields;

    const readValue = (type, count, valueOff) => {
      const size = (TIFF_TYPE_SIZES[type] || 1) * count;
      if (valueOff < 0 || valueOff + Math.min(size, 4096) > tiff.length + 4096) {
        return null;
      }
      const raw = tiff.subarray(valueOff,
        Math.min(tiff.length, valueOff + Math.min(size, 4096)));
      if (type === 2 || type === 7) {
        return raw.toString('utf8').replace(/\0+$/g, '').trim();
      }
      if (type === 3 && raw.length >= 2) {
        return little ? raw.readUInt16LE(0) : raw.readUInt16BE(0);
      }
      if (type === 4 && raw.length >= 4) {
        return little ? raw.readUInt32LE(0) : raw.readUInt32BE(0);
      }
      if (type === 9 && raw.length >= 4) {
        return little ? raw.readInt32LE(0) : raw.readInt32BE(0);
      }
      return null;
    };

    const readIfd = (offset, depth) => {
      if (depth > 3 || offset <= 0 || offset + 2 > tiff.length) return;
      const count = u16(offset);
      if (count > 512) return;
      for (let i = 0; i < count; i++) {
        const entry = offset + 2 + i * 12;
        if (entry + 12 > tiff.length) return;
        const tag = u16(entry);
        const type = u16(entry + 2);
        const num = u32(entry + 4);
        const size = (TIFF_TYPE_SIZES[type] || 1) * num;
        const valueOff = size <= 4 ? entry + 8 : u32(entry + 8);
        if (tag === 0x8769 || tag === 0xa005) { // Exif / Interop IFD
          readIfd(u32(entry + 8), depth + 1);
          continue;
        }
        if (tag === 0x8825) { // GPS IFD: presence only, never values
          fields.hasGps = true;
          continue;
        }
        const name = EXIF_TAGS[tag];
        if (!name || fields[name] != null) continue;
        const value = readValue(type, num, valueOff);
        if (value != null && value !== '') fields[name] = value;
      }
      // IFD1 (thumbnail) carries nothing we need.
    };
    readIfd(u32(4), 0);
  } catch { /* malformed EXIF: no fields, no signal */ }
  return fields;
}

function parseExifDate(value, offset) {
  const match = String(value || '').trim()
    .match(/^(\d{4}):(\d{2}):(\d{2})[ ](\d{2}):(\d{2}):(\d{2})/);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  let ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const off = String(offset || '').match(/^([+-])(\d{2}):(\d{2})/);
  if (off) {
    const delta = (Number(off[2]) * 60 + Number(off[3])) * 60 * 1000;
    ms += off[1] === '+' ? -delta : delta;
  }
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date : null;
}

function parseIsoDate(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getUTCFullYear();
  return year >= 1990 && year <= 2100 ? date : null;
}

function xmpFields(buffer) {
  const fields = {};
  if (!buffer || !buffer.length) return fields;
  const xml = buffer.subarray(0, 1024 * 1024).toString('utf8');
  const grab = (names) => {
    for (const name of names) {
      const attr = new RegExp(name.replace(/[:]/g, '\\:') +
        '\\s*=\\s*"([^"]{1,200})"', 'i');
      const elem = new RegExp('<' + name.replace(/[:]/g, '\\:') +
        '[^>]*>([^<]{1,200})<', 'i');
      const match = xml.match(attr) || xml.match(elem);
      if (match) return match[1].trim();
    }
    return null;
  };
  fields.createdAt = grab(['xmp:CreateDate', 'photoshop:DateCreated']);
  fields.modifiedAt = grab(['xmp:ModifyDate', 'xmp:MetadataDate']);
  fields.creatorTool = grab(['xmp:CreatorTool']);
  return fields;
}

// PNG text chunks: Software / Creation Time are the useful ones here.
// AI-generator chunks are already handled by the provenance reader.
function pngTextFields(buffer) {
  const fields = {};
  try {
    let off = 8;
    while (off + 12 <= buffer.length) {
      const len = buffer.readUInt32BE(off);
      const type = buffer.subarray(off + 4, off + 8).toString('latin1');
      if (len > buffer.length || off + 12 + len > buffer.length) break;
      if (type === 'tEXt' && len <= 65536) {
        const data = buffer.subarray(off + 8, off + 8 + len);
        const nul = data.indexOf(0);
        if (nul > 0) {
          const keyword = data.subarray(0, nul).toString('latin1').trim();
          const text = data.subarray(nul + 1).toString('utf8').trim();
          if (/^software$/i.test(keyword)) fields.software = text;
          if (/^creation time$/i.test(keyword)) fields.createdAt = text;
        }
      }
      if (type === 'IEND') break;
      off += 12 + len;
    }
  } catch { /* malformed PNG: no fields */ }
  return fields;
}

// ---------- screenshot tells ----------

const SCREENSHOT_FILENAME = /(^|[\s_\-./\\])(screenshot|screen[\s_\-]?shot|screen[\s_\-]?capture|scr[\s_\-]?\d|img[\s_\-]?screenshot)/i;

const SCREEN_DIMENSIONS = new Set([
  // iPhone
  '640x1136', '750x1334', '828x1792', '1125x2436', '1170x2532',
  '1179x2556', '1206x2622', '1242x2208', '1242x2688', '1284x2778',
  '1290x2796', '1320x2868',
  // Android phones
  '1080x2160', '1080x2280', '1080x2340', '1080x2400', '1080x2412',
  '1080x2460', '1220x2712', '1240x2772', '1264x2780', '1440x2960',
  '1440x3040', '1440x3088', '1440x3120',
  // iPad
  '1536x2048', '1620x2160', '1640x2360', '1668x2388', '2048x2732',
  '2064x2752',
  // Desktop / laptop
  '1280x720', '1366x768', '1440x900', '1536x864', '1600x900',
  '1680x1050', '1920x1080', '1920x1200', '2560x1440', '2560x1600',
  '2880x1800', '3024x1964', '3456x2234', '3840x2160',
]);

function isScreenDimension(width, height) {
  if (!width || !height) return false;
  return SCREEN_DIMENSIONS.has(width + 'x' + height) ||
    SCREEN_DIMENSIONS.has(height + 'x' + width);
}

const EDITING_SOFTWARE = /\b(photoshop|lightroom|gimp|snapseed|canva|picsart|facetune|pixelmator|affinity photo|luminar|capture one|paint\.net|photopea|pixlr|vsco|afterlight|remini)\b/i;

// ---------- main entry ----------

// buffer: original submitted bytes. filename is optional and is only
// pattern-matched, never stored or returned. now is injectable for tests.
// Never throws: a source-signal failure must not fail the check.
async function analyzePhotoSource(buffer, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const format = sniffFormat(buffer);
  const signals = [];
  const metadata = {
    format,
    width: null,
    height: null,
    byteSize: buffer ? buffer.length : 0,
    hasExif: false,
    hasCameraMetadata: false,
    cameraMake: null,
    cameraModel: null,
    capturedAt: null,
    capturedAgeDays: null,
    modifiedAt: null,
    software: null,
    editingSoftware: null,
    screenshotFilename: false,
  };
  const fingerprint = {
    version: 1,
    exactHash: buffer && buffer.length ? exactHash(buffer) : null,
    dHash: null,
    thumbnailHash: null,
    colorHash: null,
    width: null,
    height: null,
    format,
  };

  const filename = String(options.filename || '');
  metadata.screenshotFilename = SCREENSHOT_FILENAME.test(filename);
  if (metadata.screenshotFilename) {
    signals.push({
      code: 'screenshot_filename',
      severity: 'medium',
      label: 'Filename says screenshot',
      detail: 'The file name marks this as a screenshot, not an original camera photo.',
    });
  }

  const sharp = loadSharp();
  let exif = {};
  let xmp = {};
  if (sharp && buffer && buffer.length) {
    try {
      const meta = await sharp(buffer).metadata();
      let width = meta.width || null;
      let height = meta.height || null;
      // EXIF orientations 5-8 transpose the displayed image.
      if (meta.orientation >= 5 && meta.orientation <= 8 && width && height) {
        [width, height] = [height, width];
      }
      metadata.width = width;
      metadata.height = height;
      fingerprint.width = width;
      fingerprint.height = height;
      if (meta.exif && meta.exif.length) {
        exif = parseExif(meta.exif);
        metadata.hasExif = Object.keys(exif).length > 0;
      }
      if (meta.xmp && meta.xmp.length) xmp = xmpFields(meta.xmp);
    } catch { /* unreadable image: exact hash still stands */ }
    try {
      const hashes = await perceptualHashes(sharp, buffer);
      fingerprint.dHash = hashes.dHash;
      fingerprint.thumbnailHash = hashes.thumbnailHash;
      fingerprint.colorHash = hashes.colorHash;
    } catch { /* exact-hash matching still works */ }
  }
  if (format === 'png' && buffer) {
    const png = pngTextFields(buffer);
    if (png.software && !exif.software) exif.software = png.software;
    if (png.createdAt && !xmp.createdAt) xmp.createdAt = png.createdAt;
  }

  metadata.cameraMake = cleanText(exif.make, 60) || null;
  metadata.cameraModel = cleanText(exif.model, 60) || null;
  const lens = cleanText(exif.lensModel || exif.lensMake || exif.lensMakeAlt, 60);
  metadata.hasCameraMetadata = Boolean(
    metadata.cameraMake || metadata.cameraModel || lens);
  const software = cleanText(exif.software || xmp.creatorTool, 80) || null;
  metadata.software = software;
  if (software && EDITING_SOFTWARE.test(software)) {
    metadata.editingSoftware = software;
    signals.push({
      code: 'editing_software',
      severity: 'low',
      label: 'Edited in photo software',
      detail: 'File data names ' + software +
        '. Ordinary editing is common and is not AI evidence on its own.',
    });
  }

  const captured = parseExifDate(exif.capturedAt || exif.createdAt,
      exif.offsetTimeOriginal) ||
    parseIsoDate(xmp.createdAt);
  if (captured) {
    metadata.capturedAt = captured.toISOString();
    metadata.capturedAgeDays = Math.round(
      (now.getTime() - captured.getTime()) / 86400000);
    if (metadata.capturedAgeDays < -1) {
      signals.push({
        code: 'future_capture_date',
        severity: 'medium',
        label: 'Camera date is in the future',
        detail: 'Camera data dates this photo ' +
          captured.toISOString().slice(0, 10) +
          ', after the check. The file data does not line up.',
      });
    } else if (metadata.capturedAgeDays > 180) {
      signals.push({
        code: 'old_capture_date',
        severity: metadata.capturedAgeDays > 365 ? 'medium' : 'low',
        label: 'Photo was taken long before this claim',
        detail: 'Camera data dates this photo ' +
          captured.toISOString().slice(0, 10) + ', about ' +
          metadata.capturedAgeDays + ' days before this check.',
      });
    }
  }
  const modified = parseExifDate(exif.modifiedAt) || parseIsoDate(xmp.modifiedAt);
  if (modified) metadata.modifiedAt = modified.toISOString();

  if (metadata.hasCameraMetadata) {
    const camera = [metadata.cameraMake, metadata.cameraModel]
      .filter(Boolean).join(' ');
    signals.push({
      code: 'camera_metadata',
      severity: 'info',
      label: 'Camera data present',
      detail: 'File data names ' + (camera || 'a camera') +
        (metadata.capturedAt
          ? ', taken ' + metadata.capturedAt.slice(0, 10) : '') +
        '. Camera data can be copied, so this supports the photo without proving it.',
    });
  }

  // Screenshot judgement. Filename is the strongest tell. Exact screen
  // dimensions in a PNG/WebP with no camera data are next. A JPEG at a
  // screen size with no camera data is only a possible: resized camera
  // photos land on those sizes too.
  const screenSize = isScreenDimension(metadata.width, metadata.height);
  const aspect = metadata.width && metadata.height
    ? Math.max(metadata.width, metadata.height) /
      Math.min(metadata.width, metadata.height)
    : null;
  const phoneAspect = aspect != null && aspect >= 1.9 && aspect <= 2.3;
  let screenshot = { likely: false, confidence: 'none', signals: [] };
  if (metadata.screenshotFilename) {
    screenshot = { likely: true, confidence: 'high',
      signals: ['screenshot_filename'] };
  } else if (screenSize && !metadata.hasCameraMetadata &&
      (format === 'png' || format === 'webp')) {
    screenshot = { likely: true, confidence: 'medium',
      signals: ['screen_dimensions', 'no_camera_metadata'] };
    signals.push({
      code: 'screenshot_dimensions',
      severity: 'medium',
      label: 'Looks like a screenshot',
      detail: 'The file is ' + metadata.width + 'x' + metadata.height +
        ' with no camera data, which matches a phone or computer screen.',
    });
  } else if (!metadata.hasCameraMetadata &&
      ((screenSize && format === 'jpeg') ||
       (phoneAspect && format === 'png'))) {
    screenshot = { likely: false, confidence: 'possible',
      signals: ['screen_shape', 'no_camera_metadata'] };
    signals.push({
      code: 'possible_screenshot',
      severity: 'low',
      label: 'Could be a screenshot',
      detail: 'The size and shape fit a screen capture and there is no ' +
        'camera data, but a resized camera photo can look the same.',
    });
  }

  if (!metadata.hasCameraMetadata && !screenshot.likely &&
      ['jpeg', 'png', 'webp', 'bmff'].includes(format)) {
    signals.push({
      code: 'no_camera_metadata',
      severity: 'info',
      label: 'No camera data in file',
      detail: 'No camera make, model, or capture date in the file. ' +
        'Many apps strip this from genuine photos, so alone it proves nothing.',
    });
  }

  let status = 'unknown';
  let label = 'Source unclear';
  let summary = 'No clear source signal in this file.';
  if (screenshot.likely) {
    status = 'screenshot_likely';
    label = 'Likely a screenshot';
    summary = 'This looks like a screenshot, not the original camera photo. ' +
      'Ask for the original file if the claim needs proof.';
  } else if (metadata.hasCameraMetadata) {
    status = 'camera_metadata';
    label = 'Camera data present';
    summary = 'The file carries camera data' +
      (metadata.capturedAt
        ? ' dated ' + metadata.capturedAt.slice(0, 10) : '') +
      '. That supports it being a camera photo, without proving whose.';
  } else if (signals.some((s) => s.code === 'no_camera_metadata')) {
    status = 'no_camera_metadata';
    label = 'No camera data';
    summary = 'No camera data in the file. Apps often strip it, so this ' +
      'alone does not mean the photo was copied.';
  }

  return {
    checked: true,
    status,
    label,
    summary,
    metadata,
    screenshot,
    signals,
    fingerprint,
  };
}

module.exports = {
  analyzePhotoSource,
  compareFingerprints,
  hammingHex,
  parseExif,
  isScreenDimension,
  SCREENSHOT_FILENAME,
};
