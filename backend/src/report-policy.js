const { NEED_CATEGORIES } = require('./constants');

function optionalText(value, max) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.trim().length > max || /[\u0000-\u001f]/.test(value)) throw new Error('Invalid text');
  return value.trim() || null;
}

function validateReport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid report');
  const name = optionalText(input.reporter_name, 120);
  const location = optionalText(input.location, 250);
  const phone = optionalText(input.reporter_phone, 40);
  const category = optionalText(input.category, 50);
  const severity = optionalText(input.severity_self_reported, 20);
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (!name || !location || !NEED_CATEGORIES.includes(category) || description.length < 20 || description.length > 3000)
    throw new Error('Invalid report');
  if (severity && !['Low', 'Medium', 'High'].includes(severity)) throw new Error('Invalid severity');
  let affected = input.affected_count;
  if (affected == null || affected === '') affected = null;
  else {
    if ((typeof affected !== 'number' && typeof affected !== 'string') || !/^\d+$/.test(String(affected)))
      throw new Error('Invalid affected count');
    affected = Number(affected);
    if (!Number.isSafeInteger(affected) || affected < 0 || affected > 1000000) throw new Error('Invalid affected count');
  }
  return { reporter_name: name, reporter_phone: phone, location, category, description, severity_self_reported: severity, affected_count: affected };
}

function scoringEnabled(env = process.env) {
  return env.ENABLE_AI_REPORT_SCORING === 'true' && Boolean(env.GEMINI_API_KEY);
}

function validateScore(input) {
  if (!input || typeof input.urgency_score !== 'number' || !Number.isFinite(input.urgency_score) ||
      input.urgency_score < 1 || input.urgency_score > 10 ||
      typeof input.urgency_reason !== 'string' || !input.urgency_reason.trim() || input.urgency_reason.length > 500)
    throw new Error('Invalid AI score');
  return input;
}
module.exports = { validateReport, scoringEnabled, validateScore };
