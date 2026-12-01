-- Consent that starts at the service: a consent request remembers (as a SHA-256) the start reference of the
-- challenge it answers, so the agent that got that challenge can ask Helix about it (pending, approved,
-- denied, expired) without knowing the request id.
ALTER TABLE "consent_requests" ADD COLUMN "challengeRefHash" TEXT;
CREATE INDEX "consent_requests_serviceDid_challengeRefHash_idx" ON "consent_requests"("serviceDid", "challengeRefHash");
