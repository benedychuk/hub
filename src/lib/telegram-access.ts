import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { InlineKeyboard } from "grammy";
import { db, schema } from "@/db";
import { getBot, BOT_KEY } from "./bot";
import { fillVars, hasVars } from "./vars";
import { accessGraceHours, accessEnd, subscriptionAllows, ZEN_GRACE_HOURS } from "./access-rule";

const { resources, entitlements, memberships, identities, persons, events, subscriptions, plans, settings } = schema;

export type ChannelConfig = {
  chatId?: string; joinMode?: "invite" | "request"; inviteTtlHours?: number; graceDays?: number; // graceDays застаріле: діє спільний грейс у годинах з Налаштування → Оплати
  inviteText?: string; kickText?: string; remindDays?: number; note?: string;
  enforce?: boolean; // автоматика доступу: посилання тим, хто має право, і виключення тих, хто не має. Вимкнено = лише спостереження
  // захищені від автоматики: учасниці, якими керує ZenEdu. Hub їх ніколи не виключає і схвалює їхні заявки
  protectedTgIds?: number[];
  protectZenActive?: boolean; // також усі з чинною підпискою ZenEdu (за імпортом); не задано = увімкнено
};

const ZEN_LIVE = ["active", "trialing", "past_due"];
const protectZen = (cfg: ChannelConfig) => cfg.protectZenActive !== false;
const idList = (cfg: ChannelConfig) => (cfg.protectedTgIds ?? []).filter((n) => Number.isSafeInteger(n) && n > 0);
/** Людина під захистом ZenEdu в цьому каналі: є в списку або має чинну підписку ZenEdu. */
export async function isProtected(cfg: ChannelConfig, personId: number | null, telegramUserId: number) {
  if (idList(cfg).includes(telegramUserId)) return true;
  if (!protectZen(cfg) || !personId) return false;
  const [s] = await db().select({ id: subscriptions.id }).from(subscriptions).where(and(eq(subscriptions.personId, personId), eq(subscriptions.source, "zenedu"), or(inArray(subscriptions.status, ZEN_LIVE), gt(subscriptions.currentPeriodEnd, new Date(Date.now() - ZEN_GRACE_HOURS * 3600_000))))).limit(1);
  return Boolean(s);
}
/** SQL-умова «людина m.person_id / p.telegram_user_id НЕ захищена» для вибірок виключення й статистики. */
function notProtectedSql(cfg: ChannelConfig) {
  const ids = idList(cfg);
  const byList = ids.length ? sql`and p.telegram_user_id <> all(${sql.raw(`array[${ids.join(",")}]::bigint[]`)})` : sql``;
  const byZen = protectZen(cfg) ? sql`and not exists (select 1 from subscriptions zs where zs.person_id = m.person_id and zs.source = 'zenedu' and (zs.status in ('active','trialing','past_due') or zs.current_period_end > now() - ${ZEN_GRACE_HOURS} * interval '1 hour'))` : sql``;
  return sql`${byList} ${byZen} and ${HUB_MANAGED}`;
}
/**
 * Людина, якою в цьому чаті керує Hub: колись мала тут право в Hub (за оффером чи вручну, зокрема вже забране)
 * або зайшла за посиланням, яке видав Hub (назва pN). Решта (хто зайшов за посиланням ZenEdu чи іншим) — не Hub:
 * дані ZenEdu оновлюються раз на добу, тож нову учасницю ZenEdu Hub не має права вважати «без доступу».
 */
const HUB_MANAGED = sql`(exists (select 1 from entitlements he where he.person_id = m.person_id and he.resource_key = m.resource_key)
  or exists (select 1 from events hv where hv.person_id = m.person_id and hv.type = 'channel.joined' and hv.payload->>'resource' = m.resource_key and hv.payload->>'via' ~ '^p[0-9]+$'))`;
export async function hubManaged(personId: number, resourceKey: string) {
  const r = await db().execute(sql`select ${HUB_MANAGED} as ok from (select ${personId}::int as person_id, ${resourceKey}::text as resource_key) m`);
  return Boolean((r.rows[0] as { ok?: boolean } | undefined)?.ok);
}

const CHANNEL_KINDS = ["telegram_channel", "telegram_group"];

async function channelResources() {
  const rows = await db().select().from(resources).where(and(inArray(resources.kind, CHANNEL_KINDS), eq(resources.isActive, true)));
  return rows.map((r) => ({ r, cfg: (r.config ?? {}) as ChannelConfig })).filter((x) => x.cfg.chatId);
}
/** Лише канали, де власник явно увімкнув автоматику доступу. */
async function enforcedResources() { return (await channelResources()).filter((x) => x.cfg.enforce === true); }

async function sendTo(personId: number, text: string, kb?: InlineKeyboard) {
  const [idn] = await db().select().from(identities).where(and(eq(identities.personId, personId), eq(identities.botKey, BOT_KEY)));
  if (!idn?.chatId || idn.blockedAt) return false;
  if (hasVars(text)) { const [p] = await db().select().from(persons).where(eq(persons.id, personId)); text = fillVars(text, p); }
  await getBot().api.sendMessage(idn.chatId, text, { reply_markup: kb, link_preview_options: { is_disabled: true } });
  return true;
}

/** Чинне право людини на ресурс (ручне або з підписки Hub). */
export async function hasEntitlement(personId: number, resourceKey: string) {
  const now = new Date();
  const [e] = await db().select({ id: entitlements.id }).from(entitlements)
    .where(and(eq(entitlements.personId, personId), eq(entitlements.resourceKey, resourceKey), isNull(entitlements.revokedAt), or(isNull(entitlements.validUntil), gt(entitlements.validUntil, now)))).limit(1);
  return Boolean(e);
}

/**
 * Породжує права з активних підписок Hub (тариф → права) і закриває їх, коли підписка завершилась.
 * Права з джерелом subscription живуть рівно стільки, скільки період плюс grace ресурсу.
 */
export async function syncEntitlementsFromSubscriptions() {
  const d = db();
  const rows = await d.select({ s: subscriptions, ents: plans.entitlements }).from(subscriptions).innerJoin(plans, eq(plans.id, subscriptions.planId))
    .where(eq(subscriptions.source, "hub"));
  // усі чинні права з підписок одним запитом (раніше — окремий запит на кожну підписку й кожне право щохвилини:
  // з ростом кількості підписок тік не вкладався в ліміт функції)
  const open = await d.select().from(entitlements).where(and(sql`${entitlements.subscriptionId} is not null`, isNull(entitlements.revokedAt)));
  const bySub = new Map<number, (typeof open)[number][]>();
  for (const e of open) { const l = bySub.get(e.subscriptionId!) ?? []; l.push(e); bySub.set(e.subscriptionId!, l); }
  const grace = await accessGraceHours(); const now = new Date();
  let granted = 0, closed = 0;
  for (const { s, ents } of rows) { const r = await syncSubEntitlements(s, ents, grace, now, bySub.get(s.id) ?? []); granted += r.granted; closed += r.closed; }
  return { granted, closed };
}
/** Те саме для однієї підписки (після ручного списання: без перерахунку всіх підписок Hub). */
export async function syncEntitlementsForSubscription(subId: number) {
  const d = db();
  const [row] = await d.select({ s: subscriptions, ents: plans.entitlements }).from(subscriptions).innerJoin(plans, eq(plans.id, subscriptions.planId)).where(eq(subscriptions.id, subId));
  if (!row) return { granted: 0, closed: 0 };
  const open = await d.select().from(entitlements).where(and(eq(entitlements.subscriptionId, subId), isNull(entitlements.revokedAt)));
  return syncSubEntitlements(row.s, row.ents, await accessGraceHours(), new Date(), open);
}
async function syncSubEntitlements(s: typeof subscriptions.$inferSelect, ents: Record<string, string> | null, grace: number, now: Date, open: (typeof entitlements.$inferSelect)[]) {
  const d = db(); let granted = 0, closed = 0;
    // єдине правило: активна підписка або грейс після кінця періоду; пауза закриває одразу
    const allowed = subscriptionAllows(s, grace, now);
    const until = accessEnd(s, grace);
    for (const key of Object.keys(ents ?? {})) {
      const ex = open.find((e) => e.personId === s.personId && e.resourceKey === key);
      if (allowed) {
        if (!ex) { await d.insert(entitlements).values({ personId: s.personId, resourceKey: key, subscriptionId: s.id, grantedBy: "subscription", quota: ents?.[key] || null, validUntil: until }); granted++; }
        else if ((ex.validUntil?.getTime() ?? 0) !== (until?.getTime() ?? 0)) await d.update(entitlements).set({ validUntil: until }).where(eq(entitlements.id, ex.id));
      } else if (ex) { await d.update(entitlements).set({ revokedAt: now }).where(eq(entitlements.id, ex.id)); closed++; }
    }
    // права, які прибрали з оффера, але зберегли тим, хто вже оплатив: живуть разом із підпискою (продовження подовжує, кінець закриває)
    const kept = open.filter((e) => e.grantedBy === "grandfathered");
    for (const ex of kept) {
      if (ents && ex.resourceKey in ents) continue; // право знову в оффері — ним керує цикл вище
      if (!allowed) { await d.update(entitlements).set({ revokedAt: now }).where(eq(entitlements.id, ex.id)); closed++; }
      else if ((ex.validUntil?.getTime() ?? 0) !== (until?.getTime() ?? 0)) await d.update(entitlements).set({ validUntil: until }).where(eq(entitlements.id, ex.id));
    }
  return { granted, closed };
}

/** Видає одноразове посилання в канал усім, хто має право, але ще не в каналі. */
/** Одне запрошення в канал: одноразове посилання (або за заявкою), повідомлення в бот, запис у memberships. true — доставлено, false — бот не запущено, null — помилка Telegram. */
/**
 * Перед запрошенням питаємо Telegram, у якому стані людина в чаті:
 *  - уже в чаті — посилання не потрібне, лише виправляємо запис (дані Hub могли застаріти);
 *  - заблокована (status kicked) — знімаємо блокування. Бот ZenEdu після кінця підписки блокує людину в каналі,
 *    а заблокованій Telegram показує будь-яке запрошення як недійсне: так колишні учасниці ZenEdu, що оплатили в Hub,
 *    отримували «неактивне» посилання. unbanChatMember з only_if_banned не чіпає тих, хто не заблокований.
 * Telegram недоступний — повертаємо unknown, і далі все йде як раніше.
 */
export async function prepareForInvite(cfg: ChannelConfig, resourceKey: string, pid: number): Promise<"in_chat" | "unbanned" | "ok" | "unknown"> {
  const d = db();
  const [p] = await d.select({ tg: persons.telegramUserId }).from(persons).where(eq(persons.id, pid));
  const tg = Number(p?.tg ?? 0); if (!tg || !cfg.chatId) return "unknown";
  let st: string;
  try { st = (await getBot().api.getChatMember(cfg.chatId, tg)).status; } catch { return "unknown"; }
  if (["member", "administrator", "creator", "restricted"].includes(st)) {
    const now = new Date();
    await d.insert(memberships).values({ personId: pid, resourceKey, status: "joined", joinedAt: now, lastCheckedAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: [memberships.personId, memberships.resourceKey], set: { status: "joined", lastCheckedAt: now, updatedAt: now } });
    return "in_chat";
  }
  if (st === "kicked") {
    try {
      await getBot().api.unbanChatMember(cfg.chatId, tg, { only_if_banned: true });
      await d.insert(events).values({ personId: pid, type: "channel.unbanned", source: "hub", payload: { resource: resourceKey, reason: "banned_before_invite" } });
      return "unbanned";
    } catch (e) {
      await d.insert(events).values({ personId: pid, type: "channel.unban_failed", source: "hub", payload: { resource: resourceKey, error: String(e).slice(0, 200) } });
      return "unknown";
    }
  }
  return "ok";
}

async function inviteOne(r: { key: string; name: string }, cfg: ChannelConfig, pid: number, custom?: { text: string; label: string }): Promise<boolean | null | "in_chat"> {
  const d = db(); const bot = getBot(); const now = new Date();
  const state = await prepareForInvite(cfg, r.key, pid);
  if (state === "in_chat") return "in_chat";
  try {
    const ttl = Number(cfg.inviteTtlHours ?? 24);
    const expire = Math.floor(now.getTime() / 1000) + ttl * 3600;
    const link = cfg.joinMode === "request"
      ? await bot.api.createChatInviteLink(cfg.chatId!, { name: `p${pid}`, expire_date: expire, creates_join_request: true })
      : await bot.api.createChatInviteLink(cfg.chatId!, { name: `p${pid}`, expire_date: expire, member_limit: 1 });
    const text = custom ? `${custom.text}\n\nПосилання одноразове і діє ${ttl} год.` : (cfg.inviteText || `Доступ відкрито: ${r.name}.\nПосилання одноразове і діє ${ttl} год.`);
    const ok = await sendTo(pid, text, new InlineKeyboard().url(custom?.label ?? `Увійти: ${r.name}`, link.invite_link));
    const row = { status: "invited", inviteLink: link.invite_link, inviteExpiresAt: new Date(expire * 1000), invitedAt: now, note: ok ? null : "людина не запускала Hub-бот, посилання не доставлено", updatedAt: now };
    await d.insert(memberships).values({ personId: pid, resourceKey: r.key, ...row }).onConflictDoUpdate({ target: [memberships.personId, memberships.resourceKey], set: row });
    await d.insert(events).values({ personId: pid, type: ok ? "channel.invited" : "channel.invite_undelivered", source: "hub", payload: { resource: r.key } });
    return ok;
  } catch (e) {
    await d.insert(events).values({ personId: pid, type: "channel.invite_failed", source: "hub", payload: { resource: r.key, error: String(e).slice(0, 200) } });
    return null;
  }
}
/** Канали й групи серед ресурсів оффера (незалежно від автоматики доступу). */
export async function channelKeysOf(keys: string[]) {
  return (await channelResources()).filter((x) => keys.includes(x.r.key)).map((x) => x.r.key);
}
/** Канали з увімкненою автоматикою доступу серед ресурсів оффера: саме туди Hub сам надсилає посилання. */
export async function enforcedChannelKeys(keys: string[]) {
  return (await enforcedResources()).filter((x) => keys.includes(x.r.key)).map((x) => x.r.key);
}
/** Одразу після оплати: посилання в канали оффера (лише з увімкненою автоматикою), якщо людина ще не в каналі. */
export async function inviteAfterPayment(personId: number, keys: string[]) {
  let sent = 0;
  for (const { r, cfg } of (await enforcedResources()).filter((x) => keys.includes(x.r.key))) {
    if (!(await hasEntitlement(personId, r.key))) continue;
    // запис «у каналі» в Hub міг застаріти (людину виключив інший бот, напр. ZenEdu): стан перевіряє inviteOne в Telegram
    const ok = await inviteOne(r, cfg, personId);
    if (ok === "in_chat") await sendTo(personId, `Ви вже в «${r.name}» — доступ продовжено.`).catch(() => null);
    else if (ok) sent++;
  }
  return sent;
}
/**
 * Привітання з кнопкою переходу в канал/групу оффера (явна дія адміністратора, тож і без увімкненої автоматики доступу,
 * як «Запросити» з картки). Якщо людина вже в каналі — те саме привітання без одноразового посилання. Повертає, чи доставлено.
 */
export async function welcomeToChannels(personId: number, keys: string[], text: string, label: string) {
  const list = (await channelResources()).filter((x) => keys.includes(x.r.key) && x.cfg.chatId);
  if (!list.length) return sendTo(personId, text).catch(() => false);
  let delivered = false;
  for (const { r, cfg } of list) {
    if (!(await hasEntitlement(personId, r.key))) continue;
    const ok = await inviteOne(r, cfg, personId, { text, label });
    if (ok === "in_chat") delivered = (await sendTo(personId, text).catch(() => false)) || delivered;
    else if (ok) delivered = true;
  }
  return delivered;
}
/** Запрошення вручну з картки людини: працює і без увімкненої автоматики, бо це явна дія адміністратора; людина має мати право на ресурс. */
export async function inviteNow(personId: number, resourceKey: string) {
  const res = (await channelResources()).find((x) => x.r.key === resourceKey);
  if (!res?.cfg.chatId) return { ok: false as const, reason: "Канал не підключено" };
  if (!(await hasEntitlement(personId, resourceKey))) return { ok: false as const, reason: "У людини немає права на цей канал: спершу видайте доступ" };
  const ok = await inviteOne(res.r, res.cfg, personId);
  if (ok === "in_chat") return { ok: false as const, reason: "Людина вже в каналі: посилання не потрібне" };
  return ok === true ? { ok: true as const } : ok === false ? { ok: false as const, reason: "Людина не запускала Hub-бот: посилання нікуди доставити" } : { ok: false as const, reason: "Telegram не дав створити посилання: перевірте права бота в каналі" };
}

export async function processGrants(limit = 30) {
  const d = db();
  let invited = 0, skipped = 0, failed = 0;
  for (const { r, cfg } of await enforcedResources()) {
    const due = await d.execute(sql`
      select distinct e.person_id from entitlements e
      left join memberships m on m.person_id = e.person_id and m.resource_key = e.resource_key
      where e.resource_key = ${r.key} and e.revoked_at is null and (e.valid_until is null or e.valid_until > now())
        and (m.id is null or m.status in ('none','left','kicked') or (m.status = 'invited' and m.invite_expires_at < now()))
        -- виключив інший адміністратор (напр., бот ZenEdu) після нашого запрошення: автоматично не повторюємо, щоб не ходити по колу; видно в «Конфліктах ZenEdu і Hub»
        and (not exists (select 1 from events x where x.person_id = e.person_id and x.type = 'channel.removed_by_other' and x.payload->>'resource' = ${r.key} and x.created_at > coalesce(m.invited_at, '-infinity'::timestamptz))
          -- переведена з ZenEdu (дні перенесено в Hub): ZenEdu виключає її, коли закінчується скасована там підписка, — Hub запрошує знову,
          -- але не більше одного разу після переведення, щоб не ходити по колу, якщо ZenEdu продовжить виключати
          or (exists (select 1 from events cv where cv.person_id = e.person_id and cv.type = 'subscription.zen_carryover')
            and (select count(*) from events x2 where x2.person_id = e.person_id and x2.type = 'channel.removed_by_other' and x2.payload->>'resource' = ${r.key}
              and x2.created_at > (select max(cv2.created_at) from events cv2 where cv2.person_id = e.person_id and cv2.type = 'subscription.zen_carryover')) <= 1))
      limit ${limit}`);
    for (const row of due.rows as { person_id: number }[]) {
      const ok = await inviteOne(r, cfg, row.person_id);
      if (ok === true || ok === "in_chat") invited++; else if (ok === false) skipped++; else failed++;
      await new Promise((res) => setTimeout(res, 60));
    }
  }
  return { invited, skipped, failed };
}

const NO_RIGHT = sql`not exists (select 1 from entitlements e where e.person_id = m.person_id and e.resource_key = m.resource_key and e.revoked_at is null and (e.valid_until is null or e.valid_until > now()))`;
/** Відкликає посилання-запрошення в Telegram: ним більше ніхто не зайде. Помилку (посилання вже недійсне) ігноруємо. */
async function revokeLink(chatId: string, link: string | null | undefined) {
  if (!link) return;
  await getBot().api.revokeChatInviteLink(chatId, link).catch(() => null);
}

/**
 * Виключає з каналу тих, хто в ньому, але права більше не має, і відкликає видані їм посилання
 * (посилання з member_limit: 1 знову спрацьовує, щойно людина вийшла, тож без відкликання вона повернулась би ним самим).
 * Людина може повернутись за новим посиланням, коли знову матиме право.
 */
export async function processRevocations(limit = 30) {
  const d = db();
  const bot = getBot();
  let kicked = 0, failed = 0, linksRevoked = 0;
  for (const { r, cfg } of await enforcedResources()) {
    const links = await d.execute(sql`
      select m.id, m.invite_link from memberships m
      where m.resource_key = ${r.key} and m.invite_link is not null and m.status <> 'joined' and ${NO_RIGHT}
      limit ${limit}`);
    for (const row of links.rows as { id: number; invite_link: string }[]) {
      await revokeLink(cfg.chatId!, row.invite_link);
      await d.update(memberships).set({ inviteLink: null, inviteExpiresAt: null, status: sql`case when ${memberships.status} = 'invited' then 'none' else ${memberships.status} end`, updatedAt: new Date() }).where(eq(memberships.id, row.id));
      linksRevoked++;
    }
    const due = await d.execute(sql`
      select m.person_id, p.telegram_user_id, m.invite_link from memberships m join persons p on p.id = m.person_id
      where m.resource_key = ${r.key} and m.status = 'joined' and ${NO_RIGHT}
        ${notProtectedSql(cfg)}
      limit ${limit}`);
    for (const row of due.rows as { person_id: number; telegram_user_id: number; invite_link: string | null }[]) {
      try {
        await revokeLink(cfg.chatId!, row.invite_link); // спершу посилання, щоб ним не можна було одразу зайти знову
        await bot.api.banChatMember(cfg.chatId!, row.telegram_user_id);
        await bot.api.unbanChatMember(cfg.chatId!, row.telegram_user_id, { only_if_banned: true });
        await d.update(memberships).set({ status: "kicked", kickedAt: new Date(), inviteLink: null, inviteExpiresAt: null, updatedAt: new Date() }).where(and(eq(memberships.personId, row.person_id), eq(memberships.resourceKey, r.key)));
        await d.insert(events).values({ personId: row.person_id, type: "channel.kicked", source: "hub", payload: { resource: r.key } });
        await sendTo(row.person_id, cfg.kickText || `Термін доступу до «${r.name}» завершився. Щоб повернутись, поновіть підписку: /plans`).catch(() => null);
        kicked++;
      } catch (e) {
        failed++;
        await d.insert(events).values({ personId: row.person_id, type: "channel.kick_failed", source: "hub", payload: { resource: r.key, error: String(e).slice(0, 200) } });
      }
      await new Promise((res) => setTimeout(res, 60));
    }
  }
  return { kicked, failed, linksRevoked };
}

/** Звірка: питаємо Telegram про кожного, хто за нашими даними в каналі. */
export async function reconcile(limit = 200) {
  const d = db();
  const bot = getBot();
  let checked = 0, fixed = 0;
  for (const { r, cfg } of await channelResources()) {
    const rows = await d.select({ m: memberships, tg: persons.telegramUserId }).from(memberships).innerJoin(persons, eq(persons.id, memberships.personId))
      .where(and(eq(memberships.resourceKey, r.key), inArray(memberships.status, ["joined", "invited"]))).orderBy(sql`${memberships.lastCheckedAt} asc nulls first`).limit(limit); // давно не перевірені першими: з понад 200 учасницями інакше щодня перевірялись би ті самі
    for (const { m, tg } of rows) {
      try {
        const cm = await bot.api.getChatMember(cfg.chatId!, tg);
        const inChat = ["member", "administrator", "creator", "restricted"].includes(cm.status);
        const next = inChat ? "joined" : m.status === "joined" ? (cm.status === "kicked" ? "kicked" : "left") : m.status;
        if (next !== m.status) { fixed++; await d.update(memberships).set({ status: next, joinedAt: inChat ? m.joinedAt ?? new Date() : m.joinedAt, leftAt: next === "left" ? new Date() : m.leftAt, lastCheckedAt: new Date(), updatedAt: new Date() }).where(eq(memberships.id, m.id)); }
        else await d.update(memberships).set({ lastCheckedAt: new Date() }).where(eq(memberships.id, m.id));
        checked++;
      } catch { /* людина невідома чату — лишаємо як є */ }
      await new Promise((res) => setTimeout(res, 40));
    }
  }
  await d.insert(settings).values({ key: "reconcile.last", value: { at: new Date().toISOString(), checked, fixed } }).onConflictDoUpdate({ target: settings.key, set: { value: { at: new Date().toISOString(), checked, fixed }, updatedAt: new Date() } });
  return { checked, fixed };
}

/** Обробка апдейту chat_member: вступ або вихід учасника. */
export async function onChatMember(chatId: number, user: { id: number; first_name?: string; last_name?: string; username?: string }, newStatus: string, inviteName?: string, removedByOther?: number | null) {
  const d = db();
  const list = await channelResources();
  const hit = list.find((x) => String(x.cfg.chatId) === String(chatId));
  if (!hit) return;
  const [p] = await d.insert(persons).values({ telegramUserId: user.id, firstName: user.first_name ?? null, lastName: user.last_name ?? null, username: user.username ?? null })
    .onConflictDoUpdate({ target: persons.telegramUserId, set: { updatedAt: new Date() } }).returning({ id: persons.id });
  const inChat = ["member", "administrator", "creator", "restricted"].includes(newStatus);
  const expectedPid = inviteName?.match(/^p(\d+)$/)?.[1];
  const note = expectedPid && Number(expectedPid) !== p.id ? `посилання видавалось людині #${expectedPid}` : null;
  const status = inChat ? "joined" : newStatus === "kicked" ? "kicked" : "left";
  // особисте посилання одноразове: щойно ним зайшли, відкликаємо (інакше після виходу чи виключення воно спрацювало б знову)
  if (inChat && expectedPid && hit.cfg.joinMode !== "request") {
    const [m] = await d.select({ id: memberships.id, link: memberships.inviteLink }).from(memberships).where(and(eq(memberships.personId, Number(expectedPid)), eq(memberships.resourceKey, hit.r.key)));
    if (m?.link) { await revokeLink(hit.cfg.chatId!, m.link); await d.update(memberships).set({ inviteLink: null, updatedAt: new Date() }).where(eq(memberships.id, m.id)); }
  }
  await d.insert(memberships).values({ personId: p.id, resourceKey: hit.r.key, status, joinedAt: inChat ? new Date() : null, leftAt: inChat ? null : new Date(), note, updatedAt: new Date() })
    .onConflictDoUpdate({ target: [memberships.personId, memberships.resourceKey], set: { status, joinedAt: inChat ? new Date() : sql`${memberships.joinedAt}`, leftAt: inChat ? null : new Date(), note, updatedAt: new Date() } });
  await d.insert(events).values({ personId: p.id, type: inChat ? "channel.joined" : "channel.left", source: "hub", payload: { resource: hit.r.key, via: inviteName ?? null, note } });
  // виключив чи заблокував хтось інший, не Hub і не сама людина (бот ZenEdu або адміністратор каналу)
  if (!inChat && removedByOther) {
    await d.insert(events).values({ personId: p.id, type: "channel.removed_by_other", source: "telegram", payload: { resource: hit.r.key, by: removedByOther, banned: newStatus === "kicked", hadRight: await hasEntitlement(p.id, hit.r.key) } });
  }
  if (inChat && !(await hasEntitlement(p.id, hit.r.key)) && hit.cfg.joinMode !== "request" && !(await isProtected(hit.cfg, p.id, user.id))) {
    // зайшов без права (переслане посилання, чужий інвайт, право забрано після повернення коштів):
    // з увімкненою автоматикою доступу виключаємо одразу, але лише людей Hub (див. HUB_MANAGED), інакше лише записуємо подію
    await d.insert(events).values({ personId: p.id, type: "channel.joined_without_access", source: "hub", payload: { resource: hit.r.key } });
    if (hit.cfg.enforce === true && (await hubManaged(p.id, hit.r.key))) {
      try {
        await getBot().api.banChatMember(hit.cfg.chatId!, user.id);
        await getBot().api.unbanChatMember(hit.cfg.chatId!, user.id, { only_if_banned: true });
        await d.update(memberships).set({ status: "kicked", kickedAt: new Date(), updatedAt: new Date() }).where(and(eq(memberships.personId, p.id), eq(memberships.resourceKey, hit.r.key)));
        await d.insert(events).values({ personId: p.id, type: "channel.kicked", source: "hub", payload: { resource: hit.r.key, reason: "joined_without_access" } });
      } catch (e) {
        await d.insert(events).values({ personId: p.id, type: "channel.kick_failed", source: "hub", payload: { resource: hit.r.key, error: String(e).slice(0, 200) } });
      }
    }
  }
}

/** Заявка на вступ (режим request): схвалюємо лише за наявності права. */
export async function onJoinRequest(chatId: number, user: { id: number; first_name?: string; last_name?: string; username?: string }) {
  const d = db();
  const list = await enforcedResources(); // без увімкненої автоматики заявки лишаються на розгляд адміністраторам чату
  const hit = list.find((x) => String(x.cfg.chatId) === String(chatId));
  if (!hit) return;
  const [p] = await d.select({ id: persons.id }).from(persons).where(eq(persons.telegramUserId, user.id));
  const prot = await isProtected(hit.cfg, p?.id ?? null, user.id); // учасниць ZenEdu схвалюємо завжди: їхнім доступом керує ZenEdu
  const ok = prot || (p ? await hasEntitlement(p.id, hit.r.key) : false);
  if (ok) await getBot().api.approveChatJoinRequest(chatId, user.id); else await getBot().api.declineChatJoinRequest(chatId, user.id);
  if (p) await d.insert(events).values({ personId: p.id, type: ok ? "channel.request_approved" : "channel.request_declined", source: "hub", payload: { resource: hit.r.key, ...(prot ? { protected: true } : {}) } });
}

/** Бот додали чи прибрали з каналу або групи: запам'ятовуємо чат, щоб показати його в панелі. */
export async function onMyChatMember(chat: { id: number; title?: string; type: string }, status: string) {
  const d = db();
  const [row] = await d.select().from(settings).where(eq(settings.key, "known_chats"));
  const list = ((row?.value as { id: number; title: string; type: string; status: string; at: string }[]) ?? []).filter((c) => c.id !== chat.id);
  list.push({ id: chat.id, title: chat.title ?? String(chat.id), type: chat.type, status, at: new Date().toISOString() });
  await d.insert(settings).values({ key: "known_chats", value: list }).onConflictDoUpdate({ target: settings.key, set: { value: list, updatedAt: new Date() } });
}

/** Перевірка прав бота в чаті ресурсу. */
export async function botRightsIn(chatId: string) {
  try {
    const bot = getBot();
    const me = await bot.api.getMe();
    const chat = await bot.api.getChat(chatId);
    const cm = await bot.api.getChatMember(chatId, me.id);
    const admin = cm.status === "administrator" || cm.status === "creator";
    const rights = cm.status === "administrator" ? { invite: cm.can_invite_users, restrict: cm.can_restrict_members } : { invite: admin, restrict: admin };
    return { ok: admin && Boolean(rights.invite) && Boolean(rights.restrict), title: (chat as { title?: string }).title ?? chatId, status: cm.status, ...rights };
  } catch (e) { return { ok: false, error: String(e).slice(0, 160) }; }
}

export async function channelStats(resourceKey: string) {
  const d = db();
  const [res] = await d.select().from(resources).where(eq(resources.key, resourceKey));
  const cfg = (res?.config ?? {}) as ChannelConfig;
  const [withRight] = await d.select({ c: sql<number>`count(distinct person_id)::int` }).from(entitlements).where(and(eq(entitlements.resourceKey, resourceKey), isNull(entitlements.revokedAt), or(isNull(entitlements.validUntil), gt(entitlements.validUntil, new Date()))));
  const byStatus = await d.select({ status: memberships.status, c: sql<number>`count(*)::int` }).from(memberships).where(eq(memberships.resourceKey, resourceKey)).groupBy(memberships.status);
  const st = Object.fromEntries(byStatus.map((x) => [x.status, x.c]));
  const noRight = sql`m.resource_key = ${resourceKey} and m.status = 'joined' and not exists (select 1 from entitlements e where e.person_id = m.person_id and e.resource_key = m.resource_key and e.revoked_at is null and (e.valid_until is null or e.valid_until > now()))`;
  const [extra] = await d.execute(sql`select count(*)::int as c from memberships m join persons p on p.id = m.person_id where ${noRight} ${notProtectedSql(cfg)}`).then((r) => r.rows as { c: number }[]);
  const [all] = await d.execute(sql`select count(*)::int as c from memberships m join persons p on p.id = m.person_id where ${noRight}`).then((r) => r.rows as { c: number }[]);
  return { withRight: withRight.c, joined: st.joined ?? 0, invited: st.invited ?? 0, kicked: st.kicked ?? 0, left: st.left ?? 0, withoutRight: extra?.c ?? 0, protectedInChat: (all?.c ?? 0) - (extra?.c ?? 0), protectedListed: idList(cfg).length, protectZen: protectZen(cfg) };
}

/** Кого Hub виключав з чату за N днів; hub = чи була людина «людиною Hub» (інакше виключення, найімовірніше, помилкове). */
export async function recentKicks(resourceKey: string, days = 30) {
  const r = await db().execute(sql`
    select distinct on (ev.person_id) ev.person_id, ev.created_at, p.first_name, p.last_name, p.username, p.telegram_user_id,
      ${HUB_MANAGED} as hub,
      exists (select 1 from events j where j.person_id = ev.person_id and j.type = 'channel.joined' and j.payload->>'resource' = ${resourceKey} and j.created_at > ev.created_at) as back
    from events ev join persons p on p.id = ev.person_id
    join lateral (select ev.person_id, ${resourceKey}::text as resource_key) m on true
    where ev.type = 'channel.kicked' and ev.payload->>'resource' = ${resourceKey} and ev.created_at > now() - (${days} * interval '1 day')
    order by ev.person_id, ev.created_at desc`);
  return (r.rows as { person_id: number; created_at: string; first_name: string | null; last_name: string | null; username: string | null; telegram_user_id: number; hub: boolean; back: boolean }[])
    .sort((a, b) => Number(a.hub) - Number(b.hub) || +new Date(b.created_at) - +new Date(a.created_at));
}

/** Тік: права з підписок → запрошення → виключення. */
export async function accessTick() {
  const ents = await syncEntitlementsFromSubscriptions();
  const grants = await processGrants();
  const revocations = await processRevocations();
  return { ...ents, ...grants, ...revocations };
}

// ---------- «Мають право, але не в каналі»: ручна перевірка й запрошення (сторінка каналу) ----------
// Явна дія власника з підтвердженням (як «Запросити» з картки): працює й без увімкненої автоматики доступу.
// Право на канал: чинне право Hub (оффер чи вручну) або чинна підписка ZenEdu (учасниці клубу, яких запрошує ZenEdu).
// Hub не знає, що людина в каналі (немає запису «joined»), — кожну перевіряємо в самому Telegram: хто вже в каналі,
// нічого не отримує; решта — повідомлення з одноразовою кнопкою. Кожну людину — раз за запуск; хід — у налаштуваннях.
export const REINVITE_TEXT = "{first_name}, бачимо, що ви зараз не в каналі клубу, хоча маєте чинне членство. Доєднуйтесь за кнопкою нижче.";
export type ReinviteState = { runId: string; startedAt: string; until: string; text: string; label: string; total: number; checked: number; inChat: number; sent: number; noBot: number; failed: number; finishedAt: string | null; lockUntil?: string | null; lastError?: string | null };
const reKey = (key: string) => `channel.reinvite:${key}`;
const rightSql = (key: string, zenGraceH: number) => sql`(
  exists (select 1 from entitlements e where e.person_id = p.id and e.resource_key = ${key} and e.revoked_at is null and (e.valid_until is null or e.valid_until > now()))
  or exists (select 1 from subscriptions zs where zs.person_id = p.id and zs.source = 'zenedu' and (zs.status in ('active','trialing','past_due') or zs.current_period_end > now() - ${zenGraceH} * interval '1 hour')))`;
/** Скільки людей з правом Hub не бачить у каналі: з ботом (можна написати) і без бота. */
// уже надсилали за останню добу (будь-яким запуском) — повторно не пишемо, навіть якщо натиснути кнопку ще раз
const recentSql = (key: string) => sql`exists (select 1 from events x where x.person_id = p.id and x.type = 'channel.reinvite' and x.payload->>'resource' = ${key} and x.created_at > now() - interval '1 day')`;
export async function reinviteStats(resourceKey: string) {
  const r = await db().execute(sql`
    select count(*) filter (where i.chat_id is not null and i.blocked_at is null and not ${recentSql(resourceKey)})::int as reachable,
      count(*) filter (where i.chat_id is not null and i.blocked_at is null and ${recentSql(resourceKey)})::int as recent,
      count(*) filter (where i.chat_id is null or i.blocked_at is not null)::int as no_bot
    from persons p left join identities i on i.person_id = p.id and i.bot_key = ${BOT_KEY}
    left join memberships m on m.person_id = p.id and m.resource_key = ${resourceKey}
    where ${rightSql(resourceKey, ZEN_GRACE_HOURS)} and (m.id is null or m.status <> 'joined')`);
  const row = r.rows[0] as { reachable: number; recent: number; no_bot: number };
  return { reachable: Number(row?.reachable ?? 0), recent: Number(row?.recent ?? 0), noBot: Number(row?.no_bot ?? 0) };
}
async function reinviteCandidates(resourceKey: string, runId: string, limit: number) {
  const r = await db().execute(sql`
    select p.id from persons p join identities i on i.person_id = p.id and i.bot_key = ${BOT_KEY} and i.chat_id is not null and i.blocked_at is null
    left join memberships m on m.person_id = p.id and m.resource_key = ${resourceKey}
    where ${rightSql(resourceKey, ZEN_GRACE_HOURS)} and (m.id is null or m.status <> 'joined')
      and not exists (select 1 from events x where x.person_id = p.id and x.type = 'channel.reinvite' and x.payload->>'run' = ${runId})
      and not ${recentSql(resourceKey)}
    order by p.id limit ${limit}`);
  return (r.rows as { id: number }[]).map((x) => Number(x.id));
}
export async function reinviteState(resourceKey: string): Promise<ReinviteState | null> {
  const [s] = await db().select().from(schema.settings).where(eq(schema.settings.key, reKey(resourceKey)));
  return (s?.value as ReinviteState | undefined) ?? null;
}
export async function startReinvite(resourceKey: string, text: string, label: string) {
  const cur = await reinviteState(resourceKey);
  if (cur && !cur.finishedAt && new Date(cur.until).getTime() > Date.now()) { await reinviteTick(resourceKey, 25_000); return cur; } // уже йде
  const st = await reinviteStats(resourceKey);
  const value: ReinviteState = { runId: String(Date.now()), startedAt: new Date().toISOString(), until: new Date(Date.now() + 3 * 3600_000).toISOString(),
    text: (text || REINVITE_TEXT).slice(0, 900), label: (label || "Доєднатися до клубу").slice(0, 40), total: st.reachable, checked: 0, inChat: 0, sent: 0, noBot: st.noBot, failed: 0, finishedAt: null };
  await db().insert(schema.settings).values({ key: reKey(resourceKey), value }).onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: new Date() } });
  await reinviteTick(resourceKey, 25_000);
  return value;
}
/** Порція перевірки й запрошень (~budget мс). Замок, щоб сторінка й тік не працювали одночасно. */
export async function reinviteTick(resourceKey: string, budgetMs = 20_000) {
  const cur = await reinviteState(resourceKey);
  if (!cur || cur.finishedAt || new Date(cur.until).getTime() < Date.now()) return null;
  const lock = new Date(Date.now() + budgetMs + 40_000).toISOString();
  const got = (await db().execute(sql`update settings set value = jsonb_set(value, '{lockUntil}', to_jsonb(${lock}::text))
    where key = ${reKey(resourceKey)} and (value->>'lockUntil' is null or (value->>'lockUntil')::timestamptz < now()) returning key`)).rows.length > 0;
  if (!got) return null;
  const res = (await channelResources()).find((x) => x.r.key === resourceKey);
  let checked = 0, inChat = 0, sent = 0, failed = 0, err: string | null = null; let done = false;
  try {
    if (!res) throw new Error("Канал не підключено");
    const t0 = Date.now();
    while (Date.now() - t0 < budgetMs) {
      const ids = await reinviteCandidates(resourceKey, cur.runId, 10);
      if (!ids.length) { done = true; break; }
      for (const pid of ids) {
        if (Date.now() - t0 > budgetMs) break;
        // позначка до дії: перерване не повториться в цьому запуску
        await db().insert(events).values({ personId: pid, type: "channel.reinvite", source: "admin", payload: { resource: resourceKey, run: cur.runId } });
        const ok = await inviteOne(res.r, res.cfg, pid, { text: cur.text, label: cur.label }).catch(() => null);
        checked++; if (ok === "in_chat") inChat++; else if (ok === true) sent++; else failed++;
        await new Promise((r) => setTimeout(r, 60));
      }
    }
  } catch (e) { err = String(e).slice(0, 300); done = true; }
  const now = (await reinviteState(resourceKey)) ?? cur;
  const next: ReinviteState = { ...now, checked: now.checked + checked, inChat: now.inChat + inChat, sent: now.sent + sent, failed: now.failed + failed,
    finishedAt: done ? new Date().toISOString() : null, lockUntil: null, lastError: err };
  await db().insert(schema.settings).values({ key: reKey(resourceKey), value: next }).onConflictDoUpdate({ target: schema.settings.key, set: { value: next, updatedAt: new Date() } });
  return next;
}
/** Для тіку: продовжити всі незавершені запуски. */
export async function reinviteTickAll(budgetMs = 12_000) {
  const rows = await db().select({ key: schema.settings.key }).from(schema.settings).where(sql`${schema.settings.key} like 'channel.reinvite:%' and ${schema.settings.value}->>'finishedAt' is null`);
  for (const r of rows) await reinviteTick(r.key.slice("channel.reinvite:".length), budgetMs).catch(() => null);
}
