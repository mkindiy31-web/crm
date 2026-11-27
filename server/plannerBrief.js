// Вечірній звіт по планеру: о 20:00 власник бачить, хто що закрив за день.
//
// Усі цифри беруться з planner.overview() — тієї самої функції, яку малює
// сторінка «План команди». Власник у Telegram і власник у браузері мають
// бачити однакові відсотки, тому другої формули тут немає.
//
// Куди слати: у приватний чат кожного адміна, у якого ввімкнені Telegram-
// сповіщення (users.tg_settings). Той самий механізм, що в ранкового зрізу,
// щотижневого звіту й бекапу — окремий токен у .env створив би друге джерело
// налаштувань, яке рано чи пізно розійдеться з першим.
const auto = require('./automations');
const planner = require('./planner');
const { sendTelegramMessage, kyivNowParts } = require('./telegram');

const KEY = 'planner-daily';

function bar(pct) {
  const filled = Math.round(Math.min(100, Math.max(0, pct)) / 10);
  return '▓'.repeat(filled) + '░'.repeat(10 - filled);
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function digestText(d, dateLabel) {
  const lines = [`<b>Планер за ${dateLabel}</b>`, ''];

  const active = d.managers.filter(m => m.week.total > 0);
  if (!active.length) {
    lines.push('На цей тиждень задач ще не видано.');
    return lines.join('\n');
  }

  // Найгірші згори: звіт читають, щоб побачити проблему, а не алфавіт.
  const sorted = [...active].sort((a, b) => a.week.pct - b.week.pct);

  for (const m of sorted) {
    const flag = m.behind ? ' ⚠️' : m.week.pct >= 100 ? ' ✅' : '';
    lines.push(`<b>${esc(m.name)}</b>${flag}`);
    lines.push(`${bar(m.week.pct)} ${m.week.pct}% тижня`);

    const today = m.today.total
      ? `сьогодні ${m.today.done} з ${m.today.total}`
      : 'сьогодні задач не було';
    const debt = m.week.overdue ? `, борг ${m.week.overdue}` : '';
    lines.push(`${today}${debt}`);
    lines.push(`клієнти ${m.clients.done}/${m.clients.quota}, угоди ${m.deals.done}/${m.deals.quota}`);
    lines.push('');
  }

  const behind = sorted.filter(m => m.behind);
  lines.push(`Мало б бути виконано на сьогодні: ${d.expectedPct}% місячного плану.`);
  if (behind.length) {
    lines.push(`Відстають: ${behind.map(m => esc(m.name)).join(', ')}.`);
  } else {
    lines.push('Відстаючих немає.');
  }

  return lines.join('\n').trim();
}

// `now` впорскується ззовні, щоб перевірку можна було прогнати, не чекаючи 20:00.
async function checkAndSendPlannerDigest(pool, now) {
  const cfg = await auto.getConfig(pool, KEY);
  const { hh, mm } = now || kyivNowParts();
  if (Number(hh) !== Number(cfg.hour) || Number(mm) !== Number(cfg.minute)) return { sent: 0, skipped: 0 };

  const { rows: admins } = await pool.query(
    `SELECT id, tg_settings FROM users
     WHERE active = true AND role = 'admin' AND tg_settings->>'enabled' = 'true'
       AND coalesce(tg_settings->>'token', '') != '' AND coalesce(tg_settings->>'chatId', '') != ''`
  );
  if (!admins.length) return { sent: 0, skipped: 0 };

  // Спершу довести дошки до ладу: позначити прострочене й видати картки тим,
  // хто сьогодні не заходив. Інакше звіт хвалив би найменш активних.
  await planner.refreshAll(pool);

  const cal = await planner.calendarNow(pool);
  const day = cal.today_iso;
  const dateLabel = cal.today_label;

  let sent = 0, skipped = 0, data = null;
  for (const admin of admins) {
    const dedup = `${day}:${admin.id}`;
    if (await auto.alreadySent(pool, KEY, dedup)) { skipped++; continue; }
    if (!data) data = await planner.overview(pool);

    const s = admin.tg_settings || {};
    const ok = await sendTelegramMessage(s.token, s.chatId, digestText(data, dateLabel));
    if (!ok) continue;
    await auto.markSent(pool, KEY, dedup);
    sent++;
  }

  return { sent, skipped, detail: { day } };
}

module.exports = { KEY, checkAndSendPlannerDigest, digestText, bar };
