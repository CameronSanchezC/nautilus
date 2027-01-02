// Independent full-frame scores from Cameron prompt pack (Jan 1, 2027).
// riskScore stays for backcompat and always equals overallScore.
function clampScore(v){const n=Number(v);return Number.isFinite(n)?Math.max(0,Math.min(100,Math.round(n))):null;}
function normalizeScanScores(result){
 if(!result||typeof result!=='object')return result;
 const image=clampScore(result.imageAuthenticityScore);
 const claim=clampScore(result.claimRegionScore);
 let overall=clampScore(result.overallScore);
 const risk=clampScore(result.riskScore);
 if(overall===null)overall=Math.max(claim||0,image||0,risk||0);
 // Overall contains either concern; authentic photo must not dilute claim.
 overall=Math.max(overall,claim||0,image||0);
 result.imageAuthenticityScore=image===null?overall:image;
 result.claimRegionScore=claim===null?overall:claim;
 result.overallScore=overall;
 result.riskScore=overall;
 if(result.claimRegionScore>=60&&result.verdict==='likely_real')result.verdict='uncertain';
 return result;
}
module.exports={clampScore,normalizeScanScores};
