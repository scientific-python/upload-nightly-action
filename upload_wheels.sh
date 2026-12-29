#!/bin/bash

# fail on undefined variables
set -u
# Prevent pipe errors to be silenced
set -o pipefail
# Exit if any command exit as non-zero
set -e
# enable trace mode (print what it does)
set -x

# get the anaconda token from the github secrets
#
# this is to prevent accidental uploads
echo "Getting anaconda token from github secrets..."

ANACONDA_ORG="${INPUT_ANACONDA_NIGHTLY_UPLOAD_ORGANIZATION}"
ANACONDA_TOKEN="${INPUT_ANACONDA_NIGHTLY_UPLOAD_TOKEN}"
ANACONDA_LABELS="${INPUT_ANACONDA_NIGHTLY_UPLOAD_LABELS}"

# if the ANACONDA_ORG is empty, exit with status -1
# this is to prevent attempt to upload to the wrong anaconda channel
if [ -z "${ANACONDA_ORG}" ]; then
  echo "ANACONDA_ORG is empty, exiting..."
  exit -1
fi


USE_TRUSTED_PUBLISHING="${INPUT_USE_TRUSTED_PUBLISHING:-false}"
TRUSTED_PUBLISHING_URL="${INPUT_TRUSTED_PUBLISHING_URL:-}"

if [ "${USE_TRUSTED_PUBLISHING}" = "true" ]; then
  # Ask for one way of uploading only, so that it is clear which one is used
  if [ -n "${ANACONDA_TOKEN}" ]; then
    echo "Give either an upload token or use_trusted_publishing, not both, exiting..."
    exit -1
  fi
  if [ -z "${TRUSTED_PUBLISHING_URL}" ]; then
    echo "TRUSTED_PUBLISHING_URL is empty, exiting..."
    exit -1
  fi
  # The workflow's identity is sent there, so not in the clear, except to a
  # proxy running on this machine
  case "${TRUSTED_PUBLISHING_URL}" in
    https://* | http://localhost:* | http://127.0.0.1:*) ;;
    *)
      echo "TRUSTED_PUBLISHING_URL must start with https://, exiting..."
      exit -1
      ;;
  esac
  # The proxy can only tell who is uploading from the workflow's OIDC token
  if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]; then
    echo "Trusted publishing needs an OIDC token: give the job 'permissions: id-token: write', exiting..."
    exit -1
  fi
elif [ "${USE_TRUSTED_PUBLISHING}" != "false" ]; then
  echo "use_trusted_publishing must be true or false, not '${USE_TRUSTED_PUBLISHING}', exiting..."
  exit -1
# if the ANACONDA_TOKEN is empty, exit with status -1
# this is to prevent accidental uploads
elif [ -z "${ANACONDA_TOKEN}" ]; then
  echo "ANACONDA_TOKEN is empty , exiting..."
  exit -1
fi

# if the ANACONDA_LABELS is empty, exit with status -1
# as this should be set in action.yml or by the user
# and it is better to fail on this to sigal a problem.
if [ -z "${ANACONDA_LABELS}" ]; then
  echo "ANACONDA_LABELS is empty, exiting..."
  exit -1
fi

# convert newlines to commas for parsing
# and ensure that there is no trailing comma
ANACONDA_LABELS="$(tr '\n' ',' <<< "${ANACONDA_LABELS}" | sed 's/,$//')"

IFS=',' read -ra LABELS <<< "${ANACONDA_LABELS}"

LABEL_ARGS=""
for label in "${LABELS[@]}"; do
  LABEL_ARGS+="--label ${label} "
done

# trim trailing slashes from $INPUT_ARTIFACTS_PATH
INPUT_ARTIFACTS_PATH="${INPUT_ARTIFACTS_PATH%/}"

# upload wheels
echo "Uploading wheels to anaconda.org..."

if [ "${USE_TRUSTED_PUBLISHING}" != "true" ]; then
  # Note: ${LABEL_ARGS} must not be quoted during shell parameter expansion,
  # else it will be treated as a file and not additional command arguments.
  anaconda --token "${ANACONDA_TOKEN}" upload \
    --force \
    --user "${ANACONDA_ORG}" \
    ${LABEL_ARGS} \
    "${INPUT_ARTIFACTS_PATH}"/*.whl
else
  # Point anaconda-client at the proxy, in a configuration of its own
  BINSTAR_CONFIG_DIR="$(mktemp -d)"
  export BINSTAR_CONFIG_DIR
  mkdir -p "${BINSTAR_CONFIG_DIR}/data"
  # A named site, because a plain url would yield to one set in the user's own
  # configuration
  printf 'sites:\n  nightly-proxy:\n    url: %s\n' "${TRUSTED_PUBLISHING_URL%/}" \
    > "${BINSTAR_CONFIG_DIR}/data/config.yaml"
  # anaconda-client would prefer this one to ANACONDA_API_TOKEN, and send it to
  # the proxy
  unset BINSTAR_API_TOKEN

  # OIDC tokens only live for minutes, so fetch a fresh one for every wheel
  for wheel in "${INPUT_ARTIFACTS_PATH}"/*.whl; do
    # Keep the token out of the trace
    set +x
    ANACONDA_API_TOKEN="$(
      curl --silent --show-error --fail \
        --header "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
        "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${ANACONDA_ORG}" |
        python -I -c 'import json, sys; print(json.load(sys.stdin)["value"] or sys.exit("GitHub issued no OIDC token"))'
    )"
    echo "::add-mask::${ANACONDA_API_TOKEN}"
    export ANACONDA_API_TOKEN
    set -x

    anaconda --site nightly-proxy upload \
      --force \
      --user "${ANACONDA_ORG}" \
      ${LABEL_ARGS} \
      "${wheel}"
  done
fi
echo "Index: https://pypi.anaconda.org/${ANACONDA_ORG}/simple"
