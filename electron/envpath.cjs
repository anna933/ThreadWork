const { execFileSync } = require('child_process');
const { parseRegValue, mergePath } = require('./logic.cjs');

const KEYS = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Environment',
];

function readSaved(key) {
  try {
    return parseRegValue(execFileSync('reg', ['query', key, '/v', 'Path'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }));
  } catch { return ''; }
}

/**
 * Дописать в PATH процесса папки из сохранённого PATH Windows (реестр).
 * Нужен для glab/git, установленных после запуска того, кто открыл ThreadWork.
 * true — PATH изменился (есть смысл повторить вызов).
 */
function refreshPath() {
  if (process.platform !== 'win32') return false;
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'Path';
  const before = process.env[key] || '';
  const after = mergePath(before, KEYS.map(readSaved), process.env);
  if (after === before) return false;
  process.env[key] = after;
  return true;
}

module.exports = { refreshPath };
