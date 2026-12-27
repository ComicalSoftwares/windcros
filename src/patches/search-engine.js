'use strict';
/* Windcros patch — default search engine.
 *
 * Once-only migration: if the user has no explicit search engine preference
 * (or it was left on Windcros's own placeholder), default them to Google and
 * reload so the setting takes effect. This runs before anything else.
 */
(() => {
  const settingsKey = 'windcros.settings.v1';
  try {
    const settings = JSON.parse(localStorage.getItem(settingsKey) || '{}');
    if (!settings.searchEngine || settings.searchEngine === 'windcros') {
      settings.searchEngine = 'google';
      localStorage.setItem(settingsKey, JSON.stringify(settings));
      window.location.reload();
      return;
    }
  } catch (error) {
    console.error('Unable to migrate the default search engine to Google.', error);
  }
})();