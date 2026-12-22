// Краткий пересказ задачи Jira через Claude Code (headless, без инструментов). Кэш — до изменения задачи.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const store = require('./store.cjs');
const jira = require('./jira.cjs');
const { quoteCmdArg } = require('./logic.cjs');

const inflight = new Map();
const isWin = process.platform === 'win32';

function buildPrompt(issue, lang) {
  const f = issue.fields || {};
  const comments = (f.comment?.comments || []).slice(-6)
    .map((c) => `- ${c.author?.displayName}: ${String(c.body || '').trim().slice(0, 1200)}`).join('\n');
  const ru = lang === 'ru';
  return [
    ru
      ? 'Перескажи задачу Jira для разработчика: что конкретно нужно сделать. Отвечай по-русски, технические термины и имена (классы, поля, статусы, процессоры) оставляй как в оригинале.'
      : 'Summarize this Jira task for the developer: what exactly needs to be done. Answer in English.',
    ru
      ? 'Формат — только markdown, без вступления:\n- 3–5 пунктов «что сделать», каждый одной строкой, конкретно.\n**Готово, когда:** одна строка с критерием готовности, если он есть в задаче.\n**Неясно:** один-два вопроса, если в задаче чего-то не хватает; иначе этой строки нет.'
      : 'Format — markdown only, no intro:\n- 3–5 bullets "what to do", one line each, concrete.\n**Done when:** one line with the acceptance criterion if the task has one.\n**Unclear:** one or two questions if something is missing; otherwise omit this line.',
    ru ? 'Не используй инструменты и не читай файлы — только текст ниже.' : 'Do not use tools or read files — only the text below.',
    ru
      ? 'Описание может быть в разметке Jira wiki: {{x}} — это код, пиши его как `x`; *x* — жирный, пиши **x**. Разметку Jira в ответ не переноси.'
      : 'The description may use Jira wiki markup: {{x}} is code, write it as `x`; *x* is bold, write **x**. Do not copy Jira markup into the answer.',
    '',
    `Задача / Task: ${issue.key} — ${f.summary}`,
    `Тип / Type: ${f.issuetype?.name || '-'} · Статус / Status: ${f.status?.name || '-'}`,
    f.parent ? `Parent: ${f.parent.key} ${f.parent.fields?.summary || ''}` : '',
    '',
    'Описание / Description:',
    String(f.description || '(пусто / empty)').slice(0, 12000),
    comments ? `\nКомментарии / Comments:\n${comments}` : '',
  ].filter((x) => x !== '').join('\n');
}

function runClaude(prompt, model) {
  const dev = store.getSettings().dev;
  const args = ['-p', '--output-format', 'json', '--model', model || 'haiku', '--disallowedTools', 'Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch'];
  const cwd = path.join(app.getPath('userData'), 'summary-work');
  fs.mkdirSync(cwd, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = isWin
      ? spawn([quoteCmdArg(dev.claudePath || 'claude'), ...args.map(quoteCmdArg)].join(' '), { cwd, shell: true, windowsHide: true })
      : spawn(dev.claudePath || 'claude', args, { cwd });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Claude не ответил за 2 минуты')); }, 120000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out.trim().split('\n').pop());
        if (j.is_error) return reject(new Error(j.result || 'Claude вернул ошибку'));
        resolve({ text: String(j.result || '').trim(), costUsd: j.total_cost_usd || 0 });
      } catch {
        reject(new Error((err || out || 'Пустой ответ Claude').trim().slice(0, 400)));
      }
    });
  });
}

/** { summary, description, cached, updated } */
async function summarize(key, lang = 'ru', force = false) {
  const issue = await jira.getIssue(key);
  const updated = issue.fields.updated || '';
  const ck = `${key}:${lang}`;
  const cache = store.getState('summaries', {});
  const description = String(issue.fields.description || '').trim();
  if (!force && cache[ck]?.updated === updated) return { summary: cache[ck].text, description, cached: true, updated };

  if (!inflight.has(ck)) {
    const p = runClaude(buildPrompt(issue, lang), store.getSettings().dev.summaryModel)
      .then((r) => {
        const c = store.getState('summaries', {});
        c[ck] = { text: r.text, updated, at: Date.now() };
        const keys = Object.keys(c);
        if (keys.length > 400) for (const k of keys.sort((a, b) => c[a].at - c[b].at).slice(0, keys.length - 400)) delete c[k];
        store.setState('summaries', c);
        return r.text;
      })
      .finally(() => inflight.delete(ck));
    inflight.set(ck, p);
  }
  const text = await inflight.get(ck);
  return { summary: text, description, cached: false, updated };
}

module.exports = { summarize, buildPrompt, runClaude };
