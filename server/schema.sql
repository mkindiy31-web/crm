CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'manager')),
  display_name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS tg_settings JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
-- Номер картки менеджера на сайті: посилання «Скопіювати з моїми даними» несе ?agent=<номер>.
ALTER TABLE users ADD COLUMN IF NOT EXISTS site_agent_id INTEGER;

CREATE TABLE IF NOT EXISTS clients (
  id TEXT NOT NULL,
  manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data JSONB NOT NULL,
  phone_norm TEXT,
  phone2_norm TEXT,
  archived_at TIMESTAMPTZ,
  archive_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, manager_id)
);
CREATE INDEX IF NOT EXISTS idx_clients_manager ON clients(manager_id);
CREATE INDEX IF NOT EXISTS idx_clients_phone_norm ON clients(phone_norm);
CREATE INDEX IF NOT EXISTS idx_clients_phone2_norm ON clients(phone2_norm);

CREATE TABLE IF NOT EXISTS owners (
  id TEXT NOT NULL,
  manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data JSONB NOT NULL,
  phone_norm TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, manager_id)
);
CREATE INDEX IF NOT EXISTS idx_owners_manager ON owners(manager_id);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  related_client_id TEXT,
  acked BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unacked ON notifications(user_id, acked);

CREATE TABLE IF NOT EXISTS notified_tasks (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  notified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, task_id)
);

-- Shared property listings catalog — unlike clients/owners this is NOT scoped to
-- manager_id in queries: every manager and admin sees and can manage the same
-- pool of listings, like a real agency's shared inventory.
CREATE TABLE IF NOT EXISTS catalog_items (
  id TEXT PRIMARY KEY,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  data JSONB NOT NULL,
  price_num NUMERIC,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_catalog_price ON catalog_items(price_num);
CREATE INDEX IF NOT EXISTS idx_catalog_archived ON catalog_items(archived_at);
-- Коли колеги отримали звістку про новий обʼєкт (objectNews.js); окремою колонкою,
-- бо збереження з форми срм переписує data цілком.
ALTER TABLE catalog_items ADD COLUMN IF NOT EXISTS announced_at TIMESTAMPTZ;
-- Надіслані звістки: чат, номер і ціна, з якою пішли. Ціну міняли, тоді бот міняє
-- підпис у кожного колеги (Назар 12.12.2026: «Хай бот зберігає звістки і виправляє ціну в них»).
CREATE TABLE IF NOT EXISTS object_news_messages (
  id SERIAL PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES catalog_items(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  message_id BIGINT NOT NULL,
  kind TEXT NOT NULL,
  price_key TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  edited_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_news_msg_item ON object_news_messages(item_id);
CREATE INDEX IF NOT EXISTS idx_news_msg_chat ON object_news_messages(chat_id, message_id);

-- Personal to-do list per manager/admin — not tied to a client, for things
-- like "renew license", "call landlord about parking" etc. Separate from the
-- client `tasks` array in clients.data, which is always client-scoped.
CREATE TABLE IF NOT EXISTS personal_tasks (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  due_date TEXT,
  due_time TEXT,
  done BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_personal_tasks_user ON personal_tasks(user_id, done);

-- Funnel activity log for the real-time stats dashboard. Derived by diffing
-- old vs new client data on every save (see clientOps.js), so it captures
-- events from every save path (manual edits, drag-drop, AI-intake) for free.
-- Starts accumulating from deployment — not backfilled from existing history.
CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY,
  manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL, -- 'lead_created' | 'stage_change' | 'task_completed'
  client_id TEXT,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_events_manager_created ON events(manager_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);

-- A client recognized by AI screenshot analysis in Telegram, held here until
-- the manager answers the two mandatory follow-up questions (lead source via
-- button, then budget + what they're looking for as free text) — only then
-- does it become a real row in `clients`. `step` tracks which question is
-- outstanding; `prompted_at`/`last_reminded_at` drive the hourly nag if the
-- manager leaves it unanswered.
CREATE TABLE IF NOT EXISTS pending_intakes (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_data JSONB NOT NULL,
  step TEXT NOT NULL DEFAULT 'source', -- 'source' | 'details'
  prompted_at TIMESTAMPTZ,
  last_reminded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pending_intakes_user ON pending_intakes(user_id, created_at);

-- Every call that writes carries an event id from the caller. The primary key
-- makes a repeat harmless: the second insert conflicts, the route answers 200
-- and writes nothing, so a retry after a timeout cannot create a second listing.
CREATE TABLE IF NOT EXISTS integration_events (
  event_id TEXT PRIMARY KEY,
  source TEXT NOT NULL, -- 'site' | 'bot' | portal slug
  kind TEXT NOT NULL,   -- 'catalog_upsert' | 'lead' | ...
  result JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_integration_events_created ON integration_events(created_at);

-- A listing the manager is entering through the bot, step by step, held here
-- until it is published or dropped. Separate from pending_intakes (clients):
-- different fields, and a different life — an intake nags hourly, a listing
-- draft waits as long as it takes. `step` is the state the dialog is in,
-- `edit_field` the single field being redone from the confirm screen.
CREATE TABLE IF NOT EXISTS pending_objects (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_data JSONB NOT NULL,
  step TEXT NOT NULL DEFAULT 'photos',
  edit_field TEXT,
  prompted_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pending_objects_user ON pending_objects(user_id, created_at);

-- Changes waiting to reach the site: a price edit, a listing taken off the
-- market, a listing the bot just published. The site is a shared host behind
-- Cloudflare and is not always there, and losing a price change costs more
-- than a few minutes of delay. Only the newest change per listing is kept
-- pending: an older price on its way is not worth sending.
CREATE TABLE IF NOT EXISTS site_queue (
  id SERIAL PRIMARY KEY,
  crm_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  tries SMALLINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'sent' | 'failed'
  last_error TEXT,
  next_try_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_site_queue_due ON site_queue(status, next_try_at);
CREATE INDEX IF NOT EXISTS idx_site_queue_crm ON site_queue(crm_id);

-- A request from the site's form, before anyone takes it. It stays here,
-- belonging to nobody, until a manager taps "Беру собі" in the bot: only then
-- does a row appear in `clients`, owned by that manager. A card per manager
-- would be seven cards for one request.
CREATE TABLE IF NOT EXISTS site_leads (
  id TEXT PRIMARY KEY,
  data JSONB NOT NULL,
  phone_norm TEXT,
  taken_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  taken_at TIMESTAMPTZ,
  client_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_site_leads_open ON site_leads(taken_by, created_at);
CREATE INDEX IF NOT EXISTS idx_site_leads_phone ON site_leads(phone_norm);

-- What the bot is waiting for from this manager right now: a new price, a note,
-- a call time. One row per manager, because one person answers one question at
-- a time. Separate from pending_objects, which holds a whole listing being
-- entered step by step.
CREATE TABLE IF NOT EXISTS pult_state (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  waiting TEXT,   -- 'price' | 'note' | 'call'
  target TEXT,    -- catalog_items.id or clients.id
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every job that runs on a timer has a row here once somebody touches its
-- switch. No row means enabled with the defaults from automations.js, so the
-- registry could be added without silently stopping reminders that already ran.
CREATE TABLE IF NOT EXISTS automations (
  key TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT true,
  params JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- Run log. Only runs that sent something, skipped something or failed land
-- here: seven automations tick every minute, and a row per tick would bury
-- the one line somebody is looking for.
CREATE TABLE IF NOT EXISTS automation_runs (
  id SERIAL PRIMARY KEY,
  key TEXT NOT NULL,
  ran_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  detail JSONB
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_key ON automation_runs(key, ran_at DESC);

-- "This exact thing was already sent." The primary key is the guard, so two
-- parallel workers cannot both decide to send: the second insert returns
-- nothing. Listing nudges put the listing's updated_at into the key, which is
-- what re-arms them after the listing finally moves.
CREATE TABLE IF NOT EXISTS automation_sent (
  key TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (key, dedup_key)
);

-- Спроби входу. Лічильник живе в базі, а не в памʼяті процесу: перезапуск
-- контейнера не має бути способом обнулити підбір пароля. Вікно сповзаюче,
-- тому блок спливає сам і власник не лишається замкненим.
CREATE TABLE IF NOT EXISTS login_attempts (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  ip TEXT NOT NULL,
  ok BOOLEAN NOT NULL DEFAULT false,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_user ON login_attempts(username, at DESC);
CREATE INDEX IF NOT EXISTS idx_login_attempts_ip ON login_attempts(ip, at DESC);

-- An EXISTING client missing its "source" field, queued for the same
-- button-based fix-it flow as new-client intake (see pending_intakes above)
-- — triggered by the admin's "Нагадати заповнити" action instead of being
-- created automatically. One row per client; deleted once the manager taps
-- a source button.
CREATE TABLE IF NOT EXISTS pending_source_fixes (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  prompted_at TIMESTAMPTZ,
  last_reminded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pending_source_fixes_user ON pending_source_fixes(user_id, created_at);

-- ───────────────────────── Планер менеджера ─────────────────────────
--
-- Місячна ціль агенції та дії, якими її добирають. Факт по клієнтах і
-- угодах сюди не пишеться: його рахують з `events`, як це вже роблять
-- аналітика і weeklyBrief.js — друга копія цифри розійшлася б з першою.

-- Ціль, однакова для всіх менеджерів. Рядок завжди один (id = 1), бо
-- агенція ставить план командою, а не кожному окремо; коли знадобиться
-- особиста ціль, сюди додасться user_id і рядок на менеджера.
CREATE TABLE IF NOT EXISTS plan_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  deals_per_month INTEGER NOT NULL DEFAULT 2,
  clients_per_month INTEGER NOT NULL DEFAULT 30,
  -- Робочі дні тижня в нотації ISO: 1 = понеділок … 7 = неділя. Саме по цих
  -- днях розкладається тижнева норма.
  work_days INTEGER[] NOT NULL DEFAULT '{1,2,3,4,5}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO plan_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Місячні цілі по грошах: комісія агенції і комісія одного менеджера, у
-- доларах. Нуль означає «цілі немає»: сума просто показується без шкали, і
-- планер працює далі, поки власник не вирішив цифру.
--
-- Гроші свідомо не входять у сотню відсотків плану. Сто відсотків — це
-- виконані норми й угоди, і домішувати туди суму означало б, що одна дорога
-- угода закриває місяць, у якому не зроблено нічого іншого.
ALTER TABLE plan_settings ADD COLUMN IF NOT EXISTS agency_goal_month  NUMERIC(14, 2) NOT NULL DEFAULT 0;
ALTER TABLE plan_settings ADD COLUMN IF NOT EXISTS manager_goal_month NUMERIC(14, 2) NOT NULL DEFAULT 0;

-- Шаблон плану: що саме менеджер робить і скільки разів. Власник редагує
-- його в інтерфейсі. `period` каже, за який строк діє норма, і цим же
-- визначає, як задача потрапляє на дошку: тижнева ріжеться по робочих днях,
-- місячна висить до кінця місяця.
CREATE TABLE IF NOT EXISTS plan_actions (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  quota INTEGER NOT NULL CHECK (quota > 0),
  period TEXT NOT NULL CHECK (period IN ('week', 'month')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_plan_actions_active ON plan_actions(active, sort_order);
-- Чи бере ця дія ідеї з банку. Стоїть на діях про відео: взята ідея сідає в
-- уже видану картку такої дії, а не створює ще одну — банк ідей має давати
-- тему для зйомки, а не збільшувати план.
ALTER TABLE plan_actions ADD COLUMN IF NOT EXISTS takes_ideas BOOLEAN NOT NULL DEFAULT false;

-- Стартовий шаблон, щоб планер не відкривався порожнім. Умова дивиться на всю
-- таблицю, а не на конкретний рядок: щойно власник щось відредагував або
-- видалив, сюди більше нічого не доливається.
INSERT INTO plan_actions (title, quota, period, sort_order, takes_ideas)
SELECT * FROM (VALUES
  ('Пости в Threads',              5, 'week',  1, false),
  ('Нові відео в Instagram',       2, 'week',  2, true),
  ('Нові відео в TikTok',          2, 'week',  3, true),
  ('Дзвінки по холодній базі',    10, 'week',  4, false),
  ('Ексклюзивні обʼєкти',          2, 'month', 5, false)
) AS v(title, quota, period, sort_order, takes_ideas)
WHERE NOT EXISTS (SELECT 1 FROM plan_actions);

-- Кого показувати в «Плані команди» і в звітах. Власник, бухгалтер чи людина,
-- яка не веде контент, у зведенні лише додають порожніх рядків.
--
-- DO-блок, а не простий ALTER з UPDATE: вимкнути адмінів треба рівно один раз,
-- при появі колонки. Інакше кожен перезапуск сервера знову ховав би адміна,
-- якого власник свідомо повернув у зведення.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'users' AND column_name = 'in_planner'
  ) THEN
    ALTER TABLE users ADD COLUMN in_planner BOOLEAN NOT NULL DEFAULT true;
    UPDATE users SET in_planner = false WHERE role = 'admin';
  END IF;
END $$;

-- Особиста ціль заробітку на місяць, у доларах. Ставить її сам менеджер.
--
-- NULL означає «особистої немає, діє спільна з plan_settings» — саме тому
-- NULL, а не нуль: нуль був би окремою відповіддю «не хочу шкали», і тоді
-- менеджер міг би зняти ціль, яку поставила агенція. Порожнє поле у формі
-- повертає рядок до NULL, тобто до спільної цілі.
ALTER TABLE users ADD COLUMN IF NOT EXISTS money_goal_month NUMERIC(14, 2);

-- ── Звіт після угоди ──
--
-- Угоду в плані зараховує саме цей звіт, а не стадія у воронці. Причина:
-- менеджер може вести обидві сторони однієї квартири — власника у своїй
-- воронці й покупця у своїй, — і тоді одна реальна угода дала б два
-- потрапляння у фінальну стадію. Звіт один на угоду, тож рахунок чесний.
--
-- Валюта одна, долар: вибір валюти додав би поле у форму й питання «а за
-- яким курсом зводити» в кожен підсумок.
CREATE TABLE IF NOT EXISTS deal_reports (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,

  -- Звідки прийшла угода: з воронки покупців чи з воронки власників. Разом із
  -- source_id дає звʼязок із карткою, щоб звіт не загубився від неї окремо.
  source TEXT NOT NULL CHECK (source IN ('client', 'owner')),
  source_id TEXT NOT NULL,

  object_title TEXT NOT NULL,
  amount NUMERIC(14, 2) NOT NULL CHECK (amount >= 0),
  deal_date DATE NOT NULL,

  -- Співпраця. Партнер зазвичай із чужого агентства, тому вільний текст, а не
  -- посилання на користувача.
  co_broker BOOLEAN NOT NULL DEFAULT false,
  partner_first TEXT,
  partner_last TEXT,
  partner_agency TEXT,

  commission_total NUMERIC(14, 2) NOT NULL CHECK (commission_total >= 0),
  commission_manager NUMERIC(14, 2) NOT NULL CHECK (commission_manager >= 0),
  commission_agency NUMERIC(14, 2) NOT NULL CHECK (commission_agency >= 0),

  -- Друга сторона тієї самої квартири. Такий звіт зберігає свої цифри, але в
  -- кількість угод не йде — інакше одна угода порахувалася б двічі.
  same_deal_as INTEGER REFERENCES deal_reports(id) ON DELETE SET NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Одна картка — один звіт. Друга спроба заповнити ту саму угоду має
-- відкривати наявний звіт, а не створювати ще один.
CREATE UNIQUE INDEX IF NOT EXISTS idx_deal_reports_source ON deal_reports(source, source_id, user_id);
CREATE INDEX IF NOT EXISTS idx_deal_reports_user_date ON deal_reports(user_id, deal_date);

-- Угоди, закриті до запуску звітності. Вимагати звіт заднім числом по всьому,
-- що колись потрапило у фінальну стадію, означало б завалити менеджерів
-- боргом за минулі місяці — а частину тих угод уже й не згадають.
--
-- Знімок, а не дата: у воронці власників подій немає взагалі, тож коли саме
-- обʼєкт продали, система не знає. Зате вона точно знає, що стоїть у
-- фінальній стадії на момент запуску — це й запамʼятовуємо.
--
-- DO-блок виконується рівно один раз, при появі таблиці. Угода, закрита вже
-- після цього, сюди не потрапить і звіту вимагатиме.
CREATE TABLE IF NOT EXISTS deal_report_skip (
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, source_id, user_id)
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM deal_report_skip) THEN
    INSERT INTO deal_report_skip (source, source_id, user_id)
    SELECT 'client', c.id, c.manager_id FROM clients c
    WHERE c.archived_at IS NULL AND c.data->>'stage' = '6'
    UNION ALL
    SELECT 'owner', o.id, o.manager_id FROM owners o
    WHERE o.data->>'stage' = '5'
    ON CONFLICT DO NOTHING;
  END IF;
END $$;

-- ── Банк ідей ──
--
-- Спільний на всю агенцію: власник (або скрипт, що розбирає аналітику) кидає
-- сюди теми, менеджери розбирають. Взята ідея зникає зі списку в усіх, щоб
-- двоє не зробили одне й те саме.
--
-- Починався як банк тільки для відео, тому й стара назва таблиці. Тепер
-- тримає теми для будь-якого каналу — Reels, Threads, пости в Instagram, —
-- і перейменований під те, чим є.
ALTER TABLE IF EXISTS video_ideas RENAME TO content_ideas;
ALTER INDEX IF EXISTS idx_video_ideas_free RENAME TO idx_content_ideas_free;

-- Жодних персональних даних: тільки текст теми, канал і хто її взяв.
CREATE TABLE IF NOT EXISTS content_ideas (
  id SERIAL PRIMARY KEY,
  text TEXT NOT NULL,
  -- Для якого каналу тема. 'any' означає «підійде будь-куди» — так само
  -- працює і дія, яка не вибрала собі каналу.
  channel TEXT NOT NULL DEFAULT 'any',
  -- Звідки тема: 'manual' — руками в інтерфейсі, інше значення лишає слід
  -- того, який саме розбір аналітики її підказав.
  source TEXT NOT NULL DEFAULT 'manual',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  taken_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  taken_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE content_ideas ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'any';
CREATE INDEX IF NOT EXISTS idx_content_ideas_free ON content_ideas(archived_at, taken_by, created_at);

-- Канал, теми якого бере ця дія. Порожнє — бере будь-які. Разом із
-- takes_ideas відповідає на питання «куди сяде ця тема»: ідея для Threads не
-- має потрапити в картку про Reels тільки тому, що та трапилась першою.
ALTER TABLE plan_actions ADD COLUMN IF NOT EXISTS idea_channel TEXT;

-- Одна картка на дошці. `plan_date` — день, на який її поставив генератор;
-- `column_name` — де вона лежить зараз, бо менеджер пересуває картки сам.
-- `action_id` порожній у задач, які менеджер дописав від себе: вони видно на
-- дошці, але в норму не зараховуються.
CREATE TABLE IF NOT EXISTS plan_tasks (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action_id INTEGER REFERENCES plan_actions(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  -- Копія періоду дії на момент створення задачі. Саме копія, а не JOIN:
  -- норму можна перевести з тижневої на місячну, і тоді вже видані картки
  -- мусять лишитися в тому тижні, в якому їх видали.
  period TEXT NOT NULL DEFAULT 'week' CHECK (period IN ('week', 'month')),
  -- ISO-тиждень, до якого належить задача ('2026-W48'), і місяць ('2026-11').
  -- Зберігаються готовими рядками, щоб прогрес рахувався одним GROUP BY і не
  -- залежав від того, як кожен запит порахує межі тижня.
  week_key TEXT NOT NULL,
  month_key TEXT NOT NULL,
  plan_date DATE NOT NULL,
  column_name TEXT NOT NULL DEFAULT 'week' CHECK (column_name IN ('today', 'week', 'done')),
  -- Ставиться, коли задача не виконана до кінця свого дня. Картка повертається
  -- в «Цей тиждень» з позначкою, а не зникає: менеджер має поставити її собі
  -- наново протягом тижня.
  overdue BOOLEAN NOT NULL DEFAULT false,
  custom BOOLEAN NOT NULL DEFAULT false,
  -- Проставляється, щойно менеджер сам пересунув картку. Поки порожнє,
  -- картку можна автоматично піднімати в «Сьогодні» у її день; після —
  -- вона лишається там, куди її поклали, і автоматика її не чіпає.
  moved_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_plan_tasks_user_week ON plan_tasks(user_id, week_key);
CREATE INDEX IF NOT EXISTS idx_plan_tasks_user_month ON plan_tasks(user_id, month_key);
CREATE INDEX IF NOT EXISTS idx_plan_tasks_board ON plan_tasks(user_id, column_name, plan_date);

-- Ідея, яка сидить у цій картці. Коли картку повертають у банк, звʼязок
-- рветься і тема знову стає вільною для всіх.
--
-- Стоїть саме тут, після CREATE TABLE plan_tasks, а не поруч із банком ідей
-- вище: на чистій базі схема виконується згори вниз, і ALTER над таблицею,
-- якої ще немає, валить весь запуск.
ALTER TABLE plan_tasks ADD COLUMN IF NOT EXISTS idea_id INTEGER REFERENCES content_ideas(id) ON DELETE SET NULL;
