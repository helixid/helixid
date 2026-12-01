-- Consent that starts at the service: a consent request remembers (as a SHA-256) the start reference of the
-- challenge it answers, so the agent that got that challenge can ask Helix about it (pending, approved,
-- denied, expired) without knowing the request id. And it keeps the agent's own label for the person it acts
-- for (a SHA-256 salted with the agent's DID), filed when the agent picked up the grant: after a restart the
-- agent reads back its live grants filed under that label.
ALTER TABLE "consent_requests" ADD COLUMN "challengeRefHash" TEXT;
CREATE INDEX "consent_requests_serviceDid_challengeRefHash_idx" ON "consent_requests"("serviceDid", "challengeRefHash");
ALTER TABLE "consent_requests" ADD COLUMN "agentLabelHash" TEXT;
CREATE INDEX "consent_requests_agentDid_serviceDid_agentLabelHash_idx" ON "consent_requests"("agentDid", "serviceDid", "agentLabelHash");
