// Звіт після угоди: що продали, за скільки і як поділили комісію.
//
// Угоду в плані зараховує саме звіт, а не стадія у воронці. Менеджер може
// вести обидві сторони однієї квартири — власника у своїй воронці й покупця у
// своїй, — і тоді одна реальна угода дала б два потрапляння у фінальну
// стадію. Звіт один на угоду, тож і рахунок чесний.
//
// Валюта одна, долар. Вибір валюти означав би питання «за яким курсом
// зводити» в кожному підсумку, а відповіді на нього в агенції немає.
const { DEAL_STAGE_ID } = require('./stages');

// Фінальні стадії обох воронок. Клієнтська береться зі stages.js, щоб не
// розійтися з рештою коду; у власників воронка живе у фронтенді, тож номер
// стадії «Продано» названий тут явно.
//
// «Продав без нас» (стадія 6) сюди свідомо не входить: обʼєкт пішов не через
// агенцію, комісії не було, звітувати нема про що.
const OWNER_SOLD_STAGE = 5;

// ───────────────────────────── підрахунок ─────────────────────────────

// Закриті угоди за період: скільки і на які суми. Звіт, позначений як друга
// сторона тієї самої квартири, у кількість не йде — його цифри вже враховані
// в першому.
async function monthlyDeals(pool, userIds, since, until) {
  const { rows } = await pool.query(
    `SELECT user_id,
            count(*) FILTER (WHERE same_deal_as IS NULL)::int AS deals,
            coalesce(sum(amount)             FILTER (WHERE same_deal_as IS NULL), 0)::float AS volume,
            coalesce(sum(commission_total)   FILTER (WHERE same_deal_as IS NULL), 0)::float AS commission,
            coalesce(sum(commission_manager), 0)::float                                     AS earned,
            coalesce(sum(commission_agency),  0)::float                                     AS agency,
            count(*) FILTER (WHERE co_broker AND same_deal_as IS NULL)::int                 AS shared
     FROM deal_reports
     WHERE user_id = ANY($1::int[]) AND deal_date >= $2 AND deal_date <= $3
     GROUP BY user_id`,
    [userIds, since, until]
  );
  const byUser = new Map(rows.map(r => [r.user_id, r]));
  return id => byUser.get(id) || { deals: 0, volume: 0, commission: 0, earned: 0, agency: 0, shared: 0 };
}

// Картки, що стоять у фінальній стадії, але звіту по них немає. Дивимось на
// поточний стан воронок, а не на історію подій: стан завжди актуальний, а
// подія могла не записатись або записатись двічі.
//
// Період тут не фільтруємо навмисно — борг за минулий місяць не зникає з
// настанням нового, інакше про нього просто забудуть.
async function pendingDeals(pool, userIds) {
  const { rows } = await pool.query(
    `SELECT src.user_id, src.source, src.source_id, src.title
     FROM (
       SELECT c.manager_id AS user_id, 'client' AS source, c.id AS source_id,
              coalesce(nullif(c.data->>'name', ''), 'Без імені') AS title
       FROM clients c
       WHERE c.archived_at IS NULL AND c.data->>'stage' = $2
       UNION ALL
       SELECT o.manager_id, 'owner', o.id,
              coalesce(nullif(o.data->>'address', ''), nullif(o.data->>'name', ''), 'Без адреси')
       FROM owners o
       WHERE o.data->>'stage' = $3
     ) src
     LEFT JOIN deal_reports r
       ON r.user_id = src.user_id AND r.source = src.source AND r.source_id = src.source_id
     -- Угоди, закриті до запуску звітності, звіту не вимагають: вимагати його
     -- заднім числом означало б завалити менеджерів боргом за минулі місяці.
     LEFT JOIN deal_report_skip s
       ON s.user_id = src.user_id AND s.source = src.source AND s.source_id = src.source_id
     WHERE src.user_id = ANY($1::int[]) AND r.id IS NULL AND s.source_id IS NULL
     ORDER BY src.title`,
    [userIds, String(DEAL_STAGE_ID), String(OWNER_SOLD_STAGE)]
  );

  const byUser = new Map();
  for (const r of rows) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push({ source: r.source, sourceId: r.source_id, title: r.title });
  }
  return id => byUser.get(id) || [];
}

// Чи стоїть картка звіту досі у фінальній стадії. Менеджер міг оформити звіт, а
// потім перетягнути клієнта назад — угода зірвалася, а гроші в плані лишились.
// Автоматично звіт не стирається: сума могла бути справжньою, а стадію змінили
// помилково, і тихо зникла комісія гірша за видну розбіжність. Тому це
// позначка для власника в списку закритих угод, а не дія.
const STALE_SQL = `
  NOT EXISTS (
    SELECT 1 FROM clients c
    WHERE r.source = 'client' AND c.id = r.source_id AND c.manager_id = r.user_id
      AND c.archived_at IS NULL AND c.data->>'stage' = $DEAL
    UNION ALL
    SELECT 1 FROM owners o
    WHERE r.source = 'owner' AND o.id = r.source_id AND o.manager_id = r.user_id
      AND o.data->>'stage' = $SOLD
  )`;

// Той самий вираз із підставленими номерами параметрів: номер залежить від
// запиту, у який його вставляють, тож підставляє його виклик.
const staleSql = (dealParam, soldParam) =>
  STALE_SQL.replace('$DEAL', `$${dealParam}`).replace('$SOLD', `$${soldParam}`);

// ───────────────────────────── перевірка форми ─────────────────────────────

const num = v => {
  const n = Number(String(v ?? '').replace(',', '.').trim());
  return Number.isFinite(n) ? n : NaN;
};

// Що саме не так із заповненою формою. Повертає перше зрозуміле зауваження
// або null. Перевіряє тут, а не в роуті, щоб ті самі правила працювали і в
// тестах, і якщо звіт колись почнуть приймати з бота.
function validate(body) {
  const title = String(body.objectTitle || '').trim();
  if (!title) return 'Вкажіть обʼєкт';

  const amount = num(body.amount);
  if (!(amount > 0)) return 'Сума продажу має бути більшою за нуль';

  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.dealDate || ''))) return 'Вкажіть дату угоди';

  const total = num(body.commissionTotal);
  const manager = num(body.commissionManager);
  const agency = num(body.commissionAgency);
  if (![total, manager, agency].every(n => Number.isFinite(n) && n >= 0)) {
    return 'Комісії мають бути числами і не меншими за нуль';
  }

  // Копійчана похибка нікому не цікава, а ось розбіжність у долар — це вже
  // помилка в цифрах, і зберігати її не можна.
  if (Math.abs(manager + agency - total) > 0.01) {
    return `Комісія менеджера (${manager}) і агентства (${agency}) разом мають дорівнювати загальній (${total})`;
  }

  if (body.coBroker) {
    const first = String(body.partnerFirst || '').trim();
    const agencyName = String(body.partnerAgency || '').trim();
    if (!first || !agencyName) return 'Для співпраці вкажіть щонайменше імʼя партнера й агентство';
  }

  return null;
}

// Приводить тіло форми до рядка таблиці. Поля партнера зберігаються лише для
// справжньої співпраці: інакше знятий прапорець лишав би по собі імʼя, яке
// потім спливало б у звітах.
function toRow(body) {
  const co = !!body.coBroker;
  return {
    source: body.source === 'owner' ? 'owner' : 'client',
    sourceId: String(body.sourceId || '').trim(),
    objectTitle: String(body.objectTitle || '').trim().slice(0, 300),
    amount: num(body.amount),
    dealDate: String(body.dealDate),
    coBroker: co,
    partnerFirst: co ? String(body.partnerFirst || '').trim().slice(0, 100) || null : null,
    partnerLast: co ? String(body.partnerLast || '').trim().slice(0, 100) || null : null,
    partnerAgency: co ? String(body.partnerAgency || '').trim().slice(0, 150) || null : null,
    commissionTotal: num(body.commissionTotal),
    commissionManager: num(body.commissionManager),
    commissionAgency: num(body.commissionAgency),
    sameDealAs: parseInt(body.sameDealAs, 10) || null,
  };
}

module.exports = {
  OWNER_SOLD_STAGE, DEAL_STAGE_ID, monthlyDeals, pendingDeals, staleSql, validate, toRow,
};
