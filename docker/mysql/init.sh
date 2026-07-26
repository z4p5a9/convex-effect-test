#!/usr/bin/env bash
#
# Runs once, the first time the data volume is initialized.
#
# The image already creates ${MYSQL_DATABASE} and grants it to ${MYSQL_USER}.
# This adds the test account. It is deliberately given no global privileges:
# the test harness connects as root to create, grant, and drop each per-suite
# database, exactly as the application would never be allowed to.
set -euo pipefail

mysql --protocol=socket -uroot -p"${MYSQL_ROOT_PASSWORD}" <<SQL
CREATE USER '${MYSQL_USER}_test'@'%' IDENTIFIED BY '${MYSQL_PASSWORD}_test';
SQL
