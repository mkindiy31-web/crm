// Новий обʼєкт колегам (Назар 09.12.2026: «Марко … все скидає в групу в ручну»). Обʼєкт,
// що вперше в продажу і має фото, приходить у бот кожному іншому менеджеру: головне фото,
// що це, ціна, хто веде, і «Усі фото · N» альбомами. Аркуш novyi-obyekt-kolegam.html.

const sharp = require('sharp');
const { pool } = require('./db');
const auto = require('./automations');
const siteSync = require('./siteSync');
const { photoBuffer } = require('./photoSheet');
const { roomsLabel, areaLabel, phoneLabel } = require('./cardFormat');
const { sendTelegramPhoto, sendTelegramKeyboard, sendTelegramAlbum, sendTelegramMessage, crmLink } = require('./telegram');

const KEY = 'new-object-news';
// Обʼєкти, заведені до запуску звістки, її не дають: про них колеги вже знають із групи.
const NEWS_SINCE = '2026-12-09T10:19:00Z';
// Акаунт розробника звісток не отримує (Назар 09.12.2026: «мій аккаунт не має нічого отримувати»).
const SKIP_USERNAMES = String(process.env.NEWS_SKIP_USERNAMES || 'nazar').split(',').map(x => x.trim()).filter(Boolean);
const ALBUM = 10;          // більше Telegram в один альбом не бере
const PHOTO_SIDE = 2560;   // межа сторони фото в Telegram

function esc(t) {
  return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function money(value, currency) {
  return require('./pult').money(value, currency);
}

function headOf(d) {
  return [d.propType, d.district].filter(Boolean).join(', ') || d.title || 'Обʼєкт';
}

// Опис у срм бує з HTML сайту: перший непорожній рядок без тегів, до 140 знаків по слову.
function firstLine(html) {
  const text = String(html || '')
    .replace(/<\/(p|li|div|h\d)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
  const line = text.split('\n').map(x => x.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
  if (line.length <= 140) return line;
  return line.slice(0, 140).replace(/\s+\S*$/, '') + '…';
}

function newsText(row, author) {
  const d = row.data || {};
  const specs = [
    d.area && areaLabel(d.area),
    d.rooms && roomsLabel(d.rooms),
    d.floor && (d.totalFloors ? `поверх ${d.floor} з ${d.totalFloors}` : `поверх ${d.floor}`),
  ].filter(Boolean).join(', ');
  const name = (author && author.display_name) || d.createdByName || '';
  const lines = [name ? `Новий обʼєкт, веде ${esc(name)}` : 'Новий обʼєкт'];
  lines.push(`<b>${esc([headOf(d), money(d.price, d.currency)].filter(Boolean).join(' · '))}</b>`);
  if (specs) lines.push(esc(specs));
  const desc = firstLine(d.description);
  if (desc) lines.push(esc(desc));
  if (author && author.phone) lines.push(`${esc(name || 'Телефон')}: ${esc(phoneLabel(author.phone))}`);
  return lines.join('\n');
}

function newsRows(row) {
  const d = row.data || {};
  const n = (d.photos || []).length;
  const first = [{ text: `Усі фото · ${n}`, callback_data: `p:fv:${row.id}`, style: 'primary' }];
  const site = siteSync.siteLinkOf(row.id, d);
  if (/^https:\/\//.test(site)) first.push({ text: 'На сайті', url: site });
  const second = [];
  const crm = crmLink('obyekt', row.id);
  if (crm) second.push({ text: 'У срм', url: crm });
  second.push({ text: 'Закрити', callback_data: 'p:close' });
  return [first, second];
}

// Фото для Telegram: повернуте за EXIF, не більше 2560 по стороні, JPEG.
async function telegramPhoto(p) {
  const buf = await photoBuffer(p);
  if (!buf) return null;
  try {
    return await sharp(buf).rotate()
      .resize(PHOTO_SIDE, PHOTO_SIDE, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 88 }).toBuffer();
  } catch {
    return null;
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function recipients(authorId) {
  const { rows } = await pool.query(
    `SELECT id, tg_settings FROM users
     WHERE active = true AND tg_settings->>'enabled' = 'true'
       AND coalesce(tg_settings->>'token', '') != '' AND coalesce(tg_settings->>'chatId', '') != ''
       AND id IS DISTINCT FROM $1 AND NOT (username = ANY($2::text[]))`, [authorId, SKIP_USERNAMES]);
  return rows;
}

// Звістка йде один раз: позначку ставить сам UPDATE, тож два збереження поспіль
// (форма і фото, бот і сайт) не дадуть двох повідомлень.
async function claim(id) {
  const { rows } = await pool.query(
    `UPDATE catalog_items SET announced_at = now()
     WHERE id = $1 AND announced_at IS NULL AND archived_at IS NULL AND created_at >= $2
       AND coalesce(data->>'status', 'available') = 'available'
       AND jsonb_array_length(CASE WHEN jsonb_typeof(data->'photos') = 'array' THEN data->'photos' ELSE '[]'::jsonb END) > 0
     RETURNING id, created_by, data`, [id, NEWS_SINCE]);
  return rows[0] || null;
}

async function announce(id) {
  if (!(await auto.isEnabled(pool, KEY))) return null;
  const row = await claim(id);
  if (!row) return null;
  const { rows: who } = await pool.query('SELECT display_name, phone FROM users WHERE id = $1', [row.created_by]);
  const text = newsText(row, who[0]);
  const rows = newsRows(row);
  const main = await telegramPhoto((row.data.photos || [])[0]);
  const list = await recipients(row.created_by);
  let sent = 0;
  for (const m of list) {
    const s = m.tg_settings || {};
    const ok = (main && await sendTelegramPhoto(s.token, s.chatId, main, text, rows))
      || await sendTelegramKeyboard(s.token, s.chatId, text, rows);
    if (ok) sent++;
  }
  await auto.logRun(pool, KEY, { sent, skipped: list.length - sent, detail: { id } }).catch(() => {});
  return { sent, recipients: list.length };
}

// Викликається після кожного збереження обʼєкта; помилка звістки збереження не ламає.
function afterSave(id) {
  return announce(id).catch(err => { console.error('objectNews failed:', err.message); return null; });
}

// «Усі фото · N»: альбоми по 10, одиночне фото окремо (альбом з одного Telegram не бере).
async function sendAllPhotos(s, row) {
  const d = row.data || {};
  const photos = d.photos || [];
  if (!photos.length) return sendTelegramMessage(s.token, s.chatId, 'У цього обʼєкта поки немає фото.');
  const bufs = (await mapLimit(photos, 4, telegramPhoto)).filter(Boolean);
  const failed = photos.length - bufs.length;
  const label = [headOf(d), money(d.price, d.currency)].filter(Boolean).join(' · ');
  for (let i = 0; i < bufs.length; i += ALBUM) {
    const part = bufs.slice(i, i + ALBUM);
    const range = part.length > 1 ? `${i + 1}-${i + part.length}` : `${i + 1}`;
    const caption = `${esc(label)}, фото ${range} з ${bufs.length}`;
    if (part.length > 1) await sendTelegramAlbum(s.token, s.chatId, part, caption);
    else await sendTelegramPhoto(s.token, s.chatId, part[0], caption);
  }
  if (failed) {
    await sendTelegramMessage(s.token, s.chatId,
      bufs.length ? `Не вдалося завантажити з сайту: ${failed}. Решта фото вище.` : 'Фото з сайту зараз не завантажуються. Спробуй за кілька хвилин.');
  }
  return true;
}

// Архів фото для срм: повний розмір, JPEG (на сайті WebP, а реклама його бере не скрізь).
async function photosZip(row) {
  const { zipStore } = require('./zipStore');
  const d = row.data || {};
  const photos = d.photos || [];
  const base = [d.propType, d.district, String(parseFloat(d.price) || '').replace(/\D/g, '')]
    .filter(Boolean).join('-').replace(/[\\/:*?"<>|\s]+/g, '-') || 'obyekt';
  const files = await mapLimit(photos, 4, async (p, i) => {
    const buf = await photoBuffer(p);
    if (!buf) return null;
    try {
      const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
      const data = isJpeg ? buf : await sharp(buf).rotate().jpeg({ quality: 92 }).toBuffer();
      return { name: `${base}-${String(i + 1).padStart(2, '0')}.jpg`, data };
    } catch {
      return null;
    }
  });
  const ok = files.filter(Boolean);
  return { name: `${base}.zip`, zip: ok.length ? zipStore(ok) : null, count: ok.length, failed: photos.length - ok.length };
}

module.exports = { afterSave, announce, sendAllPhotos, photosZip, newsText, newsRows, firstLine, NEWS_SINCE, KEY };
