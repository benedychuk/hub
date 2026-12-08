import { Bot, InlineKeyboard, Keyboard, webhookCallback } from "grammy";
import { and, desc, eq, sql } from "drizzle-orm";
import { createHash } from "crypto";
import { db, schema } from "@/db";
import { teamTelegramIds } from "./auth";
import { onBroadcastButton } from "./broadcasts";
import { payLink, cancelAtEnd, stopSubscription, resumeSub, paymentsAllowedFor, paymentBlockedText } from "./payments";
import { grantByLink, priceLabel, accessLabel } from "./offers";
import { coverFile, escapeHtml } from "./funnels";
import { enroll, matchEntry, matchStartLink, onButtonClick, stopAllForPerson, enrollDirectAccess, onFreeText, onCommand, processDue, sendIntro } from "./funnels";
import { onChatMember, onJoinRequest, onMyChatMember } from "./telegram-access";
import { linkAccountToPerson, magicLinkFor, onboardingConfigured, ensureAccountForPerson, botLoginPending, botLoginConfirm } from "./onboarding";
import { fillVars, hasVars } from "./vars";
import { isClubMember, recordStreamVisit } from "./streams";
import { mediaOf, saveMedia, startRecording, recordMessage, REC_KEYS, type RecKeyboard } from "./funnel-recorder";

/** Клавіатура під полем вводу під час запису кроків воронки. */
const recMarkup = (k?: RecKeyboard) => k === "rec" ? new Keyboard().text(REC_KEYS.ready).row().text(REC_KEYS.undo).text(REC_KEYS.done).resized().persistent()
  : k === "remove" ? { remove_keyboard: true as const } : undefined;

const { persons, identities, subscriptions, plans, events, bots } = schema;

export const BOT_KEY = "hub";

export function botToken() {
  const t = process.env.TELEGRAM_BOT_TOKEN;
  if (!t) throw new Error("TELEGRAM_BOT_TOKEN is not set");
  return t;
}
export function webhookSecret() { return createHash("sha256").update("wh:" + botToken()).digest("hex").slice(0, 48); }
export function appUrl() {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return "https://" + process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (process.env.VERCEL_URL) return "https://" + process.env.VERCEL_URL;
  return "http://localhost:3000";
}

const money = (p: string | number, cur: string) => `${Number(p).toLocaleString("uk-UA")} ${cur === "USD" ? "$" : cur === "EUR" ? "€" : "грн"}`;
const STATUS_UA: Record<string, string> = { trialing: "пробний період", active: "активна", past_due: "очікує оплати", paused: "на паузі", cancelled: "скасована", expired: "завершена", refunded: "повернено кошти" };

async function upsertFrom(from: { id: number; first_name?: string; last_name?: string; username?: string }, chatId: number) {
  const d = db();
  const r = await d.insert(persons).values({ telegramUserId: from.id, firstName: from.first_name ?? null, lastName: from.last_name ?? null, username: from.username ?? null, lastActiveAt: new Date() })
    .onConflictDoUpdate({ target: persons.telegramUserId, set: { firstName: from.first_name ?? null, lastName: from.last_name ?? null, username: from.username ?? null, lastActiveAt: new Date(), updatedAt: new Date() } })
    .returning({ id: persons.id });
  const personId = r[0].id;
  await d.insert(identities).values({ personId, botKey: BOT_KEY, chatId, lastMessageAt: new Date() })
    .onConflictDoUpdate({ target: [identities.personId, identities.botKey], set: { chatId, lastMessageAt: new Date(), blockedAt: null } });
  return personId;
}

let _bot: Bot | null = null;
export function getBot() {
  if (_bot) return _bot;
  const bot = new Bot(botToken());

  bot.command("start", async (ctx) => {
    if (!ctx.from) return;
    const personId = await upsertFrom(ctx.from, ctx.chat.id);
    const payload = ctx.match?.toString() || "";
    await db().insert(events).values({ personId, type: "bot.start", source: "hub", payload: { payload } });
    if (/^o_\d+$/.test(payload)) { await sendOfferMessage(ctx.chat.id, personId, Number(payload.slice(2))); return; } // оффер у боті: оформлення + кнопка оплати
    if (/^rec_\d+$/.test(payload)) { // запис кроків воронки пересиланням повідомлень: лише для команди
      if (!(await teamTelegramIds()).has(ctx.from.id)) { await ctx.reply("Запис кроків доступний лише команді Hub. Вкажіть свій Telegram ID у профілі панелі."); return; }
      const r = await startRecording(ctx.from.id, Number(payload.slice(4)), ctx.message?.message_id ?? 0);
      await ctx.reply(r.reply, { reply_markup: recMarkup(r.keyboard) });
      return;
    }
    if (payload.startsWith("ob_")) { // підтвердження кабінету онбордингу: акаунт платформи прив'язується до Telegram
      const r = await linkAccountToPerson(payload.slice(3), personId);
      const kb = onboardingConfigured() ? new InlineKeyboard().url("Відкрити кабінет", magicLinkFor(personId)) : undefined;
      await ctx.reply(r.ok ? `Готово, ${ctx.from.first_name ?? ""}! Особистий кабінет підключено до Telegram: тепер він відкривається з будь-якого пристрою, а результати тестів зберігаються.` : r.error === "linked_to_other" ? "Цей кабінет уже підключено до іншого Telegram-акаунта. Напишіть у підтримку, і ми розберемось." : "Посилання для підтвердження застаріло. Відкрийте кабінет і натисніть «Підтвердити через Telegram» ще раз.", { reply_markup: kb, link_preview_options: { is_disabled: true } });
      return;
    }
    if (payload.startsWith("login_")) { // вхід у кабінет на сайті: потрібне явне підтвердження кнопкою
      const code = payload.slice(6);
      if (!(await botLoginPending(code))) { await ctx.reply("Посилання для входу застаріло. Поверніться на сайт і натисніть «Увійти через Telegram» ще раз."); return; }
      await ctx.reply("Підтвердіть вхід в особистий кабінет на сайті mariia-kravchuk.com.ua.\n\nЯкщо це не ви намагаєтесь увійти — просто нічого не натискайте.", { reply_markup: new InlineKeyboard().text("Так, це я входжу", `lgn:${code}`) });
      return;
    }
    if (payload.startsWith("ev_")) { // етер: записуємо, хто перейшов, і даємо кнопку на трансляцію
      // етери лише для учасниць клубу (рішення 2026-11-17), те саме правило, що й у кабінеті
      if (!(await isClubMember(personId))) { await ctx.reply("Етери доступні учасницям клубу. Оформити підписку можна в розділі «Тарифи».", { reply_markup: new InlineKeyboard().text("Тарифи", "plans") }); return; }
      const st = await recordStreamVisit(payload.slice(3), personId, ctx.from.id, "bot");
      if (!st) { await ctx.reply("Цей етер не знайдено. Перевірте посилання в каналі."); return; }
      const when = st.startsAt.toLocaleString("uk-UA", { timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      if (st.youtubeUrl) await ctx.reply(`${st.title} · ${when}\n\nНатисніть кнопку нижче, щоб дивитись етер.`, { reply_markup: new InlineKeyboard().url("Дивитись етер", st.youtubeUrl) });
      else await ctx.reply(`${st.title} · ${when}\n\nПосилання на трансляцію з'явиться ближче до початку. Натисніть посилання в каналі ще раз за кілька хвилин до етеру.`);
      return;
    }
    if (payload.startsWith("g_")) { // посилання доступу до оффера без оплати
      const r = await grantByLink(payload.slice(2), personId);
      await ctx.reply(r.ok ? `Доступ до «${r.plan.name}» відкрито${r.until ? ` до ${r.until.toLocaleDateString("uk-UA")}` : ""}. Матеріали з'являться в цьому боті за хвилину.` : r.reason);
      await processDue(5); return;
    }
    if (payload) {
      const link = await matchStartLink(payload); // f_ID або f_ID_slug: іменоване посилання ставить тег і рахує перехід
      const f = link?.f ?? await matchEntry("start", payload);
      if (f) { if (await sendIntro(f.id, personId, link?.link?.slug)) return; await enroll(f.id, personId, "start:" + payload, { tag: link?.link?.tag, linkId: link?.link?.id }); await processDue(5); return; }
    }
    if (await enrollDirectAccess(personId)) { await processDue(5); return; }
    const sub = await db().select().from(subscriptions).where(eq(subscriptions.personId, personId)).orderBy(desc(subscriptions.updatedAt)).limit(1);
    const active = sub[0] && ["active", "trialing", "past_due"].includes(sub[0].status);
    const kb = new InlineKeyboard().text("Мої підписки", "subs").row().text("Тарифи", "plans");
    if (onboardingConfigured()) kb.row().text("Особистий кабінет", "cabinet");
    await ctx.reply(
      `Привіт, ${ctx.from.first_name ?? ""}! Це бот клубу Марії Кравчук.\n\n` +
      (active ? `Ваша підписка ${STATUS_UA[sub[0].status]}${sub[0].currentPeriodEnd ? `, наступне списання ${sub[0].currentPeriodEnd.toLocaleDateString("uk-UA")}` : ""}.` : "Підписки поки немає. Подивіться тарифи нижче."),
      { reply_markup: kb },
    );
  });

  type Ctx = { from?: { id: number; first_name?: string; last_name?: string; username?: string }; chat?: { id: number }; reply: (t: string, o?: object) => Promise<unknown> };
  const periodWord = (days: number) => days >= 360 ? "рік" : days >= 90 ? `${Math.round(days / 30)} міс` : days >= 28 ? "міс" : days >= 7 ? `${Math.round(days / 7)} тиж` : `${days} дн`;
  const showSubs = async (ctx: Ctx) => {
    if (!ctx.from || !ctx.chat) return;
    const personId = await upsertFrom(ctx.from, ctx.chat.id);
    const subs = await db().select({ s: subscriptions, pl: plans }).from(subscriptions).leftJoin(plans, eq(plans.id, subscriptions.planId)).where(eq(subscriptions.personId, personId)).orderBy(desc(subscriptions.updatedAt));
    if (!subs.length) { await ctx.reply("Підписок поки немає. Натисніть «Тарифи», щоб обрати."); return; }
    const kb = new InlineKeyboard();
    const lines = subs.map(({ s, pl }) => {
      const name = pl?.name ?? (s.source === "zenedu" ? "Підписка клубу" : "Підписка Hub");
      const live = ["active", "trialing", "past_due"].includes(s.status);
      const until = s.currentPeriodEnd ? s.currentPeriodEnd.toLocaleDateString("uk-UA") : null;
      let line: string;
      if (s.kind === "grant") line = `• ${name} — доступ ${until ? `до ${until}` : "безстроково"}${live ? "" : ` (${STATUS_UA[s.status] ?? s.status})`}`;
      else if (s.kind === "one_time") line = `• ${name} — ${money(s.price, s.currency)} разово — ${STATUS_UA[s.status] ?? s.status}` + (until ? `\n  доступ до ${until}` : "");
      else line = `• ${name} — ${money(s.price, s.currency)} / ${periodWord(s.periodDays)} — ${STATUS_UA[s.status] ?? s.status}` + (until && live ? `\n  наступне списання: ${until}` : "") + `\n  оплат: ${s.paymentsCount} · джерело: ${s.source === "zenedu" ? "ZenEdu" : "Hub"}`;
      if (s.source === "hub" && s.kind === "subscription") {
        if (live) {
          if (s.cancelAtPeriodEnd) kb.text(`Відновити продовження: ${name}`, `sub:resume:${s.id}`).row(); else kb.text(`Вимкнути продовження: ${name}`, `sub:cancel:${s.id}`).row();
          if (pl) kb.url(`Змінити картку: ${name}`, payLink(personId, pl.key, "card")).row();
        } else if (["expired", "cancelled", "paused"].includes(s.status)) kb.text(`Відновити підписку: ${name}`, `sub:resume:${s.id}`).row();
      }
      return line + (s.cancelAtPeriodEnd && live ? "\n  продовження вимкнено: доступ до кінця оплаченого періоду" : "");
    });
    kb.text("Тарифи", "plans");
    await ctx.reply("Ваші підписки:\n\n" + lines.join("\n\n"), { reply_markup: kb });
  };
  bot.callbackQuery(/^sub:(cancel|resume)(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from || !ctx.chat) return;
    const personId = await upsertFrom(ctx.from, ctx.chat.id);
    const id = Number(ctx.match[2] ?? 0);
    const [hub] = await db().select().from(subscriptions).where(and(eq(subscriptions.personId, personId), eq(subscriptions.source, "hub"), id ? eq(subscriptions.id, id) : eq(subscriptions.kind, "subscription"))).orderBy(desc(subscriptions.updatedAt)).limit(1);
    if (!hub) { await ctx.reply("Підписки Hub ще немає. Оберіть тариф: /plans"); return; }
    // борг (повтори списань): повне скасування — повтори зупиняються, людина отримує зрозуміле повідомлення
    if (ctx.match[1] === "cancel") { if (hub.status === "past_due") await stopSubscription(hub.id, "bot"); else await cancelAtEnd(hub.id, "bot"); } else await resumeSub(hub.id, "bot");
  });
  bot.command("subscriptions", (ctx) => showSubs(ctx as unknown as Ctx));
  bot.callbackQuery(/^lgn:([A-Za-z0-9_-]{20,60})$/, async (ctx) => {
    const r = await botLoginConfirm(ctx.match[1], ctx.from);
    await ctx.answerCallbackQuery(r.ok ? { text: "Вхід підтверджено" } : { text: "Посилання застаріло", show_alert: true });
    if (!r.ok) { await ctx.editMessageText("Посилання для входу застаріло. Поверніться на сайт і натисніть «Увійти через Telegram» ще раз.").catch(() => null); return; }
    // людина входила зі сторінки етеру (next = efir.html) — кнопка веде одразу на етер, а не на головну кабінету
    const efir = r.next === "efir.html";
    const kb = onboardingConfigured() && r.personId ? new InlineKeyboard().url(efir ? "Відкрити етер" : "Відкрити кабінет", magicLinkFor(r.personId, r.next)) : undefined;
    await ctx.editMessageText(`Вхід підтверджено. Поверніться у браузер — ${efir ? "сторінка етеру відкриється сама" : "кабінет відкриється сам"}, або натисніть кнопку нижче.`, { reply_markup: kb }).catch(() => null);
  });
  bot.callbackQuery("subs", async (ctx) => { await ctx.answerCallbackQuery(); await showSubs(ctx as unknown as Ctx); });

  const showPlans = async (ctx: Ctx) => {
    if (!ctx.from || !ctx.chat) return;
    const personId = await upsertFrom(ctx.from, ctx.chat.id);
    const list = await db().select().from(plans).where(and(eq(plans.isActive, true), eq(plans.showInBot, true))).orderBy(plans.sortOrder, plans.id);
    if (!list.length) { await ctx.reply("Тарифи ще не налаштовані."); return; }
    const text = list.map((p) => `${p.isFeatured ? "⭐ " : ""}${p.name} — ${priceLabel(p)}${p.paymentType === "one_time" ? ` разово · доступ ${accessLabel(p)}` : ""}` + (p.paymentType !== "one_time" && p.trialDays ? `\n  пробний: ${p.trialDays} дн${p.trialPrice ? ` за ${money(p.trialPrice, p.currency)}` : ""}` : "")).join("\n\n");
    // кнопки — лише для офферів, які людині можна оплатити (учасницям ZenEdu — офферам із «Доступно учасницям ZenEdu»)
    const payable = (await Promise.all(list.map(async (p) => ((await paymentsAllowedFor(personId, p)) ? p : null)))).filter((p): p is (typeof list)[number] => Boolean(p));
    if (!payable.length) { await ctx.reply("Тарифи клубу:\n\n" + text + "\n\n" + await paymentBlockedText(personId)); return; }
    const kb = new InlineKeyboard();
    for (const p of payable) kb.url(`${p.design?.buttonText || "Оплатити"}: ${p.name} · ${money(p.price, p.currency)}`, payLink(personId, p.key, "first")).row();
    await ctx.reply("Тарифи клубу:\n\n" + text + "\n\nОплата на захищеній сторінці банку. Скасувати можна будь-коли: /subscriptions.", { reply_markup: kb });
  };
  bot.command("plans", (ctx) => showPlans(ctx as unknown as Ctx));
  /** Особистий кабінет онбордингу: одноразове посилання з автологіном (ТЗ, розділ 4.1). */
  const showCabinet = async (ctx: Ctx) => {
    if (!ctx.from || !ctx.chat) return;
    const personId = await upsertFrom(ctx.from, ctx.chat.id);
    if (!onboardingConfigured()) { await ctx.reply("Особистий кабінет ще не підключено."); return; }
    const [p] = await db().select().from(persons).where(eq(persons.id, personId));
    if (p) await ensureAccountForPerson(p, "bot");
    await db().insert(events).values({ personId, type: "onboarding.cabinet_link_sent", source: "hub", payload: { via: "bot" } });
    await ctx.reply("Ваш особистий кабінет: тести, персональні матеріали й «Щиро». Посилання одноразове, діє 48 годин і відкриває кабінет без пароля.", { reply_markup: new InlineKeyboard().url("Відкрити кабінет", magicLinkFor(personId)), link_preview_options: { is_disabled: true } });
  };
  bot.command("cabinet", (ctx) => showCabinet(ctx as unknown as Ctx));
  bot.callbackQuery("cabinet", async (ctx) => { await ctx.answerCallbackQuery(); await showCabinet(ctx as unknown as Ctx); });
  bot.callbackQuery("plans", async (ctx) => { await ctx.answerCallbackQuery(); await showPlans(ctx as unknown as Ctx); });

  bot.callbackQuery(/^bc(p?):(\d+):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from) return;
    const p = await db().select({ id: persons.id }).from(persons).where(eq(persons.telegramUserId, ctx.from.id));
    if (p[0]) { const reply = await onBroadcastButton(ctx.match[1] ? "p" : "r", Number(ctx.match[2]), Number(ctx.match[3]), p[0].id); if (reply) await ctx.reply(reply, { link_preview_options: { is_disabled: true } }); }
  });
  bot.callbackQuery(/^fstart:(\d+)(?::([a-z0-9-]+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from) return;
    const p = await db().select({ id: persons.id }).from(persons).where(eq(persons.telegramUserId, ctx.from.id));
    if (!p[0]) return;
    const link = ctx.match[2] ? await matchStartLink(`f_${ctx.match[1]}_${ctx.match[2]}`) : null;
    await enroll(Number(ctx.match[1]), p[0].id, "intro", { tag: link?.link?.tag, linkId: link?.link?.id }); await processDue(5);
  });
  bot.callbackQuery(/^fs:(\d+)(?::(\d+))?$/, async (ctx) => {
    if (!ctx.from) { await ctx.answerCallbackQuery().catch(() => null); return; }
    const p = await db().select({ id: persons.id }).from(persons).where(eq(persons.telegramUserId, ctx.from.id));
    if (!p[0]) { await ctx.answerCallbackQuery().catch(() => null); return; }
    const reply = await onButtonClick(Number(ctx.match[1]), Number(ctx.match[2] ?? 0), p[0].id);
    // перевірка підписки: «ще не бачу підписки» — віконцем у Telegram, а не повідомленням у чат
    if (reply && typeof reply === "object") { await ctx.answerCallbackQuery({ text: reply.alert, show_alert: true }).catch(() => null); return; }
    await ctx.answerCallbackQuery().catch(() => null);
    if (reply) await ctx.reply(reply);
  });

  bot.on("message", async (ctx) => {
    if (!ctx.from) return;
    const personId = await upsertFrom(ctx.from, ctx.chat.id);
    const m = ctx.message;
    // Медіа від команди (власник і користувачі Hub із вказаним Telegram ID) потрапляє в бібліотеку для кроків воронок і розсилок.
    const team = await teamTelegramIds();
    const med = mediaOf(m);
    if (team.has(ctx.from.id)) { // запис кроків воронки: повідомлення команди стають кроками, звичайна обробка не потрібна
      const rec = await recordMessage(ctx.from.id, personId, m, appUrl());
      if (rec) {
        if (rec.react) await ctx.react("✍").catch(() => null);
        if (rec.reply) await ctx.reply(rec.reply, { link_preview_options: { is_disabled: true }, reply_markup: recMarkup(rec.keyboard) }).catch(() => null);
        return;
      }
    }
    await db().insert(events).values({ personId, type: "bot.message", source: "hub", payload: { text: m.text ?? m.caption ?? null, message_id: m.message_id, media: med ? { kind: med.kind, file_id: med.f.file_id } : null } });
    if (med && team.has(ctx.from.id)) {
      const row = { id: await saveMedia(med, m.caption ?? null, personId) };
      const label: Record<string, string> = { video_note: "кружечок", photo: "фото", video: "відео", animation: "GIF", voice: "голосове", audio: "аудіо", document: "файл", sticker: "стікер" };
      await ctx.reply(`Збережено в бібліотеку медіа: ${label[med.kind] ?? med.kind} #${row.id}${med.w ? ` · ${med.w}×${med.h}` : ""}${med.d ? ` · ${med.d} с` : ""}. Його можна вставити в крок воронки або розсилку.`);
      return;
    }
    if (m.text && /^(стоп|stop)$/i.test(m.text.trim())) { const n = await stopAllForPerson(personId, "keyword:stop"); if (n) { await ctx.reply("Добре, більше не надсилатиму цю серію повідомлень."); return; } }
    if (m.text?.startsWith("/")) { const r = await onCommand(personId, m.text.slice(1).split(/[\s@]/)[0]); if (r !== null) { if (r) await ctx.reply(r); return; } }
    if (m.text || m.caption || med) { if (await onFreeText(personId, m.text ?? m.caption ?? `[${med?.kind ?? "медіа"}]`)) { await ctx.reply("Дякую, відповідь збережено 🤍"); return; } }
    if (m.text) { const f = await matchEntry("keyword", m.text); if (f) { await enroll(f.id, personId, "keyword"); await processDue(5); return; } }
    // асистентка «Олеся» (якщо увімкнена в «Асистент»): відповідає сама за ~20–80 с; інакше — як раніше
    const { assistantTake } = await import("./assistant");
    if (await assistantTake(personId)) return;
    // автовідповідь — не на кожне повідомлення: людина, що пише кілька повідомлень поспіль, отримує її раз на 6 год
    const [recent] = (await db().execute(sql`select 1 from events where person_id = ${personId} and type = 'bot.autoreply' and created_at > now() - interval '6 hours' limit 1`)).rows;
    if (recent) return;
    await ctx.reply("Дякую! Повідомлення отримано, команда відповість у робочі години.");
    await db().insert(events).values({ personId, type: "bot.autoreply", source: "hub", payload: {} });
  });

  bot.on("chat_member", async (ctx) => {
    const u = ctx.chatMember;
    // зняття блокування (kicked → left) людина не помічає, і це не вихід: інакше запис «запрошена» затерся б і посилання пішло б удруге
    if (u.old_chat_member.status === "kicked" && u.new_chat_member.status === "left") return;
    // хто змінив статус: інший адміністратор чи бот (напр., ZenEdu), не Hub і не сама людина — для «Конфліктів ZenEdu і Hub»
    const by = u.from?.id; const other = by && by !== u.new_chat_member.user.id && by !== ctx.me.id ? by : null;
    await onChatMember(u.chat.id, u.new_chat_member.user, u.new_chat_member.status, u.invite_link?.name, other);
  });
  bot.on("chat_join_request", async (ctx) => {
    await onJoinRequest(ctx.chatJoinRequest.chat.id, ctx.chatJoinRequest.from);
  });

  bot.on("my_chat_member", async (ctx) => {
    const st = ctx.myChatMember.new_chat_member.status;
    if (ctx.myChatMember.chat.type !== "private") { await onMyChatMember(ctx.myChatMember.chat as { id: number; title?: string; type: string }, st); return; }
    const from = ctx.from; if (!from) return;
    const p = await db().select({ id: persons.id }).from(persons).where(eq(persons.telegramUserId, from.id));
    if (!p[0]) return;
    await db().update(identities).set({ blockedAt: st === "kicked" ? new Date() : null }).where(and(eq(identities.personId, p[0].id), eq(identities.botKey, BOT_KEY)));
    await db().insert(events).values({ personId: p[0].id, type: st === "kicked" ? "bot.blocked" : "bot.unblocked", source: "hub", payload: {} });
  });

  bot.catch((err) => { console.error("bot error", err.message); });
  _bot = bot;
  return bot;
}

/** Повідомлення оффера в боті (ZenEdu «Bot payment»): зображення, заголовок, опис, ціна й персональна кнопка оплати. */
export async function sendOfferMessage(chatId: number, personId: number, planId: number) {
  const api = getBot().api;
  const [pl] = await db().select().from(plans).where(eq(plans.id, planId));
  if (!pl || !pl.isActive) { await api.sendMessage(chatId, "Цей оффер зараз недоступний."); return false; }
  const d = pl.design ?? {};
  const title = d.titleMode === "custom" && d.title ? d.title : pl.name;
  const allowed = await paymentsAllowedFor(personId, pl);
  const [who] = hasVars(d.description) ? await db().select().from(persons).where(eq(persons.id, personId)) : [];
  const text = `<b>${escapeHtml(title)}</b>` + (d.description ? "\n\n" + fillVars(d.description, who, { html: true }) : "") + `\n\n${escapeHtml(priceLabel(pl))}${pl.paymentType === "one_time" ? ` · доступ ${escapeHtml(accessLabel(pl))}` : ""}` + (allowed ? "" : "\n\n" + escapeHtml(await paymentBlockedText(personId)));
  const kb = allowed ? new InlineKeyboard().url(d.buttonText || "Оплатити", payLink(personId, pl.key, "first")) : undefined;
  const photo = coverFile(d.image);
  if (photo && text.length <= 1024) await api.sendPhoto(chatId, photo, { caption: text, parse_mode: "HTML", reply_markup: kb });
  else { if (photo) await api.sendPhoto(chatId, photo); await api.sendMessage(chatId, text, { parse_mode: "HTML", reply_markup: kb, link_preview_options: { is_disabled: true } }); }
  await db().insert(events).values({ personId, type: "offer.shown", source: "hub", payload: { planId } });
  return true;
}

export function botWebhook() {
  return webhookCallback(getBot(), "std/http", { secretToken: webhookSecret() });
}

export async function installWebhook() {
  const bot = getBot();
  const url = `${appUrl()}/api/telegram/${BOT_KEY}`;
  await bot.api.setWebhook(url, { secret_token: webhookSecret(), allowed_updates: ["message", "callback_query", "my_chat_member", "chat_member", "chat_join_request"], drop_pending_updates: false });
  await bot.api.setMyCommands([
    { command: "start", description: "Почати" },
    { command: "subscriptions", description: "Мої підписки" },
    { command: "plans", description: "Тарифи" },
    { command: "cabinet", description: "Особистий кабінет" },
  ]);
  const me = await bot.api.getMe();
  await db().insert(bots).values({ key: BOT_KEY, name: me.first_name, username: me.username, role: "club", webhookSetAt: new Date() })
    .onConflictDoUpdate({ target: bots.key, set: { name: me.first_name, username: me.username, webhookSetAt: new Date() } });
  return { url, username: me.username };
}

export async function webhookInfo() {
  try { return await getBot().api.getWebhookInfo(); } catch (e) { return { error: String(e) }; }
}

type SendOpts = { buttons?: { text: string; url: string }[]; protect?: boolean; disablePreview?: boolean; html?: boolean };
export async function sendToPerson(personId: number, text: string, opts: SendOpts = {}) {
  return (await sendToPersonMsg(personId, text, opts)) !== null;
}
/** Те саме, що sendToPerson, але повертає id повідомлення в Telegram (щоб його можна було видалити з «Чатів»); null — не доставлено. */
export async function sendToPersonMsg(personId: number, text: string, opts: SendOpts = {}): Promise<number | null> {
  const idn = await db().select().from(identities).where(and(eq(identities.personId, personId), eq(identities.botKey, BOT_KEY)));
  if (!idn[0]?.chatId || idn[0].blockedAt) return null;
  // змінні людини ({first_name}, {{name}}, поля картки) у будь-якому тексті, що Hub надсилає людині
  if (hasVars(text)) { const [p] = await db().select().from(persons).where(eq(persons.id, personId)); text = fillVars(text, p, { html: opts.html }); }
  const kb = opts.buttons?.length ? new InlineKeyboard() : undefined;
  opts.buttons?.forEach((b) => kb!.url(b.text, b.url).row());
  const m = await getBot().api.sendMessage(idn[0].chatId, text, { reply_markup: kb, protect_content: opts.protect, parse_mode: opts.html ? "HTML" : undefined, link_preview_options: { is_disabled: opts.disablePreview ?? true } });
  return m.message_id;
}
/** Видалити повідомлення бота в чаті з людиною (Telegram дозволяє лише протягом 48 годин після надсилання). */
export async function deleteBotMessage(personId: number, messageId: number) {
  const [idn] = await db().select().from(identities).where(and(eq(identities.personId, personId), eq(identities.botKey, BOT_KEY)));
  if (!idn?.chatId) return { ok: false as const, reason: "Людина не запускала Hub-бот" };
  try { await getBot().api.deleteMessage(idn.chatId, messageId); return { ok: true as const }; }
  catch (e) {
    const m = String(e);
    return { ok: false as const, reason: /can't be deleted|message to delete not found/i.test(m) ? "Telegram не дав видалити: бот може видаляти свої повідомлення лише протягом 48 годин, або людина вже видалила чат" : m.slice(0, 200) };
  }
}

export { sql };
