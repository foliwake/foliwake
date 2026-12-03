/**
 * @file
 * Polls the Foliwake status of the article while a command runs.
 *
 * GET only; replaces the status list; reloads the tab once the command is
 * finished so the buttons reflect the new state.
 */
((Drupal, drupalSettings, once) => {
  Drupal.behaviors.foliwakeStatus = {
    attach(context) {
      const settings = drupalSettings.foliwake;
      if (!settings || !settings.statusUrl) {
        return;
      }
      once('foliwake-status', '#foliwake-status', context).forEach((el) => {
        let wasActive = Boolean(settings.active);
        if (!wasActive) {
          return;
        }
        const started = Date.now();
        const tick = async () => {
          if (Date.now() - started > 15 * 60 * 1000) {
            return;
          }
          try {
            const response = await fetch(settings.statusUrl, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            if (response.ok) {
              const data = await response.json();
              if (typeof data.html === 'string') {
                el.innerHTML = data.html;
              }
              if (wasActive && !data.active) {
                window.location.reload();
                return;
              }
              wasActive = Boolean(data.active);
            }
          } catch (e) {
            // Keep polling; the next tick may succeed.
          }
          window.setTimeout(tick, 3000);
        };
        window.setTimeout(tick, 2000);
      });
    },
  };
})(Drupal, drupalSettings, once);
