#!/bin/bash
#
# Render broker settings, register the authorization server, and run the broker.
#
# Required: IDEA_CLUSTER_NAME, IDEA_MODULE_ID (the virtual desktop module id, for the
#           DynamoDB table prefix), AWS_DEFAULT_REGION, and one of
#           IDEA_SERVICE_DISCOVERY_NAME (a name resolving to every broker; the ECS
#           module sets it), IDEA_BROKER_DISCOVERY_ADDRESSES (host:port list) or
#           IDEA_BROKER_CLIENT_TARGET_GROUP_ARN (the target group the client port is
#           registered in; finds EC2 instance targets only)
# Optional: IDEA_COGNITO_PROVIDER_URL (read from the cluster settings when unset),
#           IDEA_BROKER_CONF_FILE (where the rendered broker properties are written),
#           DCV_BROKER_LOG_LEVEL (info; the root level, trace|debug|info|warn|error),
#           IDEA_BROKER_LOGBACK_FILE (the broker's logback.xml)
#
# The broker runs on a Java virtual machine in a task network namespace with one address family.
# JAVA_TOOL_OPTIONS carries -Djava.net.preferIPv4Stack=true from the task definition; the virtual
# machine reads that variable itself, so this script passes the environment through untouched.

set -euo pipefail

log() { echo "[entrypoint] $*"; }

: "${IDEA_CLUSTER_NAME:?}" "${IDEA_MODULE_ID:?}" "${AWS_DEFAULT_REGION:?}"

# Use service discovery for tasks registered by IP.
IDEA_BROKER_DISCOVERY_ADDRESSES="${IDEA_BROKER_DISCOVERY_ADDRESSES:-${IDEA_SERVICE_DISCOVERY_NAME:+${IDEA_SERVICE_DISCOVERY_NAME}:47500}}"
if [ -n "${IDEA_BROKER_DISCOVERY_ADDRESSES}" ]; then
  DISCOVERY="broker-to-broker-discovery-addresses = ${IDEA_BROKER_DISCOVERY_ADDRESSES}"
  if [ -n "${IDEA_SERVICE_DISCOVERY_NAME:-}" ]; then
    # Wait for service discovery before the broker starts.
    for _ in $(seq 30); do getent hosts "${IDEA_SERVICE_DISCOVERY_NAME}" >/dev/null && break; sleep 2; done
    log "${IDEA_SERVICE_DISCOVERY_NAME} resolves to: $(getent hosts "${IDEA_SERVICE_DISCOVERY_NAME}" | awk '{print $1}' | tr '\n' ' ')"
  fi
else
  : "${IDEA_BROKER_CLIENT_TARGET_GROUP_ARN:?set IDEA_BROKER_DISCOVERY_ADDRESSES or IDEA_BROKER_CLIENT_TARGET_GROUP_ARN}"
  DISCOVERY="broker-to-broker-discovery-aws-region = ${AWS_DEFAULT_REGION}
broker-to-broker-discovery-aws-alb-target-group-arn = ${IDEA_BROKER_CLIENT_TARGET_GROUP_ARN}"
fi

setting() {
  local value
  # A failed read must not silently replace the configured value with a default.
  # Only a successful lookup with no value permits the optional fallback.
  value="$(aws dynamodb get-item --region "${AWS_DEFAULT_REGION}" \
    --table-name "${IDEA_CLUSTER_NAME}.cluster-settings" \
    --key "{\"key\":{\"S\":\"$1\"}}" \
    --query "Item.value.S || Item.value.N" --output text)" || return $?
  if [[ "${value}" == "None" ]]; then
    printf '%s\n' "$2"
  else
    printf '%s\n' "${value}"
  fi
}

CLIENT_PORT="$(setting "${IDEA_MODULE_ID}.dcv_broker.client_communication_port" 8444)"
AGENT_PORT="$(setting "${IDEA_MODULE_ID}.dcv_broker.agent_communication_port" 8445)"
GATEWAY_PORT="$(setting "${IDEA_MODULE_ID}.dcv_broker.gateway_communication_port" 8446)"
TOKEN_MINUTES="$(setting "${IDEA_MODULE_ID}.dcv_broker.session_token_validity" 1440)"
RCU="$(setting "${IDEA_MODULE_ID}.dcv_broker.dynamodb_table.read_capacity.min_units" 5)"
WCU="$(setting "${IDEA_MODULE_ID}.dcv_broker.dynamodb_table.write_capacity.min_units" 5)"
PROVIDER_URL="${IDEA_COGNITO_PROVIDER_URL:-$(setting identity-provider.cognito.provider_url "")}"
: "${PROVIDER_URL:?identity-provider.cognito.provider_url is not set}"

CONF="${IDEA_BROKER_CONF_FILE:-/etc/dcv-session-manager-broker/session-manager-broker.properties}"
cat > "${CONF}" <<EOF
enable-authorization-server = false
enable-authorization = true
enable-agent-authorization = false
enable-persistence = true
persistence-db = dynamodb
dynamodb-region = ${AWS_DEFAULT_REGION}
dynamodb-table-rcu = ${RCU}
dynamodb-table-wcu = ${WCU}
dynamodb-table-name-prefix = ${IDEA_CLUSTER_NAME}.${IDEA_MODULE_ID}.dcv-broker.
connect-session-token-duration-minutes = ${TOKEN_MINUTES}
delete-session-duration-seconds = 3600
seconds-before-deleting-unreachable-dcv-server = 900
seconds-before-deleting-sessions-unreachable-server = 900
client-to-broker-connector-https-port = ${CLIENT_PORT}
client-to-broker-connector-bind-host = 0.0.0.0
agent-to-broker-connector-https-port = ${AGENT_PORT}
agent-to-broker-connector-bind-host = 0.0.0.0
enable-gateway = true
gateway-to-broker-connector-https-port = ${GATEWAY_PORT}
gateway-to-broker-connector-bind-host = 0.0.0.0
broker-to-broker-port = 47100
cli-to-broker-port = 47200
broker-to-broker-bind-host = 0.0.0.0
broker-to-broker-discovery-port = 47500
${DISCOVERY}
broker-to-broker-distributed-memory-max-size-mb = 4096
broker-to-broker-connection-login = dcvsm-user
broker-to-broker-connection-pass = dcvsm-pass
metrics-fleet-name-dimension = ${IDEA_CLUSTER_NAME}
enable-cloud-watch-metrics = ${IDEA_BROKER_CLOUDWATCH_METRICS:-true}
# Without this the broker asks the EC2 metadata service for its region, which a task has no access to.
cloud-watch-region = ${AWS_DEFAULT_REGION}
session-manager-working-path = /var/lib/dcvsmbroker
session-screenshot-max-height = 600
session-screenshot-max-width = 800
EOF
chown root:dcvsmbroker "${CONF}"
chmod 640 "${CONF}"

# The vendor logback.xml logs every load balancer health check and agent heartbeat at INFO, about
# 42k lines per 15 minutes, and four lines per desktop heartbeat from SessionsUpdateRequestHandler.
# Set the root level and hold those three loggers at WARN. The vendor file is edited in place (it is
# read by the launcher through -Dlogback.configurationFile).
# The vendor root logger writes every line twice, to stdout and to DcvSmBroker.log, and both reach the
# log group and Datadog. Only the files are kept: the broker-file-logs sidecar ships them, including
# DcvSmBrokerCli.log from register-auth-server, whose stdout the CLI wrapper filters. stdout still
# carries this script, the launcher and anything the JVM prints outside logback.
LOGBACK="${IDEA_BROKER_LOGBACK_FILE:-/etc/dcv-session-manager-broker/logback.xml}"
BROKER_LOG_LEVEL="$(printf '%s' "${DCV_BROKER_LOG_LEVEL:-info}" | tr '[:lower:]' '[:upper:]')"
[[ "${BROKER_LOG_LEVEL}" =~ ^(TRACE|DEBUG|INFO|WARN|ERROR)$ ]] || { log "ERROR: DCV_BROKER_LOG_LEVEL must be trace, debug, info, warn or error"; exit 1; }
if [ -f "${LOGBACK}" ]; then
  # Written back with cat so the file keeps its owner and mode; sed -i differs between GNU and BSD.
  sed -E \
    -e '/<logger name="(io\.swagger\.api\.HealthApi|dcv\.sm\.filters\.LogRequestFilter|dcv\.sm\.agent\.handlers\.SessionsUpdateRequestHandler)"/d' \
    -e '/<appender-ref ref="STDOUT"/d' \
    -e "s|<root level=\"[A-Za-z]+\"|<root level=\"${BROKER_LOG_LEVEL}\"|" \
    -e 's|</configuration>|    <logger name="io.swagger.api.HealthApi" level="WARN" />\
    <logger name="dcv.sm.filters.LogRequestFilter" level="WARN" />\
    <logger name="dcv.sm.agent.handlers.SessionsUpdateRequestHandler" level="WARN" />\
</configuration>|' \
    "${LOGBACK}" > "${LOGBACK}.new"
  cat "${LOGBACK}.new" > "${LOGBACK}"
  rm -f "${LOGBACK}.new"
else
  log "WARNING: ${LOGBACK} not found; the broker keeps its default log levels"
fi

# register-auth-server talks to a running broker (cli-to-broker-port), so it can only succeed after
# the exec below; run it in the background until the broker accepts it. Without the registration the
# broker rejects every controller call ("The provided jwt is not valid") and no desktop leaves provisioning.
# It keeps trying for the life of the task: every 5 seconds for 5 minutes, then every minute.
(
  tries=0
  interval="${IDEA_BROKER_REGISTER_INTERVAL:-5}"
  until grep -q "registered" < <(dcv-session-manager-broker register-auth-server --url "${PROVIDER_URL}/.well-known/jwks.json" 2>&1); do
    tries=$((tries + 1))
    if (( tries == 60 )); then
      log "ERROR: could not register ${PROVIDER_URL} as the authorization server in 5 minutes; retrying every minute"
      interval="${IDEA_BROKER_REGISTER_RETRY_INTERVAL:-60}"
    elif (( tries > 60 && tries % 10 == 0 )); then
      log "ERROR: still unable to register ${PROVIDER_URL} as the authorization server (${tries} attempts)"
    fi
    sleep "${interval}"
  done
  log "registered ${PROVIDER_URL} as the authorization server"
) &

log "starting the broker on ${CLIENT_PORT}/${AGENT_PORT}/${GATEWAY_PORT}"
exec setpriv --reuid=dcvsmbroker --regid=dcvsmbroker --init-groups \
  /usr/share/dcv-session-manager-broker/bin/dcv-session-manager-broker.sh
