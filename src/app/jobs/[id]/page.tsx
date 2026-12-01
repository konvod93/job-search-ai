import Link from "next/link";
import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/db";
import { applications, candidateProfiles, employerProfiles, jobs } from "@/db/schema";
import {
  EMPLOYMENT_TYPE_LABELS,
  JOB_CATEGORY_LABELS,
  SERVICE_CENTER_TIER_LABELS,
  FLEET_TYPE_LABELS,
  WORK_ABROAD_COUNTRY_LABELS,
  subcategoryLabel,
} from "@/lib/job-options";
import ApplyForm from "@/components/apply-form";
import ReportButton from "@/components/report-button";
import SafetyTip from "@/components/safety-tip";

export default async function JobDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  const [row] = await db
    .select({
      job: jobs,
      companyName: employerProfiles.companyName,
      displayName: employerProfiles.displayName,
      companyVerified: employerProfiles.verificationStatus,
      companyPhone: employerProfiles.phone,
      companyPhoneVisible: employerProfiles.phoneVisible,
      intermediaryListDate: employerProfiles.intermediaryListDate,
      mlcCertificate: employerProfiles.mlcCertificate,
      companyType: employerProfiles.employerType,
      companyRegistrationCountry: employerProfiles.registrationCountry,
    })
    .from(jobs)
    .innerJoin(employerProfiles, eq(jobs.employerId, employerProfiles.id))
    .where(eq(jobs.id, id))
    .limit(1);

  if (!row || row.job.status !== "published") {
    notFound();
  }

  const {
    job,
    companyName,
    displayName,
    companyVerified,
    companyPhone,
    companyPhoneVisible,
    intermediaryListDate,
    mlcCertificate,
    companyType,
    companyRegistrationCountry,
  } = row;
  const publicCompanyName = displayName || companyName;

  const session = await auth();
  let applyBlock = (
    <Link href="/login" className="text-sm underline">
      Увійдіть, щоб відгукнутись
    </Link>
  );

  if (session?.user?.role === "candidate") {
    const [candidateProfile] = await db
      .select({ id: candidateProfiles.id })
      .from(candidateProfiles)
      .where(eq(candidateProfiles.userId, session.user.id))
      .limit(1);

    const [existingApplication] = candidateProfile
      ? await db
          .select({ id: applications.id })
          .from(applications)
          .where(
            and(
              eq(applications.jobId, job.id),
              eq(applications.candidateId, candidateProfile.id),
            ),
          )
          .limit(1)
      : [];

    applyBlock = existingApplication ? (
      <p className="rounded bg-neutral-100 px-4 py-3 text-sm text-neutral-600">
        Ви вже відгукнулись на цю вакансію
      </p>
    ) : (
      <ApplyForm jobId={job.id} />
    );
  } else if (session?.user?.role === "employer") {
    applyBlock = (
      <p className="text-sm text-neutral-400">
        Відгукуватись можуть тільки кандидати
      </p>
    );
  }

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 p-8">
      <div>
        <h1 className="text-2xl font-semibold">{job.title}</h1>
        <div className="flex items-center gap-2">
          <Link
            href={`/companies/${job.employerId}`}
            className="text-neutral-500 underline"
          >
            {publicCompanyName}
          </Link>
          {companyVerified === "verified" && (
            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-xs text-blue-700">
              ✓ Перевірено
            </span>
          )}
        </div>
        {companyPhoneVisible && companyPhone && (
          <p className="text-sm text-neutral-500">{companyPhone}</p>
        )}
        {companyType === "foreign" && (
          <p className="text-xs text-neutral-500">
            Зарубіжний роботодавець
            {companyRegistrationCountry
              ? ` (${
                  WORK_ABROAD_COUNTRY_LABELS[companyRegistrationCountry] ??
                  companyRegistrationCountry
                })`
              : ""}
            {companyVerified === "verified"
              ? " · компанію перевірено адміністрацією"
              : ""}
          </p>
        )}
        {job.workAbroadCountry && intermediaryListDate && (
          <p className="text-xs text-neutral-500">
            Посередник у Переліку Мінекономіки з {intermediaryListDate}
            {job.isForeignVesselCrewing && mlcCertificate
              ? ` · сертифікат MLC 2006: ${mlcCertificate}`
              : ""}
          </p>
        )}
      </div>

      <div className="flex flex-wrap gap-2 text-sm text-neutral-600">
        <span className="rounded-full bg-blue-50 px-3 py-1 text-blue-700">
          {JOB_CATEGORY_LABELS[job.category]}
        </span>
        {subcategoryLabel(job.category, job.subcategory) && (
          <span className="rounded-full bg-blue-50 px-3 py-1 text-blue-700">
            {subcategoryLabel(job.category, job.subcategory)}
          </span>
        )}
        {job.serviceCenterTier && (
          <span className="rounded-full bg-amber-50 px-3 py-1 text-amber-800">
            {SERVICE_CENTER_TIER_LABELS[job.serviceCenterTier]}
          </span>
        )}
        {job.fleetType && (
          <span className="rounded-full bg-cyan-50 px-3 py-1 text-cyan-800">
            {FLEET_TYPE_LABELS[job.fleetType]}
          </span>
        )}
        {job.isForeignVesselCrewing && (
          <span className="rounded-full bg-orange-50 px-3 py-1 text-orange-800">
            Судно під іноземним прапором
          </span>
        )}
        {job.workAbroadCountry && (
          <span className="rounded-full bg-rose-50 px-3 py-1 text-rose-800">
            Робота за кордоном:{" "}
            {WORK_ABROAD_COUNTRY_LABELS[job.workAbroadCountry] ??
              job.workAbroadCountry}
          </span>
        )}
        <span className="rounded-full bg-neutral-100 px-3 py-1">
          {EMPLOYMENT_TYPE_LABELS[job.employmentType]}
        </span>
        {job.location && (
          <span className="rounded-full bg-neutral-100 px-3 py-1">
            {job.location}
          </span>
        )}
        {(job.salaryMin || job.salaryMax) && (
          <span className="rounded-full bg-neutral-100 px-3 py-1">
            {job.salaryMin ?? "?"}–{job.salaryMax ?? "?"}
          </span>
        )}
      </div>

      {job.skillsRequired && job.skillsRequired.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {job.skillsRequired.map((skill) => (
            <span
              key={skill}
              className="rounded border border-neutral-200 px-2 py-1 text-xs"
            >
              {skill}
            </span>
          ))}
        </div>
      )}

      <p className="whitespace-pre-wrap text-neutral-800">
        {job.description}
      </p>

      <SafetyTip />

      <div className="mt-2 border-t border-neutral-200 pt-4">{applyBlock}</div>

      {session?.user && (
        <div className="border-t border-neutral-200 pt-4">
          <ReportButton
            target={{ jobId: job.id }}
            label="Поскаржитись на вакансію"
          />
        </div>
      )}
    </main>
  );
}
