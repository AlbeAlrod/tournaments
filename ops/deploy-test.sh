#!/bin/sh
# Puts the branch you are on onto the TEST site (https://tournaments-test.web.app).
# The real site (tournaments-33619) is not touched. Run from the repo folder:  sh ops/deploy-test.sh
set -e
P=tournaments-test
git pull -q
(cd functions && npm ci --silent)
# The test project sends no mail, takes no payments and sends no pushes.
for s in SMTP_URL HYP VAPID; do
  firebase functions:secrets:access "$s" --project "$P" >/dev/null 2>&1 || printf none | firebase functions:secrets:set "$s" --data-file=- --project "$P"
done
firebase deploy --only hosting,functions,firestore:rules --project "$P" --force
echo
echo "Test site: https://$P.web.app"
