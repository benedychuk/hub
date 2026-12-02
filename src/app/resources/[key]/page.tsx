import Link from "next/link";
import { notFound } from "next/navigation";
import { RefreshCw, Pause, Play, Trash2, Radio, Save, Send, UserPlus } from "lucide-react";
import Shell from "@/components/shell";
import { Pill } from "@/components/ui";
import { PageHeader, Section, Field, FormRow, Stat, Row, Alert, EmptyState, FilterGroup } from "@/components/ui/layout";
import { Kebab, MenuAction, MenuSep, Switch } from "@/components/ui/controls";
import { navCounts, resourceList, planList } from "@/lib/queries";
import { saveResource, saveChannelResource, refreshChatInfo, toggleResource, deleteResource, resendInvite, startReinviteAction, continueReinvite } from "@/lib/actions";
import { ConfirmSubmitButton } from "@/components/ui/confirm";
import { RetryProgress } from "@/components/retry-progress";
import { zenHubConflicts, CONFLICT_LABELS, type Conflict, type ConflictKind } from "@/lib/conflicts";
import { botRightsIn, channelStats, recentKicks, reinviteStats, reinviteState, REINVITE_TEXT, type ChannelConfig } from "@/lib/telegram-access";
import { dateTime, fullName } from "@/lib/format";
import { shchyroSettings } from "@/lib/shchyro";

export const dynamic = "force-dynamic";
const KINDS: Record<string, string> = { telegram_channel: "Канал", telegram_group: "Група", bot_feature: "Функція бота", external_url: "Посилання", course: "Курс" };
type Cfg = ChannelConfig & { cover?: string; memberCount?: number; username?: string; syncedAt?: string; url?: string; description?: string; zenedu_grants?: boolean; offer_url?: string; quota_per_day?: number };

export default async function ResourcePage({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<{ saved?: string; new?: string; ok?: string; err?: string }> }) {
  const { key } = await params; const sp = await searchParams;
  const [counts, res, plans] = await Promise.all([navCounts(), resourceList(), planList()]);
  const r = res.find((x) => x.key === key);
  if (!r) notFound();
  const c = (r.config ?? {}) as Cfg;
  const chat = r.kind === "telegram_channel" || r.kind === "telegram_group";
  const [s, rights, kicks] = chat ? await Promise.all([channelStats(r.key).catch(() => null), c.chatId && process.env.TELEGRAM_BOT_TOKEN ? botRightsIn(c.chatId) : Promise.resolve(null), recentKicks(r.key).catch(() => [])]) : [null, null, []];
  const wrongKicks = kicks.filter((k) => !k.hub && !k.back);
  // конфлікти ZenEdu і Hub у цьому чаті: оплатила в Hub, але не може зайти, або платить двічі
  const conflicts = chat ? await zenHubConflicts(r.key).catch(() => [] as Conflict[]) : [];
  // «мають право, але не в каналі»: скільки Hub не бачить у каналі (з ботом / без бота) і хід ручної перевірки
  const [re, reRun] = chat && c.chatId ? await Promise.all([reinviteStats(r.key).catch(() => null), reinviteState(r.key).catch(() => null)]) : [null, null];
  const reRunning = Boolean(reRun && !reRun.finishedAt && new Date(reRun.until).getTime() > Date.now());
  const byKind = (Object.keys(CONFLICT_LABELS) as ConflictKind[]).map((k) => ({ k, rows: conflicts.filter((x) => x.kind === k) })).filter((g) => g.rows.length);
  const canInvite: ConflictKind[] = ["removed_by_other", "banned", "not_joined"];
  const inPlans = plans.filter((p) => Object.keys((p.entitlements ?? {}) as Record<string, string>).includes(r.key));
  const isShchyro = r.kind === "bot_feature" && (await shchyroSettings().catch(() => null))?.resourceKey === r.key;
  return (
    <Shell title={chat ? "Канали і групи" : "Цифрові продукти"} counts={counts}>
      <PageHeader back={chat ? "/resources" : "/resources?tab=digital"} backLabel={chat ? "Канали і групи" : "Цифрові продукти"} icon={c.cover ? <span style={{ width: 32, height: 32, borderRadius: 9, backgroundImage: `url(${c.cover})`, backgroundSize: "cover", display: "block" }} /> : <Radio size={16} />} title={r.name}
        status={<><Pill tone="moon">{KINDS[r.kind] ?? r.kind}</Pill>{!r.isActive ? <Pill tone="mute">Вимкнено</Pill> : chat && !c.chatId ? <Pill tone="warn">Не підключено</Pill> : chat && rights && !rights.ok ? <Pill tone="crit">Бот без прав</Pill> : <Pill tone="good">Active</Pill>}</>}
        actions={<>{chat && c.chatId && <form action={refreshChatInfo}><input type="hidden" name="key" value={r.key} /><button className="btn sm" type="submit"><RefreshCw size={15} /> Оновити з Telegram</button></form>}
          <Kebab><MenuAction action={toggleResource} fields={{ key: r.key }} icon={r.isActive ? <Pause /> : <Play />}>{r.isActive ? "Вимкнути" : "Увімкнути"}</MenuAction><MenuSep /><MenuAction action={deleteResource} fields={{ key: r.key }} icon={<Trash2 />} danger confirm={`Видалити «${r.name}» з Hub?`}>Видалити</MenuAction></Kebab></>} />
      {sp.new && <Alert tone="ok">{chat ? "Канал підключено. Перевірте режим вступу й тексти, а право доступу додайте в тарифі." : "Продукт створено. Додайте його до тарифу, щоб видавати доступ."}</Alert>}
      {sp.saved && <Alert tone="ok">Збережено.</Alert>}
      {sp.ok && <Alert tone="ok">{sp.ok}</Alert>}
      {sp.err && <Alert tone="bad">{sp.err}</Alert>}
      {isShchyro && <Alert tone="info">Це право відкриває бота «Щиро». Люди, доступ, аналітика й керування автоматикою — на сторінці <Link href="/shchyro">Бот «Щиро»</Link>; тут лише назва, квота й посилання на оффер.</Alert>}
      {chat && c.enforce !== true && <Alert tone="info">Автоматика доступу для цього чату вимкнена: Hub нікого не запрошує й не виключає. Увімкніть перемикач у налаштуваннях нижче, коли будете готові (для бойового каналу лише після тестів). Учасниць ZenEdu автоматика не чіпатиме: {c.protectZenActive !== false ? "усі з чинною підпискою ZenEdu" : "лише"}{(c.protectedTgIds ?? []).length ? ` і ${(c.protectedTgIds ?? []).length} зі списку захищених` : c.protectZenActive !== false ? "" : " люди зі списку захищених (зараз порожній)"}.</Alert>}
      {chat && rights && !rights.ok && <Alert tone="bad">Hub-бот не має потрібних прав у цьому чаті: {(rights as { error?: string }).error ?? `статус ${(rights as { status?: string }).status}`}. Зробіть бота адміністратором із правами «Додавати учасників» і «Блокувати користувачів».</Alert>}
      {chat && s && <div className="grid g4" style={{ marginBottom: 16 }}>
        <Stat label="З правом" value={s.withRight} hint="за тарифом чи вручну" />
        <Stat label="У чаті" value={s.joined} hint={`${c.memberCount != null ? `усього в Telegram ${c.memberCount}` : "за даними Hub"}${s.protectedInChat ? ` · не з Hub або захищених ZenEdu ${s.protectedInChat}` : ""}`} tone="good" />
        <Stat label="Запрошені" value={s.invited} hint="отримали посилання, ще не зайшли" />
        <Stat label="Без права в чаті" value={s.withoutRight} hint={c.enforce === true ? "виключить найближчий тік; лише ті, кого пустив Hub" : "автоматика вимкнена: нікого не виключає"} tone={s.withoutRight && c.enforce === true ? "crit" : undefined} />
      </div>}
      {chat && wrongKicks.length > 0 && <Alert tone="bad">За 30 днів Hub виключив {wrongKicks.length} {wrongKicks.length === 1 ? "людину, яка не отримувала" : "людей, які не отримували"} доступ через Hub (найімовірніше, нові учасниці ZenEdu) і ще не повернулись. Тепер Hub таких не чіпає; список праворуч, щоб повернути їх у канал.</Alert>}
      {re && (re.reachable > 0 || re.noBot > 0 || reRun) && <Section title="Мають право, але не в каналі"
        description="Люди з чинним правом на цей чат (оффер Hub, доступ вручну або чинна підписка ZenEdu), яких Hub не бачить у чаті. Перевірка дивиться в самому Telegram: хто вже в чаті, нічого не отримує; решта — ваше повідомлення з одноразовою кнопкою входу. Кожна людина отримує запрошення не частіше разу на добу.">
        <div className="grid g4" style={{ marginBottom: 14 }}>
          <Stat label="Перевірити й запросити" value={re.reachable} hint={`мають право, запускали бот${re.recent ? ` · ще ${re.recent} уже отримали запрошення за добу` : ""}`} />
          <Stat label="Без бота" value={re.noBot} hint="не запускали бот або заблокували — написати не можна" />
          {reRun && <Stat label="Останній запуск" value={reRun.sent} hint={`запрошено · перевірено ${reRun.checked}, уже в чаті ${reRun.inChat}${reRun.failed ? `, не вдалося ${reRun.failed}` : ""}`} />}
          {reRun && <Stat label="Стан" value={reRunning ? "йде" : "завершено"} hint={reRun.finishedAt ? dateTime(reRun.finishedAt) : `з ${dateTime(reRun.startedAt)}`} />}
        </div>
        {reRun?.lastError && <Alert tone="bad">Помилка: {reRun.lastError}</Alert>}
        {reRunning && <RetryProgress action={continueReinvite.bind(null, r.key)} />}
        {!reRunning && re.reachable > 0 && <form action={startReinviteAction}><input type="hidden" name="key" value={r.key} />
          <FormRow>
            <Field label="Текст повідомлення" hint="{first_name} — ім’я людини. Під текстом буде кнопка й примітка, що посилання одноразове."><textarea name="text" rows={3} defaultValue={REINVITE_TEXT} /></Field>
            <Field label="Текст кнопки"><input name="label" defaultValue="Доєднатися до клубу" maxLength={40} /></Field>
          </FormRow>
          <div className="row-actions" style={{ marginTop: 12 }}>
            <ConfirmSubmitButton className="btn" message={`Перевірити ${re.reachable} людей у Telegram і надіслати запрошення тим, кого немає в чаті? Тим, хто вже в чаті, нічого не надсилається. Хто був заблокований у чаті, буде розблокований.`} confirmLabel="Перевірити й запросити"><UserPlus size={15} /> Перевірити й запросити ({re.reachable})</ConfirmSubmitButton>
          </div>
        </form>}
      </Section>}
      {byKind.length > 0 && <Section title={`Конфлікти ZenEdu і Hub: ${conflicts.length}`} description="Люди, які оплатили в Hub, але не можуть бути в чаті через стан у ZenEdu чи Telegram, або платять двічі. Hub лише показує їх; посилання надсилається тільки кнопкою.">
        {byKind.map((g) => <FilterGroup key={g.k} title={`${CONFLICT_LABELS[g.k].title} · ${g.rows.length}`} open>
          <p className="fld-h">{CONFLICT_LABELS[g.k].hint}</p>
          {g.rows.slice(0, 100).map((x) => <Row key={`${x.kind}${x.personId}`} tone="warn"
            title={<Link href={`/people/${x.personId}`}>{x.name}</Link>}
            sub={`${x.detail}${x.username ? ` · @${x.username}` : ""} · ID ${x.telegramUserId}`}
            right={canInvite.includes(x.kind) && x.resourceKey ? <form action={resendInvite}><input type="hidden" name="personId" value={x.personId} /><input type="hidden" name="resourceKey" value={x.resourceKey} /><input type="hidden" name="back" value={`/resources/${r.key}`} /><button className="btn sm" type="submit"><Send size={14} /> Надіслати посилання</button></form> : undefined} />)}
        </FilterGroup>)}
      </Section>}
      <div className="grid g21">
        {chat ? (
          <form action={saveChannelResource}><input type="hidden" name="key" value={r.key} />
            <Section title="Налаштування" description={`Код ${r.key}${c.syncedAt ? ` · оновлено ${dateTime(c.syncedAt)}` : ""}`}>
              <Switch name="enforce" defaultChecked={c.enforce === true} label="Автоматика доступу увімкнена" hint="посилання тим, хто має право, виключення тих, хто не має, схвалення заявок. Вимкнено = Hub лише спостерігає і нікого не чіпає" />
              <FormRow><Field label="Назва"><input name="name" defaultValue={r.name} /></Field><Field label="ID чату" hint="заповнюється автоматично при підключенні"><input name="chatId" defaultValue={c.chatId ?? ""} placeholder="-1001234567890" /></Field></FormRow>
              <FormRow><Field label="Режим вступу" hint="Одноразове посилання: бот надсилає людині з правом персональне посилання на 1 вхід; коли право закінчується — виключає; після нової оплати надсилає нове. За заявкою: людина натискає «Подати заявку», бот схвалює лише тих, хто має право. Обидва режими працюють лише з увімкненою автоматикою доступу."><select name="joinMode" defaultValue={c.joinMode ?? "invite"}><option value="invite">Одноразове посилання (як у ZenEdu)</option><option value="request">За заявкою: бот схвалює лише з правом</option></select></Field><Field label="Посилання діє, годин"><input name="inviteTtlHours" type="number" defaultValue={c.inviteTtlHours ?? 24} /></Field></FormRow>
              <Field label="Нотатка"><input name="note" defaultValue={c.note ?? ""} /></Field>
              <Field label="Текст із посиланням" hint="Можна вживати змінні людини: {first_name}, {name}, {username}."><textarea name="inviteText" rows={2} defaultValue={c.inviteText ?? ""} placeholder={`Доступ відкрито: ${r.name}. Посилання одноразове і діє 24 год.`} /></Field>
              <Field label="Текст при виключенні"><textarea name="kickText" rows={2} defaultValue={c.kickText ?? ""} placeholder={`Термін доступу до «${r.name}» завершився. Щоб повернутись, поновіть підписку: /plans`} /></Field>
            </Section>
            <Section title="Захищені від автоматики" description="Учасниці, якими керує ZenEdu. Hub їх ніколи не виключає з чату, схвалює їхні заявки на вступ і не надсилає їм текст при виключенні. Додавати й виключати їх може лише ZenEdu. Рештою (тими, хто прийшов через Hub) автоматика керує сама.">
              <Switch name="protectZenActive" defaultChecked={c.protectZenActive !== false} label="Не чіпати всіх із чинною підпискою ZenEdu" hint="за даними імпорту ZenEdu; захищає й тих, хто оформить підписку в ZenEdu пізніше і кого немає в списку нижче" />
              <Field label="Telegram ID захищених" hint={`У списку: ${(c.protectedTgIds ?? []).length}. Вставте ID через кому, пробіл чи з нового рядка, або весь вміст CSV-файлу: Hub сам вибере номери й прибере дублі.`}>
                <textarea name="protectedIds" rows={6} defaultValue={(c.protectedTgIds ?? []).join(", ")} placeholder="1854534422, 390859158, 586561745" className="mono" />
              </Field>
              <div className="row-actions" style={{ marginTop: 14 }}><button className="btn pri" type="submit"><Save size={15} /> Зберегти</button></div>
            </Section>
          </form>
        ) : (
          <form action={saveResource}><input type="hidden" name="key" value={r.key} /><input type="hidden" name="kind" value={r.kind} />
            <Section title="Налаштування" description={`Код ${r.key}`}>
              <Field label="Назва"><input name="name" defaultValue={r.name} /></Field>
              {(r.kind === "external_url" || r.kind === "course") && <Field label="Посилання, яке отримує людина з правом"><input name="url" defaultValue={c.url ?? ""} placeholder="https://…" /></Field>}
              <Field label="Опис для людини"><textarea name="description" rows={2} defaultValue={c.description ?? ""} /></Field>
              {r.kind === "bot_feature" && <>
                <Switch name="zenedu_grants" defaultChecked={c.zenedu_grants ?? false} label="Доступ усім активним підпискам ZenEdu" hint="перехідний режим, як зараз у «Щиро»" />
                <FormRow><Field label="Квота на день" hint="0 = без ліміту"><input name="quota_per_day" type="number" defaultValue={c.quota_per_day ?? ""} /></Field><Field label="Посилання на оффер для тих, хто без доступу"><input name="offer_url" defaultValue={c.offer_url ?? ""} placeholder="https://t.me/…" /></Field></FormRow>
              </>}
              <Field label="Нотатка"><input name="note" defaultValue={c.note ?? ""} /></Field>
              <div className="row-actions" style={{ marginTop: 14 }}><button className="btn pri" type="submit"><Save size={15} /> Зберегти</button></div>
            </Section>
          </form>
        )}
        <div className="form aside-sticky">
          <Section title="В офферах">{inPlans.length ? inPlans.map((p) => <Row key={p.id} title={<Link href={`/offers/${p.id}`}>{p.name}</Link>} sub={`${p.price} ${p.currency} / ${p.period}`} />) : <EmptyState title="Поки не входить у жоден тариф" text="Додайте у Тарифах, щоб доступ видавався автоматично." action={<Link href="/plans" className="btn sm">Тарифи</Link>} />}</Section>
          {chat && kicks.length > 0 && <Section title="Виключені Hub за 30 днів" description="Спершу ті, хто прийшов не через Hub. Повернутись у канал вони можуть за посиланням ZenEdu або за новим запрошенням.">
            {kicks.slice(0, 60).map((k) => <Row key={k.person_id} tone={k.hub || k.back ? "off" : "warn"} title={<Link href={`/people/${k.person_id}`}>{fullName({ firstName: k.first_name, lastName: k.last_name, username: k.username, telegramUserId: k.telegram_user_id })}</Link>}
              sub={`${dateTime(k.created_at)}${k.username ? ` · @${k.username}` : ""} · ID ${k.telegram_user_id}`}
              right={k.back ? <Pill tone="good">повернулась</Pill> : k.hub ? <Pill tone="mute">через Hub</Pill> : <Pill tone="crit">не з Hub</Pill>} />)}
          </Section>}
          {chat && <Section title="Як це працює"><p className="fld-h" style={{ margin: 0 }}>Людина з правом отримує в Hub-боті одноразове посилання, що діє {c.inviteTtlHours ?? 24} год. Коли підписка закінчується і минає грейс із «Налаштування → Оплати» (типово 24 год), щохвилинний тік виключає її з чату з можливістю повернутись і надсилає текст при виключенні. Успішна оплата повертає доступ автоматично.</p></Section>}
          {r.kind === "bot_feature" && <Section title="Як це працює"><p className="fld-h" style={{ margin: 0 }}>Зовнішній бот питає в Hub через API, чи має людина право «{r.key}». Ключ для бота створюється в розділі «Боти й меню».</p></Section>}
        </div>
      </div>
    </Shell>
  );
}
