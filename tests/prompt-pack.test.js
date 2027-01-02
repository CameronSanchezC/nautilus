// Cameron PDF prompt pack Jan 1 2027: full + zoom, backcompat JSON.
const test=require('node:test');const assert=require('node:assert');const fs=require('node:fs');const path=require('node:path');
const {DAMAGE_ZOOM_PROMPT}=require('../lib/damage-zoom');
const {normalizeScanScores}=require('../lib/scan-scores');
const server=fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');
test('full prompt PDF principle, independent scores, old JSON fields',()=>{
 for(const n of ['photograph can be genuine while the claimed damage is fabricated','LOCALIZED AI MANIPULATION DETECTION, HIGHEST PRIORITY','imageAuthenticityScore','claimRegionScore','overallScore','riskScore must equal overallScore','"customerReply"','"areasToZoom"','HARD RULE: any garbled','glyph-by-glyph'])assert.ok(server.includes(n),n);
 assert.ok(!server.slice(server.indexOf('const SYSTEM_PROMPT'),server.indexOf('// Paid plans')).includes('—'));
});
test('zoom prompt PDF framing plus preserved audits',()=>{
 for(const n of ['Do not judge entire photograph','transition between damaged and undamaged material','Do not automatically average all nine tile scores','Anchor audit','Tape continuity audit','Cavity depth audit','Dark-on-dark warning','"tiles"','"overallScore"'])assert.ok(DAMAGE_ZOOM_PROMPT.includes(n),n);
});
test('score normalization backcompat and claim not diluted',()=>{
 assert.deepStrictEqual(normalizeScanScores({riskScore:12}),{riskScore:12,imageAuthenticityScore:12,claimRegionScore:12,overallScore:12});
 const r=normalizeScanScores({riskScore:10,imageAuthenticityScore:5,claimRegionScore:72,overallScore:20});
 assert.strictEqual(r.overallScore,72);assert.strictEqual(r.riskScore,72);
 const c=normalizeScanScores({riskScore:250,imageAuthenticityScore:-2,claimRegionScore:40,overallScore:90});
 assert.strictEqual(c.imageAuthenticityScore,0);assert.strictEqual(c.riskScore,90);
});
