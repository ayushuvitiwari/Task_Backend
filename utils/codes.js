const { Counter, SystemSetting } = require('../model');

async function nextCode(counterKey, prefix, pad = 4, session = null) {
  const doc = await Counter.findByIdAndUpdate(
    counterKey,
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after', session: session || undefined }
  );
  const num = doc ? doc.seq : 1;
  return `${prefix}-${String(num).padStart(pad, '0')}`;
}

async function getSetting(key, fallback = null) {
  const row = await SystemSetting.findOne({ key }).lean();
  return row ? row.value : fallback;
}

function isValidObjectId(id) {
  return typeof id === 'string' ? /^[a-f\d]{24}$/i.test(id) : Boolean(id && String(id).match(/^[a-f\d]{24}$/i));
}

module.exports = {
  nextCode,
  getSetting,
  isValidObjectId
};
