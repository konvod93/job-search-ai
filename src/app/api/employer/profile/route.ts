import { NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/db";
import { employerProfiles } from "@/db/schema";
import {
  FREE_TIER_EMPLOYER_TYPES,
  WORK_ABROAD_COUNTRY_CODES,
  isValidRegistrationNumber,
} from "@/lib/job-options";

const EMPLOYER_TYPE_VALUES = [
  "commercial",
  "noncommercial",
  "military_security",
  "fop",
  "foreign",
] as const;

const updateSchema = z
  .object({
    companyName: z.string().min(1).optional(),
    displayName: z.string().optional(),
    companyDescription: z.string().optional(),
    website: z
      .string()
      .refine(
        (val) => val === "" || z.url().safeParse(val).success,
        "Некоректний URL",
      )
      .optional(),
    location: z.string().optional(),
    phone: z.string().optional(),
    phoneVisible: z.boolean().optional(),
    employerType: z.enum(EMPLOYER_TYPE_VALUES).optional(),
    // Формат залежить від типу (українські ЄДРПОУ/ІПН — цифри, зарубіжні
    // номери/VAT — з літерами), тому перевіряється в обробнику за
    // ефективним типом, див. isValidRegistrationNumber.
    edrpou: z.string().max(20).optional(),
    // Країна реєстрації зарубіжної компанії (employerType="foreign").
    registrationCountry: z
      .enum(WORK_ABROAD_COUNTRY_CODES)
      .or(z.literal(""))
      .optional(),
    businessActivity: z.string().max(255).optional(),
    // Дата включення до Переліку посередників Мінекономіки (YYYY-MM-DD),
    // порожній рядок = не вказано. Не може бути в майбутньому.
    intermediaryListDate: z
      .string()
      .refine((val) => {
        if (val === "") return true;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
        const d = new Date(`${val}T00:00:00Z`);
        return !Number.isNaN(d.getTime()) && d.getTime() <= Date.now();
      }, "Вкажіть коректну дату (РРРР-ММ-ДД), не пізніше за сьогодні")
      .optional(),
    intermediaryCountries: z.array(z.enum(WORK_ABROAD_COUNTRY_CODES)).optional(),
    mlcCertificate: z.string().max(100).optional(),
    collectionRegistryNumber: z.string().max(100).optional(),
    medicalLicenseNumber: z.string().max(100).optional(),
  })
  .refine(
    (data) => !(data.edrpou && data.edrpou !== "" && !data.employerType),
    {
      message: "Оберіть тип роботодавця перед подачею номера",
      path: ["employerType"],
    },
  );

export async function GET() {
  const session = await auth();

  if (!session?.user || session.user.role !== "employer") {
    return NextResponse.json({ error: "Потрібна авторизація" }, { status: 401 });
  }

  const [profile] = await db
    .select()
    .from(employerProfiles)
    .where(eq(employerProfiles.userId, session.user.id))
    .limit(1);

  if (!profile) {
    return NextResponse.json({ error: "Профіль не знайдено" }, { status: 404 });
  }

  return NextResponse.json(profile);
}

export async function PATCH(request: Request) {
  const session = await auth();

  if (!session?.user || session.user.role !== "employer") {
    return NextResponse.json({ error: "Потрібна авторизація" }, { status: 401 });
  }

  const body = await request.json();
  const parsed = updateSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Невалідні дані", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const [existing] = await db
    .select({
      edrpou: employerProfiles.edrpou,
      website: employerProfiles.website,
      registrationCountry: employerProfiles.registrationCountry,
      businessActivity: employerProfiles.businessActivity,
      intermediaryListDate: employerProfiles.intermediaryListDate,
      intermediaryCountries: employerProfiles.intermediaryCountries,
      mlcCertificate: employerProfiles.mlcCertificate,
      collectionRegistryNumber: employerProfiles.collectionRegistryNumber,
      medicalLicenseNumber: employerProfiles.medicalLicenseNumber,
      employerType: employerProfiles.employerType,
      verificationStatus: employerProfiles.verificationStatus,
    })
    .from(employerProfiles)
    .where(eq(employerProfiles.userId, session.user.id))
    .limit(1);

  if (!existing) {
    return NextResponse.json({ error: "Профіль не знайдено" }, { status: 404 });
  }

  const effectiveType = parsed.data.employerType ?? existing.employerType;

  // Формат номера — за ефективним типом (див. isValidRegistrationNumber).
  const effectiveNumber = (parsed.data.edrpou ?? existing.edrpou ?? "").trim();
  if (!isValidRegistrationNumber(effectiveType, effectiveNumber)) {
    return NextResponse.json(
      {
        error:
          effectiveType === "foreign"
            ? "Реєстраційний номер/VAT: 4–20 символів (літери, цифри, пробіл, крапка, дефіс, слеш)"
            : "ЄДРПОУ/ІПН — 8-10 цифр",
      },
      { status: 400 },
    );
  }

  // Зарубіжна компанія без ЄДРПОУ/ІПН верифікується вручну адміном за
  // номером у реєстрі своєї країни, сайтом і поштою на домені сайту — тож
  // без країни реєстрації й сайту подавати номер на розгляд нема сенсу.
  const effectiveCountry =
    parsed.data.registrationCountry ?? existing.registrationCountry ?? "";
  const effectiveWebsite = (parsed.data.website ?? existing.website ?? "").trim();
  if (effectiveType === "foreign" && effectiveNumber) {
    if (!effectiveCountry || !effectiveWebsite) {
      return NextResponse.json(
        {
          error:
            "Для зарубіжної компанії вкажіть країну реєстрації та сайт компанії — за ними адмін звіряє номер із реєстром.",
        },
        { status: 400 },
      );
    }
  }

  // Якщо employer вписав/змінив реєстраційний номер — автоматично подаємо
  // на розгляд адміну. Якщо очистив поле — знімаємо верифікацію.
  let verificationStatus = existing.verificationStatus;
  if (parsed.data.edrpou !== undefined) {
    const newEdrpou = parsed.data.edrpou.trim();
    if (!newEdrpou) {
      verificationStatus = "unverified";
    } else if (newEdrpou !== existing.edrpou) {
      verificationStatus = "pending";
    }
  }

  // Так само й зміна заявленого виду діяльності знову відправляє профіль
  // на розгляд — інакше вже верифікований ФОП міг би заднім числом
  // вписати "фото/відео" під конкретну вакансію й обійти перехресну
  // перевірку в checkBusinessActivityMismatch (trust-gate.ts довіряє
  // цьому полю саме тому, що адмін звіряє його з реальним КВЕД під час
  // верифікації). Не чіпаємо, якщо вище вже виставили "unverified" через
  // очищення edrpou.
  if (
    parsed.data.businessActivity !== undefined &&
    parsed.data.businessActivity.trim() !==
      (existing.businessActivity ?? "") &&
    verificationStatus !== "unverified"
  ) {
    verificationStatus = "pending";
  }

  // Посередництво у працевлаштуванні за кордоном: дата включення до
  // Переліку Мінекономіки, країни з декларації та сертифікат MLC адмін
  // звіряє під час верифікації — тож зміна будь-якого з них скидає
  // статус (інакше можна було б заднім числом дописати країну під
  // конкретну вакансію й обійти гейт, див. workAbroadCountry).
  const sortedCodes = (a: readonly string[] | null | undefined) =>
    [...(a ?? [])].sort().join(",");
  const intermediaryChanged =
    (parsed.data.intermediaryListDate !== undefined &&
      parsed.data.intermediaryListDate.trim() !==
        (existing.intermediaryListDate ?? "")) ||
    (parsed.data.intermediaryCountries !== undefined &&
      sortedCodes(parsed.data.intermediaryCountries) !==
        sortedCodes(existing.intermediaryCountries)) ||
    (parsed.data.mlcCertificate !== undefined &&
      parsed.data.mlcCertificate.trim() !== (existing.mlcCertificate ?? ""));
  if (intermediaryChanged && verificationStatus !== "unverified") {
    verificationStatus = "pending";
  }

  // Номер у реєстрі колекторських компаній НБУ — той самий принцип:
  // адмін звіряє його під час верифікації, тож зміна скидає статус.
  if (
    parsed.data.collectionRegistryNumber !== undefined &&
    parsed.data.collectionRegistryNumber.trim() !==
      (existing.collectionRegistryNumber ?? "") &&
    verificationStatus !== "unverified"
  ) {
    verificationStatus = "pending";
  }

  // Номер ліцензії на медичну практику — адмін звіряє з ліцензійним
  // реєстром, тож зміна теж скидає статус.
  if (
    parsed.data.medicalLicenseNumber !== undefined &&
    parsed.data.medicalLicenseNumber.trim() !==
      (existing.medicalLicenseNumber ?? "") &&
    verificationStatus !== "unverified"
  ) {
    verificationStatus = "pending";
  }

  // Зміна типу роботодавця, країни реєстрації чи (для зарубіжної компанії)
  // сайту скидає верифікацію: інакше верифікований український роботодавець
  // міг би просто перемкнути тип на "зарубіжна компанія" й обійти
  // перевірку, а вже верифікована компанія — підмінити сайт на чужий.
  const typeChanged =
    existing.employerType !== null && effectiveType !== existing.employerType;
  const countryChanged =
    parsed.data.registrationCountry !== undefined &&
    parsed.data.registrationCountry !== (existing.registrationCountry ?? "");
  const websiteChanged =
    effectiveType === "foreign" &&
    parsed.data.website !== undefined &&
    parsed.data.website.trim() !== (existing.website ?? "").trim();
  if (
    (typeChanged || countryChanged || websiteChanged) &&
    verificationStatus !== "unverified"
  ) {
    verificationStatus = "pending";
  }

  const isFreeTier = effectiveType
    ? FREE_TIER_EMPLOYER_TYPES.has(effectiveType)
    : false;

  const [updated] = await db
    .update(employerProfiles)
    .set({ ...parsed.data, verificationStatus, isFreeTier, updatedAt: new Date() })
    .where(eq(employerProfiles.userId, session.user.id))
    .returning();

  if (!updated) {
    return NextResponse.json({ error: "Профіль не знайдено" }, { status: 404 });
  }

  return NextResponse.json(updated);
}
