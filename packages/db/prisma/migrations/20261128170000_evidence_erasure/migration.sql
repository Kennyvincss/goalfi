-- Evidence stays immutable, with one exception: when a user deletes their account, the text they
-- wrote (description and links) may be replaced by "[deleted]" / no links. Nothing else may change.
CREATE OR REPLACE FUNCTION goalfi_evidence_immutable() RETURNS trigger AS $$
BEGIN
  IF (NEW."description" IS DISTINCT FROM OLD."description" AND NEW."description" <> '[deleted]')
     OR (NEW."links" IS DISTINCT FROM OLD."links" AND NEW."links" <> '{}'::text[])
     OR NEW."progressValue" IS DISTINCT FROM OLD."progressValue"
     OR NEW."activityDate" IS DISTINCT FROM OLD."activityDate"
     OR NEW."contentHash" IS DISTINCT FROM OLD."contentHash"
     OR NEW."submitted_at" IS DISTINCT FROM OLD."submitted_at"
     OR NEW."user_id" IS DISTINCT FROM OLD."user_id"
     OR NEW."challenge_id" IS DISTINCT FROM OLD."challenge_id"
     OR NEW."participantId" IS DISTINCT FROM OLD."participantId"
     OR NEW."supersedesId" IS DISTINCT FROM OLD."supersedesId" THEN
    RAISE EXCEPTION 'evidence content is immutable (id=%)', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
