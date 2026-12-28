#!/usr/bin/env bash
# Starts / stops the databases the integration tests use. Every container carries the label odbt-set, and down removes only what has that of its set.
# ODBT_SET=name makes a set of its own beside others, name-postgres and so on; the tests use it with the same variable.
# Inside a container, set ODBT_NETWORK to that container's network: tests then use container names instead of published ports.
set -euo pipefail
PW='Odbt_Pass_123'
SET="${ODBT_SET:-odbt}"
LABEL="odbt-set=$SET"
NET="${ODBT_NETWORK:-$SET}"
run() { # name image port args...
  local name=$1 image=$2 port=$3; shift 3
  docker inspect "$SET-$name" >/dev/null 2>&1 && return 0
  local opts=() cmd=() seen=0
  for a in "$@"; do if [ "$a" = -- ]; then seen=1; elif [ $seen = 0 ]; then opts+=("$a"); else cmd+=("$a"); fi; done
  docker run -d --name "$SET-$name" --label "$LABEL" --memory "${MEM:-4g}" --network "$NET" -p "127.0.0.1::$port" "${opts[@]}" "$image" "${cmd[@]}" >/dev/null
}
case "${1:-up}" in
  up)
    docker network inspect "$NET" >/dev/null 2>&1 || docker network create --label "$LABEL" "$NET" >/dev/null
    run postgres postgres:17 5432 -e POSTGRES_PASSWORD=$PW &
    run mysql mysql:8.4 3306 -e MYSQL_ROOT_PASSWORD=$PW -e MYSQL_DATABASE=app &
    run mariadb mariadb:10.11 3306 -e MARIADB_ROOT_PASSWORD=$PW -e MARIADB_DATABASE=app &
    # SQL Server sizes itself by the number of cores and dies when it gets less.
    MEM=16g run mssql mcr.microsoft.com/mssql/server:2022-latest 1433 -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD=$PW -e MSSQL_MEMORY_LIMIT_MB=10000 &
    run oracle gvenzl/oracle-free:23-slim-faststart 1521 -e ORACLE_PASSWORD=$PW -e APP_USER=app -e APP_USER_PASSWORD=$PW &
    run clickhouse clickhouse/clickhouse-server:24.8-alpine 8123 -e CLICKHOUSE_PASSWORD=$PW -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 &
    run mongo mongo:7 27017 -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=$PW &
    run redis redis:7-alpine 6379 -- redis-server --requirepass $PW &
    # Views and functions are off by default; the oldest and the newest also ask for a password.
    ON='s/^((enable_)?(materialized_views|user_defined_functions|sasi_indexes)(_enabled)?): false/\1: true/' LOGIN='s/AllowAllAuthenticator/PasswordAuthenticator/;s/AllowAllAuthorizer/CassandraAuthorizer/'
    cql() { run "$1" "cassandra:$2" 9042 -e MAX_HEAP_SIZE=1G -e HEAP_NEWSIZE=200M -- sh -c "sed -i -E '$3' /etc/cassandra/cassandra.yaml && exec docker-entrypoint.sh cassandra -f"; }
    cql cassandra 4.1.11 "$ON" &
    cql cassandra3 3.11 "$ON;$LOGIN" &
    cql cassandra5 5.0 "$ON;$LOGIN" &
    run dynamodb amazon/dynamodb-local:latest 8000 &
    run cockroach cockroachdb/cockroach:latest-v24.3 26257 -- start-single-node --insecure &
    run couchbase couchbase:community-7.6.2 8093 -p 127.0.0.1::8091 &
    run ssh lscr.io/linuxserver/openssh-server:latest 2222 -e PASSWORD_ACCESS=true -e USER_NAME=tunnel -e USER_PASSWORD=$PW -e DOCKER_MODS= &
    wait
    # The image forbids forwarding until told otherwise.
    # Not before it has finished setting itself up: it writes the same file.
    for _ in $(seq 60); do docker logs "$SET-ssh" 2>&1 | grep -q 'sshd is listening' && break; sleep 1; done
    if docker exec "$SET-ssh" sed -i 's/^AllowTcpForwarding no/AllowTcpForwarding yes/w /dev/stdout' /config/sshd/sshd_config | grep -q yes; then docker restart "$SET-ssh" >/dev/null; fi ;;
  down) docker ps -aq --filter label="$LABEL" | xargs -r docker rm -fv >/dev/null; docker network ls -q --filter label="$LABEL" | xargs -r docker network rm >/dev/null 2>&1 || true ;;
  ports) docker ps --filter label="$LABEL" --format '{{.Names}} {{.Ports}} {{.Status}}' ;;
esac
