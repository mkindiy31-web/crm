// Планер менеджера: місячна ціль агенції, розкладена до окремої картки на день.
//
// Дві цифри — клієнти і угоди — сюди не вписуються руками: їх бере `events`,
// та сама таблиця, з якої читають «Аналітика» і щотижневий зріз власнику. Усе
// інше — пости, відео, ексклюзиви — CRM бачити не може, тому це картки на
// дошці, які менеджер закриває сам.
//
// Межі тижня й місяця рахує Postgres у Europe/Kyiv, як у weeklyBrief.js:
// date_trunc('week', …) починає тиждень з понеділка, а перехід на зимовий час
// наприкінці жовтня не зсуває межу на годину.
const { DEAL_STAGE_ID } = require('./stages');

// ───────────────────────────── календар ─────────────────────────────

// Ключі періодів у тому вигляді, в якому вони лежать у plan_tasks:
// ISO-тиждень ('2026-W48') і місяць ('2026-11'). Рахуються одним запитом,
// щоб ніде не зʼявилося другої, трохи іншої відповіді на те саме питання.
async function calendarNow(pool) {
  const { rows } = await pool.query(
    `WITH k AS (SELECT now() AT TIME ZONE 'Europe/Kyiv' AS t)
     SELECT to_char(t, 'IYYY-"W"IW')                       AS week_key,
            to_char(t, 'YYYY-MM')                          AS month_key,
            t::date                                        AS today,
            -- Та сама дата рядком: драйвер віддає date обʼєктом Date, і будь-яке
            -- форматування на боці Node норовить зсунути день через часовий пояс.
            to_char(t, 'YYYY-MM-DD')                       AS today_iso,
            to_char(t, 'DD.MM')                            AS today_label,
            EXTRACT(ISODOW FROM t)::int                    AS isodow,
            date_trunc('week', t)::date                    AS week_start,
            (date_trunc('week', t) + interval '6 days')::date AS week_end,
            date_trunc('month', t)::date                   AS month_start,
            (date_trunc('month', t) + interval '1 month' - interval '1 day')::date AS month_end
     FROM k`
  );
  return rows[0];
}

// Робочі дні місяця — скільки разів тижнева норма встигне спрацювати. Потрібне
// для чесного знаменника в блоці «Місяць»: 5 постів на тиждень при 21 робочому
// дні — це 21 пост за місяць, а не 20 і не 25.
async function workDayCount(pool, monthStart, monthEnd, workDays) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n
     FROM generate_series($1::date, $2::date, interval '1 day') d
     WHERE EXTRACT(ISODOW FROM d)::int = ANY($3::int[])`,
    [monthStart, monthEnd, workDays]
  );
  return rows[0].n;
}

// Від якого дня місяця рахувати план. Зазвичай це перше число, але в місяць,
// коли планер щойно ввімкнули (або коли менеджер щойно вийшов на роботу),
// задач за перші тижні просто не існує. Якщо рахувати від першого числа,
// виходить, що всі відстають на 90% у перший же день — цифра, якій ніхто не
// повірить і яку нема як відпрацювати.
async function monthStartForPlan(pool, cal, userIds) {
  const { rows } = await pool.query(
    `SELECT min(plan_date)::date AS first
     FROM plan_tasks
     WHERE month_key = $1 AND NOT custom
       ${userIds ? 'AND user_id = ANY($2::int[])' : ''}`,
    userIds ? [cal.month_key, userIds] : [cal.month_key]
  );
  const first = rows[0] && rows[0].first;
  if (!first) return cal.month_start;
  return new Date(first) > new Date(cal.month_start) ? first : cal.month_start;
}

// ───────────────────────────── налаштування ─────────────────────────────

async function getSettings(pool) {
  const { rows } = await pool.query(
    `SELECT deals_per_month, clients_per_month, work_days FROM plan_settings WHERE id = 1`
  );
  return rows[0] || { deals_per_month: 2, clients_per_month: 30, work_days: [1, 2, 3, 4, 5] };
}

async function getActions(pool, { includeInactive = false } = {}) {
  const { rows } = await pool.query(
    `SELECT id, title, quota, period, sort_order, active, takes_ideas
     FROM plan_actions
     ${includeInactive ? '' : 'WHERE active'}
     ORDER BY sort_order, id`
  );
  return rows;
}

// ───────────────────────────── розкладка норм ─────────────────────────────

// Тижнева норма по робочих днях. Залишок від ділення не губиться і не
// розмазується «як вийде»: зайві картки лягають на перші дні тижня, поки
// людина ще не втомилася. 7 постів на 5 днів дають 2,2,1,1,1.
function spreadOverDays(quota, dayCount) {
  const base = Math.floor(quota / dayCount);
  const extra = quota % dayCount;
  return Array.from({ length: dayCount }, (_, i) => base + (i < extra ? 1 : 0));
}

// Скільки карток однієї дії має бути в місяці. Тижнева норма перераховується
// через робочі дні, місячна береться як є.
function monthlyQuota(action, workDaysInMonth, workDaysInWeek) {
  if (action.period === 'month') return action.quota;
  return Math.round((action.quota * workDaysInMonth) / workDaysInWeek);
}

// ───────────────────────────── генерація дошки ─────────────────────────────

// Видає менеджеру картки на поточний тиждень, якщо їх ще немає. Викликається
// при кожному відкритті планера — дешевше, ніж окрема автоматизація, і працює
// навіть якщо сервер проспав понеділок.
//
// Тижневі дії ріжуться по робочих днях цього тижня. Місячні видаються один раз
// на місяць і висять до його кінця: ексклюзив не має згорати в пʼятницю.
async function ensureTasks(pool, userId) {
  const cal = await calendarNow(pool);
  const settings = await getSettings(pool);
  const actions = await getActions(pool);
  if (!actions.length) return cal;

  const workDays = settings.work_days;
  const weekly = actions.filter(a => a.period === 'week');
  const monthly = actions.filter(a => a.period === 'month');

  const { rows: have } = await pool.query(
    `SELECT period, count(*)::int AS n FROM plan_tasks
     WHERE user_id = $1 AND ((period = 'week' AND week_key = $2) OR (period = 'month' AND month_key = $3))
     GROUP BY period`,
    [userId, cal.week_key, cal.month_key]
  );
  const hasWeek = have.some(r => r.period === 'week' && r.n > 0);
  const hasMonth = have.some(r => r.period === 'month' && r.n > 0);

  const rows = [];

  if (!hasWeek && weekly.length) {
    // Робочі дні цього тижня — усі й ті, що ще попереду. Генеруємо тільки на
    // ті, що попереду: картка, видана на позавчора, народилася б простроченою,
    // хоча менеджер її в очі не бачив.
    const { rows: days } = await pool.query(
      `SELECT d::date AS day, d::date >= $3::date AS ahead
       FROM generate_series($1::date, $1::date + 6, interval '1 day') d
       WHERE EXTRACT(ISODOW FROM d)::int = ANY($2::int[]) ORDER BY 1`,
      [cal.week_start, workDays, cal.today]
    );
    const ahead = days.filter(d => d.ahead);
    if (ahead.length) {
      for (const action of weekly) {
        // Тиждень, що почався в середу, несе й норму з середи: вимагати пʼять
        // постів за два дні, бо планер підключили в четвер, — це не план.
        const quota = ahead.length === days.length
          ? action.quota
          : Math.round((action.quota * ahead.length) / days.length);
        if (quota < 1) continue;
        const perDay = spreadOverDays(quota, ahead.length);
        ahead.forEach((d, i) => {
          for (let k = 0; k < perDay[i]; k++) {
            rows.push([userId, action.id, action.title, 'week', cal.week_key, cal.month_key, d.day]);
          }
        });
      }
    }
  }

  if (!hasMonth && monthly.length) {
    for (const action of monthly) {
      for (let k = 0; k < action.quota; k++) {
        rows.push([userId, action.id, action.title, 'month', cal.week_key, cal.month_key, cal.month_end]);
      }
    }
  }

  if (rows.length) {
    const values = rows
      .map((_, i) => `($${i * 7 + 1},$${i * 7 + 2},$${i * 7 + 3},$${i * 7 + 4},$${i * 7 + 5},$${i * 7 + 6},$${i * 7 + 7})`)
      .join(',');
    await pool.query(
      `INSERT INTO plan_tasks (user_id, action_id, title, period, week_key, month_key, plan_date)
       VALUES ${values}`,
      rows.flat()
    );
  }

  await markOverdue(pool, userId, cal);
  await promoteToday(pool, userId, cal);
  return cal;
}

// Картки сьогоднішнього дня піднімаються в «Сьогодні» самі — у цьому й сенс
// планера. Лише ті, яких менеджер ще не чіпав: пересунув сам — значить так і
// лишиться, автоматика не перетягує картку назад під руками.
async function promoteToday(pool, userId, cal) {
  await pool.query(
    `UPDATE plan_tasks
     SET column_name = 'today'
     WHERE user_id = $1 AND column_name = 'week' AND period = 'week'
       AND plan_date = $2::date AND moved_at IS NULL AND NOT overdue`,
    [userId, cal.today]
  );
}

// Невиконана картка, чий день минув, повертається в «Цей тиждень» з позначкою.
// Вона не зникає і не зараховується мовчки: менеджер мусить сам поставити її
// собі наново протягом тижня. Місячних карток це не торкається, поки місяць іде.
async function markOverdue(pool, userId, cal) {
  await pool.query(
    `UPDATE plan_tasks
     SET overdue = true, column_name = 'week'
     WHERE user_id = $1 AND column_name <> 'done' AND period = 'week'
       AND plan_date < $2::date AND NOT overdue`,
    [userId, cal.today]
  );
}

// ───────────────────────────── банк ідей ─────────────────────────────

// Вільні теми бачать усі — це спільна черга, а не особистий список.
async function freeIdeas(pool, limit = 100) {
  const { rows } = await pool.query(
    `SELECT i.id, i.text, i.source, i.created_at, u.display_name AS author
     FROM video_ideas i
     LEFT JOIN users u ON u.id = i.created_by
     WHERE i.archived_at IS NULL AND i.taken_by IS NULL
     ORDER BY i.created_at DESC
     LIMIT $1`,
    [limit]
  );
  return rows;
}

// Менеджер бере тему. Вона сідає в найближчу невиконану картку дії, яка
// позначена як така, що бере ідеї, — тобто заповнює наявну норму, а не додає
// роботи понад план. Якщо вільних карток немає, беремо чесну відмову: отже,
// усі відео цього тижня вже мають теми.
//
// Усе в одній транзакції: дві людини можуть натиснути «взяти» одночасно, і
// тема має дістатися рівно одній.
async function takeIdea(pool, userId, ideaId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: got } = await client.query(
      `UPDATE video_ideas SET taken_by = $1, taken_at = now()
       WHERE id = $2 AND taken_by IS NULL AND archived_at IS NULL
       RETURNING id, text`,
      [userId, ideaId]
    );
    if (!got.length) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'Цю ідею вже хтось узяв' };
    }

    const cal = await calendarNow(pool);
    const { rows: slot } = await client.query(
      `SELECT t.id FROM plan_tasks t
       JOIN plan_actions a ON a.id = t.action_id
       WHERE t.user_id = $1 AND a.takes_ideas AND t.idea_id IS NULL
         AND t.column_name <> 'done' AND NOT t.custom
         AND (t.week_key = $2 OR t.month_key = $3)
       ORDER BY t.overdue DESC, t.plan_date, t.id
       LIMIT 1`,
      [userId, cal.week_key, cal.month_key]
    );
    if (!slot.length) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'Усі відео на цей період уже мають теми' };
    }

    const { rows: task } = await client.query(
      `UPDATE plan_tasks
       SET idea_id = $1, title = 'Відео: ' || $2, moved_at = now()
       WHERE id = $3
       RETURNING id, title, column_name, plan_date, overdue, custom, idea_id`,
      [got[0].id, got[0].text, slot[0].id]
    );

    await client.query('COMMIT');
    return { ok: true, task: task[0] };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Повернути тему в банк: картка знову стає звичайною нормою, ідея — вільною.
async function returnIdea(pool, userId, taskId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT t.id, t.idea_id, a.title AS action_title
       FROM plan_tasks t LEFT JOIN plan_actions a ON a.id = t.action_id
       WHERE t.id = $1 AND t.user_id = $2 AND t.idea_id IS NOT NULL`,
      [taskId, userId]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'У цій картці немає ідеї' };
    }
    const t = rows[0];

    await client.query(
      `UPDATE plan_tasks SET idea_id = NULL, title = $1 WHERE id = $2`,
      [t.action_title || 'Відео', t.id]
    );
    await client.query(
      `UPDATE video_ideas SET taken_by = NULL, taken_at = NULL WHERE id = $1`,
      [t.idea_id]
    );
    await client.query('COMMIT');
    return { ok: true };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ───────────────────────────── факт із CRM ─────────────────────────────

// Клієнти і угоди за період — з тієї самої таблиці, що й аналітика. `events`
// почали писати не з першого дня CRM, тож за старі місяці тут буде нуль; це
// чесніше, ніж домальовувати цифру з іншого джерела.
async function crmFacts(pool, userIds, since, until) {
  const { rows } = await pool.query(
    `SELECT manager_id,
            count(*) FILTER (WHERE type = 'lead_created')::int AS clients,
            count(*) FILTER (WHERE type = 'stage_change'
                             AND (meta->>'toStage')::int = $4)::int AS deals
     FROM events
     WHERE manager_id = ANY($1::int[]) AND created_at >= $2 AND created_at < $3::date + 1
     GROUP BY manager_id`,
    [userIds, since, until, DEAL_STAGE_ID]
  );
  const byUser = new Map(rows.map(r => [r.manager_id, { clients: r.clients, deals: r.deals }]));
  return id => byUser.get(id) || { clients: 0, deals: 0 };
}

// ───────────────────────────── прогрес ─────────────────────────────

function pct(done, total) {
  if (!total) return 0;
  return Math.min(100, Math.round((done / total) * 100));
}

// Повна картина одного менеджера: дошка, тиждень, місяць.
async function managerView(pool, userId) {
  const cal = await ensureTasks(pool, userId);
  const settings = await getSettings(pool);
  const actions = await getActions(pool);

  const { rows: tasks } = await pool.query(
    `SELECT id, action_id, title, period, plan_date, column_name, overdue, custom, completed_at, idea_id
     FROM plan_tasks
     WHERE user_id = $1 AND (week_key = $2 OR (period = 'month' AND month_key = $3))
     ORDER BY overdue DESC, plan_date, id`,
    [userId, cal.week_key, cal.month_key]
  );

  // Місячний підсумок по кожній дії: скільки закрито проти того, скільки мало
  // бути. Знаменник рахується з норми, а не з кількості вже виданих карток —
  // інакше першого числа план виглядав би виконаним.
  const planFrom = await monthStartForPlan(pool, cal, [userId]);
  const workDaysInMonth = await workDayCount(pool, planFrom, cal.month_end, settings.work_days);
  // Разом із виконаним тягнемо й кількість виданих карток: вона потрібна для
  // дій, які власник уже прибрав із шаблону. Норми в них більше немає, але
  // закрита робота не має зникати з підсумку місяця.
  const { rows: monthDone } = await pool.query(
    `SELECT t.action_id, a.title, a.period, a.active,
            count(*)::int AS issued,
            count(*) FILTER (WHERE t.column_name = 'done')::int AS done
     FROM plan_tasks t
     JOIN plan_actions a ON a.id = t.action_id
     WHERE t.user_id = $1 AND t.month_key = $2 AND NOT t.custom
     GROUP BY 1, 2, 3, 4`,
    [userId, cal.month_key]
  );
  const byAction = new Map(monthDone.map(r => [r.action_id, r]));

  const monthActions = actions.map(a => {
    const quota = monthlyQuota(a, workDaysInMonth, settings.work_days.length);
    const done = (byAction.get(a.id) || {}).done || 0;
    return { id: a.id, title: a.title, period: a.period, quota, done, pct: pct(done, quota) };
  });

  // Дії, знятi з плану посеред місяця. Знаменник у них — скільки карток
  // устигли видати, бо норми на залишок місяця вже не існує.
  for (const r of monthDone) {
    if (r.active) continue;
    monthActions.push({
      id: r.action_id, title: r.title, period: r.period, retired: true,
      quota: r.issued, done: r.done, pct: pct(r.done, r.issued),
    });
  }

  // Дописані задачі видно на дошці, але в норму вони не входять — ні в
  // чисельник, ні в знаменник. Інакше план закривався б вигаданими справами.
  const weekTasks = tasks.filter(t => t.period === 'week' && !t.custom);
  const weekDone = weekTasks.filter(t => t.column_name === 'done').length;

  const facts = await crmFacts(pool, [userId], cal.month_start, cal.month_end);
  const { clients, deals } = facts(userId);

  return {
    calendar: cal,
    settings,
    board: {
      ideas: await freeIdeas(pool),
      today: tasks.filter(t => t.column_name === 'today'),
      week: tasks.filter(t => t.column_name === 'week'),
      done: tasks.filter(t => t.column_name === 'done'),
    },
    // Чи є куди покласти тему. Якщо ні, інтерфейс скаже це наперед, а не після
    // того, як менеджер перетягне картку й отримає відмову.
    ideaSlots: tasks.filter(t => t.idea_id === null && !t.custom && t.column_name !== 'done'
      && actions.some(a => a.id === t.action_id && a.takes_ideas)).length,
    week: {
      key: cal.week_key,
      done: weekDone,
      total: weekTasks.length,
      pct: pct(weekDone, weekTasks.length),
      overdue: weekTasks.filter(t => t.overdue && t.column_name !== 'done').length,
    },
    month: {
      key: cal.month_key,
      actions: monthActions,
      clients: { done: clients, quota: settings.clients_per_month, pct: pct(clients, settings.clients_per_month) },
      deals: { done: deals, quota: settings.deals_per_month, pct: pct(deals, settings.deals_per_month) },
    },
  };
}

// Зведення для власника. Один запит на всіх менеджерів, а не запит на кожного:
// при двадцяти людях різниця вже помітна на телефоні.
async function overview(pool) {
  const cal = await calendarNow(pool);
  const settings = await getSettings(pool);

  const { rows: managers } = await pool.query(
    `SELECT id, display_name FROM users WHERE active AND role IN ('manager', 'admin') ORDER BY display_name`
  );
  if (!managers.length) return { calendar: cal, settings, managers: [] };

  const ids = managers.map(m => m.id);

  // Сьогоднішній зріз — для вечірнього звіту: що стояло на день і що закрито.
  const { rows: todayRows } = await pool.query(
    `SELECT user_id,
            count(*)::int AS total,
            count(*) FILTER (WHERE column_name = 'done')::int AS done
     FROM plan_tasks
     WHERE user_id = ANY($1::int[]) AND period = 'week' AND plan_date = $2::date AND NOT custom
     GROUP BY user_id`,
    [ids, cal.today]
  );
  const byToday = new Map(todayRows.map(r => [r.user_id, r]));

  const { rows: weekRows } = await pool.query(
    `SELECT user_id,
            count(*)::int AS total,
            count(*) FILTER (WHERE column_name = 'done')::int AS done,
            count(*) FILTER (WHERE overdue AND column_name <> 'done')::int AS overdue
     FROM plan_tasks
     WHERE user_id = ANY($1::int[]) AND period = 'week' AND week_key = $2 AND NOT custom
     GROUP BY user_id`,
    [ids, cal.week_key]
  );
  const byWeek = new Map(weekRows.map(r => [r.user_id, r]));

  // Знаменник місяця рахується з норм, а не з кількості виданих карток — рівно
  // так, як його бачить сам менеджер у блоці «Місяць». Інакше власник і
  // менеджер дивилися б на один план і бачили різні відсотки: картки за
  // наступні тижні ще не видані, і план виглядав би виконаним.
  const actions = await getActions(pool);
  const planFrom = await monthStartForPlan(pool, cal, null);
  const workDaysInMonth = await workDayCount(pool, planFrom, cal.month_end, settings.work_days);
  const monthQuota = actions.reduce(
    (sum, a) => sum + monthlyQuota(a, workDaysInMonth, settings.work_days.length), 0
  );

  const { rows: monthRows } = await pool.query(
    `SELECT user_id, count(*)::int AS done
     FROM plan_tasks
     WHERE user_id = ANY($1::int[]) AND month_key = $2 AND NOT custom AND column_name = 'done'
     GROUP BY user_id`,
    [ids, cal.month_key]
  );
  const byMonth = new Map(monthRows.map(r => [r.user_id, r]));

  const facts = await crmFacts(pool, ids, cal.month_start, cal.month_end);

  // «Відстає» — не просто «менше 100%», бо 100% буває лише в останній день.
  // Порівнюємо з тим, скільки мало бути зроблено на сьогодні: якщо минуло
  // 60% робочих днів місяця, то й план має бути закритий десь на 60%.
  const elapsed = await workDayCount(pool, planFrom, cal.today, settings.work_days);
  const expectedPct = pct(elapsed, workDaysInMonth);

  return {
    calendar: cal,
    settings,
    expectedPct,
    managers: managers.map(m => {
      const w = byWeek.get(m.id) || { total: 0, done: 0, overdue: 0 };
      const mo = byMonth.get(m.id) || { done: 0 };
      const f = facts(m.id);
      const monthPct = pct(mo.done, monthQuota);
      const t = byToday.get(m.id) || { total: 0, done: 0 };
      return {
        id: m.id,
        name: m.display_name,
        today: { done: t.done, total: t.total, pct: pct(t.done, t.total) },
        week: { done: w.done, total: w.total, pct: pct(w.done, w.total), overdue: w.overdue },
        month: { done: mo.done, total: monthQuota, pct: monthPct },
        clients: { done: f.clients, quota: settings.clients_per_month, pct: pct(f.clients, settings.clients_per_month) },
        deals: { done: f.deals, quota: settings.deals_per_month, pct: pct(f.deals, settings.deals_per_month) },
        // Людина без жодної виданої задачі не «відстає» — їй просто ще нічого
        // не поставили. Позначати її червоним означає ховати тих, хто справді
        // не встигає.
        behind: w.total > 0 && monthPct + 15 < expectedPct,
      };
    }),
  };
}

// Прогнати видачу карток і перерахунок прострочень по всіх, а не лише по тому,
// хто щойно відкрив сторінку. Без цього менеджер, який тиждень не заходив, у
// звіті виглядав би бездоганним: позначити його картки простроченими було
// нікому.
async function refreshAll(pool) {
  const { rows } = await pool.query(
    `SELECT id FROM users WHERE active AND role IN ('manager', 'admin')`
  );
  for (const r of rows) {
    await ensureTasks(pool, r.id).catch(err =>
      console.error(`planner: не вдалося оновити дошку ${r.id}:`, err.message));
  }
  return rows.length;
}

// Підсумок конкретного тижня по менеджерах. Потрібен понеділковому звіту:
// о девʼятій ранку поточний тиждень щойно почався і ще порожній, а розповісти
// треба про той, що закінчився.
async function weekSummary(pool, weekKey) {
  const { rows } = await pool.query(
    `SELECT u.id, u.display_name AS name,
            count(t.id)::int AS total,
            count(t.id) FILTER (WHERE t.column_name = 'done')::int AS done
     FROM users u
     JOIN plan_tasks t ON t.user_id = u.id AND t.week_key = $1 AND t.period = 'week' AND NOT t.custom
     WHERE u.active
     GROUP BY u.id, u.display_name
     ORDER BY 4 DESC, u.display_name`,
    [weekKey]
  );
  return rows.map(r => ({ ...r, pct: pct(r.done, r.total) }));
}

module.exports = {
  calendarNow, getSettings, getActions, ensureTasks, markOverdue, promoteToday,
  weekSummary, refreshAll, freeIdeas, takeIdea, returnIdea,
  managerView, overview, crmFacts, spreadOverDays, monthlyQuota, workDayCount, pct,
};
