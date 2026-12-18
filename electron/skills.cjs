// Список скиллов для подсказки «/» в чате запуска.
// Имена — из события init самого Claude Code (точно то, что он понимает в этом запуске), описания — из SKILL.md и команд.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { frontmatter } = require('./logic.cjs');

function readDesc(file) {
  try { return frontmatter(fs.readFileSync(file, 'utf8')).description || ''; } catch { return ''; }
}
const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };

/** <dir>/skills/*\/SKILL.md и <dir>/commands/*.md → map[prefix + имя] = описание. */
function scanDir(dir, prefix, map) {
  for (const n of ls(path.join(dir, 'skills'))) {
    const f = path.join(dir, 'skills', n, 'SKILL.md');
    if (!(prefix + n in map) && fs.existsSync(f)) map[prefix + n] = readDesc(f);
  }
  for (const f of ls(path.join(dir, 'commands'))) {
    if (!f.endsWith('.md')) continue;
    const n = f.slice(0, -3);
    if (!(prefix + n in map)) map[prefix + n] = readDesc(path.join(dir, 'commands', f));
  }
}

/** Синхронизированные с claude.ai скиллы: ~/.claude/skills/synced/<bucket>/manifest.json → «anthropic-skills:<имя>». */
function scanSynced(home, map) {
  const root = path.join(home, '.claude', 'skills', 'synced');
  for (const b of ls(root)) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(root, b, 'manifest.json'), 'utf8'));
      for (const s of m.skills || []) if (s?.name && !(`anthropic-skills:${s.name}` in map)) map[`anthropic-skills:${s.name}`] = s.description || '';
    } catch { /* нет манифеста */ }
  }
}

/**
 * [{ name, description }]. skills — имена из init (пусто — всё, что нашлось в файлах); plugins — [{ name, path }] из init;
 * cwd — папка запуска (скиллы проекта в .claude/).
 */
function list({ skills = [], plugins = [], cwd = '' } = {}, home = os.homedir()) {
  const map = {};
  if (cwd) scanDir(path.join(cwd, '.claude'), '', map);
  scanDir(path.join(home, '.claude'), '', map);
  for (const p of plugins) if (p?.path && p.name) scanDir(p.path, `${p.name}:`, map);
  scanSynced(home, map);
  const names = skills.length ? skills : Object.keys(map);
  return names.map((name) => ({ name, description: map[name] || '' }));
}

module.exports = { list };
