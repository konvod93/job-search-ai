import Link from "next/link";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { employerProfiles, users } from "@/db/schema";
import { requireRole } from "@/lib/require-role";
import {
  isGenericEmailDomain,
  isMilGovUaDomain,
  emailMatchesWebsite,
} from "@/lib/email-domain";
import {
  EMPLOYER_TYPE_LABELS,
  WORK_ABROAD_COUNTRY_LABELS,
  registrationNumberLabel,
} from "@/lib/job-options";
import { detectBaitPattern } from "@/lib/bait-heuristic";
import EmployerVerificationActions from "@/components/employer-verification-actions";

export default async function AdminEmployersPage() {
  await requireRole("admin");

  const pending = await db
    .select({
      employer: employerProfiles,
      email: users.email,
    })
    .from(employerProfiles)
    .innerJoin(users, eq(employerProfiles.userId, users.id))
    .where(eq(employerProfiles.verificationStatus, "pending"))
    .orderBy(employerProfiles.createdAt);

  const baitPatterns = new Map(
    await Promise.all(
      pending.map(
        async ({ employer }) =>
          [employer.id, await detectBaitPattern(employer.id)] as const,
      ),
    ),
  );

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 p-8">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Верифікація роботодавців</h1>
        <div className="flex gap-3 text-sm">
          <Link href="/admin/reports" className="underline">
            Скарги
          </Link>
          <Link href="/admin/jobs" className="underline">
            Модерація вакансій
          </Link>
          <Link href="/admin/bans" className="underline">
            Бани →
          </Link>
        </div>
      </div>

      {pending.length === 0 && (
        <p className="text-neutral-500">Немає заявок на верифікацію.</p>
      )}

      <div className="flex flex-col gap-3">
        {pending.map(({ employer, email }) => {
          const generic = isGenericEmailDomain(email);
          const isMilEmail = isMilGovUaDomain(email);
          return (
            <div
              key={employer.id}
              className="flex flex-col gap-2 rounded border border-neutral-200 p-4"
            >
              <div className="flex items-start justify-between">
                <div>
                  <p className="font-medium">{employer.companyName}</p>
                  {employer.displayName && (
                    <p className="text-xs text-neutral-500">
                      Публічна назва (не перевіряється): {employer.displayName}
                    </p>
                  )}
                  <p className="text-sm text-neutral-500">{email}</p>
                </div>
                <EmployerVerificationActions employerId={employer.id} />
              </div>

              <div className="flex flex-wrap gap-2 text-xs">
                <span className="rounded-full bg-neutral-900 px-2 py-1 text-white">
                  {employer.employerType
                    ? EMPLOYER_TYPE_LABELS[employer.employerType]
                    : "Тип не вказано"}
                </span>
                {employer.isFreeTier && (
                  <span className="rounded-full bg-green-50 px-2 py-1 text-green-700">
                    Безкоштовний тариф
                  </span>
                )}
                <span
                  className={`rounded-full px-2 py-1 ${
                    generic
                      ? "bg-amber-100 text-amber-800"
                      : "bg-blue-50 text-blue-700"
                  }`}
                >
                  {generic
                    ? "Пошта на безкоштовному сервісі"
                    : "Корпоративний домен пошти"}
                </span>
                {employer.employerType === "foreign" && (
                  <span
                    className={`rounded-full px-2 py-1 ${
                      emailMatchesWebsite(email, employer.website)
                        ? "bg-green-100 text-green-800"
                        : "bg-red-100 text-red-800"
                    }`}
                  >
                    {emailMatchesWebsite(email, employer.website)
                      ? "Домен пошти збігається із сайтом"
                      : "⚠ Домен пошти НЕ збігається із сайтом"}
                  </span>
                )}
                {isMilEmail && (
                  <span className="rounded-full bg-blue-100 px-2 py-1 text-blue-800">
                    📧 Пошта на домені mil.gov.ua
                  </span>
                )}
                {employer.website && (
                  <span className="rounded-full bg-neutral-100 px-2 py-1">
                    Сайт: {employer.website}
                  </span>
                )}
              </div>

              <p className="text-sm">
                {registrationNumberLabel(employer.employerType)}:{" "}
                <a
                  href={
                    employer.employerType === "foreign"
                      ? `https://www.google.com/search?q=${encodeURIComponent(`${employer.edrpou} company registry`)}`
                      : `https://www.google.com/search?q=%D0%84%D0%94%D0%A0%D0%9F%D0%9E%D0%A3+${employer.edrpou}`
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium underline"
                >
                  {employer.edrpou} (перевірити) ↗
                </a>
              </p>

              {employer.employerType === "foreign" && (
                <div className="flex flex-col gap-1 text-sm">
                  <p>
                    Країна реєстрації:{" "}
                    <span className="font-medium">
                      {employer.registrationCountry
                        ? (WORK_ABROAD_COUNTRY_LABELS[
                            employer.registrationCountry
                          ] ?? employer.registrationCountry)
                        : "не вказано"}
                    </span>
                    {employer.website && (
                      <>
                        {" · "}
                        <a
                          href={
                            employer.website.includes("://")
                              ? employer.website
                              : `https://${employer.website}`
                          }
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline"
                        >
                          відкрити сайт ↗
                        </a>
                      </>
                    )}
                  </p>
                  <span className="text-xs text-neutral-500">
                    Зарубіжна компанія з прямим наймом: ЄДРПОУ/ІПН немає.
                    Звірте номер/VAT із реєстром її країни, перевірте, що
                    сайт діючий і належить цій компанії, а пошта на домені
                    сайту. Перевірте також, що це не клон справжньої
                    компанії (інша країна чи домен).
                  </span>
                </div>
              )}

              {employer.employerType === "fop" && (
                <p className="text-sm">
                  Заявлений вид діяльності:{" "}
                  {employer.businessActivity ? (
                    <span className="font-medium">
                      {employer.businessActivity}
                    </span>
                  ) : (
                    <span className="text-amber-700">не вказано</span>
                  )}{" "}
                  —{" "}
                  <a
                    href={`https://opendatabot.ua/registry?q=${employer.edrpou ?? ""}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline"
                  >
                    звірити КВЕД у реєстрі ↗
                  </a>
                  <span className="block text-xs text-neutral-500">
                    Для ролей на кшталт моделі/акторки/танцівниці/співачки
                    невідповідний вид діяльності (наприклад, &quot;роздрібна
                    торгівля&quot;) — сигнал ризику: вакансія автоматично
                    йде на ручний розгляд, а не одразу в публікацію.
                  </span>
                </p>
              )}

              {(employer.intermediaryListDate ||
                (employer.intermediaryCountries ?? []).length > 0 ||
                employer.mlcCertificate ||
                employer.collectionRegistryNumber ||
                employer.medicalLicenseNumber) && (
                <div className="flex flex-col gap-1 text-sm">
                  {(employer.intermediaryListDate ||
                    (employer.intermediaryCountries ?? []).length > 0) && (
                    <p>
                      Посередник у працевлаштуванні за кордоном — в Переліку
                      Мінекономіки з:{" "}
                      <span className="font-medium">
                        {employer.intermediaryListDate || "дата не вказана"}
                      </span>
                      ; країни декларації:{" "}
                      <span className="font-medium">
                        {(employer.intermediaryCountries ?? [])
                          .map((c) => WORK_ABROAD_COUNTRY_LABELS[c] ?? c)
                          .join(", ") || "не вказано"}
                      </span>
                    </p>
                  )}
                  {employer.mlcCertificate && (
                    <p>
                      Сертифікат MLC 2006:{" "}
                      <span className="font-medium">
                        {employer.mlcCertificate}
                      </span>
                    </p>
                  )}
                  {employer.collectionRegistryNumber && (
                    <p>
                      Запис у реєстрі колекторських компаній НБУ:{" "}
                      <span className="font-medium">
                        {employer.collectionRegistryNumber}
                      </span>
                    </p>
                  )}
                  {employer.medicalLicenseNumber && (
                    <p>
                      Ліцензія на медичну практику:{" "}
                      <span className="font-medium">
                        {employer.medicalLicenseNumber}
                      </span>
                    </p>
                  )}
                  <span className="text-xs text-neutral-500">
                    Самодекларовані дані — звірте з Переліком Мінекономіки
                    (дата й країни з декларації) та іншими реєстрами перед
                    схваленням верифікації.
                  </span>
                </div>
              )}

              {employer.employerType === "military_security" && (
                <p className="text-xs text-blue-800">
                  ℹ️ Військова/силова структура: якщо це офіційний
                  рекрутинговий центр — зазвичай достатньо стандартної
                  перевірки ЄДРПОУ. Якщо публікує безпосередньо в/ч —
                  попросіть додатковий підтвердний документ за підписом
                  командира поза платформою (email/скан), перш ніж
                  верифікувати. mil.gov.ua email — гарний сигнал, але його
                  відсутність не означає підозру (Нацгвардія/ССО/Нацполіція
                  не використовують цей домен).
                </p>
              )}

              {employer.companyDescription && (
                <p className="text-sm text-neutral-600">
                  {employer.companyDescription}
                </p>
              )}

              {(baitPatterns.get(employer.id)?.count ?? 0) >= 3 && (
                <p className="text-xs text-orange-800">
                  🔎 Одночасно {baitPatterns.get(employer.id)!.count}{" "}
                  &quot;простих&quot; вакансій-приманок (
                  {baitPatterns.get(employer.id)!.titles.join(", ")}) —
                  типовий почерк bait-and-switch схем. Перевірте, чи це
                  справді великий хаб/логістична компанія, перш ніж
                  верифікувати.
                </p>
              )}
            </div>
          );
        })}
      </div>
    </main>
  );
}
