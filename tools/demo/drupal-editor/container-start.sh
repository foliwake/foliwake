#!/bin/sh
# Runs INSIDE the isolated test container (mounted read-only by drupal-up.sh).
# Appends the Foliwake settings block to settings.php BEFORE the web server
# starts (so no opcache copy of the old file exists), then serves the site. Secret values stay in the environment; settings.php only
# contains getenv() calls.
set -eu
f=/opt/drupal/web/sites/default/settings.php
if ! grep -q "FOLIWAKE-TEST-SETTINGS" "$f"; then
  chmod u+w "$f"
  cat >>"$f" <<'PHP'

// FOLIWAKE-TEST-SETTINGS (isolated test container only).
$settings['foliwake_freshness_token'] = getenv('FOLIWAKE_FRESHNESS_TOKEN') ?: NULL;
$settings['foliwake'] = [
  'origin' => getenv('FOLIWAKE_ORIGIN') ?: NULL,
  'connection' => getenv('FOLIWAKE_CONNECTION') ?: NULL,
  'service_token' => getenv('FOLIWAKE_SERVICE_TOKEN') ?: NULL,
  'allow_dev_origin' => getenv('FOLIWAKE_ALLOW_DEV_ORIGIN') === '1',
];
PHP
  chmod a-w "$f"
fi
# Module code is mounted from the host: revalidate it on every request.
echo "opcache.revalidate_freq=0" >/usr/local/etc/php/conf.d/zz-foliwake-test.ini
# The site is already installed in the image. Serve it directly instead of
# through "dr quick-start": quick-start runs the built-in server as a child
# process and does not drain its log pipe, so after a few hundred requests
# every worker blocks writing its access log and the site hangs. Exec'ing the
# server makes Docker drain its output. PHP_CLI_SERVER_WORKERS comes from the
# environment (drupal-up.sh: 1).
cd /opt/drupal/web
exec php -d memory_limit=256M -S 0.0.0.0:8888 .ht.router.php
