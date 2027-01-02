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
test('false positive threshold in full and zoom prompts',()=>{
 const full=server.slice(server.indexOf('const SYSTEM_PROMPT'),server.indexOf('// Paid plans'));
 for(const n of ['FALSE POSITIVE PREVENTION AND EVIDENCE THRESHOLD','at least two independent visual indicators','Do not count multiple observations of the same underlying anomaly as independent indicators','return uncertain rather than forcing an AI-edited classification','Prioritize minimizing false positives','A suspicious-looking defect is not proof'])assert.ok(full.includes(n),n);
 for(const n of ['False Positive Prevention and Evidence Threshold','at least two independent visual indicators','same underlying anomaly','Prioritize minimizing false positives','One indicator alone must not produce a tile score or overallScore of 60 or higher','Anchor audit','Tape continuity audit'])assert.ok(DAMAGE_ZOOM_PROMPT.includes(n),n);
});
test('evidence hierarchy counterfactual and calibration guardrails',()=>{
 const full=server.slice(server.indexOf('const SYSTEM_PROMPT'),server.indexOf('// Paid plans'));
 for(const n of ['semantic plausibility only for triage','counterfactual real-explanation test','boundary transition, physical interaction, and texture or material continuity','not calibrated probabilities'])assert.ok(full.includes(n),n);
 for(const n of ['semantic weirdness is only triage','counterfactual real-explanation test','boundary transition, physical interaction, and texture or material continuity','not calibrated probabilities'])assert.ok(DAMAGE_ZOOM_PROMPT.includes(n),n);
});
test('perception presence localize evidence chain abstain',()=>{
 const full=server.slice(server.indexOf('const SYSTEM_PROMPT'),server.indexOf('// Paid plans'));
 for(const n of ['Perception before judgment','evidence chain','two competing belief states','abstain cleanly with uncertain','second angle','short video'])assert.ok(full.includes(n),n);
 for(const n of ['Perception before judgment','presence and localization','evidence chain','genuine-damage hypothesis versus the AI-edited-damage hypothesis','abstain cleanly','second angle','short video'])assert.ok(DAMAGE_ZOOM_PROMPT.includes(n),n);
});
test('label paper tear audits preserve two-indicator threshold',()=>{
 const full=server.slice(server.indexOf('const SYSTEM_PROMPT'),server.indexOf('// Paid plans'));
 for(const n of ['paper fiber','flap contact shadow','print displacement','exposed substrate reflection continuity','alone do not establish a real label tear','at least two independent channels'])assert.ok(full.includes(n),n);
 for(const n of ['Paper fiber audit','Label flap shadow audit','Print displacement audit','Exposed substrate reflection audit','alone do not establish that a label tear is real','Two descriptions of the same clean tear edge are one indicator','scores 60 or higher only when at least two independent channels','real torn paper label scores under 35'])assert.ok(DAMAGE_ZOOM_PROMPT.includes(n),n);
});
