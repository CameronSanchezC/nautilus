// Local C2PA stamp reader tests. Run: node --test tests/c2pa.test.js
// Synthetic metadata markers only, plus a mock-OpenAI end-to-end check
// that a local stamp flips the verdict and skips the OpenAI provenance
// call entirely. No live calls, no credit spent.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { readLocalProvenance } = require('../lib/c2pa');

// ---------- synthetic file builders ----------

function jpegSegment(marker, payload) {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

// Minimal JPEG shell: SOI, given segments, SOS, scan bytes, EOI. The
// reader only walks segments, so scan bytes can be anything.
function jpegWith(segments, scanBytes) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...segments,
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
    scanBytes || Buffer.from([0x11, 0x22, 0x33]),
    Buffer.from([0xff, 0xd9]),
  ]);
}

// CBOR-ish manifest payload: plain strings separated by binary noise,
// the way claim generator and assertion values sit in a real JUMBF box.
function c2paPayload(strings) {
  const parts = [Buffer.from([0x00, 0x00, 0x00, 0x20]), Buffer.from('jumb', 'latin1')];
  for (const s of strings) {
    parts.push(Buffer.from([0xa1, 0x63]), Buffer.from(s, 'utf8'), Buffer.from([0x00, 0xf5]));
  }
  return Buffer.concat(parts);
}

function app11(strings) {
  return jpegSegment(0xeb, c2paPayload(strings));
}

function xmpSegment(xml) {
  return jpegSegment(0xe1, Buffer.concat([
    Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'),
    Buffer.from(xml, 'utf8'),
  ]));
}

// Little-endian TIFF with ASCII tags, wrapped as a JPEG EXIF segment.
function exifSegment(tags) {
  const entries = Object.entries(tags).sort((a, b) => Number(a[0]) - Number(b[0]));
  const header = Buffer.alloc(8);
  header.write('II', 0, 'latin1');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  const ifd = Buffer.alloc(2 + entries.length * 12 + 4);
  ifd.writeUInt16LE(entries.length, 0);
  let dataOff = 8 + ifd.length;
  const blobs = [];
  entries.forEach(([tag, value], i) => {
    const entry = 2 + i * 12;
    const bytes = Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
    ifd.writeUInt16LE(Number(tag), entry);
    ifd.writeUInt16LE(2, entry + 2); // ASCII
    ifd.writeUInt32LE(bytes.length, entry + 4);
    if (bytes.length <= 4) {
      bytes.copy(ifd, entry + 8);
    } else {
      ifd.writeUInt32LE(dataOff, entry + 8);
      blobs.push(bytes);
      dataOff += bytes.length;
    }
  });
  const tiff = Buffer.concat([header, ifd, ...blobs]);
  return jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]));
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, data, Buffer.alloc(4)]); // CRC unread by parser
}

function pngWith(chunks) {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', Buffer.alloc(13)),
    ...chunks,
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngText(keyword, text) {
  return pngChunk('tEXt', Buffer.concat([
    Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'utf8'),
  ]));
}

function webpWith(chunks) {
  const body = Buffer.concat(chunks.map(([type, data]) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'latin1');
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
  }));
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  head.write('WEBP', 8, 'latin1');
  return Buffer.concat([head, body]);
}

// ---------- detection ----------

test('JPEG C2PA manifest from OpenAI with trained source type', () => {
  const result = readLocalProvenance(jpegWith([app11([
    'c2pa', 'c2ma', 'claim_generator', 'OpenAI Media Service API',
    'c2pa.assertions', 'digitalSourceType',
    'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
  ])]));
  assert.strictEqual(result.detected, true);
  assert.strictEqual(result.c2paPresent, true);
  assert.strictEqual(result.method, 'local');
  assert.strictEqual(result.signals[0].source, 'c2pa');
  assert.strictEqual(result.signals[0].provider, 'OpenAI');
  assert.strictEqual(result.signals[0].edited, false);
});

test('JPEG C2PA composite edit, generic brand as claim generator', () => {
  const result = readLocalProvenance(jpegWith([app11([
    'c2pa', 'claim_generator', 'Adobe Photoshop 26.0',
    'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia',
  ])]));
  assert.strictEqual(result.detected, true);
  assert.strictEqual(result.signals[0].provider, 'Adobe');
  assert.strictEqual(result.signals[0].edited, true);
});

test('PNG caBX manifest from Google', () => {
  const result = readLocalProvenance(pngWith([
    pngChunk('caBX', c2paPayload([
      'c2pa', 'claim_generator', 'Google C2PA',
      'compositeWithTrainedAlgorithmicMedia',
    ])),
  ]));
  assert.strictEqual(result.detected, true);
  assert.strictEqual(result.signals[0].provider, 'Google');
});

test('XMP digital source type and creator tool', () => {
  const bySourceType = readLocalProvenance(jpegWith([xmpSegment(
    '<x:xmpmeta><rdf:RDF><rdf:Description ' +
    'Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"/>' +
    '</rdf:RDF></x:xmpmeta>')]));
  assert.strictEqual(bySourceType.detected, true);
  assert.strictEqual(bySourceType.signals[0].source, 'xmp');

  const byCreator = readLocalProvenance(jpegWith([xmpSegment(
    '<x:xmpmeta><rdf:RDF><rdf:Description xmp:CreatorTool="Midjourney"/>' +
    '</rdf:RDF></x:xmpmeta>')]));
  assert.strictEqual(byCreator.detected, true);
  assert.strictEqual(byCreator.signals[0].provider, 'Midjourney');
});

test('WebP XMP stamp', () => {
  const xml = '<x:xmpmeta><rdf:RDF><rdf:Description ' +
    'xmp:CreatorTool="Adobe Firefly"/></rdf:RDF></x:xmpmeta>';
  const result = readLocalProvenance(webpWith([['XMP ', Buffer.from(xml, 'utf8')]]));
  assert.strictEqual(result.detected, true);
  assert.strictEqual(result.signals[0].provider, 'Adobe Firefly');
});

test('EXIF software naming an AI tool', () => {
  const result = readLocalProvenance(jpegWith([exifSegment({
    0x010f: 'Apple', 0x0110: 'iPhone', 0x0131: 'DALL-E',
  })]));
  assert.strictEqual(result.detected, true);
  assert.strictEqual(result.signals[0].source, 'exif');
  assert.strictEqual(result.signals[0].provider, 'OpenAI');
});

test('PNG generator text chunks', () => {
  const novel = readLocalProvenance(pngWith([pngText('Software', 'NovelAI')]));
  assert.strictEqual(novel.detected, true);
  assert.strictEqual(novel.signals[0].provider, 'NovelAI');

  const sd = readLocalProvenance(pngWith([pngText('parameters',
    'a damaged box\nNegative prompt: blurry\nSteps: 20, Sampler: Euler a, CFG scale: 7')]));
  assert.strictEqual(sd.detected, true);
  assert.strictEqual(sd.signals[0].provider, 'Stable Diffusion');

  const comfy = readLocalProvenance(pngWith([pngText('prompt',
    '{"3":{"class_type":"KSampler","inputs":{}}}')]));
  assert.strictEqual(comfy.detected, true);
  assert.strictEqual(comfy.signals[0].provider, 'ComfyUI');

  const described = readLocalProvenance(pngWith([
    pngText('Description', 'Generated with ChatGPT'),
  ]));
  assert.strictEqual(described.detected, true);
});

// ---------- false-positive guards ----------

test('camera-signed C2PA manifest is not AI', () => {
  const result = readLocalProvenance(jpegWith([app11([
    'c2pa', 'c2ma', 'claim_generator', 'Leica Camera AG',
    'c2pa.actions', 'c2pa.created',
    'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture',
  ])]));
  assert.strictEqual(result.c2paPresent, true);
  assert.strictEqual(result.detected, false);
  assert.deepStrictEqual(result.signals, []);
});

test('plain camera EXIF and ordinary editors are not AI', () => {
  const camera = readLocalProvenance(jpegWith([exifSegment({
    0x010f: 'Canon', 0x0110: 'Canon EOS R5', 0x0131: 'Adobe Lightroom Classic 14',
    0x013b: 'Jane Photographer', 0x010e: 'Damaged parcel on the porch',
  })]));
  assert.strictEqual(camera.detected, false);

  const pixel = readLocalProvenance(jpegWith([exifSegment({
    0x010f: 'Google', 0x0110: 'Pixel 9 Pro', 0x0131: 'Google Photos',
  })]));
  assert.strictEqual(pixel.detected, false);

  const photoshop = readLocalProvenance(jpegWith([xmpSegment(
    '<x:xmpmeta><rdf:RDF><rdf:Description xmp:CreatorTool="Adobe Photoshop 26.0" ' +
    'Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture"/>' +
    '</rdf:RDF></x:xmpmeta>')]));
  assert.strictEqual(photoshop.detected, false);
});

test('captions and pixel data mentioning AI do not trigger', () => {
  const caption = readLocalProvenance(pngWith([
    pngText('Description', 'Photo of a ChatGPT logo on a laptop'),
    pngText('Comment', 'customer says OpenAI made this, scanning'),
  ]));
  assert.strictEqual(caption.detected, false);

  // AI words in scan data (visible in the photo) are never scanned.
  const scan = readLocalProvenance(jpegWith(
    [exifSegment({ 0x010f: 'Canon', 0x0110: 'EOS R5' })],
    Buffer.from('OpenAI ChatGPT c2pa trainedAlgorithmicMedia Midjourney', 'latin1')));
  assert.strictEqual(scan.detected, false);
});

test('clean real photo and malformed files read as no stamp', () => {
  const real = fs.readFileSync(
    path.join(__dirname, '..', 'hero-options', 'A-dark-courier.jpg'));
  const clean = readLocalProvenance(real);
  assert.strictEqual(clean.checked, true);
  assert.strictEqual(clean.detected, false);

  for (const junk of [Buffer.alloc(0), Buffer.from('not an image at all'),
    Buffer.from([0xff, 0xd8, 0xff, 0xeb, 0xff, 0xff, 0x00]),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xff])]) {
    const result = readLocalProvenance(junk);
    assert.strictEqual(result.checked, true);
    assert.strictEqual(result.detected, false);
  }
});

// ---------- end to end: local stamp skips OpenAI provenance ----------

const listen = (server) => new Promise((resolve) =>
  server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const readJson = (req) => new Promise((resolve) => {
  let text = '';
  req.on('data', (c) => { text += c; });
  req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); } });
});

test('local stamp flips verdict at 90+, OpenAI provenance only as backup', async (t) => {
  let provenanceCalls = 0;
  const mockOpenAi = http.createServer(async (req, res) => {
    const body = await readJson(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('content_provenance_checks')) {
      provenanceCalls += 1;
      return res.end(JSON.stringify({ results: [{ outcome: 'not_detected' }] }));
    }
    const isAudit = JSON.stringify(body).includes('text-audit pass');
    const verdict = {
      verdict: 'likely_real', riskScore: 10, summary: 'Looks real.',
      textFindings: [], claimRegion: '', evidenceSignals: ['Clean photo.'],
      areasToZoom: [], recommendedNextStep: 'Proceed.',
      customerReply: 'Thanks for the photo.',
    };
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(
        isAudit ? { findings: [] } : verdict) } }],
    }));
  });
  const openAiPort = await listen(mockOpenAi);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-c2pa-'));
  const appPort = 23000 + Math.floor(Math.random() * 2000);
  const app = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(appPort),
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:' + openAiPort + '/v1',
      OPENAI_PROVENANCE_ENABLED: '1', // backup under test; local reader on by default
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { app.kill(); mockOpenAi.close(); });
  const base = 'http://127.0.0.1:' + appPort;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }

  // Real photo bytes with a synthetic C2PA APP11 segment inserted after
  // SOI, so sharp still prepares it and the stamp rides the original.
  const real = fs.readFileSync(
    path.join(__dirname, '..', 'hero-options', 'A-dark-courier.jpg'));
  const stamped = Buffer.concat([
    real.subarray(0, 2),
    app11(['c2pa', 'claim_generator', 'OpenAI Media Service API',
      'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia']),
    real.subarray(2),
  ]);

  const post = (apiPath, body) => fetch(base + apiPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.strictEqual((await post('/api/unlock', { email: 'a@example.com' })).status, 200);

  const stampedRes = await post('/api/analyze', {
    email: 'a@example.com',
    imageBase64: stamped.toString('base64'),
    mimeType: 'image/jpeg',
  });
  assert.strictEqual(stampedRes.status, 200);
  const stampedBody = (await stampedRes.json()).result;
  assert.strictEqual(stampedBody.verdict, 'likely_ai_edited');
  assert.ok(stampedBody.riskScore >= 90, 'risk ' + stampedBody.riskScore);
  assert.strictEqual(stampedBody.provenance.method, 'verified_ai_marker');
  assert.strictEqual(stampedBody.provenance.detected, true);
  assert.strictEqual(stampedBody.evidenceSignals[0],
    'Verified AI marker found in this photo.');
  assert.ok(!/synthid|openai|chatgpt|c2pa|content credentials/i
    .test(JSON.stringify(stampedBody)), 'demo hides marker source');
  assert.strictEqual(provenanceCalls, 0);

  // Clean photo: local finds nothing, so the OpenAI backup runs once
  // and its not_detected leaves the real verdict alone.
  const cleanRes = await post('/api/analyze', {
    email: 'a@example.com',
    imageBase64: real.toString('base64'),
    mimeType: 'image/jpeg',
  });
  assert.strictEqual(cleanRes.status, 200);
  const cleanBody = (await cleanRes.json()).result;
  assert.strictEqual(cleanBody.verdict, 'likely_real');
  assert.strictEqual(cleanBody.provenance.method, 'ai_marker_check');
  assert.strictEqual(cleanBody.provenance.detected, false);
  assert.strictEqual(provenanceCalls, 1);
});
