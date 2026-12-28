#!/bin/bash
#
# Run the process selected by IDEA_CONTAINER_ROLE.
set -euo pipefail

# A role passed as the first argument overrides IDEA_CONTAINER_ROLE.
case "${1:-}" in
  ideactl|cost-metrics|cluster-manager|vdc|scheduler|dcv-broker|dcv-gateway|bastion-host) ROLE="$1"; shift ;;
  *) ROLE="${IDEA_CONTAINER_ROLE:?IDEA_CONTAINER_ROLE is required: ideactl|cost-metrics|cluster-manager|vdc|scheduler|dcv-broker|dcv-gateway|bastion-host}" ;;
esac

# Module packages share an ideaserver command, so run each module's main directly.
run_module() {
  exec python3.13 -c "import sys; sys.argv=['ideaserver']; from ${1}.app.app_main import main; sys.exit(main())"
}

setting() {
  aws dynamodb get-item --region "${AWS_DEFAULT_REGION}" \
    --table-name "${IDEA_CLUSTER_NAME}.cluster-settings" \
    --key "{\"key\":{\"S\":\"$1\"}}" --query 'Item.value.S' --output text
}

# Each module task makes its own certificate pair at start and keeps it inside the container. The
# load balancer in front of it does not check the certificate, and nothing else connects by it. A key
# on the applications file system, as releases before 26.12.2 kept it, is readable by any host whose
# root mounts that file system. A site that named its own files in the settings keeps them.
ensure_app_certs() {
  local home configured zone certs
  home="$(setting cluster.home_dir)"
  case "${home}" in ''|None) echo "[entrypoint] cluster.home_dir is not set" >&2; return 1 ;; esac
  configured="$(setting "${IDEA_MODULE_ID}.server.tls_certificate_file")"
  case "${configured}" in ''|None|"${home}/certs/idea.crt") ;; *) return 0 ;; esac
  zone="$(setting cluster.route53.private_hosted_zone_name)"
  case "${zone}" in ''|None) echo "[entrypoint] cluster.route53.private_hosted_zone_name is not set" >&2; return 1 ;; esac
  certs="${IDEA_TLS_DIR:-/run/idea-tls}"
  install -d -m 700 "${certs}"
  (umask 077 && openssl req -new -newkey rsa:2048 -days 3650 -nodes -x509 \
    -subj "/C=US/ST=California/L=Sunnyvale/CN=*.${zone}" \
    -keyout "${certs}/idea.key" -out "${certs}/idea.crt" 2>/dev/null)
  if [[ ! -s "${certs}/idea.key" || ! -s "${certs}/idea.crt" ]]; then
    echo "[entrypoint] no application certificate pair in ${certs}" >&2
    return 1
  fi
  export IDEA_TLS_CERTIFICATE_FILE="${certs}/idea.crt" IDEA_TLS_KEY_FILE="${certs}/idea.key"
  echo "[entrypoint] generated the application certificate pair in ${certs}"
}

case "${ROLE}" in
  cluster-manager|vdc|scheduler) ensure_app_certs ;;
esac

case "${ROLE}" in
  ideactl)         exec node /opt/idea/ideactl/dist/src/cli/main.js "$@" ;;
  cost-metrics)    exec python3.13 -m ideaclustermanager.app.metrics.standalone ;;
  cluster-manager) run_module ideaclustermanager ;;
  vdc)             run_module ideavirtualdesktopcontroller ;;
  scheduler)       exec /opt/idea/roles/scheduler.sh ;;
  dcv-broker)      exec /opt/idea/roles/broker.sh ;;
  bastion-host)    exec /opt/idea/roles/bastion.sh ;;
  dcv-gateway)     exec /opt/idea/roles/gateway.sh ;;
  *) echo "[entrypoint] unknown IDEA_CONTAINER_ROLE=${ROLE}" >&2; exit 1 ;;
esac
