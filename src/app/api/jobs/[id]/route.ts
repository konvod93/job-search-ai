import { NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/db";
import { employerProfiles, jobs } from "@/db/schema";
import { generateEmbedding } from "@/lib/embeddings";
import { moderateJobListing, hasObviousExploitationRiskPattern, hasBannedRepertoireRiskPattern, hasPhysicalDebtCollectionPattern, hasNotaryPositionTitle, hasIllegalMedicalPracticePattern, hasPrivateHomeCarePattern, mentionsMedicalManipulations, mentionsCareMonitoring } from "@/lib/moderation";
import {
  checkTrustGate,
  checkBusinessActivityMismatch,
  hasObviousEntertainmentRoleKeyword,
  matchesLicensedFishingActivity,
  matchesShowBusinessActivity,
  matchesFacilityServiceActivity,
  mentionsResidentialPremise,
  findNarrowSpecialistInTitle,
  matchesMedicalActivity,
  titleImpliesMedicalPractice,
  matchesCareServiceActivity,
} from "@/lib/trust-gate";
import { checkBundledRoles } from "@/lib/bundled-roles-check";
import {
  getSubcategoriesFor,
  requiresAgencyVerification,
  requiresVerificationOnly,
  isGovernmentAuthorityRole,
  isFishingSubcategory,
  isFacilityServicePrivateHireRiskSubcategory,
  requiresMedicalLicense,
  WORK_ABROAD_COUNTRY_CODES,
  workAbroadGateError,
  looksLikeWorkAbroad,
  FOREIGN_EMPLOYER_BLOCKED_CATEGORIES,
} from "@/lib/job-options";

const CATEGORY_VALUES = [
  "it",
  "construction",
  "manufacturing",
  "trade",
  "drivers",
  "logistics",
  "agriculture",
  "government",
  "accounting",
  "education",
  "military",
  "medical",
  "veterinary_medicine",
  "hospitality",
  "catering",
  "auto_service",
  "maintenance",
  "passenger_transport",
  "railway_transport",
  "maritime_transport",
  "culture",
  "science",
  "facilities_management",
  "office_administration",
  "show_business",
  "media",
  "service_staff",
  "security",
  "utilities",
  "legal",
  "management_marketing",
  "other",
] as const;

const updateJobSchema = z.object({
  title: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  location: z.string().optional(),
  category: z.enum(CATEGORY_VALUES).optional(),
  subcategory: z.string().nullable().optional(),
  crossListedCategories: z.array(z.enum(CATEGORY_VALUES)).max(3).optional(),
  employmentType: z
    .enum(["full_time", "part_time", "contract", "internship", "remote"])
    .optional(),
  salaryMin: z.number().int().nonnegative().optional(),
  salaryMax: z.number().int().nonnegative().optional(),
  skillsRequired: z.array(z.string()).optional(),
  status: z.enum(["draft", "published", "closed"]).optional(),
  serviceCenterTier: z
    .enum(["dealer", "network", "private"])
    .nullable()
    .optional(),
  fleetType: z
    .enum(["river", "coastal_cabotage", "ocean_going", "cruise_passenger"])
    .nullable()
    .optional(),
  isForeignVesselCrewing: z.boolean().optional(),
  workAbroadCountry: z.enum(WORK_ABROAD_COUNTRY_CODES).nullable().optional(),
});

async function getJobWithOwner(jobId: string) {
  const [row] = await db
    .select({
      job: jobs,
      employerUserId: employerProfiles.userId,
      employerType: employerProfiles.employerType,
      verificationStatus: employerProfiles.verificationStatus,
      businessActivity: employerProfiles.businessActivity,
      intermediaryListDate: employerProfiles.intermediaryListDate,
      intermediaryCountries: employerProfiles.intermediaryCountries,
      collectionRegistryNumber: employerProfiles.collectionRegistryNumber,
      medicalLicenseNumber: employerProfiles.medicalLicenseNumber,
      banned: employerProfiles.banned,
    })
    .from(jobs)
    .innerJoin(employerProfiles, eq(jobs.employerId, employerProfiles.id))
    .where(eq(jobs.id, jobId))
    .limit(1);

  return row;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const row = await getJobWithOwner(id);

  if (!row) {
    return NextResponse.json({ error: "Вакансію не знайдено" }, { status: 404 });
  }

  return NextResponse.json(row.job);
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const session = await auth();

  if (!session?.user) {
    return NextResponse.json({ error: "Потрібна авторизація" }, { status: 401 });
  }

  const row = await getJobWithOwner(id);
  if (!row) {
    return NextResponse.json({ error: "Вакансію не знайдено" }, { status: 404 });
  }

  if (row.employerUserId !== session.user.id) {
    return NextResponse.json(
      { error: "Немає прав на редагування цієї вакансії" },
      { status: 403 },
    );
  }

  if (row.banned) {
    return NextResponse.json(
      {
        error:
          "Ваш акаунт заблоковано за порушення правил платформи. Зверніться до підтримки, якщо вважаєте це помилкою.",
      },
      { status: 403 },
    );
  }

  const body = await request.json();
  const parsed = updateJobSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Невалідні дані", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  if (parsed.data.subcategory) {
    const effectiveCategory = parsed.data.category ?? row.job.category;
    const validSubcategories = getSubcategoriesFor(effectiveCategory);
    if (!validSubcategories.some((s) => s.value === parsed.data.subcategory)) {
      return NextResponse.json(
        { error: "Підкатегорія не відповідає обраній категорії" },
        { status: 400 },
      );
    }
  }

  if (parsed.data.serviceCenterTier) {
    const effectiveCategory = parsed.data.category ?? row.job.category;
    if (effectiveCategory !== "auto_service") {
      return NextResponse.json(
        {
          error:
            'Рівень СТО можна вказати лише для категорії "Автосервіс / СТО"',
        },
        { status: 400 },
      );
    }
  }

  if (parsed.data.fleetType || parsed.data.isForeignVesselCrewing) {
    const effectiveCategory = parsed.data.category ?? row.job.category;
    if (effectiveCategory !== "maritime_transport") {
      return NextResponse.json(
        {
          error:
            'Тип флоту та позначку "судно під іноземним прапором" можна вказати лише для категорії "Морський та річковий транспорт"',
        },
        { status: 400 },
      );
    }
  }

  // Вакансія опублікована/публікується зараз → перевіряємо AI-модерацією
  // (використовуючи вже оновлений текст, якщо title/description змінились
  // у цьому запиті). "Fail open" при збої AI — не блокуємо employer'а.
  const targetStatus = parsed.data.status ?? row.job.status;
  const updates: {
    title?: string;
    description?: string;
    location?: string;
    category?: (typeof parsed.data)["category"];
    subcategory?: string | null;
    crossListedCategories?: string[];
    employmentType?: (typeof parsed.data)["employmentType"];
    salaryMin?: number;
    salaryMax?: number;
    skillsRequired?: string[];
    status?: "draft" | "published" | "closed" | "pending_review";
    moderationReason?: string | null;
    moderationCategory?:
      | "mlm"
      | "scam"
      | "spam"
      | "exploitation_risk"
      | "banned_repertoire_risk"
      | "other"
      | null;
    serviceCenterTier?: "dealer" | "network" | "private" | null;
    fleetType?:
      | "river"
      | "coastal_cabotage"
      | "ocean_going"
      | "cruise_passenger"
      | null;
    isForeignVesselCrewing?: boolean;
    workAbroadCountry?: string | null;
  } = { ...parsed.data };

  // Захист від "осиротілого" значення: якщо категорію змінили на щось
  // інше за auto_service, а serviceCenterTier у цьому запиті явно не
  // передавали (клієнт з іншим кодом міг цього не врахувати) — все одно
  // чистимо застаріле значення, а не лишаємо його висіти в іншій категорії.
  if (
    updates.category &&
    updates.category !== "auto_service" &&
    parsed.data.serviceCenterTier === undefined &&
    row.job.serviceCenterTier
  ) {
    updates.serviceCenterTier = null;
  }

  // Той самий захист для maritime_transport-специфічних полів.
  if (updates.category && updates.category !== "maritime_transport") {
    if (parsed.data.fleetType === undefined && row.job.fleetType) {
      updates.fleetType = null;
    }
    if (
      parsed.data.isForeignVesselCrewing === undefined &&
      row.job.isForeignVesselCrewing
    ) {
      updates.isForeignVesselCrewing = false;
    }
  }

  if (targetStatus === "published") {
    const title = parsed.data.title ?? row.job.title;
    const description = parsed.data.description ?? row.job.description;

    const bundledRoles = await checkBundledRoles(title, description);

    if (bundledRoles?.hasBundledRoles) {
      return NextResponse.json(
        {
          error: `Одне оголошення повинно описувати одну посаду. Знайдено кілька різних ролей: ${bundledRoles.rolesFound}. Створіть окреме оголошення для кожної посади.`,
        },
        { status: 403 },
      );
    }

    const moderation = await moderateJobListing(title, description, {
      min: parsed.data.salaryMin ?? row.job.salaryMin,
      max: parsed.data.salaryMax ?? row.job.salaryMax,
    });

    if (moderation?.flagged) {
      updates.status = "pending_review";
      updates.moderationReason = moderation.reason;
      updates.moderationCategory = moderation.category;
    } else if (
      moderation === null &&
      hasObviousExploitationRiskPattern(title, description)
    ) {
      // AI-модерація впала — див. коментар біля
      // hasObviousExploitationRiskPattern у moderation.ts.
      console.error(
        "[jobs] moderateJobListing повернув null (AI недоступний) — спрацював keyword-фолбек exploitation_risk.",
      );
      updates.status = "pending_review";
      updates.moderationCategory = "exploitation_risk";
      updates.moderationReason =
        "Виявлено за ключовими словами (віковий діапазон + вимога до зовнішності без професійного обґрунтування) — AI-модерація була недоступна, потрібен ручний розгляд.";
    } else if (
      moderation === null &&
      hasBannedRepertoireRiskPattern(title, description)
    ) {
      // Той самий принцип фолбеку — див. коментар біля
      // hasBannedRepertoireRiskPattern у moderation.ts.
      console.error(
        "[jobs] moderateJobListing повернув null (AI недоступний) — спрацював keyword-фолбек banned_repertoire_risk.",
      );
      updates.status = "pending_review";
      updates.moderationCategory = "banned_repertoire_risk";
      updates.moderationReason =
        "Виявлено за ключовими словами (вимога репертуару рос. шансону/блатняку — публічне виконання законодавчо обмежене) — AI-модерація була недоступна, потрібен ручний розгляд.";
    } else if (moderation) {
      // Пройшло перевірку — прибираємо стару причину флагу, якщо була
      updates.moderationReason = null;
      updates.moderationCategory = null;
    }

    // Вимога "вибивати борги" фізичним/силовим впливом — див. POST
    // /api/jobs та hasPhysicalDebtCollectionPattern у moderation.ts.
    if (hasPhysicalDebtCollectionPattern(title, description)) {
      updates.status = "pending_review";
      updates.moderationCategory = "other";
      updates.moderationReason =
        "Вакансія вимагає стягнення боргів із ознаками фізичного/силового тиску або залякування (вибивання боргів) — законна колекторська діяльність таких методів не передбачає. Потрібен ручний розгляд, можливий найм у неправову структуру.";
    }

    const effectiveCategory = parsed.data.category ?? row.job.category;
    const effectiveSubcategory =
      parsed.data.subcategory !== undefined
        ? parsed.data.subcategory
        : row.job.subcategory;

    // Робота за кордоном — перевірка Переліку Мінекономіки та країн
    // декларації, незалежно від isLowTrust; див. POST /api/jobs та
    // workAbroadGateError у job-options.ts.
    const effectiveIsForeignVesselCrewing =
      parsed.data.isForeignVesselCrewing ?? row.job.isForeignVesselCrewing;
    const effectiveWorkAbroadCountry =
      parsed.data.workAbroadCountry !== undefined
        ? parsed.data.workAbroadCountry
        : row.job.workAbroadCountry;
    //
    // Зарубіжна компанія з прямим наймом — див. POST /api/jobs.
    const isForeignDirect = row.employerType === "foreign";
    if (isForeignDirect && row.verificationStatus !== "verified") {
      return NextResponse.json(
        {
          error:
            "Зарубіжні компанії публікують вакансії лише після верифікації. Вкажіть у профілі реєстраційний номер/VAT, країну реєстрації та сайт компанії: адмін звірить їх із реєстром вашої країни та перевірить, що поштова адреса на домені сайту.",
        },
        { status: 403 },
      );
    }
    if (isForeignDirect && FOREIGN_EMPLOYER_BLOCKED_CATEGORIES.has(effectiveCategory)) {
      return NextResponse.json(
        {
          error:
            "Зарубіжні компанії не можуть публікувати вакансії в категоріях державних органів та військових професій.",
        },
        { status: 403 },
      );
    }
    const isAbroad =
      !!effectiveWorkAbroadCountry ||
      (effectiveCategory === "maritime_transport" &&
        effectiveIsForeignVesselCrewing) ||
      isForeignDirect;
    const abroadError = workAbroadGateError({
      isAbroad: isAbroad && !isForeignDirect,
      country: effectiveWorkAbroadCountry,
      verified: row.verificationStatus === "verified",
      listDate: row.intermediaryListDate,
      declaredCountries: row.intermediaryCountries,
    });
    if (abroadError) {
      return NextResponse.json({ error: abroadError }, { status: 403 });
    }

    if (
      !isAbroad &&
      updates.status !== "pending_review" &&
      looksLikeWorkAbroad(
        title,
        description,
        parsed.data.location ?? row.job.location,
      )
    ) {
      updates.status = "pending_review";
      updates.moderationCategory = "other";
      updates.moderationReason =
        "Схоже на працевлаштування за кордоном (згадано іноземну країну або «роботу за кордоном»), але вакансію не позначено як роботу за кордоном і країну не вказано. Посередник має бути в Переліку Мінекономіки й мати цю країну в декларації. Якщо це вакансія за кордоном — позначте країну, якщо ні — потрібен ручний розгляд.";
    }

    // УВАГА: далі гейти, що звіряють ЛІЦЕНЗІЮ чи ВИД ДІЯЛЬНОСТІ роботодавця з
    // категорією (медична ліцензія, КВЕД шоу-бізнесу/рибальства/догляду,
    // житлові об'єкти), пропускаються для вакансій за кордоном: там
    // роботодавець — посередник у Переліку Мінекономіки (його КВЕД —
    // працевлаштування), а не кінцевий роботодавець в Україні, тож
    // українська медліцензія чи профільний КВЕД не мають сенсу. Його
    // перевіряє саме гейт вище (верифікація, Перелік, країна в декларації).
    // Гейти "лише юрособа" (AGENCY_ONLY: аніматори, судна) і перевірки за
    // ТЕКСТОМ (нелегальна медицина, тиск на боржників) лишаються як були.

    // Ролі, де достатньо звичайної верифікації (ФОП з ліцензією — ок), але
    // анонім/неверифікований — ні. Незалежно від isLowTrust нижче, бо
    // верифікований ФОП взагалі не потрапляє в той блок.
    if (
      requiresVerificationOnly(effectiveCategory, effectiveSubcategory) &&
      row.verificationStatus !== "verified"
    ) {
      return NextResponse.json(
        {
          error:
            "Ця роль вимагає ліцензованої діяльності — публікувати можуть лише верифіковані роботодавці (юрособа або ФОП з відповідною ліцензією). Пройдіть верифікацію (ЄДРПОУ/ІПН) у профілі.",
        },
        { status: 403 },
      );
    }

    // Клінінг / догляд за територією / обслуговування будівель: навіть
    // верифікований ФОП може ховати приватний домашній найм під
    // виглядом бізнес-вакансії — див. детальний коментар у
    // POST /api/jobs та біля matchesFacilityServiceActivity/
    // mentionsResidentialPremise у trust-gate.ts.
    if (
      !isAbroad &&
      isFacilityServicePrivateHireRiskSubcategory(
        effectiveCategory,
        effectiveSubcategory,
      ) &&
      row.employerType === "fop"
    ) {
      const activity = row.businessActivity?.trim() ?? "";
      const isOwnProfileBusiness =
        !!activity && matchesFacilityServiceActivity(activity);

      if (
        !isOwnProfileBusiness &&
        mentionsResidentialPremise(title, description)
      ) {
        updates.status = "pending_review";
        updates.moderationCategory = "other";
        updates.moderationReason =
          'Вакансія від ФОП у сфері обслуговування, клінінгу чи ЖКГ, чий заявлений вид діяльності не пов\'язаний з цією сферою, а текст описує приватний житловий об\'єкт (квартира/будинок/котедж) — схоже на приватний найм під виглядом бізнес-категорії. Потрібен ручний розгляд.';
      }
    }

    // Медицина: ліцензія на медичну практику обов'язкова для будь-якого
    // роботодавця (зокрема зі штатним медпунктом) — див. POST /api/jobs.
    if (
      !isAbroad &&
      requiresMedicalLicense(effectiveCategory, effectiveSubcategory) &&
      !row.medicalLicenseNumber?.trim()
    ) {
      return NextResponse.json(
        {
          error:
            "Публікація вакансій лікарів і медперсоналу вимагає ліцензії на господарську діяльність з медичної практики. Вкажіть номер ліцензії у профілі роботодавця. Це стосується й підприємств зі штатним медпунктом; якщо медогляди на аутсорсі, вакансію публікує медзаклад, що їх виконує.",
        },
        { status: 403 },
      );
    }

    // Медсестра / медбрат / сиділка поза категорією "Медицина" — див.
    // POST /api/jobs.
    if (
      !isAbroad &&
      titleImpliesMedicalPractice(
        effectiveCategory,
        effectiveSubcategory,
        title,
      ) &&
      (row.verificationStatus !== "verified" ||
        !row.medicalLicenseNumber?.trim())
    ) {
      return NextResponse.json(
        {
          error:
            'Вакансії медсестер, медбратів і сиділок — це медична практика: публікуйте їх у категорії "Медицина та охорона здоров\'я" як верифікований роботодавець з ліцензією (номер ліцензії вкажіть у профілі). Побутовий догляд без медичних маніпуляцій (готування, прибирання, супровід) публікують верифіковані агенції та ФОП з відповідним видом діяльності в підкатегорії патронажного догляду категорії \"Обслуговуючий персонал та клінінг\". Пошук медсестри чи сиділки для догляду вдома приватною особою на платформі не підтримується.',
        },
        { status: 403 },
      );
    }

    // Догляд за родичем замовника в медичній вакансії від не-медичного
    // роботодавця — див. POST /api/jobs.
    const isPatronage =
      effectiveCategory === "service_staff" &&
      effectiveSubcategory === "patronage_social_care";
    if (
      (effectiveCategory === "medical" || isPatronage) &&
      updates.status !== "pending_review" &&
      hasPrivateHomeCarePattern(title, description)
    ) {
      const activity = row.businessActivity?.trim() ?? "";
      if (isPatronage || !(activity && matchesMedicalActivity(activity))) {
        updates.status = "pending_review";
        updates.moderationCategory = "other";
        updates.moderationReason =
          "Вакансія догляду описує догляд за конкретним родичем замовника — ознака приватного найму, а не роботи агенції чи закладу. Потрібен ручний розгляд.";
      }
    }

    // ФОП у патронажі: вид діяльності має підтверджувати догляд — див.
    // POST /api/jobs.
    if (!isAbroad && isPatronage && row.employerType === "fop") {
      const careActivity = row.businessActivity?.trim() ?? "";
      if (!careActivity || !matchesCareServiceActivity(careActivity)) {
        return NextResponse.json(
          {
            error:
              'Публікація вакансій доглядальниці від ФОП можлива, лише якщо заявлений вид діяльності це підтверджує (догляд за особами похилого віку/хворими, соціальна допомога тощо). Оновіть поле "Вид діяльності" у профілі — це знову відправить профіль на верифікацію адміном.',
          },
          { status: 403 },
        );
      }
    }

    // Медичні маніпуляції в побутовому догляді без ліцензії — див.
    // POST /api/jobs.
    if (
      !isAbroad &&
      isPatronage &&
      updates.status !== "pending_review" &&
      !row.medicalLicenseNumber?.trim() &&
      mentionsMedicalManipulations(title, description)
    ) {
      updates.status = "pending_review";
      updates.moderationCategory = "other";
      updates.moderationReason =
        "Вакансія патронажного догляду містить медичні маніпуляції (ін'єкції, перев'язки, катетери тощо) або вимагає медичної кваліфікації (медсестра/медбрат, диплом, медична освіта), але роботодавець без ліцензії на медичну практику. Така сиділка — медпрацівник: вакансію слід публікувати в категорії \"Медицина\" від ліцензованого роботодавця, або прибрати медичні обов'язки. Потрібен ручний розгляд.";
    }

    // Змішаний варіант (вимірювання тиску/цукру, журнал) — на модерацію,
    // див. POST /api/jobs.
    if (
      !isAbroad &&
      isPatronage &&
      updates.status !== "pending_review" &&
      mentionsCareMonitoring(title, description)
    ) {
      updates.status = "pending_review";
      updates.moderationCategory = "other";
      updates.moderationReason =
        "Вакансія подана як побутовий догляд, але серед обов'язків є моніторинг стану здоров'я (вимірювання тиску чи цукру, журнал спостереження). Це межовий випадок між побутовим доглядом і медичною діяльністю — потрібен ручний розгляд.";
    }

    // Ознаки нелегальної медичної практики — див. POST /api/jobs.
    if (hasIllegalMedicalPracticePattern(title, description)) {
      updates.status = "pending_review";
      updates.moderationCategory = "other";
      updates.moderationReason =
        "Вакансія медпрацівника з ознаками нелегальної медичної практики (допомога пораненим без звернення до правоохоронців, підпільна клініка чи нелегальна трансплантація). Потрібен ручний розгляд.";
    }

    // Вузький спеціаліст на повну ставку у не-медичного роботодавця —
    // див. POST /api/jobs та findNarrowSpecialistInTitle у trust-gate.ts.
    const effectiveEmploymentType =
      parsed.data.employmentType ?? row.job.employmentType;
    if (
      !isAbroad &&
      effectiveCategory === "medical" &&
      (effectiveSubcategory === "doctors" ||
        effectiveSubcategory === "occupational_industrial_medicine") &&
      effectiveEmploymentType === "full_time" &&
      updates.status !== "pending_review"
    ) {
      const narrow = findNarrowSpecialistInTitle(title);
      const activity = row.businessActivity?.trim() ?? "";
      const isMedicalEmployer = !!activity && matchesMedicalActivity(activity);
      const isCompanyMedpunkt =
        effectiveSubcategory === "occupational_industrial_medicine";
      if (narrow && !isMedicalEmployer && (isCompanyMedpunkt || !!activity)) {
        updates.status = "pending_review";
        updates.moderationCategory = "other";
        updates.moderationReason = `Можлива помилка: вузький спеціаліст ("${narrow}") на повну зайнятість у медпункт підприємства виглядає сумнівно — таких лікарів зазвичай залучають за сумісництвом або за договором. Скоріш за все, малося на увазі роботу за сумісництвом. Змініть тип зайнятості або підтвердіть потребу — вакансію відправлено на перевірку.`;
      }
    }

    // "Нотаріус" як посада поза державною службою — див. POST /api/jobs
    // та hasNotaryPositionTitle у moderation.ts.
    if (
      effectiveCategory !== "government" &&
      hasNotaryPositionTitle(title) &&
      updates.status !== "pending_review"
    ) {
      updates.status = "pending_review";
      updates.moderationCategory = "other";
      updates.moderationReason =
        'Вакансія "нотаріус" поза державною нотаріальною службою: нотаріус на посаду наймається лише там, а приватний нотаріус — самозайнята особа, і співпраця з ним є партнерством, а не наймом. Якщо потрібен помічник чи секретар нотаріуса — вкажіть це в назві; для державної контори оберіть категорію "Державні органи та служби".';
    }

    // Колектори без номера в реєстрі НБУ — на ручний розгляд, див.
    // детальний коментар у POST /api/jobs.
    if (
      effectiveCategory === "legal" &&
      effectiveSubcategory === "legal_debt_collection" &&
      !row.collectionRegistryNumber?.trim() &&
      updates.status !== "pending_review"
    ) {
      updates.status = "pending_review";
      updates.moderationCategory = "other";
      updates.moderationReason =
        "Вакансія колектора від роботодавця без номера в реєстрі колекторських компаній НБУ — потрібно перевірити, що це кредитор (банк/фінкомпанія зі своєю службою стягнення), а не колектор поза реєстром.";
    }

    // Шоу-бізнес — див. детальний коментар у POST /api/jobs: приватного
    // найму тут немає в принципі, гейт теж поза isLowTrust.
    if (effectiveCategory === "show_business") {
      if (row.verificationStatus !== "verified") {
        return NextResponse.json(
          {
            error:
              "Публікація вакансій у категорії \"Шоу-бізнес та індустрії розваг\" вимагає верифікації роботодавця. Наймати можуть лише продюсерські центри, івент-агенції, телерадіокомпанії, кіностудії, звукозаписні лейбли та ліцензовані модельні агенції — пройдіть верифікацію (ЄДРПОУ/ІПН) у профілі.",
          },
          { status: 403 },
        );
      }
      if (row.employerType === "fop" && !isAbroad) {
        const activity = row.businessActivity?.trim() ?? "";
        if (!activity || !matchesShowBusinessActivity(activity)) {
          return NextResponse.json(
            {
              error:
                'Заявлений вид діяльності у профілі не відповідає профілю шоу-бізнесу/медіа (продюсування, відео/кіновиробництво, агентська чи концертна діяльність тощо). Оновіть поле "Вид діяльності" — це знову відправить профіль на верифікацію адміном.',
            },
            { status: 403 },
          );
        }
      }
    }

    const isLowTrust =
      row.employerType === "fop" || row.verificationStatus !== "verified";

    if (isLowTrust) {
      if (
        effectiveCategory === "agriculture" &&
        effectiveSubcategory === "seasonal_harvest"
      ) {
        return NextResponse.json(
          {
            error:
              "Публікація сезонних сільгоспвакансій (збір врожаю тощо) вимагає верифікації роботодавця. Пройдіть верифікацію (ЄДРПОУ/ІПН) у профілі, щоб опублікувати цю вакансію.",
          },
          { status: 403 },
        );
      }

      if (isGovernmentAuthorityRole(effectiveCategory, effectiveSubcategory)) {
        return NextResponse.json(
          {
            error:
              "Публікація вакансій від імені державних органів та служб (зокрема державної санітарно-епідеміологічної служби та Держпродспоживслужби) вимагає верифікації роботодавця. Пройдіть верифікацію (ЄДРПОУ/ІПН) у профілі, щоб опублікувати цю вакансію.",
          },
          { status: 403 },
        );
      }

      if (effectiveCategory === "military") {
        return NextResponse.json(
          {
            error:
              "Публікація військових вакансій вимагає верифікації роботодавця як юридичної особи (в/ч, підрозділ силових структур або офіційний рекрутинговий центр). Анонімні акаунти та ФОП тут не підтримуються.",
          },
          { status: 403 },
        );
      }

      if (requiresAgencyVerification(effectiveCategory, effectiveSubcategory)) {
        return NextResponse.json(
          {
            error:
              "Ця роль вимагає верифікованої юрособи (не ФОП і не анонімний акаунт) — через один з таких ризиків: прямий приватний найм (домашній персонал/водій/охорона тощо, де потрібен посередник для перевірки кандидатів), регуляторний статус (каса/обмін валют/ломбард вимагають ліцензії, колекторська діяльність — внесення до реєстру НБУ; цього в ФОП не буває), підвищений ризик вербування в трафікінг під легальним на вигляд оголошенням (аніматор/масажист за кордоном тощо), або те, що роботодавець — судно/порт (палубна, машинна команда, судновий сервіс, портове господарство — судновласником чи портовим оператором не буває ФОП). Приватний найм фізособою чи ФОП тут не підтримується.",
          },
          { status: 403 },
        );
      }

      if (
        !isAbroad &&
        isFishingSubcategory(effectiveCategory, effectiveSubcategory) &&
        row.employerType === "fop"
      ) {
        if (row.verificationStatus !== "verified") {
          return NextResponse.json(
            {
              error:
                "Публікація вакансій промислового рибальства від ФОП вимагає верифікації, яка конкретно підтверджує ліцензований вилов риби (щоб виключити браконьєрство). Пройдіть верифікацію (ІПН) у профілі й вкажіть вид діяльності.",
            },
            { status: 403 },
          );
        }
        const activity = row.businessActivity?.trim() ?? "";
        if (!activity || !matchesLicensedFishingActivity(activity)) {
          return NextResponse.json(
            {
              error:
                'Заявлений вид діяльності у профілі не підтверджує ліцензований вилов риби/аквакультуру. Оновіть поле "Вид діяльності" (наприклад, "рибальство", "рибне господарство", "аквакультура") — це знову відправить профіль на верифікацію адміном.',
            },
            { status: 403 },
          );
        }
      }

      const trustGate = await checkTrustGate(title, description);

      // Див. детальний коментар у POST /api/jobs — детермінований
      // keyword-фолбек, щоб недоступність AI не залишала цю категорію без
      // жодного захисту.
      const isWomenEntertainmentRole =
        trustGate?.isWomenEntertainmentRole ??
        hasObviousEntertainmentRoleKeyword(title, description);
      const entertainmentReason =
        trustGate?.entertainmentReason ??
        (isWomenEntertainmentRole
          ? "виявлено за ключовим словом у назві/описі (AI-перевірка була недоступна)"
          : null);

      if (trustGate === null) {
        console.error(
          "[jobs] checkTrustGate повернув null (AI недоступний) — перевірте ANTHROPIC_API_KEY. Fallback за ключовими словами для is_women_entertainment_role:",
          isWomenEntertainmentRole,
        );
      }

      if (trustGate?.hasExternalContact) {
        return NextResponse.json(
          {
            error: `Для ФОП та неверифікованих роботодавців заборонено вказувати в тексті вакансії посилання на сторонні канали зв'язку (Telegram, Viber тощо). Знайдено: "${trustGate.externalContactPhrase}". Приберіть це і спробуйте ще раз, або пройдіть верифікацію.`,
          },
          { status: 403 },
        );
      }

      if (
        isWomenEntertainmentRole &&
        row.verificationStatus !== "verified"
      ) {
        return NextResponse.json(
          {
            error:
              "Публікація вакансій моделі/танцівниці/співачки/акторки та подібних ролей вимагає верифікації роботодавця. Пройдіть верифікацію (ЄДРПОУ/ІПН) у профілі, щоб опублікувати цю вакансію.",
          },
          { status: 403 },
        );
      }

      // Верифікований ФОП (не заблокований вище) — див. детальний
      // коментар у POST /api/jobs. Замість жорсткого блоку відправляємо
      // на ручну модерацію, якщо заявлений вид діяльності не узгоджується
      // з роллю.
      if (
        isWomenEntertainmentRole &&
        row.employerType === "fop"
      ) {
        const activity = row.businessActivity?.trim() ?? "";
        const mismatch = activity
          ? await checkBusinessActivityMismatch(title, description, activity)
          : null;

        if (!activity || mismatch === null || mismatch.isMismatch) {
          updates.status = "pending_review";
          updates.moderationCategory = "exploitation_risk";
          updates.moderationReason = !activity
            ? `ФОП публікує вакансію "${entertainmentReason}", але не вказав вид діяльності в профілі — потрібна ручна перевірка відповідності КВЕД.`
            : mismatch === null
              ? `ФОП публікує вакансію "${entertainmentReason}" (заявлений вид діяльності: "${activity}") — автоматична перевірка відповідності не спрацювала, потрібен ручний розгляд.`
              : `ФОП публікує вакансію "${entertainmentReason}", але заявлений вид діяльності ("${activity}") їй не відповідає: ${mismatch.reason}`;
        }
      }

      if (
        trustGate?.isSecurityDriverRole &&
        row.verificationStatus !== "verified"
      ) {
        return NextResponse.json(
          {
            error: `Вакансія "особистого водія" з ознаками охорони (зброя, силове водіння, досвід силових структур) вимагає верифікації роботодавця. Причина: ${trustGate.securityDriverReason}. Пройдіть верифікацію (ЄДРПОУ/ІПН) у профілі, щоб опублікувати цю вакансію.`,
          },
          { status: 403 },
        );
      }

      if (
        trustGate?.isSuspiciousCourierRole &&
        row.verificationStatus !== "verified"
      ) {
        return NextResponse.json(
          {
            error: `Кур'єрська вакансія з ознаками, типовими для вербування в незаконні перевезення, вимагає верифікації роботодавця. Причина: ${trustGate.courierReason}. Пройдіть верифікацію (ЄДРПОУ/ІПН) у профілі, щоб опублікувати цю вакансію.`,
          },
          { status: 403 },
        );
      }
    }
  }

  const [updated] = await db
    .update(jobs)
    .set({ ...updates, updatedAt: new Date() })
    .where(eq(jobs.id, id))
    .returning();

  const embeddingRelevant =
    parsed.data.title !== undefined ||
    parsed.data.description !== undefined ||
    parsed.data.skillsRequired !== undefined;

  if (embeddingRelevant && updated) {
    try {
      const sourceText = [
        updated.title,
        (updated.skillsRequired ?? []).join(", "),
        updated.description,
      ]
        .filter(Boolean)
        .join("\n");

      const embedding = await generateEmbedding(sourceText);

      if (embedding) {
        await db.update(jobs).set({ embedding }).where(eq(jobs.id, id));
        updated.embedding = embedding;
      }
    } catch (err) {
      console.error("[jobs/[id]] embedding generation failed:", err);
    }
  }

  return NextResponse.json(updated);
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const session = await auth();

  if (!session?.user) {
    return NextResponse.json({ error: "Потрібна авторизація" }, { status: 401 });
  }

  const row = await getJobWithOwner(id);
  if (!row) {
    return NextResponse.json({ error: "Вакансію не знайдено" }, { status: 404 });
  }

  if (row.employerUserId !== session.user.id) {
    return NextResponse.json(
      { error: "Немає прав на видалення цієї вакансії" },
      { status: 403 },
    );
  }

  await db.delete(jobs).where(eq(jobs.id, id));

  return NextResponse.json({ success: true });
}
