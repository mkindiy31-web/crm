// Планер менеджера: місячна ціль агенції, розкладена до окремої картки на день.
//
// Клієнтів сюди ніхто не вписує руками — їх бере `events`, та сама таблиця, з
// якої читають «Аналітика» і щотижневий зріз власнику. Угоди бере deals.js зі
// звітів після угоди. Решта — пости, відео, ексклюзиви — CRM бачити не може,
// тому це картки на дошці, які менеджер закриває сам.
//
// Межі тижня й місяця рахує Postgres у Europe/Kyiv, як у weeklyBrief.js:
// date_trunc('week', …) починає тиждень з понеділка, а перехід на зимовий час
// наприкінці жовтня не зсуває межу на годину.
const dealsLib = require('./deals');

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

// ───────────────────────────── налаштування ─────────────────────────────

// Цілі по грошах віддаються числом, а не рядком: NUMERIC драйвер приносить
// рядком, і на фронтенді «5000» > «40000» порівнялося б як текст.
async function getSettings(pool) {
  const { rows } = await pool.query(
    `SELECT deals_per_month, clients_per_month, work_days,
            agency_goal_month::float  AS agency_goal_month,
            manager_goal_month::float AS manager_goal_month
     FROM plan_settings WHERE id = 1`
  );
  return rows[0] || {
    deals_per_month: 2, clients_per_month: 30, work_days: [1, 2, 3, 4, 5],
    agency_goal_month: 0, manager_goal_month: 0,
  };
}

// Ціль заробітку конкретного менеджера: особиста, якщо він її собі поставив,
// інакше спільна з налаштувань плану. Одна функція на обидві сторінки, щоб
// менеджер у себе і власник у зведенні бачили те саме число.
//
// `own` потрібен інтерфейсу: «ваша ціль» і «ціль агенції» — різні речі, і
// плутати їх не можна, бо від цього залежить, хто її може змінити.
function moneyGoalFor(personal, common) {
  const p = personal === null || personal === undefined ? null : Number(personal);
  return p === null ? { goal: common, own: false } : { goal: p, own: true };
}

// Канали банку ідей. Список живе на сервері, бо з нього перевіряється те, що
// приходить із форми: інакше в базу можна було б покласти будь-який рядок, і
// ідея назавжди лишилася б у каналі, якого немає в інтерфейсі.
const IDEA_CHANNELS = [
  { key: 'any',       label: 'Будь-який' },
  { key: 'instagram', label: 'Instagram' },
  { key: 'reels',     label: 'Reels' },
  { key: 'threads',   label: 'Threads' },
  { key: 'tiktok',    label: 'TikTok' },
  { key: 'youtube',   label: 'YouTube' },
];
const IDEA_CHANNEL_KEYS = IDEA_CHANNELS.map(c => c.key);
const cleanChannel = v => (IDEA_CHANNEL_KEYS.includes(String(v)) ? String(v) : 'any');

async function getActions(pool, { includeInactive = false } = {}) {
  const { rows } = await pool.query(
    `SELECT id, title, quota, period, sort_order, active, takes_ideas, idea_channel
     FROM plan_actions
     ${includeInactive ? '' : 'WHERE active'}
     ORDER BY sort_order, id`
  );
  return rows;
}

// ───────────────────────────── розкладка норм ─────────────────────────────

// Норма по робочих днях. Залишок від ділення не губиться і не збивається в
// купу на початку: кожен день бере свою частку наростаючим підсумком, тож
// навантаження рівне по всьому періоду. 7 постів на 5 днів дають 1,2,1,2,1.
//
// Важливо саме для місячних норм: при 20 картках на 21 робочий день
// складання залишку в початок лишало порожнім останній день місяця, і план
// ніби закінчувався достроково. Тепер вільний день випадає всередині.
function spreadOverDays(quota, dayCount) {
  let prev = 0;
  return Array.from({ length: dayCount }, (_, i) => {
    const upto = Math.round((quota * (i + 1)) / dayCount);
    const n = upto - prev;
    prev = upto;
    return n;
  });
}

// ───────────────────────────── генерація дошки ─────────────────────────────

// Видає менеджеру картки до кінця місяця. Викликається при кожному відкритті
// планера — дешевше, ніж окрема автоматизація, і працює, навіть якщо сервер
// проспав понеділок.
//
// Увесь місяць одразу, а не тиждень за тижнем, свідомо: знаменник у підсумку
// місяця — це кількість виданих карток, і тільки так він не може розійтися з
// тим, що лежить на дошці. Поки норму рахувала окрема формула, підсумок
// вимагав відео, картки на яке ніхто не видавав, і закрити його було нічим.
//
// Перевірка йде по кожному тижню окремо, тому виклик безпечно повторювати:
// наявні тижні пропускаються, відсутні добираються. Пара (тиждень, місяць)
// важлива — тиждень, що лежить на межі місяців, добирається двічі, кожною
// своєю половиною.
async function ensureTasks(pool, userId) {
  const cal = await calendarNow(pool);
  const settings = await getSettings(pool);
  const actions = await getActions(pool);
  if (!actions.length) return cal;

  const workDays = settings.work_days;
  const weekly = actions.filter(a => a.period === 'week');
  const monthly = actions.filter(a => a.period === 'month');
  const rows = [];

  if (weekly.length) {
    // Робочі дні від сьогодні до кінця місяця. Назад не заглядаємо: картка,
    // видана на позавчора, народилася б простроченою, хоча менеджер її в очі
    // не бачив.
    const { rows: days } = await pool.query(
      `SELECT d::date AS day,
              to_char(d, 'IYYY-"W"IW') AS week_key,
              to_char(d, 'YYYY-MM')    AS month_key
       FROM generate_series($1::date, $2::date, interval '1 day') d
       WHERE EXTRACT(ISODOW FROM d)::int = ANY($3::int[])
       ORDER BY 1`,
      [cal.today, cal.month_end, workDays]
    );

    // Що вже видано — по кожній дії окремо, а не «чи є взагалі картки на цей
    // тиждень». Інакше дія, додана в шаблон посеред тижня, мовчки чекала б
    // наступного понеділка: власник її створив, а на дошці нічого.
    const { rows: existing } = await pool.query(
      `SELECT DISTINCT action_id, week_key, month_key FROM plan_tasks
       WHERE user_id = $1 AND period = 'week' AND month_key = $2 AND action_id IS NOT NULL`,
      [userId, cal.month_key]
    );
    const done = new Set(existing.map(r => `${r.action_id}|${r.week_key}|${r.month_key}`));

    // Дні по тижнях. В ISO-тижні кожен день тижня трапляється рівно раз, тому
    // повна тижнева норма — це стільки карток, скільки робочих днів у
    // налаштуваннях; усе інше — обрізок тижня.
    const buckets = new Map();
    for (const d of days) {
      const key = `${d.week_key}|${d.month_key}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(d);
    }

    for (const [key, bucket] of buckets) {
      const [weekKey, monthKey] = key.split('|');
      for (const action of weekly) {
        if (done.has(`${action.id}|${weekKey}|${monthKey}`)) continue;
        // Обрізок тижня несе пропорційну частку норми: вимагати пʼять постів
        // за один день, бо планер підключили в пʼятницю, — це не план.
        const quota = bucket.length >= workDays.length
          ? action.quota
          : Math.round((action.quota * bucket.length) / workDays.length);
        if (quota < 1) continue;
        const perDay = spreadOverDays(quota, bucket.length);
        bucket.forEach((d, i) => {
          for (let k = 0; k < perDay[i]; k++) {
            rows.push([userId, action.id, action.title, 'week', weekKey, monthKey, d.day]);
          }
        });
      }
    }
  }

  // Місячна норма теж ріжеться по днях, а не висить одним блоком у кінці
  // місяця. «20 постів за листопад» має перетворитися на одну картку щодня —
  // інакше це не планер, а список боргів, який менеджер побачить 30-го.
  //
  // Відрізняється від тижневої лише вікном: тут воно одне на весь місяць, тож
  // і видається все одним заходом.
  if (monthly.length) {
    // Так само по кожній дії окремо: дія, додана в шаблон 10-го числа, має
    // отримати свою частку норми одразу, а не з першого числа наступного.
    const { rows: have } = await pool.query(
      `SELECT DISTINCT action_id FROM plan_tasks
       WHERE user_id = $1 AND period = 'month' AND month_key = $2 AND action_id IS NOT NULL`,
      [userId, cal.month_key]
    );
    const issued = new Set(have.map(r => r.action_id));
    const fresh = monthly.filter(a => !issued.has(a.id));

    if (fresh.length) {
      const { rows: days } = await pool.query(
        `SELECT d::date AS day, to_char(d, 'IYYY-"W"IW') AS week_key
         FROM generate_series($1::date, $2::date, interval '1 day') d
         WHERE EXTRACT(ISODOW FROM d)::int = ANY($3::int[])
         ORDER BY 1`,
        [cal.today, cal.month_end, workDays]
      );
      // Скільки всього робочих днів у місяці — щоб обрізок місяця отримав
      // пропорційну частку норми, а не всю.
      const { rows: full } = await pool.query(
        `SELECT count(*)::int AS n
         FROM generate_series($1::date, $2::date, interval '1 day') d
         WHERE EXTRACT(ISODOW FROM d)::int = ANY($3::int[])`,
        [cal.month_start, cal.month_end, workDays]
      );

      if (days.length) {
        for (const action of fresh) {
          // Планер, увімкнений 27-го, не має вимагати двадцять постів за два
          // дні, що лишились. Норма ріжеться пропорційно залишку місяця — так
          // само, як тижнева ріжеться на обрізку тижня.
          const quota = days.length >= full[0].n
            ? action.quota
            : Math.round((action.quota * days.length) / full[0].n);
          if (quota < 1) continue;
          const perDay = spreadOverDays(quota, days.length);
          days.forEach((d, i) => {
            for (let k = 0; k < perDay[i]; k++) {
              rows.push([userId, action.id, action.title, 'month', d.week_key, cal.month_key, d.day]);
            }
          });
        }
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
     WHERE user_id = $1 AND column_name = 'week'
       AND plan_date = $2::date AND moved_at IS NULL AND NOT overdue`,
    [userId, cal.today]
  );
}

// Невиконана картка, чий день минув, повертається в «Цей тиждень» з червоною
// позначкою. Вона не зникає і не зараховується мовчки: менеджер мусить сам
// поставити її собі наново.
//
// Періоду тут не розрізняємо. Місячна ціль справді не запізнюється 5-го
// числа, але день, на який картку поставили, уже минув, а робота не зроблена
// — саме це менеджер і має бачити. Інакше борг по місячній нормі тихо росте
// до 30-го, коли робити щось уже пізно.
async function markOverdue(pool, userId, cal) {
  await pool.query(
    `UPDATE plan_tasks
     SET column_name = 'week', overdue = true
     WHERE user_id = $1 AND column_name <> 'done'
       AND plan_date < $2::date AND NOT overdue`,
    [userId, cal.today]
  );
}

// ───────────────────────────── банк ідей ─────────────────────────────

// Вільні теми бачать усі — це спільна черга, а не особистий список.
async function freeIdeas(pool, limit = 100) {
  const { rows } = await pool.query(
    `SELECT i.id, i.text, i.channel, i.source, i.created_at, u.display_name AS author
     FROM content_ideas i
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
// роботи понад план.
//
// Канал має збігтися: тема для Threads не сідає в картку про Reels лише тому,
// що та трапилась першою. 'any' з обох боків означає «підійде будь-що».
//
// Усе в одній транзакції: дві людини можуть натиснути «взяти» одночасно, і
// тема має дістатися рівно одній.
async function takeIdea(pool, userId, ideaId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: got } = await client.query(
      `UPDATE content_ideas SET taken_by = $1, taken_at = now()
       WHERE id = $2 AND taken_by IS NULL AND archived_at IS NULL
       RETURNING id, text, channel`,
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
         AND t.week_key = $2
         AND ($3 = 'any' OR coalesce(a.idea_channel, 'any') IN ('any', $3))
       ORDER BY t.overdue DESC, t.plan_date, t.id
       LIMIT 1`,
      [userId, cal.week_key, got[0].channel || 'any']
    );
    if (!slot.length) {
      await client.query('ROLLBACK');
      const ch = got[0].channel && got[0].channel !== 'any'
        ? (IDEA_CHANNELS.find(c => c.key === got[0].channel) || {}).label
        : null;
      return {
        ok: false,
        error: ch
          ? `Немає вільної картки для ${ch} на цей тиждень`
          : 'Усі картки, що беруть теми, на цей тиждень уже зайняті',
      };
    }

    // Назва картки стає самою темою. Префікс «Відео:» прибрано: банк тепер і
    // про пости, і писати «Відео: пост у Threads» було б неправдою.
    const { rows: task } = await client.query(
      `UPDATE plan_tasks
       SET idea_id = $1, title = $2, moved_at = now()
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
      `UPDATE content_ideas SET taken_by = NULL, taken_at = NULL WHERE id = $1`,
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

// Скільки вільних карток цього тижня готові прийняти тему кожного каналу.
// Картка без свого каналу приймає будь-що, тому рахується в усі лічильники
// одразу — так само, як її бачить запит у takeIdea.
function ideaSlotsByChannel(tasks, actions) {
  const byId = new Map(actions.map(a => [a.id, a]));
  const out = Object.fromEntries(IDEA_CHANNEL_KEYS.map(k => [k, 0]));

  for (const t of tasks) {
    if (t.idea_id !== null || t.custom || t.column_name === 'done') continue;
    const a = byId.get(t.action_id);
    if (!a || !a.takes_ideas) continue;

    const ch = a.idea_channel || 'any';
    out.any += 1;                       // тема «будь-яка» сяде в будь-яку картку
    if (ch === 'any') {
      for (const k of IDEA_CHANNEL_KEYS) if (k !== 'any') out[k] += 1;
    } else {
      out[ch] += 1;
    }
  }
  return out;
}

// ───────────────────────────── факт із CRM ─────────────────────────────

// Клієнти і угоди за період — з тієї самої таблиці, що й аналітика. `events`
// почали писати не з першого дня CRM, тож за старі місяці тут буде нуль; це
// чесніше, ніж домальовувати цифру з іншого джерела.
async function crmFacts(pool, userIds, since, until) {
  const { rows } = await pool.query(
    // Клієнт — це картка, а не подія. Рахуємо перше заведення кожної за всю
    // історію і дивимось, чи припадає воно на потрібний місяць: повторне
    // збереження тієї самої картки не має додавати ще одного клієнта.
    //
    // Угод тут більше немає. Їх дає deals.js зі звітів після угоди: по
    // воронці неможливо відрізнити одну угоду, де менеджер веде обидві
    // сторони, від двох різних. Друге визначення тієї самої цифри рано чи
    // пізно розійшлося б із першим — і вже двічі розходилося.
    `WITH lead_first AS (
       SELECT manager_id, client_id, min(created_at) AS at
       FROM events
       WHERE type = 'lead_created'
         AND manager_id = ANY($1::int[]) AND client_id IS NOT NULL
       GROUP BY manager_id, client_id
     )
     SELECT m.id AS manager_id,
       (SELECT count(*)::int FROM lead_first l
         WHERE l.manager_id = m.id AND l.at >= $2 AND l.at < $3::date + 1) AS clients
     FROM unnest($1::int[]) AS m(id)`,
    [userIds, since, until]
  );
  const byUser = new Map(rows.map(r => [r.manager_id, { clients: r.clients }]));
  return id => byUser.get(id) || { clients: 0 };
}

// ───────────────────────────── прогрес ─────────────────────────────

// Загальний відсоток місяця з пунктів плану. Одна функція на дві сторінки:
// менеджер у себе і власник у «Плані команди» мають бачити те саме число.
// Доки це рахувалося у двох місцях по-різному — по картках в одному, по
// пунктах в іншому, — людина бачила 10% у себе і нуль у зведенні.
//
// Кожен пункт важить однаково, перевиконання не тягне вгору, пункт без норми
// у середнє не входить.
function overallFromLines(lines) {
  const counted = lines.filter(l => l.quota > 0);
  if (!counted.length) return { pct: 0, raw: 0, counted };
  const raw = counted.reduce((s, l) => s + Math.min(1, l.done / l.quota), 0) / counted.length * 100;
  return { pct: Math.round(raw), raw, counted };
}

function pct(done, total) {
  if (!total) return 0;
  return Math.min(100, Math.round((done / total) * 100));
}

// Повна картина одного менеджера: дошка, тиждень, місяць.
async function managerView(pool, userId) {
  const cal = await ensureTasks(pool, userId);
  const settings = await getSettings(pool);
  const actions = await getActions(pool);

  // Особиста ціль заробітку, якщо менеджер її собі поставив.
  const { rows: self } = await pool.query(
    `SELECT money_goal_month::float AS goal FROM users WHERE id = $1`, [userId]
  );
  const moneyGoal = moneyGoalFor(self.length ? self[0].goal : null, settings.manager_goal_month);

  // Дошка — це рівно поточний тиждень. Місячні картки теж розкладені по днях
  // і потрапляють сюди своїм тижнем, тож окремої умови для них більше немає:
  // раніше вона вивалювала на дошку всі двадцять постів місяця одразу.
  const { rows: tasks } = await pool.query(
    `SELECT id, action_id, title, period, plan_date, column_name, overdue, custom, completed_at, idea_id
     FROM plan_tasks
     WHERE user_id = $1 AND week_key = $2
     ORDER BY overdue DESC, plan_date, id`,
    [userId, cal.week_key]
  );

  // Місячний підсумок по кожній дії. Знаменник — кількість виданих карток, а
  // не окремо порахована норма: картки на весь місяць уже лежать на дошці
  // (див. ensureTasks), тож це те саме число, але здобуте з одного джерела.
  // Поки знаменник рахувала формула, вона просила відео, картки на яке ніхто
  // не видавав, і закрити таку вимогу було нічим.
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

  // Темп: скільки карток місяця вже мали бути закриті за датою. Знаменник той
  // самий, що й у шкали, тож риска «мало б бути» і сама шкала міряні одним.
  const { rows: pace } = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE plan_date <= $3::date)::int AS due
     FROM plan_tasks
     WHERE user_id = $1 AND month_key = $2 AND NOT custom`,
    [userId, cal.month_key, cal.today]
  );

  // Який сьогодні робочий день місяця і скільки їх усього. Потрібне, щоб
  // планер говорив датою, а не самим відсотком: «20-й робочий день із 21»
  // пояснює, звідки взялося «мало б бути 95%», краще за будь-яку шкалу.
  const { rows: dayInfo } = await pool.query(
    `SELECT count(*) FILTER (WHERE d <= $3::date)::int AS idx,
            count(*)::int AS total,
            EXTRACT(ISODOW FROM $3::date)::int = ANY($4::int[]) AS is_work_day
     FROM generate_series($1::date, $2::date, interval '1 day') d
     WHERE EXTRACT(ISODOW FROM d)::int = ANY($4::int[])`,
    [cal.month_start, cal.month_end, cal.today, settings.work_days]
  );

  const { rows: upcoming } = await pool.query(
    `SELECT count(*)::int AS n FROM plan_tasks
     WHERE user_id = $1 AND month_key = $2 AND NOT custom
       AND column_name <> 'done' AND plan_date > $3::date`,
    [userId, cal.month_key, cal.week_end]
  );

  // Активні дії перелічуємо завжди, навіть з нулем карток: порожній рядок
  // чесно каже, що на цей місяць норми по ній не припало.
  const monthActions = actions.map(a => {
    const r = byAction.get(a.id) || { issued: 0, done: 0 };
    return {
      id: a.id, title: a.title, period: a.period,
      quota: r.issued, done: r.done, pct: pct(r.done, r.issued),
    };
  });

  // Дії, знятi з плану посеред місяця: норми вже немає, а видані по ній
  // картки й закрита робота лишаються в підсумку.
  for (const r of monthDone) {
    if (r.active) continue;
    monthActions.push({
      id: r.action_id, title: r.title, period: r.period, retired: true,
      quota: r.issued, done: r.done, pct: pct(r.done, r.issued),
    });
  }

  // Дописані задачі видно на дошці, але в норму вони не входять — ні в
  // чисельник, ні в знаменник. Інакше план закривався б вигаданими справами.
  // Місячні картки сюди входять нарівні з тижневими: цього тижня вони так
  // само стоять на дошці й так само мають бути закриті.
  const weekTasks = tasks.filter(t => !t.custom);
  const weekDone = weekTasks.filter(t => t.column_name === 'done').length;

  const facts = await crmFacts(pool, [userId], cal.month_start, cal.month_end);
  const { clients } = facts(userId);

  // Угоди беремо зі звітів, а не з воронки: менеджер може вести обидві
  // сторони однієї квартири, і два потрапляння у фінальну стадію дали б дві
  // угоди замість однієї. Звіт один на угоду — див. deals.js.
  const money = (await dealsLib.monthlyDeals(pool, [userId], cal.month_start, cal.month_end))(userId);
  const pendingList = (await dealsLib.pendingDeals(pool, [userId]))(userId);
  const deals = money.deals;

  const clientsLine = { key: 'clients', kind: 'crm', title: 'Нові клієнти', done: clients, quota: settings.clients_per_month };
  const dealsLine = { key: 'deals', kind: 'crm', title: 'Угоди', done: deals, quota: settings.deals_per_month };

  // Єдина шкала місяця. Кожен рядок плану важить однаково, скільки б одиниць
  // у ньому не стояло: 20 постів і 2 угоди — це два пункти цілі, а не 20 і 2.
  // Якби рахували по одиницях, угоди важили б 2% із 82 і зникли б із картини,
  // хоча саме вони і є метою.
  //
  // Рядок без норми (0) у середнє не йде: вимоги немає, і псувати нею
  // відсоток нечесно. Перевиконання не тягне загальний відсоток угору — 120%
  // по постах не компенсують нуля по угодах.
  const lines = [
    ...monthActions.map(a => ({ key: `action:${a.id}`, kind: 'action', title: a.title, done: a.done, quota: a.quota, retired: a.retired })),
    clientsLine,
    dealsLine,
  ].map(l => ({ ...l, pct: pct(l.done, l.quota), left: Math.max(0, l.quota - l.done) }));

  const { pct: overallPct, counted } = overallFromLines(lines);

  return {
    calendar: cal,
    settings,
    board: {
      ideas: await freeIdeas(pool),
      today: tasks.filter(t => t.column_name === 'today'),
      week: tasks.filter(t => t.column_name === 'week'),
      done: tasks.filter(t => t.column_name === 'done'),
    },
    // Картки цього ж місяця, які належать наступним тижням. Без цього числа
    // порожня дошка в пʼятницю виглядає як поламаний планер, хоча насправді
    // тиждень просто закрито, а решта плану чекає понеділка.
    upcoming: upcoming[0].n,
    // Скільки вільних карток під теми, окремо по кожному каналу. Інтерфейс
    // каже це наперед, а не після того, як менеджер натисне «взяти» й
    // отримає відмову.
    ideaSlots: ideaSlotsByChannel(tasks, actions),
    week: {
      key: cal.week_key,
      done: weekDone,
      total: weekTasks.length,
      pct: pct(weekDone, weekTasks.length),
      overdue: weekTasks.filter(t => t.overdue && t.column_name !== 'done').length,
    },
    month: {
      key: cal.month_key,
      // Сьогоднішня дата очима плану: число, який це робочий день місяця і
      // чи робочий він узагалі. Планер має говорити календарем, а не лише
      // відсотком.
      today: {
        label: cal.today_label,
        iso: cal.today_iso,
        workDayIndex: dayInfo[0].idx,
        workDaysTotal: dayInfo[0].total,
        isWorkDay: dayInfo[0].is_work_day,
      },
      actions: monthActions,
      // Беремо вже порахований рядок зі списку, а не збираємо другий такий
      // самий: у ньому вже є і відсоток, і скільки лишилось.
      clients: lines.find(l => l.key === 'clients'),
      deals: {
        ...lines.find(l => l.key === 'deals'),
        // Картки у фінальній стадії, по яких звіту ще немає. Угода без звіту
        // в план не йде, і менеджер має бачити це прямо, а не гадати, чому
        // цифра не змінилась.
        pending: pendingList.length,
        pendingList,
      },
      // Гроші менеджера — тільки його власні. Чужі заробітки його не
      // стосуються, тому в зведенні команди вони лежать окремо.
      //
      // `goal` — місячна ціль заробітку; окрема шкала, у сотню відсотків
      // плану не входить. Нуль означає, що ціль не поставлена: інтерфейс тоді
      // показує саму суму, бо шкала без знаменника нічого не каже.
      money: {
        volume: money.volume,
        commission: money.commission,
        earned: money.earned,
        shared: money.shared,
        goal: moneyGoal.goal,
        goalOwn: moneyGoal.own,
        pct: pct(money.earned, moneyGoal.goal),
        left: Math.max(0, moneyGoal.goal - money.earned),
      },
      // Усі пункти плану одним списком — для шкали й розбивки під нею.
      lines,
      overall: {
        pct: overallPct,
        linesDone: counted.filter(l => l.done >= l.quota).length,
        linesTotal: counted.length,
        left: counted.reduce((s, l) => s + l.left, 0),
        // Де менеджер мав би бути на сьогодні: яка частка місячних карток уже
        // мала бути закрита за датою. Показується рискою на кільці — без неї
        // «40%» нічого не каже, бо 40% 5-го числа і 40% 28-го це різні речі.
        expectedPct: pct(pace[0].due, pace[0].total),
      },
    },
  };
}

// Зведення для власника. Один запит на всіх менеджерів, а не запит на кожного:
// при двадцяти людях різниця вже помітна на телефоні.
async function overview(pool) {
  const cal = await calendarNow(pool);
  const settings = await getSettings(pool);

  const { rows: managers } = await pool.query(
    `SELECT id, display_name, money_goal_month::float AS money_goal
     FROM users WHERE active AND in_planner ORDER BY display_name`
  );
  // Порожня команда все одно віддає повну форму відповіді: сторінка власника
  // читає `agency` і `expectedPct` без перевірок, і відсутнє поле поклало б її.
  if (!managers.length) {
    return {
      calendar: cal, settings, expectedPct: 0, managers: [],
      agency: { earned: 0, volume: 0, commission: 0, goal: settings.agency_goal_month, pct: 0,
                left: settings.agency_goal_month },
    };
  }

  const ids = managers.map(m => m.id);

  // Сьогоднішній зріз — для вечірнього звіту: що стояло на день і що закрито.
  const { rows: todayRows } = await pool.query(
    `SELECT user_id,
            count(*)::int AS total,
            count(*) FILTER (WHERE column_name = 'done')::int AS done
     FROM plan_tasks
     WHERE user_id = ANY($1::int[]) AND plan_date = $2::date AND NOT custom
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
     WHERE user_id = ANY($1::int[]) AND week_key = $2 AND NOT custom
     GROUP BY user_id`,
    [ids, cal.week_key]
  );
  const byWeek = new Map(weekRows.map(r => [r.user_id, r]));

  // Знаменник місяця — видані картки, точно як у блоці «Місяць» у менеджера.
  // Одне джерело на обидві сторінки: інакше власник і менеджер дивилися б на
  // один план і бачили різні відсотки.
  //
  // Заразом рахуємо, скільки карток мало бути закрито вже сьогодні: саме з
  // цим, а не з сотнею відсотків, порівнюється відставання.
  const { rows: monthRows } = await pool.query(
    `SELECT user_id,
            count(*)::int AS total,
            count(*) FILTER (WHERE column_name = 'done')::int AS done,
            count(*) FILTER (WHERE plan_date <= $3::date)::int AS due
     FROM plan_tasks
     WHERE user_id = ANY($1::int[]) AND month_key = $2 AND NOT custom
     GROUP BY user_id`,
    [ids, cal.month_key, cal.today]
  );
  const byMonth = new Map(monthRows.map(r => [r.user_id, r]));

  // Пункти плану по кожному менеджеру — щоб загальний відсоток у зведенні
  // рахувався тією самою функцією, що й у менеджера на його сторінці.
  const { rows: lineRows } = await pool.query(
    `SELECT t.user_id, t.action_id,
            count(*)::int AS quota,
            count(*) FILTER (WHERE t.column_name = 'done')::int AS done
     FROM plan_tasks t
     WHERE t.user_id = ANY($1::int[]) AND t.month_key = $2 AND NOT t.custom
       AND t.action_id IS NOT NULL
     GROUP BY 1, 2`,
    [ids, cal.month_key]
  );
  const linesByUser = new Map();
  for (const r of lineRows) {
    if (!linesByUser.has(r.user_id)) linesByUser.set(r.user_id, []);
    linesByUser.get(r.user_id).push({ done: r.done, quota: r.quota });
  }

  const facts = await crmFacts(pool, ids, cal.month_start, cal.month_end);
  // Угоди й гроші — зі звітів, тим самим модулем, що й у менеджера.
  const money = await dealsLib.monthlyDeals(pool, ids, cal.month_start, cal.month_end);
  const pending = await dealsLib.pendingDeals(pool, ids);

  // «Відстає» — не просто «менше 100%», бо 100% буває лише в останній день.
  // Орієнтир спільний на всю команду: яка частка місячних карток уже мала
  // бути закрита на сьогодні.
  const totals = monthRows.reduce(
    (s, r) => ({ due: s.due + r.due, total: s.total + r.total }), { due: 0, total: 0 }
  );
  const expectedPct = pct(totals.due, totals.total);

  const rows = managers.map(m => {
    const w = byWeek.get(m.id) || { total: 0, done: 0, overdue: 0 };
    const mo = byMonth.get(m.id) || { total: 0, done: 0, due: 0 };
    const f = facts(m.id);
    const t = byToday.get(m.id) || { total: 0, done: 0 };
    const mn = money(m.id);
    const pend = pending(m.id);
    const goal = moneyGoalFor(m.money_goal, settings.manager_goal_month);

    // Той самий набір пунктів, що й у менеджера на його сторінці: дії з
    // виданими картками плюс клієнти з воронки та угоди зі звітів.
    const overall = overallFromLines([
      ...(linesByUser.get(m.id) || []),
      { done: f.clients, quota: settings.clients_per_month },
      { done: mn.deals, quota: settings.deals_per_month },
    ]);

    return {
      id: m.id,
      name: m.display_name,
      today: { done: t.done, total: t.total, pct: pct(t.done, t.total) },
      week: { done: w.done, total: w.total, pct: pct(w.done, w.total), overdue: w.overdue },
      month: { done: mo.done, total: mo.total, pct: pct(mo.done, mo.total) },
      // Головне число картки — рахується так само, як у менеджера. `raw`
      // потрібен інтерфейсу, щоб не показати «0%» там, де прогрес є, але
      // менший за пів відсотка.
      overall: { pct: overall.pct, raw: overall.raw, lines: overall.counted.length },
      clients: { done: f.clients, quota: settings.clients_per_month, pct: pct(f.clients, settings.clients_per_month) },
      deals: {
        done: mn.deals, quota: settings.deals_per_month,
        pct: pct(mn.deals, settings.deals_per_month),
        pending: pend.length,
      },
      // Суми бачить лише власник — у менеджера свої лежать у його планері.
      // Ціль заробітку одна на всіх, як і решта цілей: агенція ставить план
      // командою. Шкала окрема від сотні відсотків плану.
      money: { volume: mn.volume, commission: mn.commission, earned: mn.earned,
               agency: mn.agency, shared: mn.shared,
               goal: goal.goal, goalOwn: goal.own,
               pct: pct(mn.earned, goal.goal),
               left: Math.max(0, goal.goal - mn.earned) },
      // Людина без жодної виданої задачі не «відстає» — їй просто ще нічого
      // не поставили. Позначати її червоним означає ховати тих, хто справді
      // не встигає.
      behind: w.total > 0 && overall.pct + 15 < expectedPct,
    };
  });

  // Гроші агенції за місяць — сума по тих самих звітах, із якої вже порахована
  // кожна картка. Рахується тут, а не у верстці: інакше шкала агенції й суми
  // на картках менеджерів стали б двома різними відповідями на одне питання.
  const agencyEarned = rows.reduce((s, r) => s + r.money.agency, 0);

  return {
    calendar: cal,
    settings,
    expectedPct,
    agency: {
      earned: agencyEarned,
      volume: rows.reduce((s, r) => s + r.money.volume, 0),
      commission: rows.reduce((s, r) => s + r.money.commission, 0),
      goal: settings.agency_goal_month,
      pct: pct(agencyEarned, settings.agency_goal_month),
      left: Math.max(0, settings.agency_goal_month - agencyEarned),
    },
    managers: rows,
  };
}

// Прогнати видачу карток і перерахунок прострочень по всіх, а не лише по тому,
// хто щойно відкрив сторінку. Без цього менеджер, який тиждень не заходив, у
// звіті виглядав би бездоганним: позначити його картки простроченими було
// нікому.
async function refreshAll(pool) {
  const { rows } = await pool.query(
    `SELECT id FROM users WHERE active AND in_planner`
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
     JOIN plan_tasks t ON t.user_id = u.id AND t.week_key = $1 AND NOT t.custom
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
  managerView, overview, crmFacts, spreadOverDays, pct, moneyGoalFor,
  IDEA_CHANNELS, IDEA_CHANNEL_KEYS, cleanChannel,
};
