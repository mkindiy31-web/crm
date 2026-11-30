const express = require('express');
const { pool } = require('../db');
const planner = require('../planner');

const router = express.Router();

// ───────────────────────────── менеджер ─────────────────────────────

// Усе, що потрібно сторінці планера, одним запитом: дошка, тиждень, місяць.
// Побічним ефектом видає картки на поточний тиждень, якщо їх ще немає.
router.get('/me', async (req, res) => {
  res.json(await planner.managerView(pool, req.user.id));
});

// Перетягування картки між колонками. `moved_at` ставиться назавжди: далі
// автоматика цю картку в «Сьогодні» вже не піднімає.
//
// «Виконано» знімає позначку прострочення, але сама картка лишається в тому
// тижні, в якому її видали, — прогрес тижня має показувати борг чесно.
router.post('/tasks/:id/move', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const column = String((req.body || {}).column || '');
  if (!['today', 'week', 'done'].includes(column)) {
    return res.status(400).json({ error: 'Невідома колонка' });
  }

  const { rows } = await pool.query(
    `UPDATE plan_tasks
     SET column_name = $1,
         moved_at = now(),
         completed_at = CASE WHEN $1 = 'done' THEN now() ELSE NULL END,
         overdue = CASE WHEN $1 = 'done' THEN false ELSE overdue END
     WHERE id = $2 AND user_id = $3
     RETURNING id, title, column_name, overdue, completed_at`,
    [column, id, req.user.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'Задачу не знайдено' });
  res.json(rows[0]);
});

// Своя задача поза нормою. У прогрес не зараховується: інакше план можна було б
// закрити, вигадавши собі десять справ.
router.post('/tasks', async (req, res) => {
  const title = String((req.body || {}).title || '').trim();
  if (!title) return res.status(400).json({ error: 'Назва задачі не може бути порожньою' });

  const cal = await planner.calendarNow(pool);
  const { rows } = await pool.query(
    `INSERT INTO plan_tasks (user_id, title, period, week_key, month_key, plan_date, column_name, custom, moved_at)
     VALUES ($1, $2, 'week', $3, $4, $5::date, 'today', true, now())
     RETURNING id, title, column_name, plan_date, custom, overdue, completed_at`,
    [req.user.id, title.slice(0, 200), cal.week_key, cal.month_key, cal.today]
  );
  res.status(201).json(rows[0]);
});

// Видалити можна лише свою дописану задачу. Картку з норми прибрати не можна —
// це не задача, це план, і її відсутність має бути видно.
router.delete('/tasks/:id', async (req, res) => {
  const { rowCount } = await pool.query(
    `DELETE FROM plan_tasks WHERE id = $1 AND user_id = $2 AND custom`,
    [req.params.id, req.user.id]
  );
  if (!rowCount) return res.status(404).json({ error: 'Можна видаляти лише власні задачі' });
  res.status(204).end();
});

// Особиста ціль заробітку на місяць. Ставить її сам менеджер і тільки собі:
// id беремо з сесії, а не з тіла запиту, тож чужу ціль цим роутом не змінити.
//
// Порожнє поле (або нуль) означає не «без цілі», а «діє спільна ціль агенції»:
// інакше менеджер міг би зняти з себе ту, що поставив власник.
router.put('/my-goal', async (req, res) => {
  const raw = String((req.body || {}).goal ?? '').replace(',', '.').trim();
  let goal = null;
  if (raw !== '') {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      return res.status(400).json({ error: 'Ціль має бути числом і не меншою за нуль' });
    }
    goal = n > 0 ? Math.round(n * 100) / 100 : null;
  }

  const { rows } = await pool.query(
    `UPDATE users SET money_goal_month = $1 WHERE id = $2
     RETURNING money_goal_month::float AS goal`,
    [goal, req.user.id]
  );
  const settings = await planner.getSettings(pool);
  res.json(planner.moneyGoalFor(rows[0].goal, settings.manager_goal_month));
});

// ───────────────────────────── банк ідей ─────────────────────────────

router.get('/ideas', async (req, res) => {
  res.json(await planner.freeIdeas(pool));
});

// Беруть ідею менеджери, кладуть — власник. Логіка відмов усередині:
// тему могли щойно забрати, або всі відео на цей період уже мають теми.
router.post('/ideas/:id/take', async (req, res) => {
  const r = await planner.takeIdea(pool, req.user.id, parseInt(req.params.id, 10));
  if (!r.ok) return res.status(409).json({ error: r.error });
  res.json(r.task);
});

router.post('/tasks/:id/return-idea', async (req, res) => {
  const r = await planner.returnIdea(pool, req.user.id, parseInt(req.params.id, 10));
  if (!r.ok) return res.status(404).json({ error: r.error });
  res.status(204).end();
});

// ───────────────────────────── власник ─────────────────────────────

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ заборонено' });
  next();
}

// Ідеї кладуться пачкою: рядок тексту — одна тема. Так результат розбору
// аналітики можна просто вставити в поле, не клацаючи по одній.
router.post('/ideas', requireAdmin, async (req, res) => {
  const raw = String((req.body || {}).text || '');
  const source = String((req.body || {}).source || 'manual').slice(0, 40);
  const channel = planner.cleanChannel((req.body || {}).channel);
  const items = raw
    .split('\n')
    .map(s => s.replace(/^\s*(?:[-–—*•]|\d+[.)])\s*/, '').trim()) // знімаємо марковання списку
    .filter(Boolean)
    .slice(0, 200);

  if (!items.length) return res.status(400).json({ error: 'Порожній список ідей' });

  const values = items.map((_, i) => `($${i * 4 + 1}, $${i * 4 + 2}, $${i * 4 + 3}, $${i * 4 + 4})`).join(',');
  const params = items.flatMap(t => [t.slice(0, 500), channel, source, req.user.id]);
  const { rows } = await pool.query(
    `INSERT INTO content_ideas (text, channel, source, created_by) VALUES ${values} RETURNING id`,
    params
  );
  res.status(201).json({ added: rows.length, channel });
});

// Канали — з сервера, щоб форма й перевірка користувались одним списком.
router.get('/idea-channels', (req, res) => res.json(planner.IDEA_CHANNELS));

// Прибирається в архів, а не стирається: тема могла вже побувати у відео, і
// зв'язок із карткою має пережити прибирання списку.
router.delete('/ideas/:id', requireAdmin, async (req, res) => {
  const { rowCount } = await pool.query(
    `UPDATE content_ideas SET archived_at = now() WHERE id = $1 AND archived_at IS NULL`,
    [req.params.id]
  );
  if (!rowCount) return res.status(404).json({ error: 'Ідею не знайдено' });
  res.status(204).end();
});

router.get('/overview', requireAdmin, async (req, res) => {
  res.json(await planner.overview(pool));
});

// Хто взагалі є в системі і кого показувати в зведенні. Повертає всіх
// активних, щоб власник міг повернути прибраного назад — інакше людина
// зникала б назавжди, без способу її знайти.
router.get('/people', requireAdmin, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, display_name, role, in_planner FROM users
     WHERE active ORDER BY in_planner DESC, display_name`
  );
  res.json(rows);
});

// Прибрати людину зі зведення чи повернути. Особистий планер у неї лишається
// робочим: це про те, за ким стежить власник, а не про доступ.
router.patch('/people/:id', requireAdmin, async (req, res) => {
  const show = !!(req.body || {}).inPlanner;
  const { rows } = await pool.query(
    `UPDATE users SET in_planner = $1 WHERE id = $2 AND active
     RETURNING id, display_name, in_planner`,
    [show, parseInt(req.params.id, 10)]
  );
  if (!rows.length) return res.status(404).json({ error: 'Користувача не знайдено' });
  res.json(rows[0]);
});

// Дошка конкретного менеджера очима власника — щоб побачити, що саме стоїть,
// а не тільки відсоток.
router.get('/manager/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { rows } = await pool.query('SELECT id, display_name FROM users WHERE id = $1', [id]);
  if (!rows.length) return res.status(404).json({ error: 'Менеджера не знайдено' });
  const view = await planner.managerView(pool, id);
  res.json({ ...view, manager: { id: rows[0].id, name: rows[0].display_name } });
});

router.get('/template', requireAdmin, async (req, res) => {
  res.json({
    settings: await planner.getSettings(pool),
    actions: await planner.getActions(pool, { includeInactive: true }),
  });
});

router.put('/settings', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const deals = parseInt(b.dealsPerMonth, 10);
  const clients = parseInt(b.clientsPerMonth, 10);
  const days = Array.isArray(b.workDays)
    ? [...new Set(b.workDays.map(Number).filter(d => d >= 1 && d <= 7))].sort()
    : null;

  // Цілі по грошах, на відміну від угод і клієнтів, можуть бути нулем: нуль
  // означає «цілі немає», і шкала заробітку тоді не малюється. Порожнє поле
  // читається так само — інакше власник не мав би способу шкалу прибрати.
  const moneyGoal = (v) => {
    const n = Number(String(v ?? '').replace(',', '.').trim() || 0);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
  };
  const agencyGoal = moneyGoal(b.agencyGoalMonth);
  const managerGoal = moneyGoal(b.managerGoalMonth);

  if (!(deals > 0) || !(clients > 0)) {
    return res.status(400).json({ error: 'Цілі мають бути більші за нуль' });
  }
  if (agencyGoal === null || managerGoal === null) {
    return res.status(400).json({ error: 'Ціль по грошах має бути числом і не меншою за нуль' });
  }
  if (!days || !days.length) {
    return res.status(400).json({ error: 'Має бути хоча б один робочий день' });
  }

  await pool.query(
    `UPDATE plan_settings
     SET deals_per_month = $1, clients_per_month = $2, work_days = $3::int[],
         agency_goal_month = $4, manager_goal_month = $5, updated_at = now()
     WHERE id = 1`,
    [deals, clients, days, agencyGoal, managerGoal]
  );
  res.json(await planner.getSettings(pool));
});

// Шаблон зберігається цілком, одним списком. Дія, якої в списку більше немає,
// не видаляється, а гаситься: видалення рядка забрало б із собою `action_id`
// у вже закритих картках, і місячний підсумок за минулі тижні поїхав би.
router.put('/template', requireAdmin, async (req, res) => {
  const list = Array.isArray((req.body || {}).actions) ? req.body.actions : null;
  if (!list) return res.status(400).json({ error: 'Очікується список дій' });

  const clean = [];
  for (const [i, a] of list.entries()) {
    const title = String(a.title || '').trim();
    const quota = parseInt(a.quota, 10);
    const period = a.period === 'month' ? 'month' : 'week';
    if (!title) return res.status(400).json({ error: 'У дії має бути назва' });
    if (!(quota > 0)) return res.status(400).json({ error: `Норма для «${title}» має бути більша за нуль` });
    clean.push({
      id: parseInt(a.id, 10) || null, title: title.slice(0, 120), quota, period,
      takesIdeas: !!a.takesIdeas, ideaChannel: planner.cleanChannel(a.ideaChannel), sort: i + 1,
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const keep = [];
    for (const a of clean) {
      if (a.id) {
        const { rowCount } = await client.query(
          `UPDATE plan_actions
           SET title = $1, quota = $2, period = $3, sort_order = $4, takes_ideas = $5,
               idea_channel = $6, active = true
           WHERE id = $7`,
          [a.title, a.quota, a.period, a.sort, a.takesIdeas, a.ideaChannel, a.id]
        );
        if (rowCount) { keep.push(a.id); continue; }
      }
      const { rows } = await client.query(
        `INSERT INTO plan_actions (title, quota, period, sort_order, takes_ideas, idea_channel)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [a.title, a.quota, a.period, a.sort, a.takesIdeas, a.ideaChannel]
      );
      keep.push(rows[0].id);
    }
    await client.query(
      `UPDATE plan_actions SET active = false WHERE active AND NOT (id = ANY($1::int[]))`,
      [keep]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  res.json(await planner.getActions(pool, { includeInactive: true }));
});

module.exports = router;
