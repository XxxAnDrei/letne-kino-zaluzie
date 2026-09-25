import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import QRCode from 'qrcode';
import { encode as encodeBySquare, PaymentOptions, CurrencyCode } from 'bysquare/pay';

import { db, describe, getSettings, setSettings, init, SETTING_KEYS, SCOPES } from './db.js';
import { addDays, daysBetween, isIsoDate, today } from './dates.js';
import { buildAvailability, dateStatus } from './availability.js';
import { normalisePhone, validateReservation } from './validate.js';
import {
  checkPassword,
  clearSession,
  isAuthed,
  issueSession,
  rateLimiter,
  requireAdmin,
  successLimiter,
} from './auth.js';
import { adminAddress, mailStatus, sendAll, sendMail } from './mailer.js';
import {
  adminDatabaseDown,
  adminNewRequest,
  guestBackupTaken,
  guestDecision,
  guestMoved,
  guestReceived,
  guestReminder,
} from './emails.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));
app.use(express.json({ limit: '32kb' }));

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), interest-cohort=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
    "object-src 'none'",
  ].join('; '),
};

app.use((req, res, next) => {
  res.set(SECURITY_HEADERS);
  next();
});

/*
 * Udržiavanie databázy sa registruje ešte pred nasledujúcim middlewarom, a to
 * zámerne. Keby bola databáza pozastavená, init() by zlyhal pre každú
 * požiadavku a Express by rovno vrátil 500 — kontrola by sa nedostala ani
 * k tomu, aby správcovi napísala, čo sa stalo. Takto si init() volá sama
 * a jeho chybu zachytí. Handler je deklarácia funkcie nižšie v súbore.
 */
app.get('/api/cron/keepalive', keepaliveRoute);
app.post('/api/cron/keepalive', keepaliveRoute);

/* Schéma sa pripraví raz za život inštancie; ďalšie požiadavky čakajú na ňu. */
app.use((req, res, next) => {
  init().then(() => next(), next);
});

/* Chyby v async handleroch dostane Express aj bez try/catch v každej route. */
const route = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

/* ---------------------------------------------------------------- verejné */

app.get(
  '/api/availability',
  route(async (req, res) => {
    const settings = await getSettings();
    const from = isIsoDate(req.query.from) ? req.query.from : today();
    let to = isIsoDate(req.query.to) ? req.query.to : addDays(from, settings.horizonDays);
    if (to < from) to = from;
    // Strop, aby sa jedným dopytom nedal vytiahnuť ľubovoľne veľký rozsah.
    const cap = addDays(from, 400);
    if (to > cap) to = cap;

    const { days, firstOpen, lastOpen, today: now } = await buildAvailability(from, to);
    res.set('Cache-Control', 'no-store');
    res.json({
      today: now,
      firstOpen,
      lastOpen,
      days,
      settings: {
        pickupTime: settings.pickupTime,
        returnTime: settings.returnTime,
        leadDays: settings.leadDays,
        seasonStart: settings.seasonStart,
        seasonEnd: settings.seasonEnd,
        paused: settings.paused,
        defaultScope: settings.defaultScope,
        homeMunicipality: settings.homeMunicipality,
      },
    });
  })
);

// Dva stupne: hrubý strop proti zaplaveniu (ráta každý pokus) a jemný strop
// na skutočne vytvorené žiadosti (ráta sa až po úspechu).
const reservationBurstLimiter = rateLimiter({
  bucket: 'res-burst',
  windowMs: 10 * 60 * 1000,
  max: Number(process.env.RES_BURST_MAX || 30),
  message: 'Priveľa požiadaviek. Skús to prosím o chvíľu.',
});
/*
 * Za jednou obecnou IP adresou býva viac domácností, takže limit musí ísť
 * zdvihnúť bez zásahu do kódu. Predvolených päť za hodinu je pre dedinu dosť,
 * ale keby sa ozvali, že im to zamyká susedov, stačí zmeniť premennú.
 */
const reservationCreateLimiter = successLimiter({
  bucket: 'res-create',
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.RES_LIMIT_MAX || 5),
  message: 'Z tejto siete prišlo priveľa žiadostí. Ozvi sa mi prosím telefonicky.',
});

/*
 * Značka a vloženie prebiehajú v jednej transakcii, aby dve súčasné žiadosti
 * nedostali rovnaké číslo. Dvojité obsadenie termínu navyše chytí čiastočný
 * unikátny index.
 */
async function createReservation(clean) {
  const year = clean.date.slice(0, 4);
  const now = new Date().toISOString();
  return db.tx(async (tx) => {
    const row = await tx.get(
      `SELECT COALESCE(MAX(CAST(substr(ref, 9) AS INTEGER)), 0) AS max
         FROM reservations WHERE ref LIKE ?`,
      [`VZ-${year}-%`]
    );
    const ref = `VZ-${year}-${String(Number(row.max) + 1).padStart(3, '0')}`;
    await tx.run(
      `INSERT INTO reservations
         (ref, date, backup_date, name, phone, email, municipality, address, note,
          confirm_adult, confirm_manual, confirm_content, confirm_terms, confirm_privacy,
          status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [
        ref,
        clean.date,
        clean.backupDate,
        clean.name,
        clean.phone,
        clean.email,
        clean.municipality,
        clean.address,
        clean.note,
        clean.adult,
        clean.manual,
        clean.content,
        clean.terms,
        clean.privacy,
        now,
        now,
      ]
    );
    return { ref };
  });
}

/*
 * Komu padol náhradný termín.
 *
 * Náhradný termín sa zámerne neblokuje, takže ho môže obsadiť iná rezervácia
 * alebo ho správca zavrie ako blackout. Čakateľ o tom nemá ako vedieť — a
 * zistil by to až v daždi, keď sa preložiť už nemá kam. Volá sa preto vždy,
 * keď sa nejaký deň stane nedostupným.
 *
 * `backup_alert_at` drží, že sme už písali: druhá rezervácia na ten istý deň
 * ani opakované zablokovanie nepošlú ten istý e-mail znova. Odosielanie nikdy
 * nezhodí volajúcu operáciu — rezervácia aj blokácia sú v tej chvíli hotové
 * a e-mail je iba láskavosť navyše.
 *
 * Rezervácia, ktorá deň práve obsadila, sa neupozorní sama: validácia
 * nepustí náhradný termín zhodný s hlavným, takže sa do výberu nedostane.
 * Podmienka `date > dnes` zase vynechá tých, ktorým už premietanie prebehlo —
 * náhradný termín po akcii nikoho nezaujíma.
 */
async function alertBackupHolders(dates, { reason = 'reservation' } = {}) {
  const zoznam = (Array.isArray(dates) ? dates : [dates]).filter(isIsoDate);
  if (zoznam.length === 0) return { poslane: 0 };

  try {
    const miesta = zoznam.map(() => '?').join(', ');
    const ciele = await db.all(
      `SELECT * FROM reservations
        WHERE backup_date IN (${miesta})
          AND status IN ('pending', 'approved')
          AND backup_alert_at IS NULL
          AND date > ?`,
      [...zoznam, today()]
    );
    if (ciele.length === 0) return { poslane: 0 };

    const settings = await getSettings();
    const stamp = new Date().toISOString();
    await sendAll(
      ciele.map((r) => ({
        to: r.email,
        toName: r.name,
        ...guestBackupTaken(
          { ref: r.ref, date: r.date, backupDate: r.backup_date, reason },
          settings
        ),
      }))
    );
    for (const r of ciele) {
      await db.run('UPDATE reservations SET backup_alert_at = ? WHERE id = ?', [stamp, r.id]);
    }
    return { poslane: ciele.length };
  } catch (err) {
    console.error('upozornenie na obsadený náhradný termín zlyhalo:', err.message);
    return { poslane: 0, chyba: err.message };
  }
}

app.post(
  '/api/reservations',
  reservationBurstLimiter,
  route(async (req, res) => {
    const { errors, clean, settings } = await validateReservation(req.body || {});
    if (Object.keys(errors).length > 0) {
      res.status(400).json({ error: 'Skontroluj prosím vyznačené polia.', fields: errors });
      return;
    }
    if (!(await reservationCreateLimiter.check(req, res))) return;

    let created;
    try {
      created = await createReservation(clean);
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message))) {
        res.status(409).json({
          error: 'Tento termín práve niekto obsadil. Vyber si prosím iný.',
          fields: { date: 'Termín je už obsadený.' },
        });
        return;
      }
      throw err;
    }

    await reservationCreateLimiter.record(req);

    /*
     * Čaká sa tu zámerne. Po odoslaní odpovede môže serverless funkcia
     * kedykoľvek skončiť, takže rozposielanie na pozadí by sa nemuselo stihnúť.
     * Ak e-mail zlyhá, rezervácia je aj tak uložená a človek vidí svoj lístok.
     */
    const forMail = { ...clean, ref: created.ref, backupDate: clean.backupDate };
    await sendAll([
      adminAddress() && { to: adminAddress(), ...adminNewRequest(forMail, settings) },
      { to: clean.email, toName: clean.name, ...guestReceived(forMail, settings) },
    ]);

    // Tento deň bol pre niekoho náhradným termínom — teraz už nie je voľný.
    await alertBackupHolders(clean.date, { reason: 'reservation' });

    res.status(201).json({
      ref: created.ref,
      date: clean.date,
      backupDate: clean.backupDate,
      status: 'pending',
      pickupTime: settings.pickupTime,
      returnTime: settings.returnTime,
      returnDate: addDays(clean.date, 1),
      oz: settings.oz.name,
    });
  })
);

/* --------------------------------------------------- dobrovoľný príspevok */

/*
 * QR podľa štandardu PAY by square, teda ten, ktorý čítajú slovenské bankové
 * aplikácie. Suma je voliteľná — bez nej si ju človek doplní v banke sám,
 * čo je presne zámer: príspevok nemá byť predpísaný.
 */
function buildPayQr(oz, amount) {
  const payment = {
    type: PaymentOptions.PaymentOrder,
    bankAccounts: [{ iban: oz.iban.replace(/\s+/g, '') }],
    currencyCode: CurrencyCode.EUR,
    paymentNote: oz.note,
    beneficiary: { name: oz.name },
  };
  if (amount) payment.amount = amount;
  return encodeBySquare({ payments: [payment] });
}

app.get(
  '/api/donation',
  route(async (req, res) => {
    const { oz } = await getSettings();
    const raw = Number(req.query.amount);
    // Prázdna, nulová alebo nezmyselná suma znamená QR bez predpísanej sumy.
    const amount =
      Number.isFinite(raw) && raw > 0 && raw <= 10000 ? Math.round(raw * 100) / 100 : null;

    let qr = null;
    try {
      qr = await QRCode.toString(buildPayQr(oz, amount), {
        type: 'svg',
        errorCorrectionLevel: 'M',
        margin: 0,
        color: { dark: '#f2ece0', light: '#00000000' },
      });
    } catch (err) {
      console.error('[qr]', err);
    }

    res.set('Cache-Control', 'public, max-age=300');
    res.json({ oz, amount, qr });
  })
);

/* ------------------------------------------------------------------ admin */

const loginLimiter = rateLimiter({
  bucket: 'login',
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.LOGIN_MAX || 8),
  message: 'Priveľa pokusov o prihlásenie. Skús to o 15 minút.',
});

app.post('/api/admin/login', loginLimiter, (req, res) => {
  if (!checkPassword(req.body?.password)) {
    res.status(401).json({ error: 'Nesprávne heslo.' });
    return;
  }
  issueSession(res);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  clearSession(res);
  res.json({ ok: true });
});

app.get('/api/admin/session', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ authed: isAuthed(req) });
});

const VALID_STATUSES = ['pending', 'approved', 'rejected', 'cancelled', 'done', 'moved'];

app.get(
  '/api/admin/reservations',
  requireAdmin,
  route(async (req, res) => {
    const status = VALID_STATUSES.includes(req.query.status) ? req.query.status : null;
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

    const where = [];
    const params = [];
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (q) {
      where.push(
        '(name LIKE ? OR phone LIKE ? OR address LIKE ? OR ref LIKE ? OR email LIKE ? OR municipality LIKE ?)'
      );
      params.push(...Array(6).fill(`%${q}%`));
    }

    const reservations = await db.all(
      `SELECT * FROM reservations ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY date ASC, id ASC`,
      params
    );
    const counts = await db.all('SELECT status, COUNT(*) AS n FROM reservations GROUP BY status');

    res.set('Cache-Control', 'no-store');
    res.json({
      reservations,
      counts: Object.fromEntries(counts.map((r) => [r.status, Number(r.n)])),
      today: today(),
    });
  })
);

app.patch(
  '/api/admin/reservations/:id',
  requireAdmin,
  route(async (req, res) => {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT * FROM reservations WHERE id = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Rezervácia sa nenašla.' });
      return;
    }

    const status = req.body?.status;
    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      res.status(400).json({ error: 'Neznámy stav.' });
      return;
    }
    const adminNote =
      typeof req.body?.adminNote === 'string'
        ? req.body.adminNote.slice(0, 1000)
        : existing.admin_note;

    try {
      await db.run('UPDATE reservations SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?', [
        status ?? existing.status,
        adminNote,
        new Date().toISOString(),
        id,
      ]);
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message))) {
        res.status(409).json({ error: 'Na tento termín už je iná aktívna rezervácia.' });
        return;
      }
      throw err;
    }

    const updated = await db.get('SELECT * FROM reservations WHERE id = ?', [id]);

    /*
     * Rozhodnutie sa posiela len pri skutočnej zmene stavu. Bez tejto podmienky
     * by človeku prišiel e-mail aj vtedy, keď si k žiadosti dopíšeš poznámku.
     */
    if (status && status !== existing.status && (status === 'approved' || status === 'rejected')) {
      const settings = await getSettings();
      await sendAll([
        {
          to: updated.email,
          toName: updated.name,
          ...guestDecision(
            {
              ref: updated.ref,
              date: updated.date,
              backupDate: updated.backup_date,
              name: updated.name,
              adminNote: status === 'rejected' ? updated.admin_note : null,
            },
            settings,
            status
          ),
        },
      ]);
    }

    res.json({ reservation: updated });
  })
);

/*
 * Diagnostika e-mailov. Bez nej sa chýbajúca premenná hľadá naslepo: stránka
 * sa tvári úplne rovnako, či sa e-mail poslal alebo nie. GET len ukáže stav,
 * POST skúsi naozaj odoslať a vráti presnú odpoveď Brevo.
 */
app.get(
  '/api/admin/mail',
  requireAdmin,
  route(async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(mailStatus());
  })
);

app.post(
  '/api/admin/mail/test',
  requireAdmin,
  route(async (_req, res) => {
    const stav = mailStatus();
    if (!stav.pripravene) {
      res.status(400).json({ error: `E-mail nie je nastavený, chýba: ${stav.chyba.join(', ')}`, stav });
      return;
    }
    const cielova = stav.upozorneniaNa || stav.odosielatel;
    const teraz = new Date().toLocaleString('sk-SK', { timeZone: 'Europe/Bratislava' });
    const vysledok = await sendMail({
      to: cielova,
      subject: 'Skúšobný e-mail z letného kina',
      text:
        `Toto je skúšobná správa z rezervačnej stránky letného kina.\n\n` +
        `Ak ti prišla, odosielanie funguje a upozornenia o nových žiadostiach\n` +
        `budú chodiť na túto adresu.\n\nOdoslané: ${teraz}\n`,
    });
    if (!vysledok.ok) {
      res.status(502).json({
        error: vysledok.detail
          ? `${vysledok.error} — ${vysledok.detail}`
          : `Brevo správu neprijalo: ${vysledok.error}`,
        stav,
      });
      return;
    }
    res.json({ ok: true, odoslaneNa: cielova, stav });
  })
);

/* ------------------------------------------------------ pripomienky (cron) */

/*
 * Pripomienka deň pred premietaním.
 *
 * Na Verceli nič nebeží samo od seba — funkcia sa prebudí len na požiadavku.
 * Spúšťačom je preto Vercel Cron (`crons` vo vercel.json), ktorý sem raz denne
 * pošle GET. Overuje sa hlavičkou `Authorization: Bearer <CRON_SECRET>`, ktorú
 * Vercel pridá sám, ak je premenná nastavená; prihlásený správca sa dostane
 * dnu tiež, aby sa dalo spustenie vyskúšať tlačidlom v paneli.
 *
 * Berie sa dnešok aj zajtrajšok. Keby cron jeden deň vypadol, ten, kto mal mať
 * pripomienku včera, ju dostane aspoň ráno v deň premietania — a text sa podľa
 * dátumu sám prepne zo „zajtra" na „dnes". `reminded_at` zaručí, že opakované
 * spustenie v ten istý deň nepošle nič druhýkrát.
 *
 * Iba potvrdené rezervácie. Ak je deň pred premietaním žiadosť stále v stave
 * „čaká", nie je čo pripomínať — v odpovedi sa preto vypíše zvlášť, nech to
 * správca v paneli vidí.
 */
/*
 * Kto úlohu volá: 'cron' (Vercel s tajomstvom), 'panel' (prihlásený správca)
 * alebo nikto. Rozlišuje sa preto, lebo do tabuľky heartbeat sa zapisuje len
 * skutočný naplánovaný beh — ručné kliknutie v paneli by inak zakrylo, že
 * cron prestal chodiť.
 */
function cronCaller(req) {
  /*
   * `trim()` nie je kozmetika. Tajomstvo sa do premenných dostane kopírovaním
   * a zalomenie riadka na konci sa veze s ním. Vercel taký build odmietne, ale
   * na vlastnom serveri v .env by prešlo a porovnanie by ticho padalo — hodinu
   * by sa hľadalo, prečo cron dostáva 401. V hlavičke medzery okolo hodnoty
   * odstráni už HTTP, takže sa čistí len premenná.
   */
  const secret = (process.env.CRON_SECRET || '').trim();
  if (secret) {
    const header = req.get('Authorization') || '';
    const podany = header.startsWith('Bearer ') ? header.slice(7) : '';
    // Rovnaká dĺžka je podmienka timingSafeEqual, nie zjednodušenie porovnania.
    if (podany.length === secret.length && crypto.timingSafeEqual(Buffer.from(podany), Buffer.from(secret))) {
      return 'cron';
    }
  }
  // Správca sa dostane dnu aj bez tajomstva, nech si vie spustenie vyskúšať.
  if (!isAuthed(req)) return null;
  if (req.method !== 'GET' && req.get('X-Requested-With') !== 'kino-admin') return null;
  return 'panel';
}

/* Zapíše, že úloha prebehla. Zlyhanie zápisu nesmie zhodiť samotnú úlohu. */
async function stampHeartbeat(name, detail) {
  try {
    await db.run(
      `INSERT INTO heartbeat (name, at, detail) VALUES (?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET at = excluded.at, detail = excluded.detail`,
      [name, new Date().toISOString(), detail ? String(detail).slice(0, 200) : null]
    );
  } catch (err) {
    console.error(`heartbeat ${name} sa nezapísal:`, err.message);
  }
}

async function runReminders() {
  const dnes = today();
  const zajtra = addDays(dnes, 1);

  const cakajuce = await db.all(
    "SELECT ref, date, name FROM reservations WHERE date IN (?, ?) AND status = 'pending' ORDER BY date ASC",
    [dnes, zajtra]
  );
  const ciele = await db.all(
    `SELECT * FROM reservations
      WHERE date IN (?, ?) AND status = 'approved' AND reminded_at IS NULL
      ORDER BY date ASC`,
    [dnes, zajtra]
  );

  if (ciele.length === 0) {
    return { ok: true, den: dnes, poslane: 0, preskocene: 0, nepotvrdene: cakajuce, chyby: [] };
  }

  const settings = await getSettings();
  const vysledky = await sendAll(
    ciele.map((r) => ({
      to: r.email,
      toName: r.name,
      ...guestReminder(
        { ref: r.ref, date: r.date, denPred: r.date === zajtra },
        settings
      ),
    }))
  );

  /*
   * Značka sa zapíše len tomu, komu e-mail naozaj odišiel. Keby sa označili
   * všetci, výpadok Brevo by pripomienku ticho zhltol a druhý pokus by už
   * nikdy neprišiel.
   */
  const stamp = new Date().toISOString();
  const chyby = [];
  let poslane = 0;
  for (let i = 0; i < ciele.length; i += 1) {
    if (vysledky[i] && vysledky[i].ok) {
      await db.run('UPDATE reservations SET reminded_at = ? WHERE id = ?', [stamp, ciele[i].id]);
      poslane += 1;
    } else {
      chyby.push({ ref: ciele[i].ref, chyba: vysledky[i]?.detail || vysledky[i]?.error || 'neznáma' });
    }
  }

  return {
    ok: chyby.length === 0,
    den: dnes,
    poslane,
    preskocene: chyby.length,
    nepotvrdene: cakajuce,
    chyby,
  };
}

const remindersRoute = route(async (req, res) => {
  const kto = cronCaller(req);
  if (!kto) {
    res.status(401).json({ error: 'Neoprávnená požiadavka.' });
    return;
  }
  res.set('Cache-Control', 'no-store');
  const vysledok = await runReminders();
  if (kto === 'cron') {
    await stampHeartbeat('reminders', `odoslané ${vysledok.poslane}, nepodarilo sa ${vysledok.preskocene}`);
  }
  res.status(vysledok.ok ? 200 : 502).json(vysledok);
});

// GET pre Vercel Cron, POST pre tlačidlo v paneli.
app.get('/api/cron/reminders', remindersRoute);
app.post('/api/cron/reminders', remindersRoute);

/* ------------------------------------------------ udržiavanie databázy (cron) */

/*
 * Supabase na bezplatnom pláne pozastaví projekt, ktorý za posledných 7 dní
 * nemal dosť databázovej aktivity; podľa dokumentácie na udržanie treba
 * „zopár požiadaviek do databázy každý deň". Mimo sezóny si nikto nič
 * nerezervuje a databázu by budil len ranný cron pripomienok s dvoma
 * dotazmi. To je na hrane.
 *
 * Táto kontrola beží večer, na opačnej strane dňa, a pošle päť samostatných
 * dotazov: čítanie, zápis, overenie zápisu, dotaz na skutočnú tabuľku a
 * upratanie starých záznamov obmedzovača. Zápis je najjednoznačnejšia
 * aktivita, akú databáza pozná.
 *
 * Vercel na nečinnosť nereaguje: funkcie sa spúšťajú na požiadavku a medzi
 * nimi nebežia vôbec, takže nemajú čo zaspať. Denné volanie ho aj tak prebudí.
 *
 * Keď databáza neodpovie, správcovi odíde e-mail s návodom na obnovu — len
 * pri naplánovanom behu; kto klikol v paneli, chybu vidí na obrazovke.
 */

// Najdlhšie okno obmedzovača je hodina; deň je dostatočná rezerva.
const RATE_HITS_KEEP_MS = 24 * 60 * 60 * 1000;

async function runKeepalive(kto) {
  const zaciatok = Date.now();
  // Pri pozastavenej databáze to padne už tu — preto sa init() volá v rámci kontroly.
  await init();

  await db.get('SELECT 1 AS ok');

  const stamp = new Date().toISOString();
  const name = kto === 'cron' ? 'keepalive' : 'keepalive_manual';
  await db.run(
    `INSERT INTO heartbeat (name, at, detail) VALUES (?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET at = excluded.at, detail = excluded.detail`,
    [name, stamp, describe()]
  );

  // Zápis sa overí spätným čítaním. `>=`, lebo súbežný beh mohol medzitým
  // zapísať novší čas — to je v poriadku, nie výpadok.
  const zapisane = await db.get('SELECT at FROM heartbeat WHERE name = ?', [name]);
  if (!zapisane || !(zapisane.at >= stamp)) throw new Error('zápis do databázy sa nepotvrdil');

  const { n } = await db.get('SELECT COUNT(*) AS n FROM reservations');
  const { changes } = await db.run('DELETE FROM rate_hits WHERE at < ?', [
    Date.now() - RATE_HITS_KEEP_MS,
  ]);

  return {
    ok: true,
    kto,
    databaza: describe(),
    dotazov: 5,
    ms: Date.now() - zaciatok,
    rezervacii: Number(n),
    vycistene: changes,
    at: stamp,
  };
}

/*
 * Chyba z ovládača ide do e-mailu aj do odpovede, takže nesmie niesť adresu
 * databázy s heslom. postgres.js ju do správ bežne nedáva, ale istota je
 * lacnejšia než únik.
 */
function cleanDbError(err) {
  return String(err?.message || err || 'neznáma chyba')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[adresa]')
    .slice(0, 300);
}

/*
 * Registrovaný je hore, pred globálnym init() middlewarom (viď komentár tam).
 * Preto nejde cez route() a všetky chyby si zachytáva sám.
 */
async function keepaliveRoute(req, res) {
  res.set('Cache-Control', 'no-store');
  const kto = cronCaller(req);
  if (!kto) {
    res.status(401).json({ error: 'Neoprávnená požiadavka.' });
    return;
  }
  try {
    res.json(await runKeepalive(kto));
  } catch (err) {
    const chyba = cleanDbError(err);
    console.error('udržiavanie databázy zlyhalo:', chyba);
    let upozornenie = false;
    if (kto === 'cron' && adminAddress()) {
      const kedy = new Date().toLocaleString('sk-SK', { timeZone: 'Europe/Bratislava' });
      const odoslane = await sendMail({
        to: adminAddress(),
        ...adminDatabaseDown({ kedy, databaza: describe(), chyba }),
      });
      upozornenie = odoslane.ok;
    }
    // `error` číta panel — bez neho by v hlásení stálo len „Chyba 503".
    res.status(503).json({
      ok: false,
      error: `Databáza neodpovedá: ${chyba}`,
      kto,
      databaza: describe(),
      chyba,
      upozornenie,
    });
  }
}

/* Kedy naplánované úlohy naposledy naozaj prebehli — pre panel. */
app.get(
  '/api/admin/heartbeat',
  requireAdmin,
  route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const zaznamy = {};
    for (const r of await db.all('SELECT name, at, detail FROM heartbeat')) {
      zaznamy[r.name] = { at: r.at, detail: r.detail };
    }
    res.json({ zaznamy, teraz: new Date().toISOString(), databaza: describe() });
  })
);

app.delete(
  '/api/admin/reservations/:id',
  requireAdmin,
  route(async (req, res) => {
    const { changes } = await db.run('DELETE FROM reservations WHERE id = ?', [
      Number(req.params.id),
    ]);
    if (changes === 0) {
      res.status(404).json({ error: 'Rezervácia sa nenašla.' });
      return;
    }
    res.json({ ok: true });
  })
);

/*
 * Presun na náhradný termín. Pôvodný deň sa tým uvoľní späť do kalendára,
 * takže o neho môže požiadať niekto ďalší.
 */
app.post(
  '/api/admin/reservations/:id/move',
  requireAdmin,
  route(async (req, res) => {
    const id = Number(req.params.id);
    const row = await db.get('SELECT * FROM reservations WHERE id = ?', [id]);
    if (!row) {
      res.status(404).json({ error: 'Rezervácia sa nenašla.' });
      return;
    }
    const target = isIsoDate(req.body?.date) ? req.body.date : row.backup_date;
    if (!isIsoDate(target)) {
      res.status(400).json({ error: 'Táto rezervácia nemá náhradný termín. Zadaj dátum.' });
      return;
    }
    const clash = await db.get(
      "SELECT ref FROM reservations WHERE date = ? AND id <> ? AND status IN ('pending','approved')",
      [target, id]
    );
    if (clash) {
      res.status(409).json({ error: `Na ${target} je už aktívna rezervácia ${clash.ref}.` });
      return;
    }

    /*
     * Cieľový deň musí byť naozaj použiteľný. Bez tejto kontroly sa dalo
     * presunúť na ručne zablokovaný deň alebo do minulosti a kalendár potom
     * tvrdil dve veci naraz.
     */
    const cielStav = await dateStatus(target);
    if (!['free', 'taken'].includes(cielStav.status)) {
      const preco = {
        blocked: 'je ručne zablokovaný',
        past: 'je v minulosti alebo príliš blízko',
        offseason: 'je mimo sezóny',
        far: 'je za horizontom rezervácií',
        paused: 'spadá do pozastaveného príjmu',
        invalid: 'nie je platný dátum',
      };
      res.status(400).json({ error: `Termín ${target} ${preco[cielStav.status] || 'nie je dostupný'}.` });
      return;
    }

    /*
     * `reminded_at` sa nuluje: pripomienka mohla odísť na pôvodný dátum a na
     * nový termín musí prísť znova. Rovnako `backup_alert_at` — náhradný
     * termín sa presunom spotreboval a ak si dohodnú nový, upozornenie naň
     * má opäť fungovať.
     */
    await db.run(
      `UPDATE reservations
          SET moved_from = COALESCE(moved_from, date), date = ?, backup_date = NULL,
              reminded_at = NULL, backup_alert_at = NULL, updated_at = ?
        WHERE id = ?`,
      [target, new Date().toISOString(), id]
    );
    const presunuta = await db.get('SELECT * FROM reservations WHERE id = ?', [id]);

    const settings = await getSettings();
    await sendAll([
      {
        to: presunuta.email,
        toName: presunuta.name,
        ...guestMoved(
          {
            ref: presunuta.ref,
            date: presunuta.date,
            backupDate: presunuta.backup_date,
            movedFrom: row.date,
          },
          settings
        ),
      },
    ]);

    res.json({ reservation: presunuta });
  })
);

/* Odovzdávací a preberací zoznam. Položky sa ukladajú ako JSON pole názvov. */
app.post(
  '/api/admin/reservations/:id/handover',
  requireAdmin,
  route(async (req, res) => {
    const id = Number(req.params.id);
    const row = await db.get('SELECT * FROM reservations WHERE id = ?', [id]);
    if (!row) {
      res.status(404).json({ error: 'Rezervácia sa nenašla.' });
      return;
    }
    const phase = req.body?.phase === 'return' ? 'return' : 'handout';
    const items = Array.isArray(req.body?.items)
      ? JSON.stringify(req.body.items.slice(0, 40).map((v) => String(v).slice(0, 60)))
      : null;
    const note =
      typeof req.body?.conditionNote === 'string'
        ? req.body.conditionNote.slice(0, 1000)
        : row.condition_note;
    const stamp = new Date().toISOString();

    await db.run(
      phase === 'handout'
        ? 'UPDATE reservations SET handout_at = ?, handout_items = ?, condition_note = ?, updated_at = ? WHERE id = ?'
        : 'UPDATE reservations SET return_at = ?, return_items = ?, condition_note = ?, updated_at = ? WHERE id = ?',
      [stamp, items, note, stamp, id]
    );
    res.json({ reservation: await db.get('SELECT * FROM reservations WHERE id = ?', [id]) });
  })
);

/* ------------------------------------------------------- blokované termíny */

app.get(
  '/api/admin/blackouts',
  requireAdmin,
  route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ blackouts: await db.all('SELECT * FROM blackouts ORDER BY date ASC') });
  })
);

app.post(
  '/api/admin/blackouts',
  requireAdmin,
  /*
   * Blokuje sa rozsah dní. Dovolenka ani servis netrvajú jeden večer a klikať
   * dva týždne po jednom bolo zbytočné trápenie. Bez koncového dátumu ide
   * o jediný deň, takže staršie volania fungujú ďalej.
   */
  route(async (req, res) => {
    const from = req.body?.date;
    const to = req.body?.dateTo || from;
    if (!isIsoDate(from) || !isIsoDate(to)) {
      res.status(400).json({ error: 'Neplatný dátum.' });
      return;
    }
    if (to < from) {
      res.status(400).json({ error: 'Koniec rozsahu je pred jeho začiatkom.' });
      return;
    }
    const dlzka = daysBetween(from, to) + 1;
    if (dlzka > 120) {
      res.status(400).json({ error: 'Naraz sa dá zablokovať najviac 120 dní.' });
      return;
    }

    const dni = [];
    for (let i = 0; i < dlzka; i += 1) dni.push(addDays(from, i));

    /*
     * Celý rozsah sa overí naraz. Zablokovať polovicu a na strede skončiť
     * chybou by nechalo kalendár v stave, ktorý správca nečakal.
     */
    const obsadene = await db.all(
      `SELECT date, ref FROM reservations
        WHERE date >= ? AND date <= ? AND status IN ('pending','approved')
        ORDER BY date ASC`,
      [from, to]
    );
    if (obsadene.length) {
      const zoznam = obsadene.map((r) => `${r.date} (${r.ref})`).join(', ');
      res.status(409).json({
        error:
          obsadene.length === 1
            ? `Na ${zoznam} je aktívna rezervácia.`
            : `V rozsahu sú aktívne rezervácie: ${zoznam}.`,
      });
      return;
    }

    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 200) : null;
    const now = new Date().toISOString();
    await db.tx(async (tx) => {
      for (const den of dni) {
        await tx.run(
          'INSERT INTO blackouts (date, reason, created_at) VALUES (?, ?, ?) ON CONFLICT (date) DO UPDATE SET reason = excluded.reason',
          [den, reason, now]
        );
      }
    });
    // Zavretý deň mohol byť pre niekoho náhradným termínom.
    const upozornenia = await alertBackupHolders(dni, { reason: 'blackout' });
    res.status(201).json({ ok: true, pocet: dni.length, upozornenia: upozornenia.poslane });
  })
);

app.delete(
  '/api/admin/blackouts/:id',
  requireAdmin,
  route(async (req, res) => {
    const { changes } = await db.run('DELETE FROM blackouts WHERE id = ?', [Number(req.params.id)]);
    if (changes === 0) {
      res.status(404).json({ error: 'Blokácia sa nenašla.' });
      return;
    }
    res.json({ ok: true });
  })
);

/* ----------------------------------------- pravidlá termínov a blokovanie */

app.get(
  '/api/admin/slot-rules',
  requireAdmin,
  route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ rules: await db.all('SELECT * FROM slot_rules ORDER BY date ASC') });
  })
);

app.post(
  '/api/admin/slot-rules',
  requireAdmin,
  route(async (req, res) => {
    const { date, scope } = req.body || {};
    if (!isIsoDate(date)) {
      res.status(400).json({ error: 'Neplatný dátum.' });
      return;
    }
    if (!SCOPES.includes(scope)) {
      res.status(400).json({ error: 'Neznáme určenie termínu.' });
      return;
    }
    await db.run(
      'INSERT INTO slot_rules (date, scope, created_at) VALUES (?, ?, ?) ON CONFLICT (date) DO UPDATE SET scope = excluded.scope',
      [date, scope, new Date().toISOString()]
    );
    res.status(201).json({ ok: true });
  })
);

app.delete(
  '/api/admin/slot-rules/:date',
  requireAdmin,
  route(async (req, res) => {
    const { changes } = await db.run('DELETE FROM slot_rules WHERE date = ?', [req.params.date]);
    if (changes === 0) {
      res.status(404).json({ error: 'Pravidlo sa nenašlo.' });
      return;
    }
    res.json({ ok: true });
  })
);

app.get(
  '/api/admin/blocklist',
  requireAdmin,
  route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ entries: await db.all('SELECT * FROM blocklist ORDER BY created_at DESC') });
  })
);

app.post(
  '/api/admin/blocklist',
  requireAdmin,
  route(async (req, res) => {
    const zadane = typeof req.body?.value === 'string' ? req.body.value.trim().toLowerCase() : '';
    if (zadane.length < 5) {
      res.status(400).json({ error: 'Zadaj telefón alebo e-mail.' });
      return;
    }
    /*
     * Telefón sa ukladá v rovnakom tvare, v akom sa ukladá pri žiadosti.
     * Inak by zápis „0905 111 222" nikdy nesadol na uložené „+421905111222"
     * a blokovanie telefónov by ticho nefungovalo.
     */
    const value = zadane.includes('@') ? zadane : normalisePhone(zadane) || zadane;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 200) : null;
    await db.run(
      'INSERT INTO blocklist (value, reason, created_at) VALUES (?, ?, ?) ON CONFLICT (value) DO UPDATE SET reason = excluded.reason',
      [value, reason, new Date().toISOString()]
    );
    res.status(201).json({ ok: true });
  })
);

app.delete(
  '/api/admin/blocklist/:id',
  requireAdmin,
  route(async (req, res) => {
    const { changes } = await db.run('DELETE FROM blocklist WHERE id = ?', [Number(req.params.id)]);
    if (changes === 0) {
      res.status(404).json({ error: 'Záznam sa nenašiel.' });
      return;
    }
    res.json({ ok: true });
  })
);

/* --------------------------------------------------------------- nastavenia */

app.get(
  '/api/admin/settings',
  requireAdmin,
  route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ settings: await getSettings() });
  })
);

app.patch(
  '/api/admin/settings',
  requireAdmin,
  route(async (req, res) => {
    const patch = {};
    for (const key of SETTING_KEYS) {
      if (req.body && Object.hasOwn(req.body, key)) patch[key] = req.body[key];
    }
    if (patch.season_start && !/^\d{2}-\d{2}$/.test(patch.season_start)) {
      res.status(400).json({ error: 'Začiatok sezóny zadaj v tvare MM-DD.' });
      return;
    }
    if (patch.season_end && !/^\d{2}-\d{2}$/.test(patch.season_end)) {
      res.status(400).json({ error: 'Koniec sezóny zadaj v tvare MM-DD.' });
      return;
    }
    if (patch.default_scope && !SCOPES.includes(patch.default_scope)) {
      res.status(400).json({ error: 'Neznáme predvolené určenie termínov.' });
      return;
    }

    /*
     * Číselné a časové nastavenia treba overiť, inak sa uloží čokoľvek.
     * Z „abc" vznikne pri čítaní NaN, z NaN vznikne neplatný dátum a celý
     * kalendár sa rozsype na NaN-NaN-NaN. Zo správcovského preklepu by sa
     * tak stal výpadok verejnej stránky.
     */
    const cisla = [
      ['lead_days', 0, 60, 'Lehota vopred musí byť číslo od 0 do 60 dní.'],
      ['horizon_days', 1, 730, 'Horizont musí byť číslo od 1 do 730 dní.'],
    ];
    for (const [key, min, max, sprava] of cisla) {
      if (!Object.hasOwn(patch, key)) continue;
      const n = Number(String(patch[key]).trim());
      if (!Number.isInteger(n) || n < min || n > max) {
        res.status(400).json({ error: sprava });
        return;
      }
      patch[key] = String(n);
    }

    for (const key of ['pickup_time', 'return_time']) {
      if (!Object.hasOwn(patch, key)) continue;
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(patch[key]).trim())) {
        res.status(400).json({ error: 'Čas zadaj v tvare HH:MM, napríklad 17:00.' });
        return;
      }
      patch[key] = String(patch[key]).trim();
    }

    for (const [key, sprava] of [
      ['season_start', 'Začiatok'],
      ['season_end', 'Koniec'],
    ]) {
      if (!Object.hasOwn(patch, key)) continue;
      const [m, d] = String(patch[key]).split('-').map(Number);
      if (m < 1 || m > 12 || d < 1 || d > 31) {
        res.status(400).json({ error: `${sprava} sezóny nie je platný dátum.` });
        return;
      }
    }

    if (Object.hasOwn(patch, 'home_municipality') && String(patch.home_municipality).trim().length < 2) {
      // Prázdna obec by zamkla všetky termíny vyhradené Ulačanom.
      res.status(400).json({ error: 'Domácu obec nechaj vyplnenú.' });
      return;
    }

    if (Object.hasOwn(patch, 'paused') && !['0', '1'].includes(String(patch.paused))) {
      res.status(400).json({ error: 'Pozastavenie môže byť len zapnuté alebo vypnuté.' });
      return;
    }
    if (patch.oz_iban && !/^SK\d{22}$/.test(String(patch.oz_iban).replace(/\s+/g, ''))) {
      res.status(400).json({ error: 'IBAN musí byť slovenský, v tvare SK a 22 číslic.' });
      return;
    }
    res.json({ settings: await setSettings(patch) });
  })
);

const CSV_COLUMNS = [
  ['ref', 'Značka'],
  ['date', 'Termín'],
  ['backup_date', 'Náhradný termín'],
  ['moved_from', 'Presunuté z'],
  ['status', 'Stav'],
  ['name', 'Meno'],
  ['phone', 'Telefón'],
  ['email', 'E-mail'],
  ['municipality', 'Obec'],
  ['address', 'Adresa'],
  ['note', 'Poznámka'],
  ['admin_note', 'Interná poznámka'],
  ['handout_at', 'Prevzaté'],
  ['return_at', 'Vrátené'],
  ['condition_note', 'Stav vybavenia'],
  ['created_at', 'Vytvorené'],
];

app.get(
  '/api/admin/export.csv',
  requireAdmin,
  route(async (req, res) => {
    const rows = await db.all('SELECT * FROM reservations ORDER BY date ASC');
    /*
     * Bunka, ktorá začína na = + - alebo @, je pre Excel vzorec, nie text.
     * Meno „=cmd|…" by sa pri otvorení exportu pokúsilo niečo vykonať, a údaje
     * v ňom píše ktokoľvek z formulára. Apostrof pred takou bunkou z nej robí
     * text; ostatné bunky zostávajú nedotknuté.
     */
    const escape = (v) => {
      const s = String(v ?? '');
      const bezpecne = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return `"${bezpecne.replace(/"/g, '""')}"`;
    };
    const csv = [
      CSV_COLUMNS.map(([, label]) => escape(label)).join(';'),
      ...rows.map((row) => CSV_COLUMNS.map(([key]) => escape(row[key])).join(';')),
    ].join('\r\n');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="rezervacie-${today()}.csv"`);
    // BOM, aby Excel korektne otvoril diakritiku.
    res.send(`﻿${csv}`);
  })
);

/* ----------------------------------------------------------------- static */

/*
 * Na Verceli statiku obsluhuje CDN a sem sa dostanú len /api/*. Lokálne
 * si ju vezme na starosť Express, aby `npm start` stačil na plnú stránku.
 */
export function mountStatic() {
  app.use(
    express.static(publicDir, {
      maxAge: '1h',
      setHeaders(res, filePath) {
        if (/[\\/](media|fonts|vendor)[\\/]/.test(filePath)) {
          res.set('Cache-Control', 'public, max-age=2592000, immutable');
        }
        if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-cache');
      },
    })
  );
  app.get('/spravca', (req, res) => res.sendFile(path.join(publicDir, 'spravca.html')));
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({ error: 'Nenájdené.' });
      return;
    }
    res.status(404).sendFile(path.join(publicDir, '404.html'));
  });
}

export function mountErrors() {
  app.use((err, req, res, _next) => {
    console.error('[chyba]', err);
    if (res.headersSent) return;
    res.status(500);
    if (req.path.startsWith('/api/')) {
      res.json({ error: 'Na serveri nastala chyba. Skús to prosím znova.' });
    } else {
      res.send('Na serveri nastala chyba.');
    }
  });
}
