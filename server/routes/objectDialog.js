// The bot side of entering a listing: prompts, buttons and the draft row.
//
// All transitions live in ../objectIntake.js, which knows nothing about
// Telegram; this file only turns them into messages and back. Wording and the
// "КРОК n З 5" counter follow the screens the owner approved on 2026-10-31
// (_plan/design/_build/clean-bot-04-dodaty.html, clean-bot-05-*.html).

const { pool } = require('../db');
const oi = require('../objectIntake');
const { sendTelegramMessage, sendTelegramKeyboard, answerCallbackQuery } = require('../telegram');
const { roomsLabel } = require('../cardFormat');

// Counts come from the site's taxonomies (FIELDS.md, measured 2026-11-01).
// They are shown on the buttons so the manager sees where listings actually
// live. Until the site pushes them, they stay here as the known numbers.
const CHOICES = {
  type: [
    { label: 'Квартира', n: 34 },
    { label: 'Будинок', n: 10, siteLabel: 'Будинки' },
    { label: 'Земля', n: 2 },
    { label: 'Комерція', n: 1 },
  ],
  purpose: [
    { label: 'Продаж', n: 47 },
    { label: 'Оренда', n: 0 },
  ],
  district: [
    { label: 'Центр', n: 15 },
    { label: 'Озеро', n: 9 },
    { label: 'Бам', n: 8 },
    { label: 'За містом', n: 6 },
    { label: 'Пасічна', n: 5 },
    { label: 'Каскад', n: 4 },
    { label: 'Угорники', n: 0 },
    { label: 'Брати', n: 0 },
  ],
  condition: [
    { label: 'З ремонтом', n: 23 },
    { label: 'Без ремонту', n: 11 },
    { label: 'Будується', n: 9 },
    { label: 'Частковий', value: 'Частковий ремонт', n: 2 }, // термін сайту зветься повністю
  ],
};

// Only the first six districts are shown; the rest open behind "Інший район",
// as on the approved screen.
const DISTRICTS_SHOWN = 6;

const NO_BUYERS = '🤔 Не вдалося розпізнати покупців на скріншотах. Спробуйте надіслати чіткіші фото переписки.';

// The counter covers the seven answered steps, not photos and not the owner
// (kroky-obyekta-bot.html, затверджено 30.11.2026).
const COUNTED = ['title', 'type', 'purpose', 'district', 'condition', 'specs', 'description'];

const QUESTION = {
  photos: 'Кинь головне фото обʼєкта, воно стоїть першим на сайті\n<i>одне фото, решту попрошу наступним</i>',
  morePhotos: 'Головне є. Тепер решту фото, скільки є',
  title: 'Як назвати обʼєкт на сайті?\n<i>наприклад: Двокімнатна з ремонтом біля парку</i>',
  type: 'Що це за обʼєкт?',
  purpose: 'Продаж чи оренда?',
  district: 'Район?',
  condition: 'Стан?',
  specs: 'Тепер одним рядком: ціна, площа, кімнати, поверх\n<i>наприклад: 55 тисяч, 62 метри, 2 кімнати, 4 з 9</i>',
  description: 'Опис для сайту: що в квартирі, що поруч, чим хороша\n<i>ціну, площу і поверх писати не треба, вони вже є на сайті окремо</i>',
  owner: 'Чий це обʼєкт? Імʼя і номер продавця одним рядком.\n<i>номер назовні не йде, він лише в срм</i>',
};

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Текст менеджера йде в повідомлення з parse_mode HTML: знаки < > & екрануються.
function esc(t) {
  return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function shorten(t, n) {
  const one = String(t).replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1).trimEnd() + '…' : one;
}

function stepLabel(step) {
  const i = COUNTED.indexOf(step);
  return i === -1 ? '' : `<b>КРОК ${i + 1} З ${COUNTED.length}</b>\n`;
}

// ── draft row ───────────────────────────────────────────────────────────────

// Активна чернетка: та, що зараз веде розмову. Покладені на паузу (крок
// `draft`) лежать у «Чернетках» і нічого не забирають (Марко 01.12.2026: скрін
// клієнта ліг у фото покинутого обʼєкта).
async function getDraft(userId) {
  const { rows } = await pool.query(
    `SELECT * FROM pending_objects WHERE user_id = $1 AND step <> ALL($2)
     ORDER BY updated_at DESC LIMIT 1`,
    [userId, oi.TERMINAL]
  );
  return rows[0] || null;
}

// Скільки хвилин обʼєкт чекає відповіді, поки сам не ляже в чернетки.
const IDLE_PAUSE_MIN = 30;

// Активна чернетка для вхідного фото чи тексту. Якщо в неї давно ніхто не писав,
// вона лягає в чернетки, а фото чи текст іде далі звичайним шляхом.
async function getLiveDraft(userId) {
  const d = await getDraft(userId);
  if (!d) return null;
  const idle = (Date.now() - new Date(d.updated_at || d.created_at || Date.now()).getTime()) / 60000;
  if (idle >= IDLE_PAUSE_MIN) { await pauseDraft(d); return null; }
  return d;
}

async function pauseDraft(d) {
  const data = { ...(d.item_data || {}), _resume: d.step === 'edit' ? 'confirm' : d.step };
  await pool.query(
    'UPDATE pending_objects SET item_data = $1, step = $2, edit_field = NULL, updated_at = now() WHERE id = $3',
    [data, 'draft', d.id]);
}

// Кнопка поза обʼєктом (Мої клієнти, Задачі на день, картка, заявка) кладе
// активний обʼєкт у чернетки. true, коли так сталося.
const DIALOG_MENU = new Set(['mine', 'clients', 'today']);
async function pauseIfLeaving(userId, data) {
  const m = /^o:([^:]+)/.exec(String(data || ''));
  if (m && !DIALOG_MENU.has(m[1])) return false;
  const d = await getDraft(userId);
  if (!d) return false;
  await pauseDraft(d);
  return true;
}

async function pausedDrafts(userId) {
  const { rows } = await pool.query(
    `SELECT * FROM pending_objects WHERE user_id = $1 AND step = 'draft' ORDER BY updated_at DESC`, [userId]);
  return rows;
}

const STEP_NAMES = {
  photos: 'Головне фото', morePhotos: 'Решта фото', title: 'Заголовок', type: 'Тип',
  purpose: 'Продаж чи оренда', district: 'Район', condition: 'Стан', specs: 'Цифри',
  description: 'Опис', owner: 'Власник', confirm: 'Підтвердження',
};

function draftName(d) {
  const i = d.item_data || {};
  if (i.title) return shorten(i.title, 40);
  const bits = [i.propType, i.district].filter(Boolean).join(', ');
  return bits ? `${bits}, без назви` : 'Обʼєкт без назви';
}

const DRAFTS_SHOWN = 10;
async function showDrafts(s, userId) {
  const list = await pausedDrafts(userId);
  if (!list.length) {
    return sendTelegramKeyboard(s.token, s.chatId, 'Недороблених обʼєктів немає.',
      [[{ text: 'Назад до обʼєктів', callback_data: 'o:mine' }]]);
  }
  const shown = list.slice(0, DRAFTS_SHOWN);
  const lines = ['Недороблені обʼєкти:', ''];
  for (const d of shown) {
    const i = d.item_data || {};
    lines.push(`<b>${esc(draftName(d))}</b>`);
    lines.push(`зупинився на кроці «${STEP_NAMES[i._resume] || 'Підтвердження'}», фото ${(i.photos || []).length}`);
    lines.push('');
  }
  if (list.length > shown.length) lines.push(`Показано ${shown.length} з ${list.length}, найновіші.`);
  const rows = shown.map(d => [{ text: draftName(d), callback_data: `o:rs:${d.id}` }]);
  rows.push([{ text: 'Назад до обʼєктів', callback_data: 'o:mine' }]);
  return sendTelegramKeyboard(s.token, s.chatId, lines.join('\n').trim(), rows);
}

async function resumeDraft(s, userId, id) {
  const { rows } = await pool.query(
    `SELECT * FROM pending_objects WHERE id = $1 AND user_id = $2 AND step = 'draft'`, [id, userId]);
  const d = rows[0];
  if (!d) return showDrafts(s, userId);
  const active = await getDraft(userId);
  if (active) await pauseDraft(active);
  const data = { ...(d.item_data || {}) };
  const step = oi.STEPS.includes(data._resume) ? data._resume : 'confirm';
  delete data._resume;
  delete data._late;
  await saveDraft(d.id, data, step, null);
  return prompt(s, { ...d, item_data: data, step, edit_field: null }, `Продовжую «${esc(draftName(d))}».\n\n`);
}

// Фото, що прийшло, коли обʼєкт уже ліг у чернетки (14.12.2026: «Додати обʼєкт»
// о 13:44, фото о 16:50), і покупців на ньому не знайдено: бот питає, чи це фото
// обʼєкта, а не радить чіткіший скріншот. Сам не додає: 01.12 скрін клієнта вже
// лягав у фото обʼєкта. Фото чекають відповіді в самій чернетці, ключ `_late`.
const LATE_HOURS = 24;

async function offerLatePhotos(userId, s, fileIds) {
  if (await getDraft(userId)) return false;
  const d = (await pausedDrafts(userId))[0];
  if (!d || Date.now() - new Date(d.updated_at).getTime() > LATE_HOURS * 3600000) return false;
  const data = d.item_data || {};
  const late = [...new Set([...(data._late || []), ...fileIds])];
  // updated_at не чіпаємо: відлік доби йде від роботи з обʼєктом, а не від фото.
  await pool.query('UPDATE pending_objects SET item_data = $1 WHERE id = $2', [{ ...data, _late: late }, d.id]);
  const what = late.length === 1 ? 'це фото' : `ці ${late.length} фото`;
  const where = data.title ? `«${esc(shorten(data.title, 40))}»` : 'недоробленого обʼєкта';
  await sendTelegramKeyboard(s.token, s.chatId, `Додати ${what} до ${where}?`, [
    [{ text: 'Додати до обʼєкта', callback_data: `o:la:${d.id}` }],
    [{ text: late.length === 1 ? 'Це скріншот клієнта' : 'Це скріншоти клієнта', callback_data: `o:ls:${d.id}` }],
  ]);
  return true;
}

// Забирає фото, що чекали, одним запитом: другий натиск тієї самої кнопки
// отримує порожньо і нічого не додає вдруге.
async function takeLate(userId, id) {
  const { rows } = await pool.query(
    `WITH was AS (SELECT id, item_data FROM pending_objects
       WHERE id = $1 AND user_id = $2 AND step = 'draft' AND item_data ? '_late' FOR UPDATE)
     UPDATE pending_objects p SET item_data = p.item_data - '_late' FROM was
     WHERE p.id = was.id RETURNING p.*, was.item_data->'_late' AS late`, [id, userId]);
  return rows[0] || null;
}

async function addLatePhotos(userId, s, id) {
  const d = await takeLate(userId, id);
  if (!d) {
    return sendTelegramMessage(s.token, s.chatId, 'Ці фото вже не чекають. Кинь їх ще раз.');
  }
  const active = await getDraft(userId);
  if (active) await pauseDraft(active);
  const data = { ...d.item_data };
  const step = oi.STEPS.includes(data._resume) ? data._resume : 'confirm';
  delete data._resume;
  await saveDraft(d.id, data, step, null);
  if (step === 'photos' || step === 'morePhotos') return handlePhotos(userId, s, d.late);
  // Обʼєкт зупинився далі за фото: фото дописуються, і бот повторює питання кроку.
  const r = oi.addPhotos(data, d.late);
  const tail = r.dropped ? ` Більше ${oi.MAX_OBJECT_PHOTOS} не беру, ${r.dropped} не прийняв.` : '';
  await saveDraft(d.id, r.data, step, null);
  return prompt(s, { ...d, item_data: r.data, step, edit_field: null }, `Дописав до пачки, тепер ${r.total} фото.${tail}\n\n`);
}

async function createDraft(userId) {
  const id = uid();
  await pool.query(
    'INSERT INTO pending_objects (id, user_id, item_data, step) VALUES ($1, $2, $3, $4)',
    [id, userId, {}, 'photos']
  );
  // Новий обʼєкт головніший за давнє «Додати фото» з картки: фото підуть сюди.
  await pool.query(
    "UPDATE pult_state SET waiting = NULL, target = NULL WHERE user_id = $1 AND waiting = 'photos'", [userId]);
  return { id, user_id: userId, item_data: {}, step: 'photos', edit_field: null };
}

async function saveDraft(id, data, step, editField = null) {
  await pool.query(
    'UPDATE pending_objects SET item_data = $1, step = $2, edit_field = $3, updated_at = now() WHERE id = $4',
    [data, step, editField, id]
  );
}

async function dropDraft(id) {
  await pool.query('DELETE FROM pending_objects WHERE id = $1', [id]);
}

// ── keyboards ───────────────────────────────────────────────────────────────

// Назад веде на попередній крок з кнопками. До фото не веде: повернення на крок
// фото стирало всі надіслані фото, а дописати фото можна й так, просто надіславши.
function backStep(step) {
  const back = oi.prevStep(step);
  return back && back !== 'photos' && back !== 'morePhotos' ? back : null;
}

function navRow(step, extra = []) {
  const row = [];
  if (backStep(step)) row.push({ text: 'Назад', callback_data: 'o:b' });
  row.push({ text: 'Скасувати', callback_data: 'o:c' });
  return extra.concat([row]);
}

// Число на кнопці: скільки таких обʼєктів зараз у срм. Порядок і назви кнопок
// з CHOICES (затверджений екран), числа живі, бо зашиті розходились із срм.
const CHOICE_FIELD = { type: 'propType', purpose: 'purpose', district: 'district', condition: 'condition' };
async function liveCounts(step) {
  const field = CHOICE_FIELD[step];
  if (!field) return null;
  try {
    const { rows } = await pool.query(
      `SELECT data->>'${field}' v, count(*)::int n FROM catalog_items
       WHERE archived_at IS NULL AND coalesce(data->>'status', 'available') = 'available'
       GROUP BY 1`);
    return new Map(rows.map(r => [r.v, r.n]));
  } catch { return null; } // без чисел кнопки однаково працюють
}

async function choiceRows(step) {
  const all = CHOICES[step] || [];
  const list = step === 'district' ? all.slice(0, DISTRICTS_SHOWN) : all;
  const live = await liveCounts(step);
  const count = c => (live ? live.get(c.value || c.label) || 0 : c.n);
  const rows = [];
  for (let i = 0; i < list.length; i += 2) {
    rows.push(list.slice(i, i + 2).map((c, j) => ({
      text: count(c) > 0 ? `${c.label} · ${count(c)}` : c.label,
      callback_data: `o:p:${i + j}`,
    })));
  }
  if (step === 'district' && all.length > DISTRICTS_SHOWN) {
    rows.push([{ text: 'Інший район', callback_data: 'o:more' }]);
  }
  return rows;
}

function summaryText(data) {
  const lines = ['Зібрав ось це:', ''];
  if (data.title) lines.push(`<b>Заголовок</b> ${esc(data.title)}`);
  const typeLine = [data.propType, data.purpose && data.purpose.toLowerCase()].filter(Boolean).join(', ');
  if (typeLine) lines.push(`<b>Тип</b> ${typeLine}`);
  if (data.district) lines.push(`<b>Район</b> ${data.district}`);
  const size = [data.area && `${data.area} м²`, data.rooms && roomsLabel(data.rooms)].filter(Boolean).join(', ');
  if (size) lines.push(`<b>Площа</b> ${size}`);
  if (data.floor) lines.push(`<b>Поверх</b> ${data.floor}${data.totalFloors ? ' з ' + data.totalFloors : ''}`);
  if (data.condition) lines.push(`<b>Стан</b> ${data.condition}`);
  if (data.price) {
    const sign = data.currency === 'UAH' ? 'грн' : data.currency === 'EUR' ? '€' : '$';
    lines.push(`<b>Ціна</b> ${Number(data.price).toLocaleString('uk-UA').replace(/ /g, ' ')} ${sign}`);
  }
  if (data.description) lines.push(`<b>Опис</b> ${esc(shorten(data.description, 80))}`);
  if (data.ownerName || data.ownerPhone) {
    lines.push(`<b>Власник</b> ${[data.ownerName, data.ownerPhone].filter(Boolean).join(', ')}`);
  }
  const photos = (data.photos || []).length;
  lines.push(photos ? `<b>Фото</b> ${photos}, головне окремо` : '<b>Фото</b> немає, на сайт піде з першим фото');
  const missing = oi.missingRequired(data);
  if (missing.length) lines.push('', `Бракує: ${missing.join(', ')}`);
  return lines.join('\n');
}

function confirmRows(data) {
  const rows = [];
  if (!oi.missingRequired(data).length) {
    const photos = (data.photos || []).length;
    rows.push([{ text: photos ? 'Опублікувати на сайт' : 'Зберегти в срм', callback_data: 'o:pub' }]);
  }
  rows.push([
    { text: 'Змінити поле', callback_data: 'o:e' },
    { text: 'Лишити чернеткою', callback_data: 'o:drf' },
  ]);
  return rows;
}

function editRows() {
  const fields = [
    ['Заголовок', 'title'], ['Опис', 'description'],
    ['Тип', 'type'], ['Продаж чи оренда', 'purpose'], ['Район', 'district'],
    ['Стан', 'condition'], ['Ціна і площа', 'specs'], ['Власник', 'owner'],
    ['Фото', 'photos'],
  ];
  const rows = [];
  for (let i = 0; i < fields.length; i += 2) {
    rows.push(fields.slice(i, i + 2).map(([label, step]) => ({
      text: label, callback_data: `o:ef:${step}`,
    })));
  }
  rows.push([{ text: 'Назад до зведення', callback_data: 'o:back-confirm' }]);
  return rows;
}

// ── prompting ───────────────────────────────────────────────────────────────

async function prompt(s, draft, prefix = '') {
  const step = draft.step;
  const data = draft.item_data || {};

  if (step === 'confirm') {
    return sendTelegramKeyboard(s.token, s.chatId, prefix + summaryText(data), confirmRows(data));
  }
  if (step === 'edit') {
    return sendTelegramKeyboard(s.token, s.chatId, prefix + 'Що міняємо?', editRows());
  }

  const text = prefix + stepLabel(step) + (QUESTION[step] || '');
  if (oi.BUTTON_STEPS.includes(step)) {
    return sendTelegramKeyboard(s.token, s.chatId, text, navRow(step, await choiceRows(step)));
  }
  if (step === 'owner' || step === 'title' || step === 'description') {
    return sendTelegramKeyboard(s.token, s.chatId, text,
      navRow(step, [[{ text: 'Пропустити', callback_data: 'o:sk' }]]));
  }
  if (step === 'morePhotos') {
    return sendTelegramKeyboard(s.token, s.chatId, text, [
      [{ text: 'Більше фото немає', callback_data: 'o:nmore' }],
      [{ text: 'Скасувати', callback_data: 'o:c' }],
    ]);
  }
  if (step === 'photos') {
    return sendTelegramKeyboard(s.token, s.chatId, text, [
      [{ text: 'Без фото, додам потім', callback_data: 'o:nph' }],
      [{ text: 'Скасувати', callback_data: 'o:c' }],
    ]);
  }
  return sendTelegramKeyboard(s.token, s.chatId, text, navRow(step));
}

// After an edit the dialog goes straight back to the summary, not onward
// through the remaining steps.
async function advance(s, draft, data, prefix = '') {
  const editing = draft.edit_field;
  const next = editing ? 'confirm' : oi.nextStep(draft.step);
  await saveDraft(draft.id, data, next, null);
  return prompt(s, { ...draft, item_data: data, step: next, edit_field: null }, prefix);
}

// ── entry points ────────────────────────────────────────────────────────────

async function startObject(userId, s) {
  const existing = await getDraft(userId);
  if (existing && !oi.isTerminal(existing.step)) {
    return sendTelegramKeyboard(s.token, s.chatId,
      'У тебе вже є незакінчений обʼєкт. Продовжити його чи почати новий?',
      [[{ text: 'Продовжити', callback_data: 'o:cont' }, { text: 'Почати новий', callback_data: 'o:new' }]]);
  }
  const paused = await pausedDrafts(userId);
  if (paused.length) {
    const n = paused.length;
    return sendTelegramKeyboard(s.token, s.chatId,
      `У тебе ${n} ${n === 1 ? 'недороблений обʼєкт' : n < 5 ? 'недороблені обʼєкти' : 'недороблених обʼєктів'}. Продовжити ${n === 1 ? 'його' : 'один з них'} чи почати новий?`,
      [[{ text: `Чернетки · ${n}`, callback_data: 'o:drafts' }], [{ text: 'Почати новий', callback_data: 'o:fresh' }]]);
  }
  const draft = await createDraft(userId);
  return prompt(s, draft);
}

async function handlePhotos(userId, s, fileIds) {
  const draft = await getDraft(userId);
  if (!draft || oi.isTerminal(draft.step)) return false;

  const r = oi.addPhotos(draft.item_data || {}, fileIds);
  const tail = r.dropped
    ? ` Більше ${oi.MAX_OBJECT_PHOTOS} не беру, ${r.dropped} не прийняв.`
    : '';

  // Головне фото: перше з пачки (порядок як у Telegram), решта йде до інших фото.
  // Далі бот просить решту, і при зміні фото з підтвердження теж.
  if (draft.step === 'photos') {
    await saveDraft(draft.id, r.data, 'morePhotos', draft.edit_field);
    const next = { ...draft, item_data: r.data, step: 'morePhotos' };
    if (r.total > 1) {
      return sendTelegramKeyboard(s.token, s.chatId,
        `Головним поставив перше з альбому, решту ${r.total - 1} додав до фото.${tail}\nЩе фото є?`,
        [[{ text: 'Більше фото немає', callback_data: 'o:nmore' }], [{ text: 'Скасувати', callback_data: 'o:c' }]])
        .then(() => true);
    }
    await prompt(s, next);
    return true;
  }

  if (draft.step === 'morePhotos') {
    const added = r.total - (draft.item_data?.photos || []).length;
    await advance(s, draft, r.data, `Прийняв ${added} фото, разом з головним ${r.total}.${tail}\n\n`);
    return true;
  }

  // Photos arriving mid-dialog are added to the batch, but do not move the step.
  if (draft.step !== 'photos') {
    await saveDraft(draft.id, r.data, draft.step, draft.edit_field);
    await sendTelegramMessage(s.token, s.chatId, `Дописав до пачки, тепер ${r.total} фото.${tail}`);
    return true;
  }

  return true;
}

async function handleText(userId, s, text) {
  const draft = await getDraft(userId);
  if (!draft || oi.isTerminal(draft.step)) return false;
  const step = draft.step;

  if (oi.BUTTON_STEPS.includes(step)) {
    await prompt(s, draft, 'Тут чекаю вибір кнопкою.\n\n');
    return true;
  }

  if (step === 'title') {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) { await prompt(s, draft); return true; }
    if (t.length > oi.MAX_TITLE) {
      await prompt(s, draft, `Заголовок довгий, ${t.length} знаків. Скороти до ${oi.MAX_TITLE}, решту можна в опис.\n\n`);
      return true;
    }
    await advance(s, draft, { ...draft.item_data, title: t });
    return true;
  }

  if (step === 'description') {
    const t = String(text || '').trim();
    if (!t) { await prompt(s, draft); return true; }
    if (t.length > oi.MAX_DESCRIPTION) {
      await prompt(s, draft, `Опис довгий, ${t.length} знаків. Скороти до ${oi.MAX_DESCRIPTION}.\n\n`);
      return true;
    }
    await advance(s, draft, { ...draft.item_data, description: t });
    return true;
  }

  if (step === 'specs') {
    const parsed = oi.parseSpecs(text);
    if (!parsed.price) {
      await prompt(s, draft, 'Не побачив ціни в цьому рядку.\n\n');
      return true;
    }
    await advance(s, draft, { ...draft.item_data, ...parsed });
    return true;
  }

  if (step === 'owner') {
    // «немає», «ні», «-»: власника не знають, це те саме, що «Пропустити»
    if (/^\s*(немає|нема|ні|невідомо|не знаю|-+|—)\s*\.?\s*$/iu.test(text)) {
      await advance(s, draft, draft.item_data);
      return true;
    }
    await advance(s, draft, { ...draft.item_data, ...oi.parseOwner(text) });
    return true;
  }

  if (step === 'photos' || step === 'morePhotos') {
    await prompt(s, draft, 'Тут чекаю фото.\n\n');
    return true;
  }

  await prompt(s, draft);
  return true;
}

async function handleCallback(userId, s, data, cqId, note = '') {
  const ack = (text) => answerCallbackQuery(s.token, cqId, text).catch(() => {});
  const parts = data.split(':');
  const action = parts[1];
  const arg = parts[2];

  // Menu buttons work whether or not a draft exists.
  if (action === 'start') { await ack(); await startObject(userId, s); return true; }
  if (action === 'mine' || action === 'clients' || action === 'today') {
    await ack();
    const pult = require('./../pult');
    if (action === 'mine') await pult.showObjects(userId, s, note);
    else if (action === 'clients') await pult.showClients(userId, s, note);
    else await require('../telegram').sendDayBrief(pool, userId, s);
    return true;
  }
  if (action === 'drafts') { await ack(); await showDrafts(s, userId); return true; }
  if (action === 'rs') { await ack(); await resumeDraft(s, userId, arg); return true; }
  if (action === 'la') { await ack(); await addLatePhotos(userId, s, arg); return true; }
  if (action === 'ls') {
    await ack();
    if (await takeLate(userId, arg)) await sendTelegramMessage(s.token, s.chatId, NO_BUYERS);
    return true;
  }
  if (action === 'fresh') {
    await ack();
    const active = await getDraft(userId);
    if (active) await pauseDraft(active);
    await prompt(s, await createDraft(userId));
    return true;
  }

  const draft = await getDraft(userId);
  if (!draft) {
    await ack('Цей обʼєкт у чернетках');
    await showDrafts(s, userId);
    return true;
  }
  const item = draft.item_data || {};

  if (action === 'cont') { await ack(); await prompt(s, draft); return true; }

  if (action === 'new') {
    await ack();
    // Старий не губиться: лягає в чернетки, звідти його можна продовжити.
    await pauseDraft(draft);
    const fresh = await createDraft(userId);
    await prompt(s, fresh);
    return true;
  }

  if (action === 'p') {
    const all = CHOICES[draft.step] || [];
    const choice = all[parseInt(arg, 10)];
    if (!choice) { await ack(); return true; }
    await ack(choice.label);
    await advance(s, draft, oi.applyChoice(item, draft.step, choice));
    return true;
  }

  if (action === 'more') {
    await ack();
    const rest = (CHOICES.district || []).slice(DISTRICTS_SHOWN);
    const rows = rest.map((c, i) => [{ text: c.label, callback_data: `o:p:${DISTRICTS_SHOWN + i}` }]);
    await sendTelegramKeyboard(s.token, s.chatId, 'Інші райони:', navRow('district', rows));
    return true;
  }

  if (action === 'b') {
    await ack();
    const back = backStep(draft.step);
    if (!back) { await prompt(s, draft); return true; }
    const cleared = oi.clearStep(item, back);
    await saveDraft(draft.id, cleared, back, null);
    await prompt(s, { ...draft, item_data: cleared, step: back, edit_field: null });
    return true;
  }

  if (action === 'nph') {
    await ack();
    if (draft.step !== 'photos') { await prompt(s, draft); return true; }
    // Без фото крок «решта фото» не потрібен.
    await advance(s, { ...draft, step: 'morePhotos' }, item);
    return true;
  }

  if (action === 'nmore') {
    await ack();
    if (draft.step !== 'morePhotos') { await prompt(s, draft); return true; }
    await advance(s, draft, item);
    return true;
  }

  if (action === 'c') {
    await ack();
    const photos = (item.photos || []).length;
    await sendTelegramKeyboard(s.token, s.chatId,
      photos ? `Скасувати обʼєкт? Фото (${photos}) теж зникнуть.` : 'Скасувати обʼєкт?',
      [[{ text: 'Так, скасувати', callback_data: 'o:cy' }, { text: 'Ні, продовжити', callback_data: 'o:cn' }]]);
    return true;
  }

  if (action === 'cy') {
    await ack('Скасовано');
    await dropDraft(draft.id);
    await sendTelegramMessage(s.token, s.chatId, 'Скасував, нічого не лишилось.');
    return true;
  }

  if (action === 'cn') { await ack(); await prompt(s, draft); return true; }

  if (action === 'e') {
    await ack();
    await saveDraft(draft.id, item, 'edit', null);
    await prompt(s, { ...draft, step: 'edit' });
    return true;
  }

  if (action === 'ef') {
    await ack();
    const target = arg;
    const cleared = oi.clearStep(item, target);
    await saveDraft(draft.id, cleared, target, target);
    await prompt(s, { ...draft, item_data: cleared, step: target, edit_field: target });
    return true;
  }

  if (action === 'back-confirm') {
    await ack();
    await saveDraft(draft.id, item, 'confirm', null);
    await prompt(s, { ...draft, step: 'confirm' });
    return true;
  }

  if (action === 'sk') {
    await ack();
    if (!['title', 'description', 'owner'].includes(draft.step)) { await prompt(s, draft); return true; }
    // Пропущений опис лишається порожнім: зібраний з цифр він повторював заголовок.
    await advance(s, draft, draft.step === 'description' ? { ...item, description: '' } : item);
    return true;
  }

  if (action === 'drf') {
    await ack('Лишив чернеткою');
    await pauseDraft({ ...draft, item_data: item, step: 'confirm' });
    await sendTelegramKeyboard(s.token, s.chatId,
      'Лишив чернеткою. Продовжиш з «Мої обʼєкти», кнопка «Чернетки».',
      [[{ text: 'Чернетки', callback_data: 'o:drafts' }, { text: 'Мої обʼєкти', callback_data: 'o:mine' }]]);
    return true;
  }

  if (action === 'pub') {
    await ack((item.photos || []).length ? 'Публікую' : 'Зберігаю');
    const { publishDraft } = require('./objectPublish');
    await publishDraft(userId, s, draft);
    return true;
  }

  await ack();
  return true;
}

module.exports = { offerLatePhotos, NO_BUYERS,
  CHOICES,
  COUNTED,
  QUESTION,
  startObject,
  handlePhotos,
  handleText,
  handleCallback,
  getDraft,
  getLiveDraft,
  pauseDraft,
  pauseIfLeaving,
  pausedDrafts,
  showDrafts,
  createDraft,
  saveDraft,
  dropDraft,
  summaryText,
  stepLabel,
  choiceRows,
  confirmRows,
};
