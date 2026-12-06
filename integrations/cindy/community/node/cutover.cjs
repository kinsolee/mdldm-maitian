const timestampFormat = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d{1,3})?(?:Z|[+-](\d\d):(\d\d))$/;

function parseCutover(text) {
  const parts = typeof text === 'string' && timestampFormat.exec(text);
  if (!parts || parts[0] !== text) return NaN;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number);
  if (parts[7] !== undefined && (Number(parts[7]) > 23 || Number(parts[8]) > 59)) return NaN;

  // Validate local calendar fields before applying the supplied timezone offset.
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second);
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day ||
      local.getUTCHours() !== hour || local.getUTCMinutes() !== minute || local.getUTCSeconds() !== second) {
    return NaN;
  }
  return Date.parse(text);
}

module.exports = {parseCutover, timestampFormat};
