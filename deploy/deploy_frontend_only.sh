#!/bin/bash
# Fast frontend-only redeploy.
#
# Builds web_client and pushes it to Amplify. Unlike 03_deploy_amplify.sh this does NOT
# touch web_client/.env, the AgentCore runtime, the workload identity, or config.env --
# use it for UI-only changes once the full deployment already exists.
#
# Usage: AWS_PROFILE=chetdhar-isengard ./deploy_frontend_only.sh
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/config.env"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

AWS_REGION="${AWS_REGION:-us-west-2}"

APP_ID=$(aws amplify list-apps --region "$AWS_REGION" \
    --query "apps[?name=='$AMPLIFY_APP_NAME'].appId" --output text)

if [ -z "$APP_ID" ]; then
    echo -e "${RED}Error: Amplify app '${AMPLIFY_APP_NAME}' not found.${NC}"
    echo "Run ./deploy_all.sh first to create the full deployment."
    exit 1
fi

echo -e "${YELLOW}Building web client...${NC}"
cd "${SCRIPT_DIR}/../web_client"
npm run build > /tmp/frontend_build.log 2>&1 || { cat /tmp/frontend_build.log; exit 1; }
echo -e "${GREEN}✓${NC} Build complete"

echo -e "${YELLOW}Creating deployment...${NC}"
DEPLOYMENT=$(aws amplify create-deployment \
    --app-id "$APP_ID" \
    --branch-name "$AMPLIFY_BRANCH_NAME" \
    --region "$AWS_REGION" \
    --output json)

ZIP_UPLOAD_URL=$(echo "$DEPLOYMENT" | jq -r '.zipUploadUrl')
JOB_ID=$(echo "$DEPLOYMENT" | jq -r '.jobId')

cd "${SCRIPT_DIR}/../web_client/dist"
rm -f "${SCRIPT_DIR}/deployment.zip"
zip -r "${SCRIPT_DIR}/deployment.zip" . > /dev/null
cd "${SCRIPT_DIR}"

echo -e "${YELLOW}Uploading...${NC}"
HTTP_CODE=$(curl -X PUT "$ZIP_UPLOAD_URL" \
    -H "Content-Type: application/zip" \
    --data-binary @deployment.zip \
    --write-out "%{http_code}" --silent --output /dev/null)

rm -f deployment.zip

if [ "$HTTP_CODE" != "200" ]; then
    echo -e "${RED}Error: upload failed (HTTP ${HTTP_CODE})${NC}"
    exit 1
fi

aws amplify start-deployment \
    --app-id "$APP_ID" \
    --branch-name "$AMPLIFY_BRANCH_NAME" \
    --job-id "$JOB_ID" \
    --region "$AWS_REGION" > /dev/null

DEFAULT_DOMAIN=$(aws amplify get-app --app-id "$APP_ID" --region "$AWS_REGION" \
    --query "app.defaultDomain" --output text)

echo -e "${GREEN}✓${NC} Deployment started (job ${JOB_ID})"
echo ""
echo "URL: https://${AMPLIFY_BRANCH_NAME}.${DEFAULT_DOMAIN}"
echo "Watch: aws amplify get-job --app-id ${APP_ID} --branch-name ${AMPLIFY_BRANCH_NAME} \\"
echo "         --job-id ${JOB_ID} --region ${AWS_REGION} --query 'job.summary.status'"
