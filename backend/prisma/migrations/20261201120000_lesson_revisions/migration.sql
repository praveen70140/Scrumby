ALTER TABLE "lessons" ADD COLUMN "audio_key" TEXT, ADD COLUMN "published_revision" TEXT;
CREATE TABLE "lesson_revisions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "lesson_id" UUID NOT NULL,
  "revision" TEXT NOT NULL,
  "assets" JSONB NOT NULL,
  "duration_ms" INTEGER NOT NULL,
  "has_challenge" BOOLEAN NOT NULL,
  "published" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "lesson_revisions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "lesson_revisions_lesson_id_fkey" FOREIGN KEY ("lesson_id") REFERENCES "lessons"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "lesson_revisions_lesson_id_revision_key" ON "lesson_revisions"("lesson_id", "revision");
