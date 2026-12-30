// Local AI stamp reader. Parses the original file bytes on this server
// for provenance markers that AI tools leave in metadata: C2PA content
// credentials (JPEG APP11 JUMBF, PNG caBX, BMFF uuid boxes), XMP
// digital source type and creator fields, EXIF software/artist fields,
// and PNG generator text chunks. No external call, no rate limit.
//
// Deliberately conservative, because a detected stamp flips the verdict:
// - Only metadata regions are scanned, never pixel/scan data, so words
//   visible in the photo itself cannot trigger it.
// - A C2PA manifest alone is not enough. Cameras (Leica, Sony, Canon)
//   and capture apps sign genuine photos too. Detection needs an AI
//   indicator inside the manifest: a trained-algorithmic digital source
//   type, or a claim generator / software agent naming an AI tool.
// - Plain EXIF camera data (make, model, timestamps) and ordinary
//   editing software (Photoshop, Lightroom) never count. Only fields
//   naming an AI generator, or structured AI source types, count.
// - Generic brand names (Google, Adobe, Microsoft) only count in a
//   claim-generator context, never on their own in EXIF/XMP fields.
//
// This reads stamp presence; it does not verify C2PA signatures, so a
// forged metadata block could in principle mimic a stamp. The verdict
// copy stays decision support, not proof. SynthID-style invisible
// watermarks cannot be read locally; the OpenAI provenance check
// remains the backup for those when this reader finds nothing.

const zlib = require('zlib');

const MAX_METADATA_BYTES = 4 * 1024 * 1024;

// Distinctive AI tool names. Safe to match inside structured metadata
// fields and C2PA manifests. Order matters: first match names provider.
// No leading word boundary: CBOR text headers are often printable bytes
// that merge into the string, so a manifest reads "cGoogle C2PA".
const AI_PROVIDERS = [
  { provider: 'OpenAI', re: /openai\b|chatgpt|dall[\s.\-·]?e\b|gpt[-\s]?image/i },
  { provider: 'Google AI', re: /gemini\b|imagen\b|synthid|google\s+ai\b|nano\s+banana/i },
  { provider: 'Adobe Firefly', re: /firefly\b|adobe\s+generative|generative\s+fill/i },
  { provider: 'Microsoft', re: /bing\s+image\s+creator|microsoft\s+designer|image\s+creator\s+from\s+microsoft/i },
  { provider: 'Meta AI', re: /meta\s+ai\b|imagine\s+with\s+meta/i },
  { provider: 'Apple Intelligence', re: /apple\s+intelligence|image\s+playground/i },
  { provider: 'Samsung Galaxy AI', re: /galaxy\s+ai\b/i },
  { provider: 'Midjourney', re: /midjourney/i },
  { provider: 'Stability AI', re: /stability\s+ai\b|stable\s+diffusion|dreamstudio/i },
  { provider: 'Black Forest Labs', re: /black\s+forest\s+labs|flux[.\s]?(1|pro|dev|schnell)\b/i },
  { provider: 'Leonardo AI', re: /leonardo\.?\s?ai\b/i },
  { provider: 'Ideogram', re: /ideogram/i },
  { provider: 'Runway', re: /runway\s*(ml|ai|gen[-\s]?\d)?\b/i },
  { provider: 'xAI', re: /xai\b|grok\b/i },
  { provider: 'Amazon Titan', re: /amazon\s+titan|titan\s+image/i },
  { provider: 'NovelAI', re: /novelai/i },
  { provider: 'InvokeAI', re: /invokeai/i },
  { provider: 'ComfyUI', re: /comfyui/i },
  { provider: 'Recraft', re: /recraft\b/i },
  { provider: 'Kling AI', re: /kling\s*ai\b/i },
  { provider: 'Luma', re: /luma\s+dream\s+machine/i },
];

// Generic brands: only meaningful as a C2PA claim generator, where the
// manifest itself is provenance data. "Google" in EXIF is a Pixel.
const GENERIC_GENERATORS = [
  { provider: 'Google', re: /google\b/i },
  { provider: 'Adobe', re: /adobe\b/i },
  { provider: 'Microsoft', re: /microsoft\b/i },
  { provider: 'Meta', re: /meta\b/i },
  { provider: 'Amazon', re: /amazon\b/i },
  { provider: 'OpenAI', re: /sora\b/i },
];

// IPTC digital source types that mean generative AI made or edited it.
// Plain "algorithmicMedia" (CGI, renders) is not enough on its own.
const AI_SOURCE_TYPES = [
  { value: 'trainedAlgorithmicMedia', edited: false },
  { value: 'compositeWithTrainedAlgorithmicMedia', edited: true },
  { value: 'compositeSynthetic', edited: true },
];

function matchProvider(text, list) {
  const s = String(text || '');
  for (const entry of list || AI_PROVIDERS) {
    if (entry.re.test(s)) return entry.provider;
  }
  return null;
}

function matchSourceType(text) {
  const s = String(text || '');
  for (const entry of AI_SOURCE_TYPES) {
    if (s.includes(entry.value)) return entry;
  }
  return null;
}

function cleanShort(value, max) {
  return String(value || '')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max || 80);
}

// Printable ASCII runs from a binary metadata block (CBOR text strings
// in a C2PA manifest are plain UTF-8, so this recovers keys and values
// without a full CBOR/JUMBF parser).
function printableStrings(buffer) {
  const out = [];
  let run = '';
  for (let i = 0; i < buffer.length; i++) {
    const c = buffer[i];
    if (c >= 0x20 && c <= 0x7e) {
      run += String.fromCharCode(c);
    } else {
      if (run.length >= 4) out.push(run);
      run = '';
    }
  }
  if (run.length >= 4) out.push(run);
  return out;
}

// ---------- container walks: collect metadata regions only ----------

function jpegMetadata(buf) {
  const regions = [];
  let off = 2; // skip SOI
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) break;
    const marker = buf[off + 1];
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI: scan data
    if (marker >= 0xd0 && marker <= 0xd7) { off += 2; continue; }
    const len = buf.readUInt16BE(off + 2);
    if (len < 2 || off + 2 + len > buf.length) break;
    const payload = buf.subarray(off + 4, off + 2 + len);
    if (marker === 0xe1) {
      const head = payload.subarray(0, 35).toString('latin1');
      if (head.startsWith('Exif\0\0')) {
        regions.push({ kind: 'exif', data: payload.subarray(6) });
      } else if (head.startsWith('http://ns.adobe.com/xap/1.0/')) {
        regions.push({ kind: 'xmp', data: payload.subarray(29) });
      } else if (/c2pa|jumbf/i.test(head)) {
        regions.push({ kind: 'c2pa', data: payload });
      }
    } else if (marker === 0xeb) {
      // APP11: JUMBF boxes, where JPEG C2PA manifests live. May be
      // split across several APP11 segments; analysis joins them.
      regions.push({ kind: 'c2pa', data: payload });
    }
    off += 2 + len;
  }
  return regions;
}

function pngMetadata(buf) {
  const regions = [];
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    if (len > buf.length || off + 12 + len > buf.length) break;
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'caBX') {
      regions.push({ kind: 'c2pa', data });
    } else if (type === 'eXIf') {
      regions.push({ kind: 'exif', data });
    } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const keyword = data.subarray(0, nul).toString('latin1');
        let text = null;
        try {
          if (type === 'tEXt') {
            text = data.subarray(nul + 1).toString('latin1');
          } else if (type === 'zTXt') {
            text = zlib.inflateSync(data.subarray(nul + 2)).toString('utf8');
          } else {
            // iTXt: keyword, compression flag, method, language, translated
            // keyword, then text (maybe compressed).
            let p = nul + 1;
            const compressed = data[p] === 1;
            p += 2;
            const langEnd = data.indexOf(0, p); if (langEnd < 0) throw new Error('bad iTXt');
            const transEnd = data.indexOf(0, langEnd + 1); if (transEnd < 0) throw new Error('bad iTXt');
            const raw = data.subarray(transEnd + 1);
            text = (compressed ? zlib.inflateSync(raw) : raw).toString('utf8');
          }
        } catch { text = null; }
        if (text != null) {
          if (/^xml:com\.adobe\.xmp$/i.test(keyword)) {
            regions.push({ kind: 'xmp', data: Buffer.from(text, 'utf8') });
          } else {
            regions.push({ kind: 'png-text', keyword, text });
          }
        }
      }
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  return regions;
}

function webpMetadata(buf) {
  const regions = [];
  let off = 12; // RIFF + size + WEBP
  while (off + 8 <= buf.length) {
    const type = buf.subarray(off, off + 4).toString('latin1');
    const len = buf.readUInt32LE(off + 4);
    if (len > buf.length || off + 8 + len > buf.length) break;
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'XMP ') regions.push({ kind: 'xmp', data });
    else if (type === 'EXIF') {
      const head = data.subarray(0, 6).toString('latin1');
      regions.push({ kind: 'exif', data: head.startsWith('Exif\0\0') ? data.subarray(6) : data });
    } else if (/^c2pa$/i.test(type)) regions.push({ kind: 'c2pa', data });
    off += 8 + len + (len % 2);
  }
  return regions;
}

function gifMetadata(buf) {
  // XMP in GIF rides in an application extension; the packet itself is
  // plain XML, so lift exactly that region and nothing else.
  const text = buf.toString('latin1');
  const start = text.indexOf('<x:xmpmeta');
  const end = text.indexOf('</x:xmpmeta>');
  if (start >= 0 && end > start) {
    return [{ kind: 'xmp', data: Buffer.from(text.slice(start, end + 12), 'latin1') }];
  }
  return [];
}

function bmffMetadata(buf) {
  // HEIC/AVIF/MP4 style boxes. C2PA and XMP ride in uuid boxes; walk
  // top level plus one level into meta, collect uuid payloads only.
  const regions = [];
  const walk = (start, end, depth) => {
    let off = start;
    while (off + 8 <= end && off + 8 <= buf.length) {
      let size = buf.readUInt32BE(off);
      const type = buf.subarray(off + 4, off + 8).toString('latin1');
      let header = 8;
      if (size === 1 && off + 16 <= buf.length) {
        size = Number(buf.readBigUInt64BE(off + 8));
        header = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < header || off + size > buf.length) break;
      const data = buf.subarray(off + header, off + size);
      if (type === 'uuid') {
        regions.push({ kind: 'c2pa', data });
      } else if (type === 'meta' && depth === 0) {
        walk(off + header + 4, off + size, depth + 1); // version/flags first
      }
      off += size;
    }
  };
  walk(0, buf.length, 0);
  return regions;
}

function collectMetadata(buf) {
  if (!buf || buf.length < 12) return [];
  if (buf[0] === 0xff && buf[1] === 0xd8) return jpegMetadata(buf);
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return pngMetadata(buf);
  }
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return webpMetadata(buf);
  }
  const head6 = buf.subarray(0, 6).toString('latin1');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return gifMetadata(buf);
  const brand = buf.subarray(4, 8).toString('latin1');
  if (brand === 'ftyp') return bmffMetadata(buf);
  return [];
}

// ---------- EXIF field extraction (TIFF IFD walk) ----------

const EXIF_FIELDS = {
  0x010e: 'description',
  0x0131: 'software',
  0x013b: 'artist',
  0x8298: 'copyright',
  0x02bc: 'xmp', // XMLPacket in TIFF
  0x9c9b: 'xpTitle',
  0x9c9c: 'xpComment',
  0x9c9d: 'xpAuthor',
  0x9286: 'userComment',
  0xa430: 'cameraOwner',
  0xa431: 'bodySerial', // read only to prove camera data is ignored
};
const TIFF_TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

function exifFields(data) {
  const fields = {};
  try {
    if (!data || data.length < 8) return fields;
    const little = data.subarray(0, 2).toString('latin1') === 'II';
    if (!little && data.subarray(0, 2).toString('latin1') !== 'MM') return fields;
    const u16 = (o) => (little ? data.readUInt16LE(o) : data.readUInt16BE(o));
    const u32 = (o) => (little ? data.readUInt32LE(o) : data.readUInt32BE(o));
    if (u16(2) !== 42) return fields;
    const readIfd = (offset, depth) => {
      if (depth > 3 || offset <= 0 || offset + 2 > data.length) return;
      const count = u16(offset);
      for (let i = 0; i < count; i++) {
        const entry = offset + 2 + i * 12;
        if (entry + 12 > data.length) return;
        const tag = u16(entry);
        const type = u16(entry + 2);
        const num = u32(entry + 4);
        const size = (TIFF_TYPE_SIZES[type] || 1) * num;
        const valueOff = size <= 4 ? entry + 8 : u32(entry + 8);
        if (tag === 0x8769) { // ExifIFD pointer
          readIfd(u32(entry + 8), depth + 1);
          continue;
        }
        const name = EXIF_FIELDS[tag];
        if (!name || valueOff < 0 || valueOff + Math.min(size, 65536) > data.length + 65536) continue;
        const raw = data.subarray(valueOff, Math.min(data.length, valueOff + Math.min(size, 65536)));
        let text;
        if (tag >= 0x9c9b && tag <= 0x9c9e) {
          text = raw.toString('utf16le');
        } else {
          text = raw.toString('utf8');
        }
        text = text.replace(/\0+$/g, '').trim();
        if (text) fields[name] = text.slice(0, 4096);
      }
    };
    readIfd(u32(4), 0);
  } catch { /* malformed EXIF: no fields, no detection */ }
  return fields;
}

// ---------- per-region analysis ----------

function analyzeC2pa(buffers, signals) {
  const joined = Buffer.concat(buffers.map((b) => b.subarray(0, MAX_METADATA_BYTES)));
  const lines = printableStrings(joined.subarray(0, MAX_METADATA_BYTES));
  const text = lines.join('\n');
  const present = /c2pa|c2ma|content\s?credentials|jumbf/i.test(text);
  if (!present) return false;

  const sourceType = matchSourceType(text);
  // Claim generator / software agent values: CBOR puts the key string
  // right before the value string, so check the same and next line.
  let generator = null;
  let provider = null;
  for (let i = 0; i < lines.length; i++) {
    if (!/claim[_ ]?generator|software[_ ]?agent|generator[_ ]?name/i.test(lines[i])) continue;
    const window = lines[i] + ' ' + (lines[i + 1] || '');
    provider = matchProvider(window) || matchProvider(window, GENERIC_GENERATORS);
    if (provider) {
      generator = cleanShort(lines[i + 1] || lines[i]).replace(/^[a-z](?=[A-Z])/, '');
      break;
    }
  }
  if (!provider) provider = matchProvider(text);
  if (!sourceType && !provider) return true; // manifest, but no AI tell

  signals.push({
    source: 'c2pa',
    outcome: 'detected',
    local: true,
    provider: provider || null,
    marker: sourceType ? sourceType.value : 'claim_generator',
    edited: sourceType ? sourceType.edited : null,
    generator: generator || null,
    model: null,
    generatedAt: null,
  });
  return true;
}

function xmpFieldValues(xml, names) {
  const values = [];
  for (const name of names) {
    const attr = new RegExp(name.replace(/[:]/g, '\\:') + '\\s*=\\s*"([^"]{1,300})"', 'gi');
    const elem = new RegExp('<' + name.replace(/[:]/g, '\\:') + '[^>]*>([^<]{1,300})<', 'gi');
    const li = new RegExp('<' + name.replace(/[:]/g, '\\:') + '[^>]*>\\s*<rdf:(?:Alt|Bag|Seq)>\\s*<rdf:li[^>]*>([^<]{1,300})<', 'gi');
    for (const re of [attr, elem, li]) {
      let m;
      while ((m = re.exec(xml)) && values.length < 20) values.push(m[1]);
    }
  }
  return values;
}

function analyzeXmp(data, signals) {
  const xml = data.subarray(0, MAX_METADATA_BYTES).toString('utf8');
  const sourceType = matchSourceType(xml);
  const creatorValues = xmpFieldValues(xml, [
    'xmp:CreatorTool', 'photoshop:Credit', 'dc:creator', 'dc:source',
    'Iptc4xmpExt:DigitalSourceType', 'plus:ImageSupplierName',
  ]);
  let provider = null;
  let generator = null;
  for (const value of creatorValues) {
    provider = matchProvider(value);
    if (provider) { generator = cleanShort(value); break; }
  }
  if (!provider && /c2pa|content\s?credentials/i.test(xml)) {
    provider = matchProvider(xml);
  }
  if (!sourceType && !provider) return;
  signals.push({
    source: 'xmp',
    outcome: 'detected',
    local: true,
    provider: provider || null,
    marker: sourceType ? sourceType.value : 'creator_tool',
    edited: sourceType ? sourceType.edited : null,
    generator: generator || null,
    model: null,
    generatedAt: null,
  });
}

const GENERATED_WITH = /(?:generated|created|made|edited)\s+(?:with|by|using)\s+([^\n.,;]{2,60})/i;

function analyzeExif(data, signals) {
  const fields = exifFields(data);
  if (fields.xmp) analyzeXmp(Buffer.from(fields.xmp, 'utf8'), signals);
  // Software/artist/copyright naming an AI tool is a stamp. Camera make
  // and model are never read here, and Photoshop/Lightroom match no
  // provider pattern, so ordinary photos stay clean.
  for (const name of ['software', 'artist', 'copyright', 'xpAuthor', 'xpTitle', 'xpComment']) {
    const value = fields[name];
    if (!value) continue;
    const provider = matchProvider(value) ||
      (/\bai[-\s]?generated\b|generated\s+by\s+ai\b/i.test(value) ? 'AI tool' : null);
    if (provider) {
      signals.push({
        source: 'exif',
        outcome: 'detected',
        local: true,
        provider,
        marker: name,
        edited: null,
        generator: cleanShort(value),
        model: null,
        generatedAt: null,
      });
      return;
    }
  }
  // Free-text fields only count with explicit "generated with X" wording,
  // so a caption mentioning an AI product does not flip a real photo.
  for (const name of ['description', 'userComment']) {
    const value = fields[name];
    if (!value) continue;
    const m = value.match(GENERATED_WITH);
    const provider = m ? matchProvider(m[1]) : null;
    if (provider) {
      signals.push({
        source: 'exif',
        outcome: 'detected',
        local: true,
        provider,
        marker: name,
        edited: null,
        generator: cleanShort(m[0]),
        model: null,
        generatedAt: null,
      });
      return;
    }
  }
}

function analyzePngText(region, signals) {
  const keyword = String(region.keyword || '').trim();
  const text = String(region.text || '').slice(0, 65536);
  const push = (provider, marker) => signals.push({
    source: 'png-text',
    outcome: 'detected',
    local: true,
    provider,
    marker,
    edited: null,
    generator: cleanShort(keyword + ': ' + text.split('\n')[0]),
    model: null,
    generatedAt: null,
  });
  if (/^(software|author|artist|creator|generator|source)$/i.test(keyword)) {
    const provider = matchProvider(text);
    if (provider) push(provider, keyword.toLowerCase());
    return;
  }
  if (/^parameters$/i.test(keyword) && /steps\s*:/i.test(text) && /sampler\s*:/i.test(text)) {
    push('Stable Diffusion', 'parameters'); // AUTOMATIC1111 generation data
    return;
  }
  if (/^(prompt|workflow)$/i.test(keyword) && /class_type/.test(text)) {
    push('ComfyUI', keyword.toLowerCase());
    return;
  }
  if (/invokeai/i.test(keyword)) {
    push('InvokeAI', keyword.toLowerCase());
    return;
  }
  if (/^(description|comment)$/i.test(keyword)) {
    const m = text.match(GENERATED_WITH);
    const provider = m ? matchProvider(m[1]) : null;
    if (provider) push(provider, keyword.toLowerCase());
  }
}

// Main entry: original bytes in, provenance-shaped result out. Never
// throws; malformed files simply read as no stamp found.
function readLocalProvenance(buffer) {
  const result = {
    checked: true,
    detected: false,
    method: 'local',
    c2paPresent: false,
    signals: [],
  };
  try {
    if (!buffer || !buffer.length) return result;
    const regions = collectMetadata(buffer);
    const c2paBuffers = [];
    let scanned = 0;
    for (const region of regions) {
      const size = region.data ? region.data.length : (region.text || '').length;
      scanned += size;
      if (scanned > MAX_METADATA_BYTES) break;
      if (region.kind === 'c2pa') c2paBuffers.push(region.data);
      else if (region.kind === 'xmp') analyzeXmp(region.data, result.signals);
      else if (region.kind === 'exif') analyzeExif(region.data, result.signals);
      else if (region.kind === 'png-text') analyzePngText(region, result.signals);
    }
    if (c2paBuffers.length) {
      result.c2paPresent = analyzeC2pa(c2paBuffers, result.signals);
    }
  } catch (err) {
    console.error('[nautilus] local stamp read failed, ignoring:', err && err.message);
  }
  // One signal per source is plenty for the note; keep C2PA first.
  const seen = new Set();
  result.signals = result.signals
    .sort((a, b) => (a.source === 'c2pa' ? -1 : 0) - (b.source === 'c2pa' ? -1 : 0))
    .filter((s) => {
      if (seen.has(s.source)) return false;
      seen.add(s.source);
      return true;
    });
  result.detected = result.signals.length > 0;
  return result;
}

module.exports = { readLocalProvenance };
