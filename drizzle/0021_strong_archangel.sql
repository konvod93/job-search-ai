ALTER TYPE "public"."employer_type" ADD VALUE 'foreign';--> statement-breakpoint
ALTER TABLE "employer_profiles" ADD COLUMN "registration_country" varchar(2);