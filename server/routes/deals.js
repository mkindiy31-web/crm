const express = require('express');
const { pool } = require('../db');
const deals = require('../deals');

const router = express.Router();

// Список колонок із явним префіксом таблиці: у запиті з JOIN до users
// колонка id є в обох, і без префікса Postgres не знає, яку брати.
const cols = (a = 'deal_reports') => `
  ${a}.id, ${a}.user_id, ${a}.source, ${a}.source_id, ${a}.object_title,
  ${a}.amount::float AS amount,
  to_char(${a}.deal_date, 'YYYY-MM-DD') AS deal_date, ${a}.co_broker,
  ${a}.partner_first, ${a}.partner_last, ${a}.partner_agency,
  ${a}.commission_total::float AS commission_total,
  ${a}.commission_manager::float AS commission_manager,
  ${a}.commission_agency::float AS commission_agency,
  ${a}.same_deal_as, ${a}.created_at`;

// Мої звіти за місяць плюс картки, по яких звіту ще немає. Менеджер бачить
// лише свої цифри — чужі заробітки його не стосуються.
router.get('/mine', async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : null;
  const { rows } = await pool.query(
    `SELECT ${cols()} FROM deal_reports
     WHERE user_id = $1 ${month ? `AND to_char(deal_date, 'YYYY-MM') = $2` : ''}
     ORDER BY deal_date DESC, id DESC`,
    month ? [req.user.id, month] : [req.user.id]
  );
  const pending = (await deals.pendingDeals(pool, [req.user.id]))(req.user.id);
  res.json({ reports: rows, pending });
});

// Звіт по конкретній картці — щоб форма відкривалася вже заповненою, якщо
// менеджер повернувся щось виправити.
router.get('/by-source/:source/:id', async (req, res) => {
  const source = req.params.source === 'owner' ? 'owner' : 'client';
  const { rows } = await pool.query(
    `SELECT ${cols()} FROM deal_reports WHERE user_id = $1 AND source = $2 AND source_id = $3`,
    [req.user.id, source, req.params.id]
  );
  res.json(rows[0] || null);
});

// Збереження. Одна картка — один звіт, тому повторне надсилання оновлює
// наявний рядок, а не плодить другий: менеджер міг помилитися в цифрі й
// відкрити форму ще раз.
router.post('/', async (req, res) => {
  const problem = deals.validate(req.body || {});
  if (problem) return res.status(400).json({ error: problem });

  const r = deals.toRow(req.body || {});
  if (!r.sourceId) return res.status(400).json({ error: 'Звіт не привʼязаний до картки' });

  const { rows } = await pool.query(
    `INSERT INTO deal_reports
       (user_id, source, source_id, object_title, amount, deal_date, co_broker,
        partner_first, partner_last, partner_agency,
        commission_total, commission_manager, commission_agency, same_deal_as)
     VALUES ($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (source, source_id, user_id) DO UPDATE SET
       object_title = EXCLUDED.object_title,
       amount = EXCLUDED.amount,
       deal_date = EXCLUDED.deal_date,
       co_broker = EXCLUDED.co_broker,
       partner_first = EXCLUDED.partner_first,
       partner_last = EXCLUDED.partner_last,
       partner_agency = EXCLUDED.partner_agency,
       commission_total = EXCLUDED.commission_total,
       commission_manager = EXCLUDED.commission_manager,
       commission_agency = EXCLUDED.commission_agency,
       same_deal_as = EXCLUDED.same_deal_as,
       updated_at = now()
     RETURNING ${cols()}`,
    [req.user.id, r.source, r.sourceId, r.objectTitle, r.amount, r.dealDate, r.coBroker,
     r.partnerFirst, r.partnerLast, r.partnerAgency,
     r.commissionTotal, r.commissionManager, r.commissionAgency, r.sameDealAs]
  );
  res.status(201).json(rows[0]);
});

// Видалити звіт. Своїй — завжди, чужий — лише власнику: саме він зводить
// гроші агенції й мусить мати чим прибрати зайве.
//
// Угода повертається в борг, якщо картка далі стоїть у фінальній стадії: тоді
// вимога заповнити звіт зʼявиться знову. Якщо менеджер уже перетягнув клієнта
// назад, не буде ні звіту, ні вимоги — угоди просто не було.
router.delete('/:id', async (req, res) => {
  const admin = req.user.role === 'admin';
  const { rowCount } = await pool.query(
    `DELETE FROM deal_reports WHERE id = $1 ${admin ? '' : 'AND user_id = $2'}`,
    admin ? [req.params.id] : [req.params.id, req.user.id]
  );
  if (!rowCount) return res.status(404).json({ error: 'Звіт не знайдено' });
  res.status(204).end();
});

// ───────────────────────────── власник ─────────────────────────────

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Доступ заборонено' });
  next();
}

// Усі звіти за місяць із іменами менеджерів — список закритих угод на сторінці
// «План команди». Разом із кожним звітом іде `stale`: чи стоїть його картка
// досі в «Угоді». Без цієї позначки звіт по зірваній угоді нічим не
// відрізнявся б від справжнього, а саме його і треба знайти, щоб прибрати.
router.get('/all', requireAdmin, async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '')
    ? req.query.month
    : new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' }).slice(0, 7);

  const { rows } = await pool.query(
    `SELECT ${cols('r')}, u.display_name AS manager,
            ${deals.staleSql(2, 3)} AS stale
     FROM deal_reports r JOIN users u ON u.id = r.user_id
     WHERE to_char(r.deal_date, 'YYYY-MM') = $1
     ORDER BY r.deal_date DESC, r.id DESC`,
    [month, String(deals.DEAL_STAGE_ID), String(deals.OWNER_SOLD_STAGE)]
  );

  // Підсумки місяця рахує сервер, а не верстка: ті самі суми показує шапка
  // «Плану команди», і два місця складання дали б дві різні відповіді.
  const totals = rows.reduce((s, r) => ({
    deals: s.deals + (r.same_deal_as === null ? 1 : 0),
    volume: s.volume + (r.same_deal_as === null ? r.amount : 0),
    commission: s.commission + (r.same_deal_as === null ? r.commission_total : 0),
    manager: s.manager + r.commission_manager,
    agency: s.agency + r.commission_agency,
    stale: s.stale + (r.stale ? 1 : 0),
  }), { deals: 0, volume: 0, commission: 0, manager: 0, agency: 0, stale: 0 });

  res.json({ month, reports: rows, totals });
});

// Правка звіту власником. Іде по id, а не по картці, бо власник редагує чужий
// звіт: upsert по (source, source_id, user_id) із його сесії створив би
// другий звіт на його ім'я, і одна угода порахувалася б двічі.
router.put('/:id', requireAdmin, async (req, res) => {
  const problem = deals.validate(req.body || {});
  if (problem) return res.status(400).json({ error: problem });

  const r = deals.toRow(req.body || {});
  const { rows } = await pool.query(
    `UPDATE deal_reports SET
       object_title = $1, amount = $2, deal_date = $3::date, co_broker = $4,
       partner_first = $5, partner_last = $6, partner_agency = $7,
       commission_total = $8, commission_manager = $9, commission_agency = $10,
       updated_at = now()
     WHERE id = $11
     RETURNING ${cols()}`,
    [r.objectTitle, r.amount, r.dealDate, r.coBroker,
     r.partnerFirst, r.partnerLast, r.partnerAgency,
     r.commissionTotal, r.commissionManager, r.commissionAgency,
     parseInt(req.params.id, 10)]
  );
  if (!rows.length) return res.status(404).json({ error: 'Звіт не знайдено' });
  res.json(rows[0]);
});

module.exports = router;
