import { processDue, processDeletions } from "@/lib/funnels";
import { accessTick } from "@/lib/telegram-access";
import { processBroadcasts } from "@/lib/broadcasts";
import { chargeDue, ensureHubCabinets, manualRetryTick } from "@/lib/payments";
import { syncProductAccess } from "@/lib/offers";
import { shchyroPushChanges } from "@/lib/shchyro";
import { runAutomations } from "@/lib/automations";
import { appUrl } from "@/lib/bot";
import { hasDb } from "@/db";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Тік воронок: раз на хвилину. Захист: заголовок Vercel Cron або ?key=CRON_SECRET.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const auth = req.headers.get("authorization");
  if (process.env.CRON_SECRET && auth !== `Bearer ${process.env.CRON_SECRET}` && url.searchParams.get("key") !== process.env.CRON_SECRET) return Response.json({ ok: false }, { status: 401 });
  if (!hasDb() || !process.env.TELEGRAM_BOT_TOKEN) return Response.json({ ok: false, reason: "not configured" });
  const t0 = Date.now();
  try {
    // фонове ручне списання з дашборда («Списати з усіх, у кого не пройшло») — першим: решта тіку (перерахунок доступів) довга,
    // і в кінці черги списання не встигало за ліміт функції
    const manualRetry = await manualRetryTick(15_000).catch((e) => ({ error: String(e).slice(0, 200) }));
    // автосписання — одразу після ручного: це зобов'язання перед людьми, тож воно не має залежати від того, чи встигла решта тіку
    const payments = await chargeDue().catch((e) => ({ error: String(e).slice(0, 200) }));
    // ручна перевірка «мають право, але не в каналі» зі сторінки каналу, якщо запущена (дошле решту, коли сторінку закрили)
    await import("@/lib/telegram-access").then((m) => m.reinviteTickAll(10_000)).catch(() => null);
    const funnels = await processDue();
    const deletions = await processDeletions().catch((e) => ({ error: String(e).slice(0, 200) }));
    const access = await accessTick().catch((e) => ({ error: String(e).slice(0, 200) }));
    const cabinets = await ensureHubCabinets().catch((e) => ({ error: String(e).slice(0, 200) })); // кабінет платформи кожному, хто оплатив через Hub
    const products = await syncProductAccess().catch((e) => ({ error: String(e).slice(0, 200) })); // доступ до цифрових продуктів за офферами
    const shchyro = await shchyroPushChanges().catch((e) => ({ error: String(e).slice(0, 200) })); // grant/revoke у бота «Щиро» за змінами прав (лише коли автоматика увімкнена)
    // автоматизації «тригер → дії» за новими подіями журналу (лише коли загальний вимикач увімкнено)
    const automations = await runAutomations(appUrl(), 15_000).catch((e) => ({ error: String(e).slice(0, 200) }));
    // розсилки: заплановані, черга надсилання, видалення у підписників; у межах бюджету, щоб тіки не накладались
    const broadcasts = await processBroadcasts(Math.max(5_000, 50_000 - (Date.now() - t0))).catch((e) => ({ error: String(e).slice(0, 200) }));
    return Response.json({ ok: true, funnels, deletions, access, payments, manualRetry, cabinets, products, shchyro, automations, broadcasts });
  }
  catch (e) { return Response.json({ ok: false, error: String(e) }, { status: 500 }); }
}
