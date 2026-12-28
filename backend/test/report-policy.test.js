const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateReport, scoringEnabled, validateScore } = require('../src/report-policy');
const report = {reporter_name:'Example', location:'Sample Ward', category:'Water',
 description:'Synthetic report for the local staging demonstration.', severity_self_reported:'Medium', affected_count:0};
test('preserves zero and validates direct and CSV values', () => {
  assert.equal(validateReport(report).affected_count,0);
  assert.equal(validateReport({...report, affected_count:'5'}).affected_count,5);
  for (const update of [{description:[]},{description:'x'.repeat(3001)},{affected_count:-1},{affected_count:'1.5'},{severity_self_reported:'bad'},{category:'bad'}])
    assert.throws(()=>validateReport({...report,...update}));
});
test('external scoring is explicitly opt-in and validated', () => {
  assert.equal(scoringEnabled({GEMINI_API_KEY:'fixture'}),false);
  assert.equal(scoringEnabled({ENABLE_AI_REPORT_SCORING:'true',GEMINI_API_KEY:'fixture'}),true);
  assert.equal(validateScore({urgency_score:4,urgency_reason:'example'}).urgency_score,4);
  assert.throws(()=>validateScore({urgency_score:11,urgency_reason:'bad'}));
});
